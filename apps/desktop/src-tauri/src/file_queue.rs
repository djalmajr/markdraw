//! One operation at a time on a file: the saves, renames, moves, copies and
//! deletes the frontend asks for, in the order it asked.
//!
//! A list holds the operations that wait or run, each with the paths it touches.
//! One runs when no earlier one touches the same path, or a folder above or
//! below it, so a document never waits for another one: a drive that does not
//! answer stops only the operations on its own files.
//!
//! The place in the list is taken in `in_order`, on the thread that receives the
//! calls: Tauri runs each async command in a task of its own, and those start in
//! any order. Nothing there touches the disk, for that thread is the one of the
//! window.
//!
//! The folder a copy reads is different: a save inside it does not wait for the
//! copy, which can take long. A save replaces its file in one step, so the copy
//! gets the old text or the new one, whole; one that must write in place waits
//! for the copy (`Turn::wait_for_copies`). All else waits as usual.
//!
//! Paths are compared by name and by what they really are (through links). The
//! second needs the disk, so an operation learns it on a thread of its own, and
//! again after each wait. An operation that has not learned it yet makes the
//! later ones wait for at most `UNKNOWN`: past that, only a link to a drive that
//! does not answer could put two operations on one file out of order.
use std::{
    collections::HashSet,
    ffi::OsString,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::Duration,
};
use tauri::{
    ipc::{CommandArg, CommandItem, Invoke, InvokeBody, InvokeError, InvokeMessage},
    Runtime,
};
use tokio::{sync::watch, time::Instant};

use crate::safe_write;

/// How long an operation waits for an earlier one that has not learned yet
/// which files it touches.
const UNKNOWN: Duration = Duration::from_millis(200);

/// The answer to a save whose document an earlier operation renamed, moved or
/// deleted. The frontend keeps the text as unsaved.
pub(crate) const GONE: &str = "The file was renamed, moved or deleted before it was saved";

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Waiting,
    Running,
}

struct Operation {
    id: u64,
    arrived: Instant,
    stage: Stage,
    /// Every name of what it touches, as asked and as found on the disk.
    names: HashSet<PathBuf>,
    /// The ones of `names` that a copy only reads: its source.
    read: HashSet<PathBuf>,
    kind: Kind,
    /// The names in `names` include the ones found on the disk.
    known: bool,
    /// Which call of the frontend this is, until its command starts.
    call: Option<usize>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Save,
    /// It only reads its first path.
    Copy,
    /// It takes its first path away: a rename, a move or a delete.
    Removal,
    Creation,
}

impl Kind {
    fn of(command: &str) -> Self {
        match command {
            "write_file" | "ai_write_config" | "chats_write" => Self::Save,
            "copy_path" | "save_file_copy" => Self::Copy,
            "rename_file" | "move_path" | "trash_path" | "chats_delete" => Self::Removal,
            "recover_crashed_save" => Self::Creation,
            _ => Self::Creation,
        }
    }
}

impl Operation {
    fn touches(&self, other: &Operation) -> bool {
        overlap(&self.names, &other.names)
    }

    /// Does this save only touch files inside the folder that `copy` reads?
    fn is_beside(&self, copy: &Operation) -> bool {
        let inside = |name: &PathBuf| {
            copy.read
                .iter()
                .any(|folder| within(name, folder) && !within(folder, name))
        };
        let written = copy.names.difference(&copy.read).cloned().collect();
        self.kind == Kind::Save
            && copy.kind == Kind::Copy
            && !overlap(&self.names, &written)
            && self.names.iter().all(|name| {
                inside(name) || !copy.read.iter().any(|f| within(f, name) || within(name, f))
            })
    }
}

/// What an operation took away, for the ones that were already in the list.
struct Removal {
    /// The operations before this one had arrived.
    before: u64,
    names: Vec<Taken>,
}

#[derive(Clone)]
struct Taken {
    name: PathBuf,
    was: Option<(u64, u64)>,
    /// Nothing had the name when the removal ended.
    gone: bool,
}

#[derive(Default)]
struct List {
    next: u64,
    operations: Vec<Operation>,
    removals: Vec<Removal>,
}

enum Look {
    Free,
    Blocked,
    /// By an operation whose files are not known, and only until then.
    Until(Instant),
}

impl List {
    fn position(&self, id: u64) -> usize {
        self.operations
            .iter()
            .position(|o| o.id == id)
            .expect("an operation stays in the list until its place is dropped")
    }

    fn look(&self, id: u64) -> Look {
        let own = &self.operations[self.position(id)];
        let mut until = None;
        for other in &self.operations {
            // A later one counts only when it already runs.
            if other.id == id || (other.id > id && other.stage == Stage::Waiting) {
                continue;
            }
            if own.touches(other) && !own.is_beside(other) {
                return Look::Blocked;
            }
            let end = other.arrived + UNKNOWN;
            if !other.known && end > Instant::now() {
                until = until.max(Some(end));
            }
        }
        until.map_or(Look::Free, Look::Until)
    }

    /// Does it wait, by name, for one that has not learned its files? Then the
    /// same drive may not answer this one either.
    fn behind_unknown(&self, id: u64) -> bool {
        let own = &self.operations[self.position(id)];
        self.operations
            .iter()
            .any(|o| o.id < id && !o.known && own.touches(o) && !own.is_beside(o))
    }

    /// Is one of its files being read for a copy?
    fn is_copied(&self, id: u64) -> bool {
        let own = &self.operations[self.position(id)];
        self.operations
            .iter()
            .any(|o| o.kind == Kind::Copy && o.stage == Stage::Running && own.touches(o))
    }

    /// The records of the removals that ended while it was in the list, over the
    /// files it works on. Of a rename, a move or a delete, only what it `takes` counts:
    /// its destination is not its own.
    fn taken(&self, id: u64, takes: Option<HashSet<PathBuf>>) -> Vec<Taken> {
        let own = &self.operations[self.position(id)];
        let names = takes.as_ref().unwrap_or(&own.names);
        self.removals
            .iter()
            .filter(|removal| id < removal.before)
            .flat_map(|removal| &removal.names)
            .filter(|taken| names.iter().any(|name| within(name, &taken.name)))
            .cloned()
            .collect()
    }

    fn leave(&mut self, id: u64) {
        self.operations.retain(|o| o.id != id);
        let oldest = self.operations.iter().map(|o| o.id).min();
        self.removals
            .retain(|r| oldest.is_some_and(|oldest| oldest < r.before));
    }
}

/// Is `path` the same as `folder`, or in it? Two names that differ only in case
/// can be one file on Windows and macOS: there, waiting for nothing is better.
fn within(path: &Path, folder: &Path) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        let fold = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
        fold(path).starts_with(fold(folder))
    } else {
        path.starts_with(folder)
    }
}

fn overlap(a: &HashSet<PathBuf>, b: &HashSet<PathBuf>) -> bool {
    a.iter()
        .any(|a| b.iter().any(|b| within(a, b) || within(b, a)))
}

/// Without `.` and `..`, by name only.
fn plain(path: &Path) -> PathBuf {
    let mut plain = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                plain.pop();
            }
            part => plain.push(part),
        }
    }
    plain
}

/// The real path, also of what does not exist (yet, or any more).
fn real(path: &Path, links: u8) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(path) {
        return real;
    }
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return path.to_path_buf();
    };
    match std::fs::read_link(path) {
        Ok(target) if links > 0 => real(&parent.join(target), links - 1),
        _ => real(parent, links).join(name),
    }
}

/// The names on the disk of what `path` names: the file, and the entry itself
/// when that is a link.
fn found(path: &Path) -> Vec<PathBuf> {
    let mut found = vec![real(path, 40)];
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        found.push(real(parent, 40).join(name));
    }
    found
}

pub(crate) struct Queue {
    list: Mutex<List>,
    changed: watch::Sender<()>,
}

impl Queue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            list: Mutex::default(),
            changed: watch::Sender::new(()),
        })
    }

    fn list(&self) -> MutexGuard<'_, List> {
        self.list.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Adds an operation at the end of the list.
    fn arrive(&self, paths: &[PathBuf], kind: Kind, call: Option<usize>) -> u64 {
        let mut list = self.list();
        let id = list.next;
        list.next += 1;
        list.operations.push(Operation {
            id,
            arrived: Instant::now(),
            stage: Stage::Waiting,
            names: paths.iter().cloned().collect(),
            read: match kind {
                Kind::Copy => paths.first().cloned().into_iter().collect(),
                _ => HashSet::new(),
            },
            kind,
            known: false,
            call,
        });
        id
    }

    fn enter(self: &Arc<Self>, paths: Vec<PathBuf>, kind: Kind) -> Place {
        let id = self.arrive(&paths, kind, None);
        Place {
            queue: self.clone(),
            id,
            paths,
            kind,
        }
    }
}

static QUEUE: LazyLock<Arc<Queue>> = LazyLock::new(Queue::new);

