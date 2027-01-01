//! The rule of what the tree reads, and the watch that follows it (MRK-408).
//!
//! `read_dir` and the directory watch share ONE decision — `read_folder_entries`
//! and `decide_folder` below — so a folder that the tree does not read is also
//! a folder the watch does not cover. On Linux the watch is one non-recursive
//! watch of the system per folder the tree reads; on Windows and macOS the
//! system watches each root recursively and Rust drops everything that comes
//! from inside a folder the tree does not read.

use notify_debouncer_mini::{new_debouncer_opt, DebouncedEvent};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

pub type FsDebouncer = notify_debouncer_mini::Debouncer<ContentWatcher>;

/// Bulky directories that are ALWAYS skipped, regardless of "show hidden".
/// These are caches/build artifacts/dependencies that would freeze the tree
/// (and any subsequent re-renders) if we walked them. The user can still
/// access them outside the app.
pub const ALWAYS_IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "out",
    "target",
    "vendor",
    "__pycache__",
    "venv",
    "coverage",
    "tmp",
    "temp",
];

/// Hidden tooling directories that are skipped *only* when "show hidden" is
/// off. With show hidden enabled the user expects to see them.
pub const HIDDEN_TOOL_DIRS: &[&str] = &[
    ".git",
    ".next",
    ".nuxt",
    ".output",
    ".cache",
    ".turbo",
    ".svelte-kit",
    ".venv",
    ".idea",
    ".vscode",
    ".nyc_output",
];

/// Whether `a.md` in a `.gitignore` is `A.md` too: what git sets for a new
/// repository on the disks that these systems come with.
pub(crate) const GIT_IGNORES_CASE: bool = cfg!(any(windows, target_os = "macos"));

/// More than this many entries inside a hidden folder, and the folder
/// comes unread instead of walked.
pub const HIDDEN_ENTRY_LIMIT: usize = 2_000;

/// One `.gitignore`-style file, matched against paths under `base`. The
/// `ignore` crate does not load nested files for a single matcher, so the
/// walk keeps a stack of these — one per folder on the way in — and the
/// deepest layer that decides a path wins, as in git.
fn gitignore_from_file(base: &Path, file: &Path) -> Option<ignore::gitignore::Gitignore> {
    if !file.is_file() {
        return None;
    }
    let mut builder = ignore::gitignore::GitignoreBuilder::new(base);
    let _ = builder.case_insensitive(GIT_IGNORES_CASE);
    // `add` only returns an Option<Error> — we discard parse errors in
    // malformed files rather than failing the whole `read_dir`. Worst
    // case is the file tree shows entries the user expected to be hidden.
    let _ = builder.add(file);
    builder.build().ok()
}

/// The `.gitignore` of a folder. Git does not follow one that is a link.
fn own_gitignore(dir: &Path) -> Option<ignore::gitignore::Gitignore> {
    let file = dir.join(".gitignore");
    let is_file = std::fs::symlink_metadata(&file).ok()?.is_file();
    is_file.then(|| gitignore_from_file(dir, &file)).flatten()
}

/// The common dir of the repository at `dir` (its `.git/info/exclude`
/// lives there), or `None` when `dir` is not a repository. A worktree's
/// `.git` is a file pointing at its private git dir; the common dir is
/// named by that dir's `commondir` file when there is one.
fn git_common_dir(dir: &Path) -> Option<PathBuf> {
    let dot = dir.join(".git");
    let meta = std::fs::symlink_metadata(&dot).ok()?;
    if meta.is_dir() {
        return Some(dot);
    }
    if !meta.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot).ok()?;
    let target = text.trim().strip_prefix("gitdir:")?.trim();
    let gitdir = if Path::new(target).is_absolute() {
        PathBuf::from(target)
    } else {
        dir.join(target)
    };
    if let Ok(common) = std::fs::read_to_string(gitdir.join("commondir")) {
        let common = common.trim();
        return Some(if Path::new(common).is_absolute() {
            PathBuf::from(common)
        } else {
            gitdir.join(common)
        });
    }
    Some(gitdir)
}

/// Whether `dir` is a repository of its own: its rules start a new
/// `.gitignore` stack, and its insides are not shown as a folder. The
/// partial-tree walk asks this before answering for a change inside a
/// closed dot folder (the same `git_common_dir` the stack builder uses).
pub fn is_git_repository(dir: &Path) -> bool {
    git_common_dir(dir).is_some()
}

/// One link of the `.gitignore` stack: the files of one folder, and a
/// reference to the stack above it. A folder shares its parent's stack
/// instead of copying every ancestor's matcher, so a deep tree costs
/// one reference per level, not a copy of the whole chain.
pub struct GitignoreLayer {
    /// The folder's own files, shallowest first (`.git/info/exclude`
    /// then `.gitignore` for a repository).
    own: Vec<std::rc::Rc<ignore::gitignore::Gitignore>>,
    /// The common git dir of a repository starting at this folder, kept so
    /// the walk can find `.git/info/exclude` without another disk lookup.
    pub common: Option<PathBuf>,
    parent: Option<std::rc::Rc<GitignoreLayer>>,
}
pub type GitignoreStack = std::rc::Rc<GitignoreLayer>;

/// The stack for a folder that is entered: a repository starts again
/// (the rules of folders outside it do not enter it), with its
/// `.git/info/exclude` first and its own `.gitignore` after it; any
/// other folder keeps the stack above it and adds its own file.
pub fn gitignore_layers(dir: &Path, parent: Option<GitignoreStack>) -> GitignoreStack {
    let mut own = Vec::new();
    if let Some(common) = git_common_dir(dir) {
        if let Some(exclude) = gitignore_from_file(dir, &common.join("info").join("exclude")) {
            own.push(std::rc::Rc::new(exclude));
        }
        if let Some(own_file) = own_gitignore(dir) {
            own.push(std::rc::Rc::new(own_file));
        }
        return std::rc::Rc::new(GitignoreLayer {
            own,
            common: Some(common),
            parent: None,
        });
    }
    if let Some(own_file) = own_gitignore(dir) {
        own.push(std::rc::Rc::new(own_file));
    }
    if own.is_empty() {
        if let Some(parent) = parent {
            return parent;
        }
    }
    std::rc::Rc::new(GitignoreLayer {
        own,
        common: None,
        parent,
    })
}

/// Whether the stack ignores `path`: the deepest layer that decides it
/// wins; a `!` in a deeper file takes back what an outer rule ignored.
pub fn is_gitignored(stack: &GitignoreStack, path: &Path, is_dir: bool) -> bool {
    let mut layer = Some(stack.clone());
    while let Some(current) = layer {
        for own in current.own.iter().rev() {
            let matched = own.matched(path, is_dir);
            if matched.is_ignore() {
                return true;
            }
            if matched.is_whitelist() {
                return false;
            }
        }
        layer = current.parent.clone();
    }
    false
}

/// Whether the system refuses to list `dir` for lack of permission.
pub fn is_closed_to_us(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
}

/// Whether `dir` holds more than `limit` entries in its whole subtree.
/// Stops as soon as the count passes the limit, so a huge hidden folder
/// costs at most `limit + 1` entry reads. Symlinks are not followed.
pub fn exceeds_entry_limit(dir: &Path, limit: usize) -> bool {
    let mut count = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(folder) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&folder) else {
            continue;
        };
        for entry in read.flatten() {
            count += 1;
            if count > limit {
                return true;
            }
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                stack.push(entry.path());
            }
        }
    }
    false
}

pub struct ReadDirOptions<'a> {
    pub include_hidden_entries: bool,
    pub respect_gitignore: bool,
    /// Workspace-relative paths of folders the person has opened: each one
    /// that would come unread comes with its first level instead.
    pub opened: &'a [String],
}

/// What a folder in the walk does: decided once, then acted on once.
#[derive(PartialEq, Eq, Debug, Clone, Copy)]
pub enum FolderAction {
    /// Not in the tree at all.
    Hidden,
    /// Shown closed: `unread`, no children.
    Closed,
    /// In `opened`: first level only, `on_demand`.
    OneLevel,
    /// Walked in full.
    Walk,
}

impl FolderAction {
    /// Whether the tree reads anything inside this folder: the watch
    /// follows exactly these folders (a root is watched regardless).
    pub fn is_read(self) -> bool {
        matches!(self, FolderAction::Walk | FolderAction::OneLevel)
    }
}

/// Decide for one folder. Hide means hide, also when it is in `opened`:
/// with "Respect .gitignore" on an ignored folder never shows, and a
/// folder of `ALWAYS_IGNORED_DIRS` never shows either.
pub fn decide_folder(
    name: &str,
    entry_path: &Path,
    rel_path: &str,
    options: &ReadDirOptions,
    stack: &GitignoreStack,
    opened: &HashSet<&str>,
) -> FolderAction {
    decide_folder_with_limit(
        name,
        entry_path,
        rel_path,
        options,
        stack,
        opened,
        HIDDEN_ENTRY_LIMIT,
    )
}

/// `decide_folder` with the limit for big hidden folders given, so a test
/// can move the line without building thousands of files. Production
/// always calls `decide_folder` above, which passes `HIDDEN_ENTRY_LIMIT`.
pub fn decide_folder_with_limit(
    name: &str,
    entry_path: &Path,
    rel_path: &str,
    options: &ReadDirOptions,
    stack: &GitignoreStack,
    opened: &HashSet<&str>,
    hidden_entry_limit: usize,
) -> FolderAction {
    if ALWAYS_IGNORED_DIRS.contains(&name) && options.respect_gitignore {
        return FolderAction::Hidden;
    }
    if !options.include_hidden_entries && HIDDEN_TOOL_DIRS.contains(&name) {
        return FolderAction::Hidden;
    }
    if name == ".git" {
        return if opened.contains(rel_path) {
            FolderAction::OneLevel
        } else {
            FolderAction::Closed
        };
    }
    if is_gitignored(stack, entry_path, true) {
        if options.respect_gitignore {
            return FolderAction::Hidden;
        }
        return if opened.contains(rel_path) {
            FolderAction::OneLevel
        } else {
            FolderAction::Closed
        };
    }
    if ALWAYS_IGNORED_DIRS.contains(&name) {
        return if opened.contains(rel_path) {
            FolderAction::OneLevel
        } else {
            FolderAction::Closed
        };
    }
    if options.include_hidden_entries
        && name.starts_with('.')
        && exceeds_entry_limit(entry_path, hidden_entry_limit)
    {
        return if opened.contains(rel_path) {
            FolderAction::OneLevel
        } else {
            FolderAction::Closed
        };
    }
    FolderAction::Walk
}

/// One classified entry of a folder the tree reads.
pub enum FolderEntry<'a> {
    Folder {
        name: &'a str,
        rel_path: String,
        entry_path: &'a Path,
        action: FolderAction,
        stack: GitignoreStack,
    },
    File {
        name: &'a str,
        rel_path: String,
    },
    Temporary {
        dir: &'a Path,
        name: &'a OsStr,
    },
}

/// The one place that classifies the entries of a folder the tree reads.
/// Both `read_dir` and the watch walk call this, so "Show Hidden",
/// "Respect .gitignore", the always ignored folders and the big hidden
/// folders cannot disagree between the tree and its watch.
pub fn read_folder_entries(
    dir: &Path,
    base: &Path,
    options: &ReadDirOptions,
    stack: &GitignoreStack,
    opened: &HashSet<&str>,
    on_entry: &mut impl FnMut(FolderEntry<'_>),
) -> Result<(), String> {
    read_folder_entries_with_limit(
        dir,
        base,
        options,
        stack,
        opened,
        HIDDEN_ENTRY_LIMIT,
        on_entry,
    )
}

/// `read_folder_entries` with the limit for big hidden folders given, so a
/// test can move the line without building thousands of files. Production
/// always calls `read_folder_entries` above, which passes
/// `HIDDEN_ENTRY_LIMIT`. The partial-tree walk (`tree_changes`) calls this
/// directly so its own walk decides folders with the same one rule.
pub fn read_folder_entries_with_limit(
    dir: &Path,
    base: &Path,
    options: &ReadDirOptions,
    stack: &GitignoreStack,
    opened: &HashSet<&str>,
    hidden_entry_limit: usize,
    on_entry: &mut impl FnMut(FolderEntry<'_>),
) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();

        // A save in progress is not a file of the person, hidden or not.
        if crate::safe_write::is_temporary(&entry.file_name()) {
            on_entry(FolderEntry::Temporary {
                dir,
                name: &entry.file_name(),
            });
            continue;
        }
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let entry_path = entry.path();
        let rel_path = entry_path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if name.starts_with('.') && !options.include_hidden_entries {
            // Hidden dot folders are not read; report them as Hidden so the
            // watch's filter knows where the tree did not look.
            if file_type.is_dir() {
                on_entry(FolderEntry::Folder {
                    name: &name,
                    rel_path,
                    entry_path: &entry_path,
                    action: FolderAction::Hidden,
                    stack: stack.clone(),
                });
            }
            continue;
        }

        if file_type.is_dir() {
            let action = decide_folder_with_limit(
                &name,
                &entry_path,
                &rel_path,
                options,
                stack,
                opened,
                hidden_entry_limit,
            );
            let child_stack = if action == FolderAction::Walk {
                gitignore_layers(&entry_path, Some(stack.clone()))
            } else {
                stack.clone()
            };
            on_entry(FolderEntry::Folder {
                name: &name,
                rel_path,
                entry_path: &entry_path,
                action,
                stack: child_stack,
            });
        } else if file_type.is_file() {
            if options.respect_gitignore && is_gitignored(stack, &entry_path, false) {
                continue;
            }
            on_entry(FolderEntry::File { name: &name, rel_path });
        }
    }
    Ok(())
}

/// Event kinds that mean the file or tree changed: create, remove, modify,
/// and close-after-write.
const CONTENT_EVENTS: notify::event::EventKindMask =
    notify::event::EventKindMask::CORE.union(notify::event::EventKindMask::ACCESS_CLOSE);

/// Read-only opens are not changes. Linux (inotify) reports them, and the
/// frontend reloads the watched file on every event, so letting them through
/// turns each reload's own read into the next reload.
pub fn is_content_change(kind: &notify::EventKind) -> bool {
    CONTENT_EVENTS.matches(kind)
}

/// What a `ContentWatcher` looks at besides the paths it was asked for.
#[derive(Clone, Default)]
pub struct Watched {
    /// Paths the caller asked for.
    pub asked: HashSet<PathBuf>,
    /// Folders watched only to follow some files in them, and those files: the
    /// real path of each, and the path the caller knows it by.
    pub folders: HashSet<PathBuf>,
    pub files: HashMap<PathBuf, PathBuf>,
    /// `(disk form, asked form)` for each asked path whose
    /// `canonicalize` succeeded. Populated only on macOS, where events
    /// carry the disk form (accent form, capitals, symlink target);
    /// empty on Linux and Windows, where events carry the asked name.
    pub disk_roots: Vec<(PathBuf, PathBuf)>,
    /// Open roots, for a lost event: it names the roots, not every folder.
    pub roots: Vec<PathBuf>,
    /// Folders the tree does not read, on Windows and macOS where the system
    /// watches a root recursively: events strictly inside one of these are
    /// dropped before the debouncer sees them. A set gives O(depth) ancestor
    /// lookup instead of a scan of every blocked folder on each event.
    pub blocked: HashSet<PathBuf>,
    /// Folders holding `.git/info/exclude`, watched on Linux even though
    /// `.git` itself is closed.
    pub exclude_dirs: HashSet<PathBuf>,
    /// Documents open in a tab (also parked ones). Events naming one of
    /// these still reach the page, even when it lives inside a closed folder.
    pub documents: HashSet<PathBuf>,
    /// Roots and reading rules, kept to follow folders created later and to
    /// rewalk when a `.gitignore` changes or the system loses events.
    pub plans: Vec<RootPlan>,
    /// What the event thread watched or closed since the last walk began: the
    /// walk can have read the folder before it was there.
    pub recent: HashSet<PathBuf>,
    /// Incremented by the event thread whenever the watch or the reading plan
    /// may have changed, so an identical `watch_dirs` call can skip the walk.
    pub generation: u64,
    /// One non-recursive watch per read folder on Linux; one recursive watch
    /// per root on Windows and macOS. Comes from `cfg!(target_os = "linux")`.
    pub recursive: bool,
    /// Number of rules rewalks, for tests of burst coalescing.
    pub rewalks: u64,
}

/// Whether `path` is at or under any path of `set`, in O(depth) rather than
/// scanning the whole set.
pub fn under_any(set: &HashSet<PathBuf>, path: &Path) -> bool {
    path.ancestors().any(|a| set.contains(a))
}

/// Rewrite `path` from the form the disk uses (`disk` root) to the form
/// the caller asked for (`asked` root), keeping the rest as the disk has
/// it. `None` when `path` is under no disk root. The longest matching
/// root wins; when several asked names lead to the same disk root, the
/// first one wins, which is enough: the frontend finds the others.
/// Matching is by path component, so a name that only begins the same
/// does not match. Pure: no disk access, tested on every system.
pub fn rewrite_asked(path: &Path, disk_roots: &[(PathBuf, PathBuf)]) -> Option<PathBuf> {
    let mut best: Option<(&PathBuf, &PathBuf)> = None;
    for (disk, asked) in disk_roots {
        if path == disk || path.starts_with(disk) {
            let better = match best {
                Some((current, _)) => disk.components().count() > current.components().count(),
                None => true,
            };
            if better {
                best = Some((disk, asked));
            }
        }
    }
    let (disk, asked) = best?;
    let rest = path.strip_prefix(disk).unwrap_or(Path::new(""));
    // `join` of nothing would end the name with a separator.
    if rest.as_os_str().is_empty() {
        return Some(asked.clone());
    }
    Some(asked.join(rest))
}

impl Watched {
    /// The path the caller must see for an event on `path`; `None` when the
    /// event is not about something it asked for.
    pub fn seen_as(&self, path: PathBuf) -> Option<PathBuf> {
        if path.file_name().is_some_and(crate::safe_write::is_temporary) {
            return None;
        }
        #[cfg(target_os = "linux")]
        if let Some(asked) = self.files.get(&path) {
            return Some(asked.clone());
        }
        #[cfg(target_os = "linux")]
        {
            let helper = |p: &Path| self.folders.contains(p) && !self.asked.contains(p);
            if !self.asked.contains(&path) && (helper(&path) || path.parent().is_some_and(helper)) {
                return None;
            }
        }
        let asked = if !self.disk_roots.is_empty() {
            rewrite_asked(&path, &self.disk_roots)
        } else if under_any(&self.asked, &path) {
            Some(path)
        } else {
            None
        }?;
        // The watch on `.git/info` hears `.git/info/exclude` even though `.git`
        // itself is closed.
        if is_ignore_rule_file(&asked)
            && asked
                .parent()
                .is_some_and(|parent| self.exclude_dirs.contains(parent))
        {
            return Some(asked);
        }
        // On Windows and macOS the recursive watch reports everything under
        // each root, including closed folders. Nothing from strictly inside a
        // folder the tree does not read goes further than Rust — except a
        // document that is open in a tab.
        if self.in_closed_folder(asked.as_path()) && !self.documents.contains(&asked) {
            return None;
        }
        Some(asked)
    }

    /// `None` when nothing in the event is left for the caller.
    pub fn filter(&self, mut event: notify::Event) -> Option<notify::Event> {
        // The system lost events, and says neither which nor where: the roots
        // may have changed. For the file watcher (no roots) it is the asked paths.
        if event.need_rescan() && event.paths.is_empty() {
            event.paths = if self.roots.is_empty() {
                self.asked.iter().cloned().collect()
            } else {
                self.roots.clone()
            };
            return Some(event);
        }
        if !is_content_change(&event.kind) {
            return None;
        }
        // Windows also reports a folder as modified when an entry in it comes
        // or goes, as in every save. The entry has its own event; the one of the
        // folder would tell the frontend that every file in it changed.
        #[cfg(windows)]
        if matches!(
            event.kind,
            notify::EventKind::Modify(notify::event::ModifyKind::Any)
        ) && event.paths.iter().all(|p| p.is_dir())
        {
            return None;
        }
        if event.paths.is_empty() {
            return Some(event);
        }
        let kind = event.kind;
        event.paths = std::mem::take(&mut event.paths)
            .into_iter()
            .filter_map(|path| {
                // A helper folder's own removal or rename is a change in its
                // parent: the closed folder itself going away still counts.
                #[cfg(target_os = "linux")]
                if self.folders.contains(&path)
                    && !self.asked.contains(&path)
                    && matches!(
                        kind,
                        notify::EventKind::Remove(_)
                            | notify::EventKind::Modify(notify::event::ModifyKind::Name(_))
                    )
                    && under_any(&self.asked, &path)
                {
                    return Some(path);
                }
                self.seen_as(path)
            })
            .collect();
        (!event.paths.is_empty()).then_some(event)
    }

    fn plan_for(&self, path: &Path) -> Option<&RootPlan> {
        self.plans
            .iter()
            .filter(|p| path.starts_with(&p.root))
            .max_by_key(|p| p.root.components().count())
    }

    /// Strictly inside a folder the tree does not read, in O(depth).
    pub fn in_closed_folder(&self, path: &Path) -> bool {
        path.ancestors().skip(1).any(|a| self.blocked.contains(a))
    }
}

// `new_debouncer_opt` calls `ContentWatcher::new` with a signature fixed by
// `notify::Watcher`. A thread-local passes the caller's `Watched` state into
// that constructor so the filter and the debouncer callback share one Arc.
std::thread_local! {
    static PENDING_WATCHED: std::cell::RefCell<Option<Arc<Mutex<Watched>>>> =
        const { std::cell::RefCell::new(None) };
    static PENDING_INNER: std::cell::RefCell<Option<Arc<Mutex<notify::RecommendedWatcher>>>> =
        const { std::cell::RefCell::new(None) };
}

/// `RecommendedWatcher` that drops, before the debouncer sees them, the events
/// that change no content and the ones of a save in progress, and that keeps
/// following a file after a save replaced it. On Linux it also adds watches
/// for folders that appear later, using the reading rule in this module.
pub struct ContentWatcher {
    inner: Arc<Mutex<notify::RecommendedWatcher>>,
    watched: Arc<Mutex<Watched>>,
}