/// A place in the list. Dropping it, also by a panic or a cancelled command,
/// frees it.
pub(crate) struct Place {
    queue: Arc<Queue>,
    id: u64,
    paths: Vec<PathBuf>,
    kind: Kind,
}

impl Drop for Place {
    fn drop(&mut self) {
        self.queue.list().leave(self.id);
        self.queue.changed.send_replace(());
    }
}

/// What the work of an operation may ask about its turn.
pub(crate) struct Turn {
    /// An operation before it took the file away.
    pub(crate) gone: bool,
    queue: Arc<Queue>,
    id: u64,
    runtime: tokio::runtime::Handle,
}

impl Turn {
    /// Until no copy reads the files of this save. No other starts meanwhile,
    /// because a copy waits for the saves that run.
    pub(crate) fn wait_for_copies(&self) {
        let mut changed = self.queue.changed.subscribe();
        while self.queue.list().is_copied(self.id) {
            let _ = self.runtime.block_on(changed.changed());
        }
    }
}

enum Step<T, W> {
    Done(Result<T, String>),
    Wait(Place, W),
}

impl Place {
    /// At the end of the list, for a test that calls no command of the page.
    #[cfg(test)]
    pub(crate) fn last(paths: &[&Path]) -> Self {
        QUEUE.enter(paths.iter().map(|p| plain(p)).collect(), Kind::Removal)
    }

    /// Waits for the turn and runs `work` on a thread that may block. `work`
    /// must find its files again: what waited before it may have moved them.
    ///
    /// The place goes with the work: it is held until the work ends, also when
    /// nobody waits for the answer any more.
    pub(crate) async fn run<T, W>(self, work: W) -> Result<T, String>
    where
        T: Send + 'static,
        W: FnOnce(Turn) -> Result<T, String> + Send + 'static,
    {
        let (mut place, mut work) = (self, work);
        loop {
            // Before looking: a change in between must not be missed.
            let mut changed = place.queue.changed.subscribe();
            let look = {
                let list = place.queue.list();
                let known = list.operations[list.position(place.id)].known;
                match list.look(place.id) {
                    // It waits, but the later ones must know for which files.
                    Look::Blocked | Look::Until(_) if !known && !list.behind_unknown(place.id) => {
                        Look::Free
                    }
                    look => look,
                }
            };
            match look {
                Look::Free => {
                    let step = tokio::task::spawn_blocking(move || place.step(work))
                        .await
                        .map_err(|e| e.to_string())?;
                    match step {
                        Step::Done(result) => return result,
                        Step::Wait(back, again) => (place, work) = (back, again),
                    }
                }
                Look::Blocked => {
                    let _ = changed.changed().await;
                }
                Look::Until(end) => {
                    let _ = tokio::time::timeout_at(end, changed.changed()).await;
                }
            }
        }
    }

    /// Learns the files and, when it is its turn, does the work.
    fn step<T, W>(self, work: W) -> Step<T, W>
    where
        W: FnOnce(Turn) -> Result<T, String>,
    {
        let mut names = self.paths.iter().map(|path| found(path));
        let first = names.next().unwrap_or_default();
        let others: Vec<_> = names.flatten().collect();
        {
            let mut list = self.queue.list();
            let position = list.position(self.id);
            let own = &mut list.operations[position];
            if self.kind == Kind::Copy {
                own.read.extend(first.iter().cloned());
            }
            own.names.extend(first.into_iter().chain(others));
            own.known = true;
            let free = matches!(list.look(self.id), Look::Free);
            if free {
                list.operations[position].stage = Stage::Running;
            }
            drop(list);
            self.queue.changed.send_replace(());
            if !free {
                return Step::Wait(self, work);
            }
        }
        // The names of now, when nothing else touches the file: Windows names an open
        // file, so one learned during a rename can be a name that it only had then.
        let takes = (self.kind == Kind::Removal)
            .then(|| self.paths.iter().take(1).flat_map(|path| found(path)).collect());
        let taken = self.queue.list().taken(self.id, takes);
        // Without the lock: a disk that does not answer would hold the window too.
        let gone = taken.iter().any(|taken| match self.kind {
            Kind::Removal => !still_there(&taken.name, taken.was),
            _ => taken.gone,
        });
        let present = match self.kind {
            Kind::Removal => self.present(),
            _ => vec![],
        };
        let result = work(Turn {
            gone,
            queue: self.queue.clone(),
            id: self.id,
            runtime: tokio::runtime::Handle::current(),
        });
        if result.is_ok() {
            self.note_removal(present);
        }
        Step::Done(result)
    }

    /// The names on the disk of what a rename, a move or a delete takes away,
    /// and what each one was.
    fn present(&self) -> Vec<(PathBuf, Option<(u64, u64)>)> {
        let source = self.paths.first();
        let mut names: Vec<_> = source.iter().flat_map(|path| found(path)).collect();
        names.extend(source.cloned());
        names
            .into_iter()
            .filter_map(|name| match std::fs::symlink_metadata(&name) {
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                // A name whose identity cannot be read is recorded without one.
                _ => {
                    let which = safe_write::entry_identity(&name);
                    Some((name, which))
                }
            })
            .collect()
    }

    fn note_removal(&self, names: Vec<(PathBuf, Option<(u64, u64)>)>) {
        let taken: Vec<_> = names
            .into_iter()
            .filter_map(|(name, was)| {
                let now = match std::fs::symlink_metadata(&name) {
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        return Some(Taken { name, was, gone: true });
                    }
                    Err(_) => return None,
                    Ok(_) => safe_write::entry_identity(&name),
                };
                // The name is there: only a different file in its place was
                // taken. Without an identity to tell, the name is left alone.
                match (was, now) {
                    (Some(before), Some(now)) if before != now => {
                        Some(Taken { name, was, gone: false })
                    }
                    _ => None,
                }
            })
            .collect();
        if taken.is_empty() {
            return;
        }
        let mut list = self.queue.list();
        let before = list.next;
        list.removals.push(Removal {
            before,
            names: taken,
        });
    }
}

/// Does the name still have the file it had? Yes when nobody can tell: then the
/// operation goes on, and answers its own error.
fn still_there(name: &Path, was: Option<(u64, u64)>) -> bool {
    match std::fs::symlink_metadata(name) {
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(_) => match (was, safe_write::entry_identity(name)) {
            (Some(was), Some(now)) => was == now,
            _ => true,
        },
    }
}

/// Is a folder above `path` a link to what is not there any more? A target that
/// does not answer, or that the person may not read, is not gone.
pub(crate) fn leads_to_nothing(path: &Path) -> bool {
    let mut name = path.parent();
    while let Some(part) = name {
        if std::fs::symlink_metadata(part).is_ok_and(|meta| meta.file_type().is_symlink())
            && std::fs::metadata(part).is_err_and(|e| e.kind() == ErrorKind::NotFound)
        {
            return true;
        }
        name = part.parent();
    }
    false
}

/// The arguments that make the paths of each command, in pairs: a folder and
/// what is in it. The first path is the one a rename, move or delete takes away.
fn arguments(command: &str) -> Option<&'static [(&'static str, Option<&'static str>)]> {
    Some(match command {
        "write_file" => &[("path", None)],
        "create_file" | "create_dir" | "trash_path" => &[("root", Some("relative"))],
        "rename_file" => &[("root", Some("oldRelative")), ("root", Some("newRelative"))],
        "copy_path" => &[
            ("srcRoot", Some("fromRelative")),
            ("dstRoot", Some("toRelative")),
        ],
        "save_file_copy" => &[("root", Some("relativePath")), ("target", None)],
        "move_path" => &[
            ("srcRoot", Some("srcRelative")),
            ("dstRoot", Some("dstRelative")),
        ],
        // The turn covers the document too: a save of it waits for the
        // recovery, and the recovery waits for a save of it.
        "recover_crashed_save" => &[("new", None), ("old", None), ("document", None)],
        _ => return None,
    })
}