impl ContentWatcher {
    pub fn watched(&self) -> std::sync::MutexGuard<'_, Watched> {
        self.watched.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The events of macOS carry the name that the disk has (`rewrite_asked`).
fn note_disk_root(watched: &mut Watched, path: &Path) {
    if cfg!(target_os = "macos") && !watched.disk_roots.iter().any(|(_, asked)| asked == path) {
        if let Ok(disk) = std::fs::canonicalize(path) {
            watched.disk_roots.push((disk, path.to_path_buf()));
        }
    }
}

/// inotify watches the file itself, not its name: the watch dies with the
/// file a save replaces. The folder tells about the file that took the name.
/// The watch on the file stays, for a change through another hard link.
pub fn follow_replacements(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    path: &Path,
) -> notify::Result<()> {
    let Ok(real) = std::fs::canonicalize(path) else {
        return Ok(());
    };
    let Some(folder) = real.parent().filter(|_| real.is_file()) else {
        return Ok(());
    };
    let folder = folder.to_path_buf();
    let folder_asked = {
        watched.files.insert(real, path.to_path_buf());
        watched.folders.insert(folder.clone());
        watched.asked.contains(&folder)
    };
    if folder_asked {
        // A watch on the folder itself already covers it.
        return Ok(());
    }
    // Ask again even when the folder is already tracked: its
    // watch may have died with a deleted folder, and adding a
    // watch that exists merges (MASK_ADD) without losing events.
    notify::Watcher::watch(inner, &folder, notify::RecursiveMode::NonRecursive)
}

impl notify::Watcher for ContentWatcher {
    fn new<F: notify::EventHandler>(
        mut handler: F,
        config: notify::Config,
    ) -> notify::Result<Self> {
        let watched = PENDING_WATCHED.with(|cell| cell.borrow_mut().take())
            .unwrap_or_default();
        let filter = watched.clone();
        // The notify event loop calls `watch()` synchronously through a
        // request/reply channel. Adding a watch from inside its callback
        // would deadlock, so a dedicated thread receives the raw events,
        // grows the watch, filters, and forwards to the debouncer.
        let (raw_tx, raw_rx) =
            std::sync::mpsc::channel::<notify::Result<notify::Event>>();
        // D1: the worker keeps only a Weak. A strong Arc here would form the
        // cycle worker -> watcher -> raw_tx -> raw_rx -> worker, keeping the
        // thread and every inotify descriptor alive after `stop`.
        let inner_slot = Arc::<std::sync::OnceLock<Weak<Mutex<notify::RecommendedWatcher>>>>::default();
        let worker_inner = inner_slot.clone();
        let inner = notify::RecommendedWatcher::new(
            move |res| {
                let _ = raw_tx.send(res);
            },
            config,
        )?;
        let inner_arc = Arc::new(Mutex::new(inner));
        let _ = inner_slot.set(Arc::downgrade(&inner_arc));
        PENDING_INNER.with(|cell| *cell.borrow_mut() = Some(inner_arc.clone()));
        std::thread::Builder::new()
            .name("markdraw-content-watch".into())
            .spawn(move || {
                // G2: a fixed deadline from the first rules change, not a
                // rolling timeout: a continuous burst of events cannot keep
                // a new `.gitignore` from being applied.
                let mut rules_deadline: Option<std::time::Instant> = None;
                loop {
                    if rules_deadline.is_some_and(|d| std::time::Instant::now() >= d) {
                        let mut w = filter.lock().unwrap_or_else(|e| e.into_inner());
                        let mut rewalk_extras = Vec::new();
                        if let Some(inner) = worker_inner.get().and_then(|s| s.upgrade()) {
                            let mut inner = inner.lock().unwrap_or_else(|e| e.into_inner());
                            rewalk_extras = rewalk_watches(&mut inner, &mut w);
                        }
                        drop(w);
                        for path in rewalk_extras {
                            handler.handle_event(Ok(notify::Event::new(
                                notify::EventKind::Modify(notify::event::ModifyKind::Any),
                            )
                            .add_path(path)));
                        }
                        rules_deadline = None;
                    }
                    let res = match rules_deadline {
                        Some(deadline) => {
                            match raw_rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
                                Ok(res) => res,
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        None => match raw_rx.recv() {
                            Ok(res) => res,
                            Err(_) => break,
                        },
                    };
                    let mut extras: Vec<PathBuf> = Vec::new();
                    let res = match res {
                        Ok(event) => {
                            {
                                let mut w = filter.lock().unwrap_or_else(|e| e.into_inner());
                                if !w.plans.is_empty() {
                                    if let Some(inner_slot) =
                                        worker_inner.get().and_then(|s| s.upgrade())
                                    {
                                        let mut inner = inner_slot
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner());
                                        let outcome = handle_event(&mut inner, &mut w, &event);
                                        extras = outcome.extras;
                                        if outcome.rules_changed && rules_deadline.is_none() {
                                            rules_deadline = Some(
                                                std::time::Instant::now()
                                                    + Duration::from_millis(100),
                                            );
                                        }
                                    }
                                }
                                match w.filter(event) {
                                    Some(event) => Ok(event),
                                    None => continue,
                                }
                            }
                        }
                        Err(error) => Err(error),
                    };
                    handler.handle_event(res);
                    for path in extras {
                        handler.handle_event(Ok(notify::Event::new(
                            notify::EventKind::Modify(notify::event::ModifyKind::Any),
                        )
                        .add_path(path)));
                    }
                }
            })?;
        Ok(Self {
            inner: inner_arc,
            watched,
        })
    }

    fn watch(&mut self, path: &Path, mode: notify::RecursiveMode) -> notify::Result<()> {
        // Record before asking the OS: a recursive watch that stops at
        // the first refusal (Linux walks folder by folder) still
        // watches the folders before it, and their events must pass.
        // The slot still counts the path as watched only on `Ok`.
        // Lock order is always `watched` then `inner`, matching the event
        // thread, so a list change and an event never wait on each other.
        let mut watched = self.watched();
        watched.asked.insert(path.to_path_buf());
        note_disk_root(&mut watched, path);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.watch(path, mode)?;
        #[cfg(target_os = "linux")]
        // The helper folder is best effort: the file watch itself is
        // the one that counts, and a later re-watch retries it.
        let _ = follow_replacements(&mut inner, &mut watched, path);
        Ok(())
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        let mut watched = self.watched();
        #[cfg(target_os = "linux")]
        let (keep_helpers, dropped_helpers) = {
            watched.asked.remove(path);
            watched.disk_roots.retain(|(_, asked)| asked != path);
            watched.files.retain(|_, asked| asked != path);
            // Helper folders still needed by a remaining file stay;
            // the rest lose their watch below.
            let needed: HashSet<PathBuf> = watched
                .files
                .keys()
                .filter_map(|real| real.parent().map(Path::to_path_buf))
                .collect();
            let keep_helpers: Vec<PathBuf> = watched
                .folders
                .iter()
                .filter(|f| needed.contains(*f) || watched.asked.contains(*f))
                .cloned()
                .collect();
            let dropped_helpers: Vec<PathBuf> = watched
                .folders
                .iter()
                .filter(|f| !keep_helpers.contains(f))
                .cloned()
                .collect();
            watched.folders.retain(|f| keep_helpers.contains(f));
            (keep_helpers, dropped_helpers)
        };
        #[cfg(not(target_os = "linux"))]
        {
            watched.asked.remove(path);
            watched.disk_roots.retain(|(_, asked)| asked != path);
            watched.documents.remove(path);
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let result = inner.unwatch(path);
        #[cfg(target_os = "linux")]
        {
            // A helper folder that stays and is `path` itself was just
            // unwatched above: put its watch back.
            for folder in &keep_helpers {
                if folder == path {
                    let _ = inner.watch(folder, notify::RecursiveMode::NonRecursive);
                }
            }
            for folder in &dropped_helpers {
                if folder != path {
                    let _ = inner.unwatch(folder);
                }
            }
        }
        result
    }

    fn configure(&mut self, option: notify::Config) -> notify::Result<bool> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .configure(option)
    }

    fn kind() -> notify::WatcherKind {
        notify::RecommendedWatcher::kind()
    }
}

/// A debouncing watcher over no paths yet; `watch_paths_into` adds them.
/// Split out so `WatcherSlot` can keep one debouncer alive across list
/// changes and only watch or unwatch the paths that differ.
pub fn new_debouncer<F>(debounce: Duration, on_change: F) -> Result<FsDebouncer, String>
where
    F: Fn(Vec<String>) + Send + 'static,
{
    let watched = Arc::<Mutex<Watched>>::default();
    new_debouncer_with_watched(debounce, watched, move |paths, _| on_change(paths))
}

/// A debouncer whose `on_change` also receives the live `Watched` snapshot,
/// so events of open documents can be routed separately from tree events.
fn new_debouncer_with_watched<F>(
    debounce: Duration,
    watched: Arc<Mutex<Watched>>,
    on_change: F,
) -> Result<FsDebouncer, String>
where
    F: Fn(Vec<String>, &Watched) + Send + 'static,
{
    let filter = watched.clone();
    PENDING_INNER.with(|cell| *cell.borrow_mut() = None);
    PENDING_WATCHED.with(|cell| *cell.borrow_mut() = Some(watched));
    let result = new_debouncer_opt::<_, ContentWatcher>(
        notify_debouncer_mini::Config::default().with_timeout(debounce),
        move |events: Result<Vec<DebouncedEvent>, notify::Error>| {
            if let Ok(events) = events {
                let changed: Vec<String> = events
                    .iter()
                    .map(|e| e.path.to_string_lossy().replace('\\', "/"))
                    .collect();
                let w = filter.lock().unwrap_or_else(|e| e.into_inner());
                on_change(changed, &w);
            }
        },
    )
    .map_err(|e| e.to_string());
    PENDING_WATCHED.with(|cell| *cell.borrow_mut() = None);
    result
}

/// The tree watcher's debouncer: events of documents open in a tab (also
/// parked ones) go to `on_documents` so the page reloads them without
/// re-reading the tree; everything else goes to `on_tree`.
pub fn new_tree_debouncer<F, G>(
    watched: Arc<Mutex<Watched>>,
    on_tree: F,
    on_documents: G,
) -> Result<FsDebouncer, String>
where
    F: Fn(Vec<String>) + Send + 'static,
    G: Fn(Vec<String>) + Send + 'static,
{
    new_debouncer_with_watched(Duration::from_millis(800), watched, move |paths, w| {
        let mut tree = Vec::new();
        let mut docs = Vec::new();
        for path in paths {
            let is_doc = w.documents.contains(Path::new(&path));
            // A document inside a closed folder still reloads on its own event
            // (also a parked tab), without asking the page to read the tree.
            if is_doc && w.in_closed_folder(Path::new(&path)) {
                docs.push(path);
            } else {
                tree.push(path);
            }
        }
        if !docs.is_empty() {
            on_documents(docs);
        }
        if !tree.is_empty() {
            on_tree(tree);
        }
    })
}

/// Watch each distinct path once. Returns the paths the OS accepted and
/// the ones it refused that still exist; a path that is gone is neither,
/// so callers can stay silent about it.
pub fn watch_paths_into(
    watcher: &mut dyn notify::Watcher,
    paths: &[PathBuf],
    recursive: bool,
) -> (HashSet<PathBuf>, Vec<PathBuf>) {
    let mode = if recursive {
        notify::RecursiveMode::Recursive
    } else {
        notify::RecursiveMode::NonRecursive
    };
    let mut accepted: HashSet<PathBuf> = HashSet::new();
    let mut refused: Vec<PathBuf> = Vec::new();
    for path in paths {
        if !accepted.contains(path) {
            match watcher.watch(path, mode) {
                Ok(()) => {
                    accepted.insert(path.clone());
                }
                Err(_) => {
                    if std::fs::symlink_metadata(path).is_ok() && !refused.contains(path) {
                        refused.push(path.clone());
                    }
                }
            }
        }
    }
    (accepted, refused)
}

/// Build a debouncing watcher over `paths`. `recursive` selects RecursiveMode
/// (false → just the file/dir itself; true → all descendants). `on_change`
/// receives the list of changed paths (forward-slash normalized) per debounced
/// batch. Returns the debouncer so the caller keeps it alive. Paths the
/// system refuses are skipped silently here; `watch_dirs` reports them.
#[cfg(test)]
pub fn make_watcher<F>(
    paths: &[String],
    debounce: Duration,
    recursive: bool,
    on_change: F,
) -> Result<FsDebouncer, String>
where
    F: Fn(Vec<String>) + Send + 'static,
{
    let mut debouncer = new_debouncer(debounce, on_change)?;
    let path_bufs: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    let _ = watch_paths_into(debouncer.watcher(), &path_bufs, recursive);
    Ok(debouncer)
}

// ── The tree watch: only what the tree reads ──────────────────────────────

/// What the page knows and sends with `watch_dirs`: open roots, the two
/// tree options, the absolute paths of closed folders currently open, and
/// the absolute paths of documents open in tabs (also parked ones).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TreeWatchRequest {
    pub roots: Vec<String>,
    pub include_hidden_entries: bool,
    pub respect_gitignore: bool,
    pub opened: Vec<String>,
    pub documents: Vec<String>,
}

/// One root of a live tree watch, with the rules the reading uses.
#[derive(Clone)]
pub struct RootPlan {
    pub root: PathBuf,
    pub include_hidden_entries: bool,
    pub respect_gitignore: bool,
    pub opened: HashSet<String>,
}

/// Normalize a path from the page for prefix comparisons (component-wise,
/// never string-wise: `/a/b` is not under `/a/bc`).
pub fn under(parent: &Path, child: &Path) -> bool {
    let mut p = parent.components();
    let mut c = child.components();
    loop {
        match (p.next(), c.next()) {
            (None, _) => return true,
            (Some(a), Some(b)) if a == b => {}
            _ => return false,
        }
    }
}