/// The paths of a call, and which call it is; `None` when it changes no file, or
/// when an argument is missing, which its command refuses.
fn call<R: Runtime>(command: &str, message: &InvokeMessage<R>) -> Option<(Vec<PathBuf>, usize)> {
    let InvokeBody::Json(payload) = message.payload() else {
        return None;
    };
    let text = |key: &str| payload.get(key)?.as_str().filter(|text| !text.is_empty());
    // The place of the text in memory: the message owns it from its arrival to
    // the end of the command, so no other call can have the same.
    let id = |text: &str| text.as_ptr() as usize;
    if command == "ai_write_config" {
        let path = crate::ai_keychain::config_path(message.webview_ref()).ok()?;
        return Some((vec![path], id(text("contents")?)));
    }
    if matches!(command, "chats_write" | "chats_delete" | "chats_set_aside") {
        let name = text("name")?;
        let path = crate::chats::place_of(message.webview_ref(), name)?;
        return Some((vec![plain(&path)], id(name)));
    }
    let arguments = arguments(command)?;
    let paths = arguments
        .iter()
        .map(|(folder, name)| {
            let folder = Path::new(text(folder)?);
            Some(match name {
                Some(name) => plain(&folder.join(OsString::from(text(name)?))),
                None => plain(folder),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some((paths, id(text(arguments[0].0)?)))
}

/// Gives each call that changes files its place in the list, in the order the
/// calls arrive, before `handler` starts its command.
pub(crate) fn in_order<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if let Some((paths, id)) = call(invoke.message.command(), &invoke.message) {
            // The command takes it back by `id` (`from_command`).
            QUEUE.arrive(&paths, Kind::of(invoke.message.command()), Some(id));
        }
        handler(invoke)
    }
}

/// The place of this call. Commands take it as their first argument, so it is
/// freed when another argument is refused.
impl<'a, R: Runtime> CommandArg<'a, R> for Place {
    fn from_command(command: CommandItem<'a, R>) -> Result<Self, InvokeError> {
        let refused = || InvokeError::from(format!("invalid arguments for `{}`", command.name));
        let (paths, id) = call(command.name, command.message).ok_or_else(refused)?;
        let kind = Kind::of(command.name);
        let mut list = QUEUE.list();
        let own = list.operations.iter_mut().find(|o| o.call == Some(id));
        if let Some(own) = own {
            own.call = None;
            return Ok(Self {
                queue: QUEUE.clone(),
                id: own.id,
                paths,
                kind,
            });
        }
        drop(list);
        Ok(QUEUE.enter(paths, kind))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_links::{link_dir, link_file};
    use serde_json::{json, Value};
    use std::{fs, sync::mpsc};
    use tauri::{
        ipc::{CallbackFn, InvokeResponse},
        test::{mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
        webview::InvokeRequest,
        Manager, WebviewWindow, WebviewWindowBuilder,
    };
    use tempfile::tempdir;

    /// Longer than anything here takes, so it only ends a test that hangs.
    const DEADLINE: Duration = Duration::from_secs(60);

    /// The commands behind the same entry as in the app.
    struct Page {
        _app: tauri::App<MockRuntime>,
        webview: WebviewWindow<MockRuntime>,
    }

    struct Answer(mpsc::Receiver<Result<(), Value>>);
    impl Answer {
        fn get(&self) -> Result<(), String> {
            self.0
                .recv_timeout(DEADLINE)
                .expect("the call is answered")
                .map_err(|e| e.as_str().unwrap_or_default().to_owned())
        }
        fn arrived(&self) -> bool {
            self.0.try_recv().is_ok()
        }
    }

    impl Page {
        fn new() -> Self {
            let app = mock_builder()
                .manage(Arc::new(crate::mcp_server::Registry::default()))
                .invoke_handler(in_order(tauri::generate_handler![
                    crate::write_file,
                    crate::crash_recovery::recover_crashed_save,
                    crate::rename_file,
                    crate::trash_path,
                    crate::create_file,
                    crate::create_dir,
                    crate::copy_path,
                    crate::move_path,
                    crate::save_file_copy,
                    crate::ai_keychain::ai_write_config
                ]))
                .build(mock_context(noop_assets()))
                .unwrap();
            let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            Self { _app: app, webview }
        }

        /// Calls a command without waiting for it, as the page does.
        fn call(&self, command: &str, arguments: Value) -> Answer {
            let (sender, answer) = mpsc::channel();
            let origin = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            self.webview.as_ref().clone().on_message(
                InvokeRequest {
                    cmd: command.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: origin.parse().unwrap(),
                    body: InvokeBody::Json(arguments),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
                Box::new(move |_, _, response, _, _| {
                    let _ = sender.send(match response {
                        InvokeResponse::Ok(_) => Ok(()),
                        InvokeResponse::Err(InvokeError(error)) => Err(error),
                    });
                }),
            );
            Answer(answer)
        }

        fn save(&self, path: &Path, content: &str) -> Answer {
            self.call("write_file", json!({ "path": path, "content": content }))
        }

        fn rename(&self, root: &Path, old: &str, new: &str) -> Answer {
            self.call(
                "rename_file",
                json!({ "root": root, "oldRelative": old, "newRelative": new }),
            )
        }

        fn copy(&self, root: &Path, from: &str, to: &str) -> Answer {
            self.call(
                "copy_path",
                json!({ "srcRoot": root, "fromRelative": from, "dstRoot": root, "toRelative": to }),
            )
        }

        fn move_to(&self, from: &Path, old: &str, to: &Path, new: &str) -> Answer {
            self.call(
                "move_path",
                json!({ "srcRoot": from, "srcRelative": old, "dstRoot": to, "dstRelative": new }),
            )
        }
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    /// An operation that works on a path until this is dropped: what is called
    /// meanwhile has all arrived before anything on that path runs.
    struct Held(#[allow(dead_code)] mpsc::Sender<()>);
    fn hold(path: &Path) -> Held {
        let (end, ends) = mpsc::channel::<()>();
        let (started, starts) = mpsc::channel();
        drop(spawn(Place::last(&[path]), move |_| {
            started.send(()).unwrap();
            let _ = ends.recv();
            Ok(())
        }));
        starts.recv_timeout(DEADLINE).unwrap();
        Held(end)
    }

    /// Runs work in a place without the page, for what the commands cannot do
    /// in a test (the trash of the person, a panic).
    fn spawn(
        place: Place,
        work: impl FnOnce(Turn) -> Result<(), String> + Send + 'static,
    ) -> tauri::async_runtime::JoinHandle<Result<(), String>> {
        tauri::async_runtime::spawn(place.run(work))
    }

    /// The answer of a spawned operation; a hang ends with a failure.
    fn finish(
        operation: tauri::async_runtime::JoinHandle<Result<(), String>>,
    ) -> Result<Result<(), String>, tauri::Error> {
        tauri::async_runtime::block_on(async { tokio::time::timeout(DEADLINE, operation).await })
            .expect("the operation ends")
    }

    /// Until `condition` holds in the list; a hang ends with a failure.
    fn until(queue: &Queue, what: &str, condition: impl Fn(&List) -> bool) {
        let end = Instant::now() + DEADLINE;
        while !condition(&queue.list()) {
            assert!(Instant::now() < end, "{what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Until every operation on `folder` knows its files. Before that, one that
    /// stays unknown for `UNKNOWN`, on a slow machine, may be passed.
    fn all_known(folder: &Path) {
        until(&QUEUE, "the operations learn their files", |list| {
            let mut own = list
                .operations
                .iter()
                .filter(|o| o.names.iter().any(|name| within(name, folder)));
            own.all(|o| o.known)
        });
    }

    /// A pipe, open for both ends: nobody waits for the other one any more.
    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    fn open_pipe(pipe: &Path) -> fs::File {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(pipe)
            .unwrap()
    }

    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    fn make_pipe(pipe: &Path) {
        let made = std::process::Command::new("mkfifo").arg(pipe).status();
        assert!(made.unwrap().success());
    }

    #[test]
    fn saves_land_in_the_order_they_were_called() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        for round in 0..100 {
            // The older texts are longer, so they take longer to reach the disk.
            let texts: Vec<_> = (0..8)
                .map(|i| format!("{round}-{i}-{}", "x".repeat((7 - i) * 40_000)))
                .collect();
            let answers: Vec<_> = texts.iter().map(|text| page.save(&doc, text)).collect();
            for answer in answers {
                answer.get().unwrap();
            }
            let seen = read(&doc);
            assert!(seen == texts[7], "round {round}: {}", &seen[..6]);
        }
    }

    #[test]
    fn a_rename_takes_the_newest_text_and_the_old_name_stays_away() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(&doc);
        let saves = [page.save(&doc, "newer"), page.save(&doc, "newest")];
        let renamed = page.rename(dir.path(), "doc.md", "moved.md");
        let late = page.save(&doc, "late");
        drop(held);
        for answer in saves {
            answer.get().unwrap();
        }
        renamed.get().unwrap();
        assert_eq!(
            late.get().unwrap_err(),
            "The file was renamed, moved or deleted before it was saved"
        );
        assert!(!doc.exists());
        assert_eq!(read(&dir.path().join("moved.md")), "newest");
    }

    #[test]
    fn a_renamed_folder_takes_the_newest_text_and_does_not_come_back() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir_all(folder.join("deep")).unwrap();
        let doc = folder.join("deep").join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(&doc);
        let saved = page.save(&doc, "newest");
        let renamed = page.rename(dir.path(), "folder", "moved");
        let late = page.save(&doc, "late");
        std::thread::sleep(Duration::from_millis(50));
        assert!(!renamed.arrived(), "it waits for a save inside the folder");
        drop(held);
        saved.get().unwrap();
        renamed.get().unwrap();
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(!folder.exists());
        assert_eq!(read(&dir.path().join("moved/deep/doc.md")), "newest");
    }

    /// The copy and the delete of a move between disks are one operation.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_move_between_disks_takes_the_newest_text() {
        use std::os::unix::fs::MetadataExt;
        let page = Page::new();
        let (from, to) = (
            tempdir().unwrap(),
            tempfile::tempdir_in("/dev/shm").unwrap(),
        );
        let device = |path: &Path| fs::metadata(path).unwrap().dev();
        assert_ne!(device(from.path()), device(to.path()), "needs two disks");
        let doc = from.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(&doc);
        let saved = page.save(&doc, "newest");
        let moved = page.move_to(from.path(), "doc.md", to.path(), "doc.md");
        let after = page.save(&to.path().join("doc.md"), "after the move");
        let late = page.save(&doc, "late");
        drop(held);
        saved.get().unwrap();
        moved.get().unwrap();
        after.get().unwrap();
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(!doc.exists());
        assert_eq!(read(&to.path().join("doc.md")), "after the move");
    }

    #[test]
    fn a_deleted_document_does_not_come_back() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(&doc);
        let saved = page.save(&doc, "newest");
        let target = doc.clone();
        let deleted = spawn(Place::last(&[&doc]), move |_| {
            fs::remove_file(target).map_err(|e| e.to_string())
        });
        let late = page.save(&doc, "late");
        drop(held);
        saved.get().unwrap();
        finish(deleted).unwrap().unwrap();
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(!doc.exists());
        // A call made after the delete is a new document.
        page.save(&doc, "again").get().unwrap();
        assert_eq!(read(&doc), "again");
    }

    /// The person asked two operations over one file. The first took it away;
    /// meanwhile, another program made a new file with that name. The second,
    /// which waited for the first, must not act on a file the person never saw.
    #[test]
    fn a_second_removal_refuses_the_file_that_came_to_the_name_after_the_first_took_it_away() {
        for second in ["rename", "move", "delete"] {
            let page = Page::new();
            let dir = tempdir().unwrap();
            let doc = dir.path().join("doc.md");
            fs::write(&doc, "old").unwrap();
            let (running, runs) = mpsc::channel::<()>();
            let (taken, takes) = mpsc::channel::<()>();
            let (ended, ends) = mpsc::channel::<()>();
            // The first operation, held inside its work on both sides of the
            // take. It renames the file away, as the real commands and the
            // Trash do: some disks give the next file the same identity.
            let (source, gone_to) = (doc.clone(), dir.path().join("first.md"));
            let first = spawn(Place::last(&[&doc]), move |_| {
                running.send(()).unwrap();
                let _ = ends.recv();
                fs::rename(&source, &gone_to).map_err(|e| e.to_string())?;
                taken.send(()).unwrap();
                let _ = ends.recv();
                Ok(())
            });
            runs.recv_timeout(DEADLINE).unwrap();
            let answer = match second {
                "rename" => page.rename(dir.path(), "doc.md", "moved.md"),
                "move" => {
                    let to = dir.path().join("to");
                    fs::create_dir(&to).unwrap();
                    page.move_to(dir.path(), "doc.md", &to, "doc.md")
                }
                _ => page.call("trash_path", json!({ "root": dir.path(), "relative": "doc.md" })),
            };
            ended.send(()).unwrap();
            takes.recv_timeout(DEADLINE).unwrap();
            fs::write(&doc, "made by another program").unwrap();
            ended.send(()).unwrap();
            finish(first).unwrap().unwrap();
            assert_eq!(answer.get().unwrap_err(), GONE, "{second}");
            assert_eq!(read(&doc), "made by another program", "{second}");
            assert!(!dir.path().join("moved.md").exists(), "{second}");
        }
    }

    /// Two renames in a row, the second asked by the new name the first gives:
    /// when its turn comes, the file is there under the name the person saw.
    #[test]
    fn two_renames_in_a_row_follow_the_new_name_of_one_file() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(&doc);
        let first = page.rename(dir.path(), "doc.md", "one.md");
        let second = page.rename(dir.path(), "one.md", "two.md");
        drop(held);
        first.get().unwrap();
        second.get().unwrap();
        assert_eq!(read(&dir.path().join("two.md")), "old");
    }

    /// The rename waited behind a save of the same file, and the editor of
    /// another program put a new file in the place of the old one, by a
    /// rename, as editors do: the file that is there when its turn comes is
    /// the one the person sees, and the rename acts on it.
    #[test]
    fn a_rename_acts_on_the_file_that_an_editor_saved_in_the_place_of_the_old_one() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let held = hold(dir.path());
        let saved = page.save(&doc, "the editor's text");
        let renamed = page.rename(dir.path(), "doc.md", "moved.md");
        let fresh = dir.path().join("fresh.md");
        fs::write(&fresh, "made elsewhere").unwrap();
        fs::rename(&fresh, &doc).unwrap();
        drop(held);
        saved.get().unwrap();
        renamed.get().unwrap();
        assert_eq!(read(&dir.path().join("moved.md")), "the editor's text");
    }

    /// Where a rename goes is not a name it takes away. `a` is being taken
    /// away, and `b` is renamed to `a` while that runs: the second acts.
    #[test]
    fn a_rename_to_a_name_another_removal_is_taking_away_is_done() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let (a, b) = (dir.path().join("a.md"), dir.path().join("b.md"));
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let (running, runs) = mpsc::channel::<()>();
        let (ended, ends) = mpsc::channel::<()>();
        let (source, away) = (a.clone(), dir.path().join("away.md"));
        let deleting = spawn(Place::last(&[&a]), move |_| {
            running.send(()).unwrap();
            let _ = ends.recv();
            fs::rename(&source, &away).map_err(|e| e.to_string())
        });
        runs.recv_timeout(DEADLINE).unwrap();
        let renamed = page.rename(dir.path(), "b.md", "a.md");
        ended.send(()).unwrap();
        renamed.get().unwrap();
        finish(deleting).unwrap().unwrap();
        assert_eq!(read(&a), "b");
        assert_eq!(read(&dir.path().join("away.md")), "a");
    }

    /// One file through three renames: "a to b", "b to a", "a to c". The
    /// record of the first took `a`; the second brought the same file back to
    /// it, so the third acts, whatever the record says about the name.
    #[test]
    fn three_renames_in_a_row_carry_one_file_through_the_names_it_took_back() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let a = dir.path().join("a.md");
        fs::write(&a, "one").unwrap();
        let held = hold(&a);
        let first = page.rename(dir.path(), "a.md", "b.md");
        let second = page.rename(dir.path(), "b.md", "a.md");
        let third = page.rename(dir.path(), "a.md", "c.md");
        drop(held);
        first.get().unwrap();
        second.get().unwrap();
        third.get().unwrap();
        assert_eq!(read(&dir.path().join("c.md")), "one");
        assert!(!a.exists());
    }

    /// The same, when the third learned the name `b` for `a`: Windows answers so
    /// while the file is being renamed.
    #[test]
    fn a_name_that_the_file_had_for_a_moment_does_not_refuse_a_rename() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let a = dir.path().join("a.md");
        fs::write(&a, "one").unwrap();
        let held = hold(&a);
        let first = page.rename(dir.path(), "a.md", "b.md");
        let second = page.rename(dir.path(), "b.md", "a.md");
        let third = page.rename(dir.path(), "a.md", "c.md");
        all_known(dir.path());
        QUEUE
            .list()
            .operations
            .iter_mut()
            .filter(|o| o.names.iter().any(|name| within(name, dir.path())))
            .max_by_key(|o| o.id)
            .unwrap()
            .names
            .insert(real(dir.path(), 40).join("b.md"));
        drop(held);
        first.get().unwrap();
        second.get().unwrap();
        third.get().unwrap();
        assert_eq!(read(&dir.path().join("c.md")), "one");
    }

    /// A rename is about the file that its path leads to at its turn, and not about
    /// one that the path led to while it waited.
    #[test]
    fn a_rename_goes_by_the_file_of_its_turn() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let path = |name: &str| dir.path().join(name);
        for name in ["one", "two"] {
            fs::create_dir(path(name)).unwrap();
            fs::write(path(name).join("doc.md"), name).unwrap();
        }
        let link = path("link");
        link_dir(path("one"), &link);
        let (running, runs) = mpsc::channel();
        let (moved, was_moved) = mpsc::channel();
        let (go, goes) = mpsc::channel::<()>();
        let (one, away) = (path("one"), path("away"));
        let earlier = spawn(Place::last(&[&path("one")]), move |_| {
            running.send(()).unwrap();
            goes.recv().unwrap();
            fs::rename(&one, &away).map_err(|e| e.to_string())?;
            moved.send(()).unwrap();
            goes.recv().unwrap();
            Ok(())
        });
        runs.recv_timeout(DEADLINE).unwrap();
        let later = page.rename(&link, "doc.md", "moved.md");
        all_known(dir.path());
        go.send(()).unwrap();
        was_moved.recv_timeout(DEADLINE).unwrap();
        // On Windows a link to a folder is removed as a folder.
        fs::remove_file(&link).or_else(|_| fs::remove_dir(&link)).unwrap();
        link_dir(path("two"), &link);
        go.send(()).unwrap();
        finish(earlier).unwrap().unwrap();
        later.get().unwrap();
        assert_eq!(read(&path("two").join("moved.md")), "two");
    }

    #[test]
    fn a_save_after_a_rename_that_failed_is_done() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        fs::write(dir.path().join("taken.md"), "other").unwrap();
        let held = hold(&doc);
        let renamed = page.rename(dir.path(), "doc.md", "taken.md");
        let saved = page.save(&doc, "new");
        drop(held);
        assert_eq!(renamed.get().unwrap_err(), "destination already exists");
        saved.get().unwrap();
        assert_eq!(read(&doc), "new");
        assert_eq!(read(&dir.path().join("taken.md")), "other");
    }

    #[test]
    fn a_link_and_its_target_are_one_file() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        let doc = real.join("doc.md");
        fs::write(&doc, "old").unwrap();
        link_dir(&real, dir.path().join("linked"));
        link_file(&doc, dir.path().join("link.md"));
        for link in ["linked/doc.md", "link.md"] {
            let link = dir.path().join(link);
            let held = hold(&doc);
            let through = page.save(&link, "through the link");
            all_known(dir.path());
            std::thread::sleep(Duration::from_millis(50));
            assert!(!through.arrived(), "it waits for the real file");
            let direct = page.save(&doc, "direct");
            drop(held);
            through.get().unwrap();
            direct.get().unwrap();
            assert_eq!(read(&doc), "direct");
        }
        // The rename takes the document away under its other name too.
        let held = hold(&doc);
        let renamed = page.rename(&real, "doc.md", "moved.md");
        all_known(dir.path());
        let late = page.save(&dir.path().join("linked/doc.md"), "late");
        drop(held);
        renamed.get().unwrap();
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(!doc.exists());
    }

    #[test]
    fn a_renamed_link_does_not_come_back_under_another_name_of_its_folder() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("doc.md"), "old").unwrap();
        link_file("doc.md", real.join("link.md"));
        let alias = dir.path().join("alias");
        link_dir(&real, &alias);
        let held = hold(&alias);
        let renamed = page.rename(&alias, "link.md", "other.md");
        all_known(dir.path());
        let late = page.save(&real.join("link.md"), "late");
        drop(held);
        renamed.get().unwrap();
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(fs::symlink_metadata(real.join("link.md")).is_err());
        assert_eq!(read(&real.join("doc.md")), "old");
    }

    /// `/link` leads to `sub` and the person has `/w` and `/link` open. Taking
    /// `sub` away in the tree of `/w` takes away the place the drawings opened
    /// through `/link` save to: a save by the link is refused before and after
    /// the removal ends, and nothing makes the folder again.
    #[test]
    fn a_save_through_a_link_is_refused_around_the_removal_of_the_folder_it_leads_to() {
        for take in ["delete", "rename", "move"] {
            let page = Page::new();
            let dir = tempdir().unwrap();
            let w = dir.path().join("w");
            let sub = w.join("sub");
            fs::create_dir_all(&sub).unwrap();
            fs::write(sub.join("doc.md"), "old").unwrap();
            link_dir(&sub, dir.path().join("link"));
            let through = dir.path().join("link/doc.md");
            let (running, runs) = mpsc::channel::<()>();
            let (taken, takes) = mpsc::channel::<()>();
            let (ended, ends) = mpsc::channel::<()>();
            let (sub_work, w_work, away) = (sub.clone(), w.clone(), dir.path().join("away"));
            fs::create_dir(&away).unwrap();
            // What the tree of `w` does to `sub`, held inside its work.
            let removing = spawn(Place::last(&[&sub]), move |_| {
                running.send(()).unwrap();
                let _ = ends.recv();
                match take {
                    "rename" => fs::rename(&sub_work, w_work.join("moved")),
                    "move" => fs::rename(&sub_work, away.join("sub")),
                    _ => fs::remove_dir_all(&sub_work),
                }
                .map_err(|e| e.to_string())?;
                taken.send(()).unwrap();
                let _ = ends.recv();
                Ok(())
            });
            runs.recv_timeout(DEADLINE).unwrap();
            // Asked while the folder is there: the save is in the list before
            // anything lets the removal answer it.
            let before = page.save(&through, "before");
            until(&QUEUE, "the save arrives in the list", |list| {
                list.operations.iter().any(|o| {
                    o.stage == Stage::Waiting && o.names.iter().any(|n| *n == through)
                })
            });
            assert!(!before.arrived(), "it waits for the folder being taken away");
            ended.send(()).unwrap();
            takes.recv_timeout(DEADLINE).unwrap();
            let during = page.save(&through, "during");
            until(&QUEUE, "the second save arrives in the list", |list| {
                list.operations
                    .iter()
                    .filter(|o| {
                        o.stage == Stage::Waiting && o.names.iter().any(|n| *n == through)
                    })
                    .count()
                    >= 2
            });
            assert!(!during.arrived(), "the link leads nowhere: it still waits");
            ended.send(()).unwrap();
            finish(removing).unwrap().unwrap();
            // And asked as the answer of the removal arrives, by the old name.
            let after = page.save(&through, "after");
            for answer in [before, during, after] {
                assert_eq!(answer.get().unwrap_err(), GONE, "{take}");
            }
            assert!(!sub.exists(), "{take} made the folder again");
        }
    }

    /// `/link` leads to a folder the person deleted, and nothing of this run
    /// knows it: a save to a name under the link, at any depth, is gone, and
    /// the folder taken away does not come back. A link whose target is there
    /// but answers as no folder is not gone: the save keeps its own error.
    #[test]
    fn a_save_under_a_link_to_a_folder_that_is_gone_is_refused() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let w = dir.path().join("w");
        fs::create_dir_all(w.join("sub/inner")).unwrap();
        link_dir(w.join("sub"), dir.path().join("link"));
        fs::remove_dir_all(&w).unwrap();
        let late = page.save(&dir.path().join("link/inner/doc.md"), "late");
        assert_eq!(late.get().unwrap_err(), GONE);
        assert!(!w.exists(), "the save made the deleted folder again");
        fs::write(dir.path().join("plain.md"), "x").unwrap();
        link_file(dir.path().join("plain.md"), dir.path().join("filelink"));
        let under = page.save(&dir.path().join("filelink/doc.md"), "text");
        let error = under.get().unwrap_err();
        assert_ne!(error, GONE, "{error}");
        assert!(fs::symlink_metadata(dir.path().join("filelink")).is_ok());
    }

    /// A folder that is not there yet is not one that was taken away.
    #[test]
    fn a_save_makes_the_folders_that_are_not_there_yet() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("real")).unwrap();
        link_dir(dir.path().join("real"), dir.path().join("link"));
        for folder in ["new/deep", "link/new/deep"] {
            let doc = dir.path().join(folder).join("doc.md");
            page.save(&doc, "text").get().unwrap();
            assert_eq!(read(&doc), "text", "{folder}");
        }
    }

    /// The save was asked first but has not learned yet what it touches: the
    /// delete does not wait for files it does not see in it, runs, and a new
    /// folder takes the name. The stroke must not land in that folder.
    #[test]
    fn a_save_passed_by_a_removal_it_had_not_learned_is_refused() {
        let queue = Queue::new();
        let dir = tempdir().unwrap();
        let w = dir.path().join("w");
        let sub = w.join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("doc.md"), "old").unwrap();
        link_dir(&sub, dir.path().join("link"));
        let through = dir.path().join("link/doc.md");
        let save = queue.enter(vec![through.clone()], Kind::Save);
        let removed = queue.enter(vec![sub.clone()], Kind::Removal);
        let sub_work = sub.clone();
        let deleting =
            spawn(removed, move |_| fs::remove_dir_all(&sub_work).map_err(|e| e.to_string()));
        finish(deleting).unwrap().unwrap();
        // A new folder with the name the person deleted stands in its place:
        // the link leads there again, but it is not the folder of the person.
        fs::create_dir(w.join("sub")).unwrap();
        // The same turn as `write_file`: what is gone refuses the text.
        let stroke = spawn(save, move |turn| match turn.gone {
            true => Err(GONE.into()),
            false => fs::write(&through, "stroke").map_err(|e| e.to_string()),
        });
        assert_eq!(finish(stroke).unwrap().unwrap_err(), GONE);
        assert!(!w.join("sub").join("doc.md").exists(), "the stroke landed under the old name");
    }

    /// What it waited for changed the files its path leads to.
    #[test]
    fn an_operation_looks_for_its_files_again_after_the_wait() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let folder = |name: &str| dir.path().join(name);
        for name in ["one", "two"] {
            fs::create_dir(folder(name)).unwrap();
            fs::write(folder(name).join("doc.md"), name).unwrap();
        }
        link_dir(folder("one"), folder("link"));
        let first = hold(&folder("link"));
        let second = hold(&folder("two").join("doc.md"));
        let saved = page.save(&folder("link").join("doc.md"), "new");
        all_known(dir.path());
        fs::rename(folder("link"), folder("away")).unwrap();
        link_dir(folder("two"), folder("link"));
        drop(first);
        std::thread::sleep(Duration::from_millis(50));
        assert!(!saved.arrived(), "it waits for the file it leads to now");
        drop(second);
        saved.get().unwrap();
        assert_eq!(read(&folder("one").join("doc.md")), "one");
        assert_eq!(read(&folder("two").join("doc.md")), "new");
    }

    /// Renaming a link leaves its target where it is.
    #[test]
    fn a_save_to_the_target_of_a_renamed_link_is_done() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        link_file(&doc, dir.path().join("link.md"));
        let held = hold(&doc);
        let renamed = page.rename(dir.path(), "link.md", "other.md");
        let saved = page.save(&doc, "new");
        drop(held);
        renamed.get().unwrap();
        saved.get().unwrap();
        assert_eq!(read(&doc), "new");
    }

    /// Each command waits for an operation on each of its paths.
    #[test]
    fn every_command_waits_for_its_files() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        let two = |from: &str, to: &str| json!({ "srcRoot": root, from: "missing/a", "dstRoot": root, to: "missing/b" });
        // The sources do not exist: nothing reaches the trash of the person.
        let calls = [
            (
                "write_file",
                json!({ "path": root.join("missing/a"), "content": "x" }),
                &["a"][..],
            ),
            (
                "create_file",
                json!({ "root": root, "relative": "missing/a" }),
                &["a"],
            ),
            (
                "create_dir",
                json!({ "root": root, "relative": "missing/a" }),
                &["a"],
            ),
            (
                "trash_path",
                json!({ "root": root, "relative": "missing/a" }),
                &["a"],
            ),
            (
                "rename_file",
                json!({ "root": root, "oldRelative": "missing/a", "newRelative": "missing/b" }),
                &["a", "b"],
            ),
            ("copy_path", two("fromRelative", "toRelative"), &["a", "b"]),
            ("move_path", two("srcRelative", "dstRelative"), &["a", "b"]),
        ];
        for (command, arguments, paths) in calls {
            for path in paths {
                let held = hold(&root.join("missing").join(path));
                let answer = page.call(command, arguments.clone());
                std::thread::sleep(Duration::from_millis(30));
                assert!(!answer.arrived(), "{command} did not wait for {path}");
                drop(held);
                let _ = answer.get();
                let _ = fs::remove_dir_all(root.join("missing"));
            }
        }
    }

    fn plant_pair(dir: &Path, document: &str) -> (PathBuf, PathBuf) {
        let new = dir.join(format!(".markdraw-save-0123456789abcdef-{document}.tmp"));
        let old = dir.join(format!(".markdraw-save-0123456789abcdef-{document}.bak"));
        fs::write(&new, "the new content").unwrap();
        fs::write(&old, "the old content").unwrap();
        (new, old)
    }

    fn recover(page: &Page, new: &Path, old: &Path, document: &Path) -> Answer {
        page.call(
            "recover_crashed_save",
            json!({
                "new": new,
                "old": old,
                "document": document,
            }),
        )
    }

    #[test]
    fn a_recovery_waits_for_a_save_of_the_document_that_runs() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md");
        // The listing notes the pair, as the app does when the folder opens.
        crate::read_dir_recursive(
            dir.path(),
            dir.path(),
            &crate::ReadDirOptions {
                include_hidden_entries: false,
                respect_gitignore: false,
                opened: &[],
            },
        )
        .unwrap();
        let document = dir.path().join("notes.md");
        let held = hold(&document);
        let answer = recover(&page, &new, &old, &document);
        std::thread::sleep(Duration::from_millis(30));
        assert!(!answer.arrived(), "the recovery did not wait for the document");
        drop(held);
        answer.get().unwrap();
        assert_eq!(read(&document), "the new content");
        assert_eq!(
            read(&dir.path().join("notes (before the save).md")),
            "the old content"
        );
        assert!(!new.exists() && !old.exists());
    }

    #[test]
    fn a_recovery_of_a_pair_no_listing_noted_is_refused() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md");
        let document = dir.path().join("notes.md");
        let answer = recover(&page, &new, &old, &document);
        assert!(answer.get().is_err());
        assert_eq!(read(&new), "the new content");
        assert_eq!(read(&old), "the old content");
        assert!(!document.exists());
    }

    /// The save of a pipe that nobody reads never ends, like the one on a drive
    /// that does not answer.
    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    #[test]
    fn a_save_that_hangs_stops_only_its_own_file() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let pipe = dir.path().join("pipe");
        make_pipe(&pipe);
        let doc = dir.path().join("doc.md");
        let hung: Vec<_> = (0..20).map(|_| page.save(&pipe, "text")).collect();
        for i in 0..20 {
            page.save(&doc, &i.to_string()).get().unwrap();
        }
        assert_eq!(read(&doc), "19");
        assert!(!hung[0].arrived());
        // Lets them end, so nothing of this test stays behind. One handle for
        // all: a text written while nobody has the pipe open is lost.
        let mut pipe = open_pipe(&pipe);
        for answer in hung {
            answer.get().unwrap();
        }
        let mut texts = [0; 80];
        std::io::Read::read_exact(&mut pipe, &mut texts).unwrap();
        assert_eq!(texts, "text".repeat(20).as_bytes());
    }

    /// The copy of a folder stops at a pipe in it, as at a very large file.
    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    #[test]
    fn a_copy_of_a_folder_stops_only_the_saves_that_could_break_it() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("doc.md"), "old").unwrap();
        fs::write(folder.join("linked.md"), "old").unwrap();
        fs::hard_link(folder.join("linked.md"), root.join("other.md")).unwrap();
        let copied = copy_that_stops(&page, root, "folder");

        page.save(&folder.join("doc.md"), "new").get().unwrap();
        page.save(&folder.join("fresh.md"), "new").get().unwrap();
        assert_eq!(read(&folder.join("doc.md")), "new");
        assert!(!copied.arrived());

        // Written in place, for it has two names: the copy could read half of it.
        let in_place = page.save(&folder.join("linked.md"), "new");
        let into_the_copy = page.save(&root.join("copy/doc.md"), "new");
        let renamed = page.rename(root, "folder", "moved");
        std::thread::sleep(Duration::from_millis(100));
        assert!(!in_place.arrived(), "a write in place waits for the copy");
        assert_eq!(read(&folder.join("linked.md")), "old");
        assert!(!into_the_copy.arrived(), "the target of the copy is busy");
        assert!(!renamed.arrived(), "a rename waits for the copy");

        // A pipe cannot be copied, so the copy ends there.
        let pipe = open_pipe(&folder.join("a-pipe"));
        copied.get().unwrap_err();
        drop(pipe);
        in_place.get().unwrap();
        assert_eq!(read(&root.join("other.md")), "new");
        into_the_copy.get().unwrap();
        renamed.get().unwrap();
    }

    /// Copies `folder` of `root` to `copy`, and returns when the copy runs. It
    /// stops at a pipe in the folder, until `open_pipe`, and fails there.
    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    fn copy_that_stops(page: &Page, root: &Path, folder: &str) -> Answer {
        make_pipe(&root.join(folder).join("a-pipe"));
        let copied = page.copy(root, folder, "copy");
        until(&QUEUE, "the copy starts", |list| {
            list.operations
                .iter()
                .any(|o| o.names.contains(&root.join("copy")) && o.stage == Stage::Running)
        });
        copied
    }

    /// Only a save runs beside a copy: anything else would change which files
    /// the folder has while the copy reads it.
    // Unix only: a Windows folder cannot hold a pipe.
    #[cfg(unix)]
    #[test]
    fn a_rename_a_delete_and_a_creation_wait_for_the_copy_of_their_folder() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        for name in ["renamed.md", "moved.md", "deleted.md"] {
            fs::write(folder.join(name), name).unwrap();
        }
        let files = || {
            let mut names: Vec<_> = fs::read_dir(&folder)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        };
        let copied = copy_that_stops(&page, root, "folder");
        let before = files();

        // Each one is about a file of its own, so only the copy can hold it.
        let waits = |name: &str| {
            let path = folder.join(name);
            // One that ran and ended is not in the list any more.
            let own = |list: &List| list.operations.iter().position(|o| o.names.contains(&path));
            until(&QUEUE, "the operation learns its files", |list| {
                own(list).is_none_or(|own| list.operations[own].known)
            });
            let list = QUEUE.list();
            let held = own(&list).is_some_and(|own| {
                let own = &list.operations[own];
                own.stage == Stage::Waiting && matches!(list.look(own.id), Look::Blocked)
            });
            assert!(held, "{name} did not wait for the copy");
        };
        let at = |name: &str| json!({ "root": root, "relative": format!("folder/{name}") });
        let renamed = page.rename(&folder, "renamed.md", "new-name.md");
        waits("renamed.md");
        let moved = page.move_to(&folder, "moved.md", root, "moved.md");
        waits("moved.md");
        let target = folder.join("deleted.md");
        let deleted = spawn(Place::last(&[&target.clone()]), move |_| {
            fs::remove_file(target).map_err(|e| e.to_string())
        });
        waits("deleted.md");
        // It does not exist: nothing reaches the trash of the person.
        let trashed = page.call("trash_path", at("missing.md"));
        waits("missing.md");
        let file = page.call("create_file", at("created.md"));
        waits("created.md");
        let created = page.call("create_dir", at("created"));
        waits("created");
        assert_eq!(files(), before);
        assert!(!copied.arrived());

        let pipe = open_pipe(&folder.join("a-pipe"));
        copied.get().unwrap_err();
        drop(pipe);
        renamed.get().unwrap();
        moved.get().unwrap();
        finish(deleted).unwrap().unwrap();
        trashed.get().unwrap_err();
        file.get().unwrap();
        created.get().unwrap();
        assert_eq!(files(), ["a-pipe", "created", "created.md", "new-name.md"]);
        assert_eq!(read(&root.join("moved.md")), "moved.md");
    }

    /// The copy waits for the saves that run, so a save that waited for it too
    /// would never end, and neither would the copy.
    #[test]
    fn a_write_in_place_does_not_wait_for_a_copy_that_has_not_started() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("busy.md"), "busy").unwrap();
        // Two names: it is written in place.
        fs::write(folder.join("linked.md"), "old").unwrap();
        fs::hard_link(folder.join("linked.md"), root.join("other.md")).unwrap();
        let held = hold(&folder.join("busy.md"));
        let copied = page.copy(root, "folder", "copy");
        // `get` has a limit, so the two waiting for each other is a failure.
        page.save(&folder.join("linked.md"), "new").get().unwrap();
        assert_eq!(read(&root.join("other.md")), "new");
        assert!(!copied.arrived());
        assert!(!root.join("copy").exists(), "the copy had not started");
        drop(held);
        copied.get().unwrap();
        assert_eq!(read(&root.join("copy/linked.md")), "new");
        assert_eq!(read(&root.join("copy/busy.md")), "busy");
    }

    /// The folder of the settings comes from the environment, which belongs to
    /// the whole process: the test runs again in a child, alone, with a folder
    /// of its own. The settings of the person are never touched.
    // Unix only: a Windows folder cannot hold a pipe, and Windows does not take
    // the folder of the settings from these variables.
    #[cfg(unix)]
    #[test]
    fn the_ai_settings_written_in_place_wait_for_a_copy_of_their_folder() {
        const NAME: &str =
            "file_queue::tests::the_ai_settings_written_in_place_wait_for_a_copy_of_their_folder";
        const HOME: &str = "MARKDRAW_TEST_SETTINGS_HOME";
        let Some(home) = std::env::var_os(HOME) else {
            let dir = tempdir().unwrap();
            let home = fs::canonicalize(dir.path()).unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([NAME, "--exact", "--nocapture"])
                .env(HOME, &home)
                .env("HOME", &home)
                .env("XDG_CONFIG_HOME", home.join("config"))
                .output()
                .unwrap();
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(text.contains("running 1 test"), "{text}");
            assert!(output.status.success(), "{text}");
            return;
        };

        // Set by hand to a folder in use: nothing there may be touched.
        assert!(
            fs::read_dir(&home).unwrap().next().is_none(),
            "not a new folder"
        );
        let page = Page::new();
        let home = PathBuf::from(home);
        let settings = crate::ai_keychain::config_path(&page.webview).unwrap();
        assert!(settings.starts_with(&home), "{}", settings.display());
        let folder = settings.parent().unwrap();
        let root = folder.parent().unwrap();
        fs::create_dir_all(folder).unwrap();
        fs::write(&settings, "oldest").unwrap();
        let name = folder.file_name().unwrap().to_str().unwrap();
        let copied = copy_that_stops(&page, root, name);

        // Replaced in one step: it does not wait for the copy.
        let replaced = page.call("ai_write_config", json!({ "contents": "old" }));
        replaced.get().unwrap();
        assert_eq!(read(&settings), "old");
        assert!(!copied.arrived());

        // Two names: it is written in place.
        fs::hard_link(&settings, home.join("other.json")).unwrap();
        assert_eq!(QUEUE.changed.receiver_count(), 1, "only the copy listens");
        let saved = page.call("ai_write_config", json!({ "contents": "new" }));
        // Nothing else runs in this process. The two operations listen to the
        // list, and the save once more when it waits before it writes.
        let end = Instant::now() + DEADLINE;
        while QUEUE.changed.receiver_count() < 3 {
            assert!(!saved.arrived(), "it did not wait for the copy");
            assert!(Instant::now() < end, "it waits, or is answered");
            std::thread::yield_now();
        }
        // The count alone does not tell who listens.
        let list = QUEUE.list();
        let own = list.operations.iter().find(|o| o.kind == Kind::Save);
        assert!(
            own.is_some_and(|own| list.is_copied(own.id)),
            "the copy does not hold it"
        );
        drop(list);
        assert!(!saved.arrived(), "it did not wait for the copy");
        assert_eq!(read(&settings), "old");
        assert!(!copied.arrived());

        let pipe = open_pipe(&folder.join("a-pipe"));
        copied.get().unwrap_err();
        drop(pipe);
        saved.get().unwrap();
        assert_eq!(read(&settings), "new");
        assert_eq!(read(&home.join("other.json")), "new");
    }

    #[test]
    fn a_file_copied_to_a_chosen_place_waits_for_both_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let (paper, target) = (root.join("paper.pdf"), root.join("copy.pdf"));
        fs::write(&paper, "old").unwrap();
        let page = Page::new();
        page._app
            .state::<Arc<crate::mcp_server::Registry>>()
            .replace(vec![crate::mcp_server::RootInput {
                name: "root".into(),
                path: root.into(),
            }])
            .unwrap();
        let copy = || {
            page.call(
                "save_file_copy",
                json!({ "root": root, "relativePath": "paper.pdf", "target": target }),
            )
        };
        let held = hold(&paper);
        let saved = page.save(&paper, "new");
        let copied = copy();
        assert!(!copied.arrived());
        drop(held);
        saved.get().unwrap();
        copied.get().unwrap();
        assert_eq!(read(&target), "new");

        let held = hold(&target);
        let saved = page.save(&target, "of a save before");
        let copied = copy();
        // Time for a copy that would not wait.
        page.save(&root.join("other.md"), "x").get().unwrap();
        drop(held);
        saved.get().unwrap();
        copied.get().unwrap();
        assert_eq!(read(&target), "new");
    }

    #[test]
    fn a_copy_waits_for_the_operations_before_it() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("folder")).unwrap();
        let doc = root.join("folder/doc.md");
        fs::write(&doc, "old").unwrap();
        // Left by a crash: not a file of the person.
        let left = "folder/.markdraw-save-0123456789abcdef.tmp";
        fs::write(root.join(left), "half").unwrap();
        let held = hold(&doc);
        let saved = page.save(&doc, "new");
        let copied = page.call(
            "copy_path",
            json!({ "srcRoot": root, "fromRelative": "folder", "dstRoot": root, "toRelative": "copy" }),
        );
        drop(held);
        saved.get().unwrap();
        copied.get().unwrap();
        assert_eq!(read(&root.join("copy/doc.md")), "new");
        assert_eq!(fs::read_dir(root.join("copy")).unwrap().count(), 1);
    }

    #[test]
    fn a_folder_copied_while_it_is_saved_has_every_file_whole() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("folder")).unwrap();
        for i in 0..200 {
            fs::write(root.join(format!("folder/{i}.md")), "neighbour").unwrap();
        }
        let doc = root.join("folder/doc.md");
        fs::write(&doc, "a".repeat(100_000)).unwrap();
        let done = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let page = Page::new();
                let end = Instant::now() + DEADLINE;
                let mut i = 0;
                while !done.load(std::sync::atomic::Ordering::Relaxed) && Instant::now() < end {
                    let text = ["b", "a"][i % 2].repeat(100_000);
                    page.save(&doc, &text).get().unwrap();
                    i += 1;
                }
            });
            let results: Vec<_> = (0..30)
                .map(|i| {
                    let copied = page.call(
                        "copy_path",
                        json!({ "srcRoot": root, "fromRelative": "folder", "dstRoot": root, "toRelative": format!("copy{i}") }),
                    );
                    copied.get()
                })
                .collect();
            done.store(true, std::sync::atomic::Ordering::Relaxed);
            assert_eq!(results, vec![Ok(()); 30]);
        });
        for i in 0..30 {
            let copy = root.join(format!("copy{i}"));
            let text = read(&copy.join("doc.md"));
            let whole = ["a", "b"].map(|c| c.repeat(100_000));
            assert!(whole.contains(&text), "copy {i}: {} bytes", text.len());
            assert_eq!(fs::read_dir(&copy).unwrap().count(), 201, "copy {i}");
        }
    }

    /// The drive hangs before the operation learns its files: the others do not
    /// know whether it is about theirs, and wait only a moment.
    #[test]
    fn an_operation_with_unknown_files_holds_the_others_only_for_a_moment() {
        let queue = Queue::new();
        let dir = tempdir().unwrap();
        let start = Instant::now();
        let hung = queue.arrive(&[dir.path().join("hung/doc.md")], Kind::Save, None);
        let run = || {
            let place = queue.enter(vec![dir.path().join("doc.md")], Kind::Save);
            finish(spawn(place, |_| Ok(()))).unwrap().unwrap();
        };
        run();
        // Never sooner; later only because the machine is slow.
        assert!(start.elapsed() >= Duration::from_millis(200));
        // The exit of the app gives its saves 2 s.
        assert!(UNKNOWN < Duration::from_secs(1));
        // Later ones do not wait for it at all.
        queue.list().operations[0].arrived -= UNKNOWN;
        assert_eq!(queue.list().operations[0].id, hung);
        let later = queue.enter(vec![dir.path().join("doc.md")], Kind::Save);
        assert!(matches!(queue.list().look(later.id), Look::Free));
        drop(later);
        run();
    }

    /// One that was passed, because its drive did not answer in time, waits for
    /// the one that passed it when both turn out to be on one file.
    #[test]
    fn an_operation_waits_for_a_later_one_that_already_runs_on_its_file() {
        let queue = Queue::new();
        let dir = tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        link_dir(&real, dir.path().join("linked"));
        let slow = queue.enter(vec![dir.path().join("linked/doc.md")], Kind::Save);
        let slow_id = slow.id;
        queue.list().operations[0].arrived -= UNKNOWN;
        let later = queue.enter(vec![real.join("doc.md")], Kind::Save);
        let ended = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (end, ends) = mpsc::channel::<()>();
        let (started, starts) = mpsc::channel();
        let ending = ended.clone();
        let later = spawn(later, move |_| {
            started.send(()).unwrap();
            let _ = ends.recv();
            ending.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        });
        starts.recv_timeout(DEADLINE).unwrap();
        let slow = spawn(slow, move |_| {
            match ended.load(std::sync::atomic::Ordering::SeqCst) {
                true => Ok(()),
                false => Err("both ran at once".into()),
            }
        });
        until(&queue, "the slow one learns its file, or runs", |list| {
            list.operations.iter().all(|o| o.id != slow_id || o.known)
        });
        std::thread::sleep(Duration::from_millis(50));
        end.send(()).unwrap();
        finish(slow).unwrap().unwrap();
        finish(later).unwrap().unwrap();
    }

    #[test]
    fn an_operation_that_ends_badly_leaves_the_list() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        let then_saved = |text: &str| {
            page.save(&doc, text).get().unwrap();
            assert_eq!(read(&doc), text);
        };
        // An error.
        page.rename(dir.path(), "doc.md", "b.md").get().unwrap_err();
        then_saved("after an error");
        // An argument that is refused after the place was taken.
        page.call("write_file", json!({ "path": doc }))
            .get()
            .unwrap_err();
        then_saved("after a refused argument");
        // A panic.
        let panicked = spawn(Place::last(&[&doc]), |_| panic!("on purpose"));
        finish(panicked).unwrap().unwrap_err();
        then_saved("after a panic");
        // A cancelled wait.
        let held = hold(&doc);
        let cancelled = spawn(Place::last(&[&doc]), |_| panic!("it never runs"));
        std::thread::sleep(Duration::from_millis(30));
        cancelled.abort();
        let _ = finish(cancelled);
        drop(held);
        then_saved("after a cancelled wait");
    }

    /// Cancelled while it works, it keeps its place until the work ends.
    #[test]
    fn work_that_nobody_waits_for_keeps_its_place() {
        let page = Page::new();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        let (started, starts) = mpsc::channel();
        let (end, ends) = mpsc::channel::<()>();
        let working = spawn(Place::last(&[&doc]), move |_| {
            started.send(()).unwrap();
            let _ = ends.recv();
            Ok(())
        });
        starts.recv_timeout(DEADLINE).unwrap();
        working.abort();
        let _ = finish(working);
        let saved = page.save(&doc, "text");
        std::thread::sleep(Duration::from_millis(50));
        assert!(!saved.arrived());
        end.send(()).unwrap();
        saved.get().unwrap();
    }

    /// Saves, renames of the document and of its folder, moves to another
    /// workspace and deletes, all called without waiting. Whatever the order in
    /// which their tasks run, there is one document, with the newest text.
    /// `MARKDRAW_TEST_SEED` repeats a run.
    #[test]
    fn overlapping_operations_leave_one_document_with_the_newest_text() {
        let seed = std::env::var("MARKDRAW_TEST_SEED")
            .ok()
            .and_then(|seed| seed.parse().ok())
            .unwrap_or_else(|| {
                let mut seed = [0; 8];
                getrandom::fill(&mut seed).unwrap();
                u64::from_le_bytes(seed)
            });
        println!("MARKDRAW_TEST_SEED={seed}");
        let mut state = seed;
        // SplitMix64.
        let mut random = move |below: u64| {
            state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = state;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (z ^ (z >> 31)) % below
        };
        let page = Page::new();
        let end = Instant::now() + Duration::from_secs(3);
        let mut round = 0;
        while Instant::now() < end {
            round += 1;
            let dir = tempdir().unwrap();
            let roots = [dir.path().join("one"), dir.path().join("two")];
            for root in &roots {
                fs::create_dir(root).unwrap();
            }
            let (mut root, mut folder, mut name, mut fresh) =
                (0, "f0".to_string(), "d0".to_string(), 0);
            fs::create_dir(roots[0].join("f0")).unwrap();
            fs::write(roots[0].join("f0/d0"), "start").unwrap();
            let mut text = "start".to_string();
            // Held: everything arrives before anything runs, so a save called
            // with a name that an operation took away must be refused.
            let held = (random(2) == 0).then(|| hold(dir.path()));
            let mut done = Vec::new();
            let mut late = Vec::new();
            let mut alive = true;
            for step in 0..3 + random(10) {
                let path = roots[root].join(&folder).join(&name);
                let mut took = true;
                match random(8) {
                    0 => {
                        fresh += 1;
                        let new = format!("d{fresh}");
                        done.push(page.rename(
                            &roots[root],
                            &format!("{folder}/{name}"),
                            &format!("{folder}/{new}"),
                        ));
                        name = new;
                    }
                    1 => {
                        fresh += 1;
                        let new = format!("f{fresh}");
                        done.push(page.rename(&roots[root], &folder, &new));
                        folder = new;
                    }
                    2 => {
                        fresh += 1;
                        let new = format!("f{fresh}");
                        done.push(page.move_to(
                            &roots[root],
                            &format!("{folder}/{name}"),
                            &roots[1 - root],
                            &format!("{new}/{name}"),
                        ));
                        (root, folder) = (1 - root, new);
                    }
                    3 if held.is_some() && random(4) == 0 => {
                        let target = path.clone();
                        drop(spawn(Place::last(&[&path]), move |_| {
                            fs::remove_file(target).map_err(|e| e.to_string())
                        }));
                        alive = false;
                    }
                    _ => {
                        text = format!("{step}-{}", "x".repeat(random(60_000) as usize));
                        done.push(page.save(&path, &text));
                        took = false;
                    }
                }
                if took && held.is_some() {
                    late.push(page.save(&path, "late"));
                }
                if !alive {
                    break;
                }
            }
            drop(held);
            for answer in done {
                answer.get().unwrap();
            }
            for answer in late {
                assert_eq!(answer.get().unwrap_err(), GONE, "round {round}");
            }
            let mut found = Vec::new();
            let mut folders = roots.to_vec();
            while let Some(folder) = folders.pop() {
                for entry in fs::read_dir(folder).unwrap() {
                    let path = entry.unwrap().path();
                    if path.is_dir() {
                        folders.push(path);
                    } else {
                        found.push(path);
                    }
                }
            }
            let expected = roots[root].join(&folder).join(&name);
            assert_eq!(
                found,
                if alive { vec![expected] } else { vec![] },
                "round {round}"
            );
            if alive {
                assert!(read(&found[0]) == text, "round {round}: an older text");
            }
        }
        println!("{round} rounds");
    }
}