/// Relative path of `child` within `parent`, with forward slashes, or
/// `None` when `child` is not under `parent`. A child equal to the parent
/// has an empty relative path.
pub fn relative_within(parent: &Path, child: &Path) -> Option<String> {
    let rest = child.strip_prefix(parent).ok()?;
    Some(rest.to_string_lossy().replace('\\', "/"))
}

/// Check that every path in `opened` and `documents` is under an open root.
/// Returns the offending path, if any. The page can only ask for what is
/// under an open root.
pub fn validate_within_roots(req: &TreeWatchRequest) -> Result<(), String> {
    let roots: Vec<PathBuf> = req.roots.iter().map(PathBuf::from).collect();
    let check = |path: &str| -> Result<(), String> {
        let p = PathBuf::from(path);
        // `..` must never be used to step out of a root by another name.
        if p.components().any(|c| c == std::path::Component::ParentDir)
            || !roots.iter().any(|r| under(r, &p))
        {
            return Err(format!("path is outside the open roots: {path}"));
        }
        Ok(())
    };
    for path in req.opened.iter().chain(req.documents.iter()) {
        check(path)?;
    }
    Ok(())
}

/// The first level of a folder opened on demand, with the same rule as
/// `read_one_level` in lib.rs: no gitignore filtering, hidden dot names only
/// when "Show Hidden" is off, and nested opened folders read on demand too.
pub fn read_one_level_entries(
    dir: &Path,
    base: &Path,
    include_hidden_entries: bool,
    opened: &HashSet<&str>,
    on_entry: &mut impl FnMut(FolderEntry<'_>),
) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if crate::safe_write::is_temporary(&entry.file_name()) {
            on_entry(FolderEntry::Temporary {
                dir,
                name: &entry.file_name(),
            });
            continue;
        }
        if name.starts_with('.') && !include_hidden_entries {
            continue;
        }
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let entry_path = entry.path();
        let rel_path = entry_path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if file_type.is_dir() {
            let action = if opened.contains(rel_path.as_str()) {
                FolderAction::OneLevel
            } else {
                FolderAction::Closed
            };
            on_entry(FolderEntry::Folder {
                name: &name,
                rel_path,
                entry_path: &entry_path,
                action,
                stack: std::rc::Rc::new(GitignoreLayer {
                    own: Vec::new(),
                    common: None,
                    parent: None,
                }),
            });
        } else if file_type.is_file() {
            on_entry(FolderEntry::File {
                name: &name,
                rel_path,
            });
        }
    }
    Ok(())
}

/// What one root contributes to the watch: readable folders, closed/hidden
/// folders to filter out, and the folder of `.git/info/exclude`.
#[derive(Default)]
pub struct WatchWalk {
    pub folders: Vec<PathBuf>,
    pub blocked: HashSet<PathBuf>,
    pub exclude_dirs: HashSet<PathBuf>,
}

impl WatchWalk {
    fn add_folder(&mut self, path: PathBuf, set: &mut HashSet<PathBuf>) {
        if set.insert(path.clone()) {
            self.folders.push(path);
        }
    }
}

/// The folders the tree reads under `root`, in watch order: the root itself,
/// then each folder decided `Walk` or `OneLevel` by the shared rule, plus the
/// folder of `.git/info/exclude` for every repository on the way. Refuses to
/// follow symlinks (like `read_dir`), and skips a folder that vanishes or
/// cannot be read instead of failing the whole root. `cancelled` stops an
/// overtaken walk in the middle without doing the rest of the work.
pub fn read_watch_folders(
    root: &Path,
    include_hidden_entries: bool,
    respect_gitignore: bool,
    opened: &HashSet<String>,
    cancelled: &impl Fn() -> bool,
) -> WatchWalk {
    let mut result = WatchWalk::default();
    let mut folders_set = HashSet::new();
    result.add_folder(root.to_path_buf(), &mut folders_set);
    let opened_set: HashSet<&str> = opened.iter().map(String::as_str).collect();
    let options = ReadDirOptions {
        include_hidden_entries,
        respect_gitignore,
        opened: &[],
    };
    let mut stack_work = vec![(root.to_path_buf(), gitignore_layers(root, None))];
    while let Some((folder, folder_stack)) = stack_work.pop() {
        if cancelled() {
            return WatchWalk::default();
        }
        if let Some(common) = &folder_stack.common {
            let info = common.join("info");
            if info.is_dir() {
                result.exclude_dirs.insert(info);
            }
        }
        // OneLevel folders are read one level by `read_one_level`: nested
        // folders in `opened` are watched too, at any depth.
        let mut one_level = Vec::new();
        let read = read_folder_entries(
            &folder,
            root,
            &options,
            &folder_stack,
            &opened_set,
            &mut |entry| {
                if let FolderEntry::Folder {
                    entry_path,
                    action,
                    stack,
                    ..
                } = entry
                {
                    match action {
                        FolderAction::Walk => {
                            result.add_folder(entry_path.to_path_buf(), &mut folders_set);
                            stack_work.push((entry_path.to_path_buf(), stack));
                        }
                        FolderAction::OneLevel => {
                            result.add_folder(entry_path.to_path_buf(), &mut folders_set);
                            one_level.push(entry_path.to_path_buf());
                        }
                        FolderAction::Closed | FolderAction::Hidden => {
                            result.blocked.insert(entry_path.to_path_buf());
                        }
                    }
                }
            },
        );
        if read.is_err() {
            // A folder that went away or that the system does not let us
            // read stops only this branch; the other folders stay.
            continue;
        }
        while let Some(folder) = one_level.pop() {
            if cancelled() {
                return WatchWalk::default();
            }
            let _ = read_one_level_entries(
                &folder,
                root,
                include_hidden_entries,
                &opened_set,
                &mut |entry| {
                    if let FolderEntry::Folder {
                        entry_path, action, ..
                    } = entry
                    {
                        match action {
                            FolderAction::OneLevel => {
                                result.add_folder(entry_path.to_path_buf(), &mut folders_set);
                                one_level.push(entry_path.to_path_buf());
                            }
                            FolderAction::Closed | FolderAction::Hidden => {
                                result.blocked.insert(entry_path.to_path_buf());
                            }
                            FolderAction::Walk => {}
                        }
                    }
                },
            );
        }
    }
    result
}

/// Build the plan of folders to watch from the request: readable folders,
/// open documents, `.git/info` folders, and the blocked folders used by the
/// Windows/macOS filter.
pub fn watch_plan(req: &TreeWatchRequest, cancelled: &impl Fn() -> bool) -> WatchWalk {
    let roots: Vec<PathBuf> = req.roots.iter().map(PathBuf::from).collect();
    let mut plan = WatchWalk::default();
    let mut folders_set = HashSet::new();
    // Longest root first: a nested root gets its own `opened` relative paths.
    let mut ordered: Vec<&PathBuf> = roots.iter().collect();
    ordered.sort_by_key(|r| std::cmp::Reverse(r.components().count()));
    for root in ordered {
        if cancelled() {
            return WatchWalk::default();
        }
        if std::fs::symlink_metadata(root).is_err() {
            continue;
        }
        let opened: HashSet<String> = req
            .opened
            .iter()
            .filter_map(|p| relative_within(root, Path::new(p)))
            .filter(|rel| !rel.is_empty())
            .collect();
        let found = read_watch_folders(
            root,
            req.include_hidden_entries,
            req.respect_gitignore,
            &opened,
            cancelled,
        );
        if cancelled() {
            return WatchWalk::default();
        }
        for path in found.folders {
            plan.add_folder(path, &mut folders_set);
        }
        plan.blocked.extend(found.blocked);
        plan.exclude_dirs.extend(found.exclude_dirs);
    }
    for doc in req.documents.iter().map(PathBuf::from) {
        plan.add_folder(doc, &mut folders_set);
    }
    // On Linux each repository's `.git/info` gets a small watch of its own;
    // on Windows and macOS the recursive root watch already covers it.
    #[cfg(target_os = "linux")]
    {
        let exclude = plan.exclude_dirs.clone();
        for info in &exclude {
            plan.add_folder(info.clone(), &mut folders_set);
        }
    }
    plan
}

/// One notice for a root whose many folders were refused (system watch
/// limit), or one notice naming one refused folder (a few permissions).
pub fn summarize_refusals(refused: &[PathBuf], roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut per_root: Vec<(usize, Option<PathBuf>)> = vec![(0, None); roots.len()];
    for path in refused {
        if let Some((i, _)) = roots
            .iter()
            .enumerate()
            .filter(|(_, r)| path.starts_with(r))
            .max_by_key(|(_, r)| r.components().count())
        {
            per_root[i].0 += 1;
            if per_root[i].1.is_none() {
                per_root[i].1 = Some(path.clone());
            }
        }
    }
    // One notice for each root with refusals: the root when it had more than
    // one refused folder, otherwise the single folder itself.
    per_root
        .into_iter()
        .enumerate()
        .filter_map(|(i, (count, first))| match count {
            0 => None,
            1 => first,
            _ => Some(roots[i].clone()),
        })
        .collect()
}

/// One live tree watcher plus its ticket and the refusal it last reported.
pub struct LiveTreeWatcher {
    /// Kept alive for its OS watches; dropping it stops the watcher thread.
    #[allow(dead_code)]
    pub debouncer: FsDebouncer,
    /// The concrete OS watcher inside `debouncer`, for difference application.
    pub inner: Arc<Mutex<notify::RecommendedWatcher>>,
    pub watched: Arc<Mutex<Watched>>,
    pub requested: HashSet<PathBuf>,
    pub last_req: Option<TreeWatchRequest>,
    pub last_gen: u64,
    pub last_refused: Vec<PathBuf>,
    #[cfg(target_os = "windows")]
    pub meta: HashMap<PathBuf, (u64, u64)>,
}

/// Slot for the tree watcher. `watch_dirs` commands take a ticket on arrival;
/// the newest ticket that arrived wins from its arrival, even while a newer
/// list is waiting for `walks`. Walks are serialized by `walks`, while `stop`
/// never takes `walks` and only takes `publish` briefly.
pub struct TreeWatcherSlot {
    next_ticket: AtomicU64,
    applied: AtomicU64,
    walks: Mutex<()>,
    publish: Mutex<()>,
    state: Mutex<Option<LiveTreeWatcher>>,
}

impl Default for TreeWatcherSlot {
    fn default() -> Self {
        Self::new()
    }
}

impl TreeWatcherSlot {
    pub fn new() -> Self {
        Self {
            next_ticket: AtomicU64::new(0),
            applied: AtomicU64::new(0),
            walks: Mutex::new(()),
            publish: Mutex::new(()),
            state: Mutex::new(None),
        }
    }

    /// Arrival order. Call as the first thing a command does.
    pub fn ticket(&self) -> u64 {
        self.next_ticket.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// True as soon as a stop or a newer ticket has arrived, even if that
    /// newer list is still waiting for `walks`.
    pub fn is_cancelled(&self, ticket: u64) -> bool {
        let newest = self.next_ticket.load(Ordering::SeqCst);
        ticket <= self.applied.load(Ordering::SeqCst) || ticket < newest
    }

    /// Hold the walks lock from a test to interleave an update with events.
    #[cfg(test)]
    pub fn hold_walks(&self) -> std::sync::MutexGuard<'_, ()> {
        self.walks.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(test)]
    pub fn is_active(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.is_some())
            .unwrap_or(false)
    }

    #[cfg(test)]
    pub fn update_count(&self) -> usize {
        self.state
            .lock()
            .ok()
            .and_then(|state| state.as_ref().map(|live| live.requested.len()))
            .unwrap_or(0)
    }

    /// A snapshot of the live filter state, for benchmarks of event filtering.
    #[cfg(test)]
    pub fn live_watched(&self) -> Option<Watched> {
        self.state.lock().ok().and_then(|state| {
            state.as_ref().map(|live| {
                let w = live.watched.lock().unwrap_or_else(|e| e.into_inner());
                w.clone()
            })
        })
    }

    pub fn stop(&self, ticket: u64) -> Result<(), String> {
        self.applied.fetch_max(ticket, Ordering::SeqCst);
        // Never takes `walks`: a stop must not wait for a walk.
        let _publish = self.publish.lock().map_err(|e| e.to_string())?;
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        *state = None;
        Ok(())
    }

    /// Change the live watcher to follow exactly what `req` reads.
    ///
    /// The walk happens first with the live watcher untouched and can be
    /// overtaken. Then only the difference is applied to the live watcher in
    /// one go under `publish`, so `stop` waits at most for that difference,
    /// never for a walk nor for the initial watch of a large root.
    pub fn update<F>(
        &self,
        ticket: u64,
        req: &TreeWatchRequest,
        create: F,
    ) -> Result<Vec<PathBuf>, String>
    where
        F: FnOnce(Arc<Mutex<Watched>>) -> Result<FsDebouncer, String>,
    {
        validate_within_roots(req)?;
        // No strong reference to a previous debouncer's inner watcher may stay
        // in this thread's slot: it would keep its event thread and inotify
        // descriptor alive after that debouncer was dropped.
        PENDING_INNER.with(|cell| *cell.borrow_mut() = None);
        if self.is_cancelled(ticket) {
            return Ok(Vec::new());
        }
        let _walk = self.walks.lock().map_err(|e| e.to_string())?;
        if self.is_cancelled(ticket) {
            return Ok(Vec::new());
        }
        let cancelled = || self.is_cancelled(ticket);
        let recursive = !cfg!(target_os = "linux");
        let documents: HashSet<PathBuf> = req.documents.iter().map(PathBuf::from).collect();
        let roots: Vec<PathBuf> = req.roots.iter().map(PathBuf::from).collect();
        let mut plan: Option<WatchWalk> = None;
        let mut doc_only = false;
        {
            let state = self.state.lock().map_err(|e| e.to_string())?;
            if let Some(live) = state.as_ref() {
                let gen = live.watched.lock().unwrap_or_else(|e| e.into_inner()).generation;
                if live.last_req.as_ref() == Some(req)
                    && live.last_gen == gen
                    && live.last_refused.is_empty()
                {
                    return Ok(Vec::new());
                }
                if same_watch_plan(live.last_req.as_ref(), Some(req))
                    && live.last_gen == gen
                    && live.last_refused.is_empty()
                {
                    doc_only = true;
                }
            }
        }
        if !doc_only {
            if let Some(live) = self.state.lock().map_err(|e| e.to_string())?.as_ref() {
                live.watched.lock().unwrap_or_else(|e| e.into_inner()).recent.clear();
            }
            plan = Some(watch_plan(req, &cancelled));
            if cancelled() {
                return Ok(Vec::new());
            }
        }
        // First watch of a root: build and install while holding `walks`, but
        // not `publish`, so `stop` never waits for the 60,000 OS watches.
        {
            let state = self.state.lock().map_err(|e| e.to_string())?;
            if state.is_none() {
                drop(state);
                let walk = plan.as_ref().expect("a first watch always walks");
                let watched_handle = Arc::new(Mutex::new(Watched {
                    recursive,
                    roots: roots.clone(),
                    blocked: walk.blocked.clone(),
                    exclude_dirs: walk.exclude_dirs.clone(),
                    documents: documents.clone(),
                    plans: root_plans(req),
                    ..Default::default()
                }));
                let debouncer = create(watched_handle.clone())?;
                let inner_arc = PENDING_INNER
                    .with(|cell| cell.borrow_mut().take())
                    .ok_or_else(|| "content watcher inner missing".to_string())?;
                let mut w = watched_handle.lock().unwrap_or_else(|e| e.into_inner());
                let mut inner = inner_arc.lock().unwrap_or_else(|e| e.into_inner());
                let targets = watch_targets(&walk.folders, recursive);
                let mut refused = Vec::new();
                let mut refused_set = HashSet::new();
                #[cfg(target_os = "windows")]
                let mut meta = HashMap::new();
                let (requested, _) = apply_difference(
                    &mut inner,
                    &mut w,
                    &targets,
                    &walk.blocked,
                    &mut refused,
                    &mut refused_set,
                    #[cfg(target_os = "windows")]
                    &mut meta,
                );
                let summary = summarize_refusals(&refused, &roots);
                drop(inner);
                drop(w);
                let _publish = self.publish.lock().map_err(|e| e.to_string())?;
                if self.is_cancelled(ticket) {
                    return Ok(Vec::new());
                }
                *self.state.lock().map_err(|e| e.to_string())? = Some(LiveTreeWatcher {
                    debouncer,
                    inner: inner_arc,
                    watched: watched_handle,
                    requested,
                    last_req: Some(req.clone()),
                    last_gen: 0,
                    last_refused: summary.clone(),
                    #[cfg(target_os = "windows")]
                    meta,
                });
                return Ok(summary);
            }
        }
        // A live watcher exists: apply only the difference under `publish`.
        let _publish = self.publish.lock().map_err(|e| e.to_string())?;
        if self.is_cancelled(ticket) {
            return Ok(Vec::new());
        }
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        let live = state.as_mut().ok_or_else(|| "watcher stopped".to_string())?;
        let watched_handle = live.watched.clone();
        let inner_arc = live.inner.clone();
        let mut w = watched_handle.lock().unwrap_or_else(|e| e.into_inner());
        let mut inner = inner_arc.lock().unwrap_or_else(|e| e.into_inner());
        let last_refused = if doc_only {
            let old = std::mem::replace(&mut w.documents, documents.clone());
            if !recursive {
                apply_document_diff(&mut inner, &mut w, &old, &documents);
            }
            live.last_refused.clone()
        } else {
            let walk = plan.as_ref().expect("a changed plan always walks");
            let targets = watch_targets(&walk.folders, recursive);
            let mut refused = Vec::new();
            let mut refused_set = HashSet::new();
            #[cfg(target_os = "windows")]
            let mut meta = live.meta.clone();
            let (requested, _) = apply_difference(
                &mut inner,
                &mut w,
                &targets,
                &walk.blocked,
                &mut refused,
                &mut refused_set,
                #[cfg(target_os = "windows")]
                &mut meta,
            );
            w.roots = roots.clone();
            let late: Vec<PathBuf> = w.blocked.intersection(&w.recent).cloned().collect();
            w.blocked = walk.blocked.clone();
            w.blocked.extend(late);
            w.exclude_dirs = walk.exclude_dirs.clone();
            w.documents = documents.clone();
            w.recursive = recursive;
            w.plans = root_plans(req);
            live.requested = requested;
            #[cfg(target_os = "windows")]
            {
                live.meta = meta;
            }
            let summary = summarize_refusals(&refused, &roots);
            live.last_refused = summary.clone();
            summary
        };
        let gen = w.generation;
        live.last_req = Some(req.clone());
        live.last_gen = gen;
        Ok(last_refused)
    }
}

fn root_plans(req: &TreeWatchRequest) -> Vec<RootPlan> {
    req.roots
        .iter()
        .map(PathBuf::from)
        .map(|root| RootPlan {
            include_hidden_entries: req.include_hidden_entries,
            respect_gitignore: req.respect_gitignore,
            opened: req
                .opened
                .iter()
                .filter_map(|p| relative_within(&root, Path::new(p)))
                .filter(|rel| !rel.is_empty())
                .collect(),
            root,
        })
        .collect()
}

/// Whether two requests ask for the same tree watch, ignoring the documents
/// open in tabs. Changes to those can be applied without walking the roots.
fn same_watch_plan(a: Option<&TreeWatchRequest>, b: Option<&TreeWatchRequest>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => {
            a.roots == b.roots
                && a.include_hidden_entries == b.include_hidden_entries
                && a.respect_gitignore == b.respect_gitignore
                && a.opened == b.opened
        }
        _ => false,
    }
}

/// Alter the live watch to follow `targets`. `w` and `inner` are locked by the
/// caller, in this order. A folder that the event thread watched since the walk
/// began stays, for the walk can have missed it, unless the new list closes it.
fn apply_difference(
    inner: &mut notify::RecommendedWatcher,
    w: &mut Watched,
    targets: &[(PathBuf, notify::RecursiveMode)],
    blocked: &HashSet<PathBuf>,
    refused: &mut Vec<PathBuf>,
    refused_set: &mut HashSet<PathBuf>,
    #[cfg(target_os = "windows")] meta: &mut HashMap<PathBuf, (u64, u64)>,
) -> (HashSet<PathBuf>, Vec<PathBuf>) {
    let target_set: HashSet<PathBuf> = targets.iter().map(|(p, _)| p.clone()).collect();
    let removals: Vec<PathBuf> = w
        .asked
        .difference(&target_set)
        .filter(|path| !w.recent.contains(*path) || under_any(blocked, path))
        .cloned()
        .collect();
    for path in &removals {
        let _ = notify::Watcher::unwatch(inner, path);
        w.asked.remove(path);
        w.folders.remove(path);
        w.files.retain(|_, asked| asked != path);
        w.disk_roots.retain(|(_, asked)| asked != path);
        #[cfg(target_os = "windows")]
        meta.remove(path);
    }
    let mut requested = HashSet::new();
    let mut extras = Vec::new();
    for (path, mode) in targets {
        #[cfg(target_os = "windows")]
        let fp = path_fingerprint(path);
        #[cfg(target_os = "windows")]
        let is_another = meta.get(path).copied() != fp && fp.is_some();
        #[cfg(not(target_os = "windows"))]
        let is_another = false;
        let stays = w.asked.contains(path);
        if stays && !is_another {
            requested.insert(path.clone());
            #[cfg(target_os = "windows")]
            if let Some(fp) = fp {
                meta.insert(path.clone(), fp);
            }
            continue;
        }
        if is_another {
            let _ = notify::Watcher::unwatch(inner, path);
        }
        let fresh = !stays;
        match notify::Watcher::watch(inner, path, *mode) {
            Ok(()) => {
                requested.insert(path.clone());
                // On every system: the filter lets through only what was asked for.
                w.asked.insert(path.clone());
                note_disk_root(w, path);
                if *mode == notify::RecursiveMode::NonRecursive {
                    let _ = follow_replacements(inner, w, path);
                }
                if fresh && path.is_dir() && *mode == notify::RecursiveMode::NonRecursive {
                    if let Ok(read) = std::fs::read_dir(path) {
                        for entry in read.flatten() {
                            extras.push(entry.path());
                        }
                    }
                }
            }
            Err(_) => {
                w.asked.remove(path);
                if std::fs::symlink_metadata(path).is_ok() && refused_set.insert(path.clone()) {
                    refused.push(path.clone());
                }
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(fp) = fp {
            meta.insert(path.clone(), fp);
        }
    }
    (requested, extras)
}

/// Apply only the documents that came and went. On Windows and macOS the
/// recursive root watch already covers them, so the system is asked for
/// nothing.
fn apply_document_diff(
    inner: &mut notify::RecommendedWatcher,
    w: &mut Watched,
    old: &HashSet<PathBuf>,
    new: &HashSet<PathBuf>,
) {
    for doc in old.difference(new) {
        w.files.retain(|_, asked| asked != doc);
        if w.asked.remove(doc) {
            let _ = notify::Watcher::unwatch(inner, doc);
        }
    }
    // A folder watched only for its documents goes with the last one. One that the
    // tree reads stays.
    let needed: HashSet<PathBuf> =
        w.files.keys().filter_map(|real| real.parent().map(Path::to_path_buf)).collect();
    let dropped: Vec<PathBuf> = w.folders.difference(&needed).cloned().collect();
    for folder in dropped {
        w.folders.remove(&folder);
        if !w.asked.contains(&folder) {
            let _ = notify::Watcher::unwatch(inner, &folder);
        }
    }
    for doc in new.difference(old) {
        if doc.symlink_metadata().is_ok()
            && notify::Watcher::watch(inner, doc, notify::RecursiveMode::NonRecursive).is_ok()
        {
            w.asked.insert(doc.clone());
        }
        let _ = follow_replacements(inner, w, doc);
    }
}

/// Which OS watches to install for `folders` (D2). On Linux every read folder
/// gets its own non-recursive watch; on Windows and macOS one recursive watch
/// per root covers all of them (a root inside another root adds none, and a
/// document in no root gets one of its own).
pub fn watch_targets(folders: &[PathBuf], recursive: bool) -> Vec<(PathBuf, notify::RecursiveMode)> {
    if !recursive {
        return folders
            .iter()
            .cloned()
            .map(|p| (p, notify::RecursiveMode::NonRecursive))
            .collect();
    }
    let ancestors: HashSet<&Path> = folders.iter().map(|p| p.as_path()).collect();
    folders
        .iter()
        .filter(|p| !p.ancestors().skip(1).any(|a| ancestors.contains(a)))
        .map(|p| (p.clone(), notify::RecursiveMode::Recursive))
        .collect()
}

/// Which file or folder the system watches for `path`, or `None` when it
/// is gone. For a file, Windows watches its folder: a save that replaces
/// the file changes nothing there.
#[cfg(target_os = "windows")]
fn path_fingerprint(path: &Path) -> Option<(u64, u64)> {
    #[cfg(windows)]
    let path = if path.is_dir() { path } else { path.parent()? };
    crate::safe_write::place_on_disk(path)
}

/// What the event handler did besides forwarding events.
#[derive(Default)]
pub struct EventOutcome {
    pub extras: Vec<PathBuf>,
    /// True when a `.gitignore` or `.git/info/exclude` changed and the roots
    /// need one rewalk (coalesced by the worker thread).
    pub rules_changed: bool,
}

/// One event handler for all systems (D3/D4/D5). Linux follows each folder
/// with a non-recursive watch; Windows and macOS watch each root recursively
/// and only maintain the blocked set here. A folder made inside a closed
/// folder does nothing; a folder made in a readable folder is decided alone.
pub fn handle_event(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    event: &notify::Event,
) -> EventOutcome {
    use notify::event::{EventKind, ModifyKind, RenameMode};

    let mut outcome = EventOutcome::default();
    if event.need_rescan() {
        outcome.rules_changed = true;
        return outcome;
    }
    let create_like = matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To))
    ) || (cfg!(target_os = "macos")
        && matches!(event.kind, EventKind::Modify(ModifyKind::Name(RenameMode::Any))));
    let remove_self = matches!(event.kind, EventKind::Remove(_));
    let rename_away = matches!(event.kind, EventKind::Modify(ModifyKind::Name(RenameMode::From)))
        || (cfg!(target_os = "macos")
            && matches!(event.kind, EventKind::Modify(ModifyKind::Name(RenameMode::Any))));
    // A change of ignore rules is relevant only outside closed folders;
    // `.git/info/exclude` always counts, even though `.git` is closed.
    // Check it before the kind filter: editing an existing rule file is a
    // plain `Modify(Data)` event, not a create or a remove.
    if is_content_change(&event.kind) {
        for path in &event.paths {
            let asked_path = if watched.disk_roots.is_empty() {
                path.clone()
            } else {
                rewrite_asked(path, &watched.disk_roots).unwrap_or_else(|| path.clone())
            };
            if is_ignore_rule_file(&asked_path)
                && (is_exclude_file(&asked_path) || !watched.in_closed_folder(&asked_path))
            {
                outcome.rules_changed = true;
            }
        }
    }
    if !create_like && !remove_self && !rename_away {
        return outcome;
    }

    for path in &event.paths {
        let asked_path = if watched.disk_roots.is_empty() {
            path.clone()
        } else {
            rewrite_asked(path, &watched.disk_roots).unwrap_or_else(|| path.clone())
        };
        let is_dir = path.symlink_metadata().map(|m| m.is_dir()).unwrap_or(false);
        if create_like && is_dir {
            // D3: a folder made inside a closed folder does nothing.
            if watched.in_closed_folder(&asked_path) {
                continue;
            }
            if let Some(plan) = watched.plan_for(&asked_path).cloned() {
                watched.generation += 1;
                outcome.extras.extend(watch_new_folder(inner, watched, &asked_path, &plan));
            }
        } else if create_like && watched.documents.contains(&asked_path) {
            sync_document_watches(inner, watched, &asked_path);
        }
        // On Linux and Windows `RenameMode::From` is a definite rename away;
        // on macOS `Name(Any)` can be either, so check whether it still exists.
        let away = rename_away && (cfg!(not(target_os = "macos")) || !is_dir);
        if (remove_self || away) && !watched.documents.contains(&asked_path) {
            // D4: for a path that is not watched, nothing. For Remove, only
            // itself — what was inside had its own event.
            if !watched.asked.contains(&asked_path)
                && !watched.folders.contains(&asked_path)
                && !watched.blocked.contains(&asked_path)
                && !watched.exclude_dirs.contains(&asked_path)
            {
                continue;
            }
            watched.generation += 1;
            drop_watched(inner, watched, &asked_path, away);
        }
    }
    outcome
}

/// Drop one path, and on a rename away everything inside it. Documents stay:
/// the page still asks for them while they are open in a tab (D5).
fn drop_watched(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    path: &Path,
    subtree: bool,
) {
    let gone = |p: &Path| if subtree { p.starts_with(path) } else { p == path };
    if subtree {
        let paths: Vec<PathBuf> = watched.asked.iter().filter(|p| gone(p)).cloned().collect();
        for p in &paths {
            let _ = notify::Watcher::unwatch(inner, p);
        }
        watched.asked.retain(|p| !gone(p));
        watched.folders.retain(|p| !gone(p));
        watched.blocked.retain(|p| !gone(p));
        watched.exclude_dirs.retain(|p| !gone(p));
        watched.files.retain(|real, asked| !gone(real) && !gone(asked));
    } else {
        if watched.asked.remove(path) || watched.folders.contains(path) {
            let _ = notify::Watcher::unwatch(inner, path);
        }
        watched.folders.remove(path);
        watched.blocked.remove(path);
        watched.exclude_dirs.remove(path);
        watched.files.remove(path);
        watched.files.retain(|_, asked| asked != path);
    }
}

/// A change of a `.gitignore` or of `.git/info/exclude` changes what is read.
fn is_ignore_rule_file(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()) == Some(".gitignore") || is_exclude_file(path)
}

fn is_exclude_file(path: &Path) -> bool {
    name_of(path.parent().and_then(|p| p.parent())) == Some(".git")
        && name_of(path.parent()) == Some("info")
        && path.file_name().and_then(|n| n.to_str()) == Some("exclude")
}

fn name_of(path: Option<&Path>) -> Option<&str> {
    path.and_then(|p| p.file_name()).and_then(|n| n.to_str())
}

/// Re-walk every root after a burst of ignore-rule changes, once.
pub fn rewalk_watches(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
) -> Vec<PathBuf> {
    watched.rewalks += 1;
    watched.recent.clear();
    watched.generation += 1;
    let plans = watched.plans.clone();
    let mut plan = WatchWalk::default();
    let mut folders_set = HashSet::new();
    for p in &plans {
        let found = read_watch_folders(
            &p.root,
            p.include_hidden_entries,
            p.respect_gitignore,
            &p.opened,
            &|| false,
        );
        for folder in found.folders {
            plan.add_folder(folder, &mut folders_set);
        }
        plan.blocked.extend(found.blocked);
        plan.exclude_dirs.extend(found.exclude_dirs);
    }
    for doc in watched.documents.clone() {
        plan.add_folder(doc, &mut folders_set);
    }
    let exclude = std::mem::take(&mut plan.exclude_dirs);
    for info in &exclude {
        plan.add_folder(info.clone(), &mut folders_set);
    }
    watched.blocked = std::mem::take(&mut plan.blocked);
    watched.exclude_dirs = exclude;
    let (extras, _) = sync_watches(inner, watched, &plan.folders, watched.recursive);
    extras
}

/// Add and remove OS watches to match `desired`. Returns paths found in newly
/// watched folders, so nothing that appeared before the watch attached is lost.
fn sync_watches(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    desired: &[PathBuf],
    recursive: bool,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut extras = Vec::new();
    let mut refused = Vec::new();
    let targets = watch_targets(desired, recursive);
    let target_set: HashSet<PathBuf> = targets.iter().map(|(p, _)| p.clone()).collect();
    let removals: Vec<PathBuf> = watched.asked.difference(&target_set).cloned().collect();
    for path in removals {
        watched.asked.remove(&path);
        watched.files.retain(|_, a| a != &path);
        watched.folders.remove(&path);
        watched.disk_roots.retain(|(_, asked)| asked != &path);
        let _ = notify::Watcher::unwatch(inner, &path);
    }
    for (path, mode) in targets {
        // MASK_ADD merges without losing events; unwatching a staying path
        // would emit a removal event and could start a rewalk loop.
        let fresh = !watched.asked.contains(&path);
        if fresh {
            if notify::Watcher::watch(inner, &path, mode).is_ok() {
                watched.asked.insert(path.clone());
                note_disk_root(watched, &path);
                if !recursive {
                    let _ = follow_replacements(inner, watched, &path);
                }
                if !recursive && path.is_dir() {
                    if let Ok(read) = std::fs::read_dir(&path) {
                        for entry in read.flatten() {
                            extras.push(entry.path());
                        }
                    }
                }
            } else if std::fs::symlink_metadata(&path).is_ok() {
                refused.push(path);
            }
        }
    }
    (extras, refused)
}

/// Follow a folder that appeared after the initial walk, using the same
/// `decide_folder` and `read_folder_entries` that `read_dir` uses.
pub fn watch_new_folder(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    path: &Path,
    plan: &RootPlan,
) -> Vec<PathBuf> {
    let mut extras = Vec::new();
    let Some(rel_path) = relative_within(&plan.root, path) else {
        return extras;
    };
    if rel_path.is_empty() {
        return extras;
    }
    let opened: HashSet<&str> = plan.opened.iter().map(String::as_str).collect();
    let options = ReadDirOptions {
        include_hidden_entries: plan.include_hidden_entries,
        respect_gitignore: plan.respect_gitignore,
        opened: &[],
    };
    // The stack of the parent tells which `.gitignore` rules apply here.
    let parent_stack = ancestor_stack(&plan.root, path.parent(), plan.respect_gitignore);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let action = decide_folder(name, path, &rel_path, &options, &parent_stack, &opened);
    if !action.is_read() {
        watched.blocked.insert(path.to_path_buf());
        watched.recent.insert(path.to_path_buf());
        // A closed folder created later can still hold `.git/info/exclude`.
        if let Some(common) = git_common_dir(path) {
            let info = common.join("info");
            if info.is_dir() && watched.exclude_dirs.insert(info.clone()) && !watched.recursive
                && notify::Watcher::watch(inner, &info, notify::RecursiveMode::NonRecursive).is_ok()
            {
                watched.recent.insert(info.clone());
                watched.asked.insert(info);
            }
        }
        sync_document_watches(inner, watched, path);
        return extras;
    }
    let mut work = vec![(path.to_path_buf(), parent_stack.clone(), action)];
    while let Some((folder, stack, folder_action)) = work.pop() {
        if let Some(common) = git_common_dir(&folder) {
            let info = common.join("info");
            if info.is_dir() && watched.exclude_dirs.insert(info.clone()) && !watched.recursive
                && notify::Watcher::watch(inner, &info, notify::RecursiveMode::NonRecursive).is_ok()
            {
                watched.recent.insert(info.clone());
                watched.asked.insert(info);
            }
        }
        let fresh = !watched.recursive && !watched.asked.contains(&folder);
        if fresh
            && notify::Watcher::watch(inner, &folder, notify::RecursiveMode::NonRecursive).is_ok()
        {
            watched.asked.insert(folder.clone());
            watched.recent.insert(folder.clone());
        }
        if fresh {
            extras.push(folder.clone());
        }
        sync_document_watches(inner, watched, &folder);
        if folder_action == FolderAction::OneLevel {
            let _ = read_one_level_entries(
                &folder,
                &plan.root,
                plan.include_hidden_entries,
                &opened,
                &mut |entry| {
                    if let FolderEntry::Folder {
                        entry_path, action, ..
                    } = entry
                    {
                        match action {
                            FolderAction::OneLevel => {
                                work.push((entry_path.to_path_buf(), stack.clone(), action));
                            }
                            FolderAction::Closed | FolderAction::Hidden => {
                                watched.blocked.insert(entry_path.to_path_buf());
                        watched.recent.insert(entry_path.to_path_buf());
                                watched.recent.insert(entry_path.to_path_buf());
                            }
                            FolderAction::Walk => {}
                        }
                    }
                },
            );
            continue;
        }
        if folder_action != FolderAction::Walk {
            continue;
        }
        let child_stack = gitignore_layers(&folder, Some(stack));
        let _ = read_folder_entries(
            &folder,
            &plan.root,
            &options,
            &child_stack,
            &opened,
            &mut |entry| match entry {
                FolderEntry::Folder {
                    entry_path,
                    action,
                    stack,
                    ..
                } => match action {
                    FolderAction::Walk | FolderAction::OneLevel => {
                        work.push((entry_path.to_path_buf(), stack, action));
                    }
                    FolderAction::Closed | FolderAction::Hidden => {
                        watched.blocked.insert(entry_path.to_path_buf());
                        watched.recent.insert(entry_path.to_path_buf());
                    }
                },
                FolderEntry::File { rel_path, .. } => {
                    // A file that appeared between the folder's creation and
                    // its watch is reported on Linux; on Windows/macOS the
                    // recursive root watch already reports it.
                    if !watched.recursive {
                        extras.push(plan.root.join(rel_path));
                    }
                }
                FolderEntry::Temporary { .. } => {}
            },
        );
    }
    extras
}

/// Keep a parked document in a closed folder heard after its file or folder
/// was replaced: its helper folder watch may have died with the old folder.
fn sync_document_watches(
    inner: &mut notify::RecommendedWatcher,
    watched: &mut Watched,
    path: &Path,
) {
    if watched.recursive {
        // On Windows and macOS the recursive root watch already covers the
        // document and its folder; `documents` lets it through the filter.
        return;
    }
    for doc in watched.documents.clone() {
        if !doc.starts_with(path) {
            continue;
        }
        if let Some(parent) = doc.parent() {
            if parent.is_dir() && !watched.folders.contains(parent) {
                // The closed folder may be back before the document is.
                if notify::Watcher::watch(inner, parent, notify::RecursiveMode::NonRecursive).is_ok()
                {
                    watched.folders.insert(parent.to_path_buf());
                }
            }
        }
        if doc.symlink_metadata().is_ok() {
            // MASK_ADD merges when the watch is alive and re-attaches it when
            // the file or its closed folder was replaced.
            if notify::Watcher::watch(inner, &doc, notify::RecursiveMode::NonRecursive).is_ok() {
                watched.asked.insert(doc.clone());
            }
            if let Some(parent) = doc.parent() {
                if parent.is_dir() {
                    let _ = follow_replacements(inner, watched, &doc);
                }
            }
        }
    }
}

/// The gitignore stack of `dir`, built by walking down from `root`.
fn ancestor_stack(root: &Path, dir: Option<&Path>, _respect: bool) -> GitignoreStack {
    let mut stack = gitignore_layers(root, None);
    let Some(dir) = dir else {
        return stack;
    };
    let Ok(rel) = dir.strip_prefix(root) else {
        return stack;
    };
    let mut current = root.to_path_buf();
    for component in rel.components() {
        current.push(component);
        stack = gitignore_layers(&current, Some(stack));
    }
    stack
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::read_dir_recursive;
    use std::fs;

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "x").unwrap();
    }

    fn tree_read_folders(entries: &[crate::DirEntry], base: &Path, found: &mut Vec<PathBuf>) {
        for e in entries {
            if let (true, Some(children)) = (e.kind == "directory", &e.children) {
                found.push(base.join(&e.path));
                tree_read_folders(children, base, found);
            }
        }
    }

    /// T1/T2/T6: the folders of the watch plan are exactly the folders the
    /// tree reads, for all four option states and for opened closed folders.
    #[test]
    fn watch_plan_matches_the_folders_the_tree_reads() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        touch(&root.join("docs/a.md"));
        touch(&root.join("docs/sub/b.md"));
        touch(&root.join(".git/HEAD"));
        touch(&root.join(".git/objects/ab/blob"));
        touch(&root.join("node_modules/pkg/index.js"));
        touch(&root.join(".hidden/inside.md"));
        touch(&root.join("generated/c.md"));
        fs::write(root.join(".gitignore"), "generated/\n").unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let opened_git = root.join(".git").to_string_lossy().into_owned();
        let opened_nm = root.join("node_modules").to_string_lossy().into_owned();

        for hidden in [false, true] {
            for respect in [false, true] {
                for opened in [vec![], vec![opened_git.clone()], vec![opened_git.clone(), opened_nm.clone()]] {
                    let opts = ReadDirOptions {
                        include_hidden_entries: hidden,
                        respect_gitignore: respect,
                        opened: &opened.iter().map(|path| relative_within(&root, Path::new(path)).unwrap()).collect::<Vec<_>>(),
                    };
                    let entries = read_dir_recursive(&root, &root, &opts).unwrap();
                    let mut expected = vec![root.clone()];
                    tree_read_folders(&entries, &root, &mut expected);
                    let req = TreeWatchRequest {
                        roots: vec![root_s.clone()],
                        include_hidden_entries: hidden,
                        respect_gitignore: respect,
                        opened,
                        documents: vec![],
                    };
                    let mut actual = watch_plan(&req, &|| false).folders;
                    expected.sort();
                    actual.sort();
                    assert_eq!(actual, expected, "hidden={hidden} respect={respect}");
                }
            }
        }
    }

    /// T2: an opened closed folder is watched only as far as it was read.
    #[test]
    fn opened_closed_folder_is_watched_one_level_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        touch(&root.join(".git/HEAD"));
        touch(&root.join(".git/objects/ab/blob"));
        let git = root.join(".git").to_string_lossy().into_owned();
        let req = TreeWatchRequest {
            roots: vec![root.to_string_lossy().into_owned()],
            include_hidden_entries: true,
            opened: vec![git],
            ..Default::default()
        };
        let folders = watch_plan(&req, &|| false).folders;
        assert!(folders.contains(&root));
        assert!(folders.contains(&root.join(".git")));
        assert!(!folders.contains(&root.join(".git/objects")));
    }

    /// T6: a `.gitignore` or `.git/info/exclude` change alters the watch plan.
    #[test]
    fn watch_plan_follows_gitignore_and_info_exclude() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        touch(&root.join("generated/a.md"));
        touch(&root.join("kept/a.md"));
        let ignore = root.join(".gitignore");
        let req = || TreeWatchRequest {
            roots: vec![root.to_string_lossy().into_owned()],
            respect_gitignore: true,
            ..Default::default()
        };
        fs::write(&ignore, "generated/\n").unwrap();
        assert!(!watch_plan(&req(), &|| false).folders.contains(&root.join("generated")));
        fs::write(&ignore, "").unwrap();
        assert!(watch_plan(&req(), &|| false).folders.contains(&root.join("generated")));
        fs::remove_file(&ignore).unwrap();
        touch(&root.join(".git/info/exclude"));
        fs::write(root.join(".git/info/exclude"), "kept/\n").unwrap();
        assert!(!watch_plan(&req(), &|| false).folders.contains(&root.join("kept")));
    }

    /// Input and response: the page can only ask for what is under an open root.
    #[test]
    fn opened_and_documents_outside_roots_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir(&root).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let outside = dir.path().join("other/a.md").to_string_lossy().into_owned();
        let sibling_prefix = format!("{root_s}2/a.md");
        assert!(validate_within_roots(&TreeWatchRequest {
            roots: vec![root_s.clone()],
            opened: vec![outside.clone()],
            ..Default::default()
        }).is_err());
        assert!(validate_within_roots(&TreeWatchRequest {
            roots: vec![root_s.clone()],
            documents: vec![sibling_prefix],
            ..Default::default()
        }).is_err());
        assert!(validate_within_roots(&TreeWatchRequest {
            roots: vec![root_s.clone()],
            opened: vec![format!("{root_s}/../other")],
            ..Default::default()
        }).is_err());
        assert!(validate_within_roots(&TreeWatchRequest {
            roots: vec![root_s.clone()],
            opened: vec![format!("{root_s}/.git")],
            documents: vec![format!("{root_s}/docs/a.md")],
            ..Default::default()
        }).is_ok());
    }

    /// T4/T5: on Windows and macOS the Rust filter stops events from inside a
    /// closed folder, lets the closed folder itself through, and lets an open
    /// document inside the closed folder through.
    #[test]
    fn filter_drops_closed_folder_except_itself_and_open_document() {
        use notify::event::{CreateKind, Event, EventKind};
        let git = PathBuf::from("/ws/.git");
        let doc = PathBuf::from("/ws/.git/notes.md");
        let other = PathBuf::from("/ws/.git/HEAD");
        let w = Watched {
            asked: HashSet::from([PathBuf::from("/ws"), doc.clone()]),
            blocked: HashSet::from([git.clone()]),
            documents: HashSet::from([doc.clone()]),
            ..Default::default()
        };
        let kind = EventKind::Create(CreateKind::Any);
        let filtered = |p: PathBuf| w.filter(Event::new(kind).add_path(p)).map(|e| e.paths);
        assert_eq!(filtered(other), None, "closed folder contents must stop in Rust");
        assert_eq!(filtered(doc.clone()), Some(vec![doc]), "parked document must still be heard");
        assert_eq!(
            filtered(git.clone()),
            Some(vec![git]),
            "the closed folder itself going away or renamed still counts",
        );
    }

    /// Files that already exist when a new folder's watch attaches are
    /// reported, so nothing that appeared in the gap is lost.
    #[cfg(target_os = "linux")]
    #[test]
    fn new_folder_reports_files_found_before_its_watch_attached() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        let fresh = root.join("docs/fresh");
        touch(&fresh.join("a.md"));
        touch(&fresh.join("sub/b.md"));
        use notify::Watcher as _;
        let mut inner = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let mut watched = Watched::default();
        let plan = RootPlan {
            root: root.clone(),
            include_hidden_entries: false,
            respect_gitignore: false,
            opened: HashSet::new(),
        };
        let extras = watch_new_folder(&mut inner, &mut watched, &fresh, &plan);
        assert!(extras.contains(&fresh.join("a.md")), "file before the watch was lost: {extras:?}");
        assert!(watched.asked.contains(&fresh), "new folder itself was not watched");
        assert!(watched.asked.contains(&fresh.join("sub")), "nested folder was not watched");
    }

    // The disk of a Mac takes no such name.
    #[cfg(target_os = "linux")]
    #[test]
    fn non_utf8_folder_names_are_not_followed_or_mangled() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir(&root).unwrap();
        let weird = OsStr::from_bytes(b"bad-\xff-dir");
        fs::create_dir(root.join(weird)).unwrap();
        touch(&root.join(weird).join("a.md"));
        let req = TreeWatchRequest {
            roots: vec![root.to_string_lossy().into_owned()],
            ..Default::default()
        };
        let folders = watch_plan(&req, &|| false).folders;
        assert!(folders.contains(&root));
        assert!(folders.contains(&root.join(weird)));
        assert_eq!(folders.len(), 2);
    }

    /// C5: on Windows and macOS the recursive root watch reports everything,
    /// so a folder made while the app is open (`.git`, `node_modules`) must
    /// join `blocked` before its events reach the page. The functions the
    /// non-Linux event thread calls compile and run on every system.
    #[test]
    fn new_closed_folder_is_blocked_after_recompute() {
        use notify::event::{CreateKind, Event, EventKind};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir(&root).unwrap();
        let plans = vec![RootPlan {
            root: root.clone(),
            include_hidden_entries: false,
            respect_gitignore: true,
            opened: HashSet::new(),
        }];
        let mut w = Watched {
            asked: HashSet::from([root.clone()]),
            plans: plans.clone(),
            recursive: true,
            ..Default::default()
        };
        assert!(!w.blocked.contains(&root.join(".git")));

        // A clone and an install while the app is open: the recursive
        // (Windows/macOS) watch decides each new folder in the event handler.
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        use notify::Watcher as _;
        let mut inner =
            notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        for path in [root.join(".git"), root.join("node_modules")] {
            let event = Event::new(EventKind::Create(CreateKind::Folder)).add_path(path);
            let out = handle_event(&mut inner, &mut w, &event);
            assert!(!out.rules_changed, "a new closed folder must not re-walk the roots");
        }
        assert!(w.in_closed_folder(&root.join(".git/HEAD")));
        assert!(w.in_closed_folder(&root.join("node_modules/pkg/index.js")));
        let inside = Event::new(EventKind::Create(CreateKind::File))
            .add_path(root.join("node_modules/pkg/index.js"));
        assert_eq!(w.filter(inside), None, "events from a new closed folder must stop in Rust");
        let itself = Event::new(EventKind::Create(CreateKind::Folder)).add_path(root.join(".git"));
        assert_eq!(
            w.filter(itself).map(|e| e.paths),
            Some(vec![root.join(".git")]),
            "the closed folder itself still counts",
        );
    }


    /// D2: one non-recursive watch per readable folder on Linux, one recursive
    /// watch per root on Windows/macOS (nested roots add none).
    #[test]
    fn corr_d2_watch_targets_recursive_vs_not() {
        let root = PathBuf::from("/ws");
        let nested_root = root.join("inner");
        let mut folders = vec![root.clone(), nested_root.clone()];
        for r in 0..2 {
            let base = PathBuf::from(format!("/ws-{r}"));
            folders.push(base.clone());
            for i in 0..30_000 {
                folders.push(base.join(format!("src-{i:05}")));
            }
        }
        let linux = watch_targets(&folders, false);
        assert_eq!(linux.len(), 60_004);
        assert!(linux.iter().all(|(_, m)| *m == notify::RecursiveMode::NonRecursive));
        let other = watch_targets(&folders, true);
        assert_eq!(other.len(), 3, "nested roots and children add no watch: {other:?}");
        assert!(other.iter().all(|(_, m)| *m == notify::RecursiveMode::Recursive));
        let mut standalone = vec![PathBuf::from("/elsewhere/a.md")];
        standalone.extend(other.iter().map(|(p, _)| p.clone()));
        assert_eq!(watch_targets(&standalone, true).len(), 4, "a document in no root gets its own watch");
    }

    /// D4: 10,000 file removals must not clone `asked` (60,000 folders).
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d4_removal_of_files_is_constant_time() {
        use notify::event::{Event, EventKind, RemoveKind};
        use notify::Watcher as _;
        let root = PathBuf::from("/ws");
        let mut asked = HashSet::new();
        for i in 0..60_000 {
            asked.insert(root.join(format!("folder-{i:05}")));
        }
        let mut watched = Watched { asked, ..Default::default() };
        let mut inner = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let start = std::time::Instant::now();
        for i in 0..10_000 {
            let path = root.join(format!("folder-{:05}/file-{i}.md", i % 100));
            handle_event(&mut inner, &mut watched,
                &Event::new(EventKind::Remove(RemoveKind::File)).add_path(path));
        }
        let elapsed = start.elapsed();
        println!("D4 10,000 removed files: {elapsed:?}");
        assert!(elapsed < std::time::Duration::from_millis(500), "removal copied asked: {elapsed:?}");
    }

    /// D4: a folder with 5,000 folders inside renamed away.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d4_folder_renamed_away_with_5000_folders() {
        use notify::event::{Event, EventKind, ModifyKind, RenameMode};
        use notify::Watcher as _;
        let root = PathBuf::from("/ws");
        let branch = root.join("branch");
        let mut asked = HashSet::from([root.clone(), branch.clone()]);
        for i in 0..5_000 {
            asked.insert(branch.join(format!("sub-{i:04}")));
        }
        for i in 0..55_000 {
            asked.insert(root.join(format!("other-{i:05}")));
        }
        let mut watched = Watched { asked, ..Default::default() };
        let mut inner = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let start = std::time::Instant::now();
        handle_event(&mut inner, &mut watched,
            &Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::From))).add_path(branch.clone()));
        let elapsed = start.elapsed();
        println!("D4 folder with 5,000 folders renamed away: {elapsed:?}");
        assert!(elapsed < std::time::Duration::from_millis(500), "rename took {elapsed:?}");
        assert!(!watched.asked.contains(&branch) && !watched.asked.contains(&branch.join("sub-0000")));
        assert!(watched.asked.contains(&root.join("other-00000")));
    }

    /// D8: one notice per root, not one in total.
    #[test]
    fn corr_d8_summarize_refusals_one_per_root() {
        let roots = vec![PathBuf::from("/ws-1"), PathBuf::from("/ws-2")];
        let mut refused = Vec::new();
        for root in &roots {
            for i in 0..20 {
                refused.push(root.join(format!("locked-{i:02}")));
            }
        }
        assert_eq!(summarize_refusals(&refused, &roots), roots);
    }

    /// D3: a new folder inside a closed folder, and a `.gitignore` inside one,
    /// do nothing; a folder in a readable part is decided alone with what is
    /// inside it.
    /// The walk can miss a folder that came while it ran: it stays, unless the new
    /// list closes it.
    #[test]
    fn a_folder_that_came_during_the_walk_stays_unless_it_is_closed() {
        use notify::Watcher as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let late = root.join("late");
        fs::create_dir(&late).unwrap();
        for closed in [false, true] {
            let mut inner =
                notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
            let mut watched = Watched {
                asked: HashSet::from([root.clone(), late.clone()]),
                recent: HashSet::from([late.clone()]),
                ..Default::default()
            };
            let blocked = if closed { HashSet::from([late.clone()]) } else { HashSet::new() };
            apply_difference(
                &mut inner,
                &mut watched,
                &watch_targets(std::slice::from_ref(&root), false),
                &blocked,
                &mut Vec::new(),
                &mut HashSet::new(),
                #[cfg(target_os = "windows")]
                &mut HashMap::new(),
            );
            assert_eq!(watched.asked.contains(&late), !closed, "closed: {closed}");
            assert!(watched.asked.contains(&root));
        }
    }

    /// On Windows and macOS there is one recursive watch: the filter must know its root,
    /// or it lets no event through.
    #[test]
    fn a_recursive_watch_lets_the_events_of_its_root_through() {
        use notify::Watcher as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut inner = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let mut watched = Watched { recursive: true, ..Default::default() };
        let targets = watch_targets(&[root.clone(), root.join("docs")], true);
        apply_difference(
            &mut inner,
            &mut watched,
            &targets,
            &HashSet::new(),
            &mut Vec::new(),
            &mut HashSet::new(),
            #[cfg(target_os = "windows")]
            &mut HashMap::new(),
        );
        assert_eq!(watched.asked, HashSet::from([root.clone()]));
        assert_eq!(watched.seen_as(root.join("docs/a.md")), Some(root.join("docs/a.md")));
        // The next list takes it out again.
        apply_difference(
            &mut inner,
            &mut watched,
            &[],
            &HashSet::new(),
            &mut Vec::new(),
            &mut HashSet::new(),
            #[cfg(target_os = "windows")]
            &mut HashMap::new(),
        );
        assert_eq!(watched.seen_as(root.join("docs/a.md")), None);
    }

    #[test]
    fn corr_d3_new_closed_folder_and_inside_ignore_do_nothing() {
        use notify::event::{CreateKind, Event, EventKind};
        use notify::Watcher as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        let plan = RootPlan {
            root: root.clone(),
            include_hidden_entries: false,
            respect_gitignore: true,
            opened: HashSet::new(),
        };
        for recursive in [false, true] {
            let mut watched = Watched {
                asked: HashSet::from([root.clone(), root.join("docs")]),
                blocked: HashSet::from([root.join("node_modules")]),
                plans: vec![plan.clone()],
                recursive,
                ..Default::default()
            };
            let mut inner =
                notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
            let gen = watched.generation;
            let inside = Event::new(EventKind::Create(CreateKind::Folder))
                .add_path(root.join("node_modules/pkg/new"));
            let out = handle_event(&mut inner, &mut watched, &inside);
            assert!(!out.rules_changed, "a folder inside a closed folder changed the rules");
            assert_eq!(watched.generation, gen);
            assert!(out.extras.is_empty());
            let ignore = Event::new(EventKind::Create(CreateKind::File))
                .add_path(root.join("node_modules/.gitignore"));
            let out = handle_event(&mut inner, &mut watched, &ignore);
            assert!(!out.rules_changed, "a .gitignore inside a closed folder changed the rules");
            assert_eq!(watched.generation, gen);

            // A readable folder is decided alone, with a file already inside it.
            fs::create_dir_all(root.join("docs/fresh")).unwrap();
            fs::write(root.join("docs/fresh/inside.md"), "# new\n").unwrap();
            let fresh = Event::new(EventKind::Create(CreateKind::Folder))
                .add_path(root.join("docs/fresh"));
            let out = handle_event(&mut inner, &mut watched, &fresh);
            assert!(!out.rules_changed, "a new readable folder must not re-walk the roots");
            assert_eq!(watched.generation, gen + 1);
            if !recursive {
                assert!(watched.asked.contains(&root.join("docs/fresh")));
                assert!(out.extras.contains(&root.join("docs/fresh/inside.md")));
            }
            fs::remove_dir_all(root.join("docs/fresh")).unwrap();
        }
    }

    /// D3: 10,000 folders made inside `node_modules` with 60,000 folders read.
    #[test]
    fn corr_d3_ten_thousand_folders_in_closed_folder() {
        use notify::event::{CreateKind, Event, EventKind};
        use notify::Watcher as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("node_modules/pkg/new")).unwrap();
        let mut asked = HashSet::new();
        for i in 0..60_000 {
            asked.insert(root.join(format!("read-{i:05}")));
        }
        let mut watched = Watched {
            asked,
            blocked: HashSet::from([root.join("node_modules")]),
            plans: vec![RootPlan {
                root: root.clone(),
                include_hidden_entries: false,
                respect_gitignore: true,
                opened: HashSet::new(),
            }],
            ..Default::default()
        };
        let mut inner =
            notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let start = std::time::Instant::now();
        // 10,000 folders made inside `node_modules`: the path exists as a
        // directory, as it does when notify delivers the Create event.
        let p = root.join("node_modules/pkg/new");
        for _ in 0..10_000 {
            let _ = handle_event(&mut inner, &mut watched,
                &Event::new(EventKind::Create(CreateKind::Folder)).add_path(p.clone()));
        }
        let elapsed = start.elapsed();
        println!("D3 10,000 folders in node_modules: {elapsed:?}");
        // Copying the 60,000 folders at each event takes minutes; a busy machine, half a second.
        assert!(elapsed < std::time::Duration::from_secs(5), "event thread took {elapsed:?}");
        assert_eq!(watched.rewalks, 0);
    }

    /// D3: rename events of every system count — Windows From/To, macOS
    /// Name(Any), Linux To/From.
    #[test]
    fn corr_d3_rename_kinds_all_count() {
        use notify::event::{Event, EventKind, ModifyKind, RenameMode};
        use notify::Watcher as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs/moved-in/inside")).unwrap();
        let mut watched = Watched {
            asked: HashSet::from([root.clone(), root.join("docs")]),
            plans: vec![RootPlan {
                root: root.clone(),
                include_hidden_entries: false,
                respect_gitignore: false,
                opened: HashSet::new(),
            }],
            ..Default::default()
        };
        let mut inner =
            notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let moved = root.join("docs/moved-in");
        for kind in [
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
        ] {
            let _ = handle_event(&mut inner, &mut watched, &Event::new(kind).add_path(moved.clone()));
            assert!(watched.asked.contains(&moved), "rename kind {kind:?} was ignored");
            assert!(watched.asked.contains(&moved.join("inside")));
        }
    }

    /// G3: two roots with one refused folder each must both be told.
    #[test]
    fn corr_g3_summarize_refusals_two_roots_one_each() {
        let roots = vec![PathBuf::from("/ws-1"), PathBuf::from("/ws-2")];
        let refused = vec![roots[0].join("locked"), roots[1].join("locked")];
        assert_eq!(summarize_refusals(&refused, &roots), refused);
        let mut many = refused.clone();
        many.push(roots[0].join("locked-2"));
        assert_eq!(summarize_refusals(&many, &roots), vec![roots[0].clone(), roots[1].join("locked")]);
    }
}
