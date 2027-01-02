//! The chats of the assistant, one file each in `<app_data_dir>/chats` (MRK-264).
//!
//! The text is the text of the page: Rust does not read what is in it, and never deletes
//! a chat by itself. What the page cannot understand it sets aside before it writes over it.
//! Only the webview `main` may call these commands, and no error has a path of the person
//! in it. A link in the place of the folder, or of a chat, is refused. One above the folder
//! is the choice of the person, who can keep the data of the app on another disk.
use std::{fs, io::ErrorKind, path::PathBuf};
use tauri::{Manager, Runtime};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use crate::file_queue::{Place, GONE};

const MAIN: &str = "main";
const NOT_MAIN: &str = "Only the main window can use the chat files";
/// The folder or the file is a link: nothing is read or written through it.
const FOLDER_LINK: &str = "the chats folder is a link";
const FILE_LINK: &str = "the chat file is a link";
const NOT_FOLDER: &str = "the chats folder is not a folder";
/// A name the commands were given that is not one.
const BAD_NAME: &str = "bad chat name";
const SUFFIX: &str = ".json";
/// What `chats_set_aside` puts between the name and the number.
const SET_ASIDE: &str = ".set-aside-";
/// A chat file larger than this is not read, so it is not written either.
const MAX_BYTES: u64 = 32 * 1024 * 1024;
const TOO_LARGE: &str = "the chat is too large";

/// A name the page may address a chat by: `index`, or `chat-` and 1 to 80
/// characters of `a-z`, `0-9` and `-`. The allowed set is ascii, so the byte
/// length is the character length.
fn name_ok(name: &str) -> bool {
    if name == "index" {
        return true;
    }
    match name.strip_prefix("chat-") {
        Some(rest) => {
            !rest.is_empty()
                && rest.len() <= 80
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        }
        None => false,
    }
}

/// `<app_data_dir>/chats`.
fn folder_of<R: Runtime, M: Manager<R>>(manager: &M) -> Result<PathBuf, String> {
    let dir = manager.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("chats"))
}

/// The caller may reach the chats at all: only the webview `main`.
fn only_main<R: Runtime>(webview: &tauri::Webview<R>) -> Result<(), String> {
    if webview.label() != MAIN {
        return Err(NOT_MAIN.to_owned());
    }
    Ok(())
}

/// The names of the chats that are there, whether their files can be read or not. No
/// folder yet is an empty answer; this creates nothing and changes nothing. What has no
/// name of a chat (a set-aside, a leftover of a cut save, anything that a person put
/// there) is not one. A listing that stops in the middle is an error: the page would take
/// a chat that is missing in it for one that does not exist.
pub(crate) fn list_at(folder: &std::path::Path) -> Result<Vec<String>, String> {
    match fs::symlink_metadata(folder) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
        Ok(found) if found.is_symlink() => return Err(FOLDER_LINK.to_owned()),
        Ok(found) if !found.is_dir() => return Err(NOT_FOLDER.to_owned()),
        Ok(_) => {}
    }
    let entries = fs::read_dir(folder).map_err(|e| e.to_string())?;
    chats_among(entries.map(|entry| entry.map(|entry| entry.file_name()))).map_err(|e| e.to_string())
}

fn chats_among(
    files: impl Iterator<Item = std::io::Result<std::ffi::OsString>>,
) -> std::io::Result<Vec<String>> {
    let mut names = vec![];
    for file in files {
        let file = file?;
        let name = file.to_str().and_then(|file| file.strip_suffix(SUFFIX));
        names.extend(name.filter(|name| name_ok(name)).map(str::to_owned));
    }
    names.sort();
    Ok(names)
}

/// The text of one chat, or nothing when it is not there. One at a time: all of them in
/// one answer can be more than the page is able to take. A file that cannot be read (no
/// permission, not UTF-8, larger than 32 MB, a link, a folder) is an error, so the page
/// does not take it for an empty one.
pub(crate) fn read_at(folder: &std::path::Path, name: &str) -> Result<Option<String>, String> {
    if !name_ok(name) {
        return Err(BAD_NAME.to_owned());
    }
    let path = chat_file(folder, name);
    for (path, link) in [(folder, FOLDER_LINK), (path.as_path(), FILE_LINK)] {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
            Ok(found) if found.is_symlink() => return Err(link.to_owned()),
            Ok(found) if found.is_file() && found.len() > MAX_BYTES => {
                return Err(TOO_LARGE.to_owned())
            }
            Ok(_) => {}
        }
    }
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        // Gone in the middle of the read.
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// The folder, there and 0700, or made so. A folder that is a link is an
/// error: nothing is written through it.
fn folder_ready(folder: &std::path::Path) -> Result<(), String> {
    match fs::symlink_metadata(folder) {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        }
        Err(e) => return Err(e.to_string()),
        Ok(found) if found.is_symlink() => return Err(FOLDER_LINK.to_owned()),
        Ok(found) if !found.is_dir() => return Err(NOT_FOLDER.to_owned()),
        Ok(_) => {}
    }
    #[cfg(unix)]
    fs::set_permissions(folder, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    Ok(())
}

/// `folder/<name>.json`.
fn chat_file(folder: &std::path::Path, name: &str) -> PathBuf {
    folder.join(format!("{name}{SUFFIX}"))
}

/// The file that a call is about, for its turn in the queue. A name that is not one of a
/// chat takes the turn of a file that no chat has: its command refuses it.
pub(crate) fn place_of<R: Runtime, M: Manager<R>>(manager: &M, name: &str) -> Option<PathBuf> {
    let name = if name_ok(name) { name } else { "refused" };
    Some(chat_file(&folder_of(manager).ok()?, name))
}

/// Put `text` in `<name>.json` whole or not at all, making the folder when it
/// is not there (0700, and 0600 on the file, also on one made before with
/// other permissions). One write at a time for a name: the place is that of
/// the command, and the last one asked for wins. A delete that came first is
/// not undone: the turn says the file is gone and the write does not come.
pub(crate) async fn write_at(
    folder: PathBuf,
    place: Place,
    name: String,
    text: String,
) -> Result<(), String> {
    if !name_ok(&name) {
        return Err(BAD_NAME.to_owned());
    }
    if text.len() as u64 > MAX_BYTES {
        return Err(TOO_LARGE.to_owned());
    }
    place
        .run(move |turn| {
            // The chat was deleted before this write came: it must not come back.
            if turn.gone {
                return Err(GONE.to_owned());
            }
            folder_ready(&folder)?;
            let path = chat_file(&folder, &name);
            if fs::symlink_metadata(&path).is_ok_and(|found| found.is_symlink()) {
                return Err(FILE_LINK.to_owned());
            }
            crate::safe_write::write_beside_copies(&path, text.as_bytes(), || {
                turn.wait_for_copies()
            })
            .map_err(|e| e.to_string())?;
            #[cfg(unix)]
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
}

/// Take `<name>.json` away. One that is not there — file or folder — is a
/// success, and nothing is made. A folder that is a link is an error: the
/// delete would follow the folder through it.
pub(crate) async fn delete_at(folder: PathBuf, place: Place, name: String) -> Result<(), String> {
    if !name_ok(&name) {
        return Err(BAD_NAME.to_owned());
    }
    place
        .run(move |_| match fs::symlink_metadata(&folder) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
            Ok(found) if found.is_symlink() => Err(FOLDER_LINK.to_owned()),
            Ok(_) => match fs::remove_file(chat_file(&folder, &name)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            },
        })
        .await
}

/// Give `<name>.json` the name `<name>.set-aside-<n>.json`, with the first
/// free `n`, never over another: the page calls this before it writes over a
/// file it could not understand. A file that is not there is a success, for
/// there is nothing to set aside; a link is set aside by its name, as a
/// rename does not write through it. `list_at` does not answer these names.
pub(crate) async fn set_aside_at(
    folder: PathBuf,
    place: Place,
    name: String,
) -> Result<(), String> {
    if !name_ok(&name) {
        return Err(BAD_NAME.to_owned());
    }
    place
        .run(move |_| {
            match fs::symlink_metadata(&folder) {
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(e.to_string()),
                Ok(found) if found.is_symlink() => return Err(FOLDER_LINK.to_owned()),
                Ok(_) => {}
            }
            let path = chat_file(&folder, &name);
            if fs::symlink_metadata(&path).is_err_and(|e| e.kind() == ErrorKind::NotFound) {
                return Ok(());
            }
            for n in 1u32.. {
                let aside = folder.join(format!("{name}{SET_ASIDE}{n}{SUFFIX}"));
                // The first free one, never over another.
                match crate::safe_write::rename_new(&path, &aside) {
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                    answer => return answer.map_err(|e| e.to_string()),
                }
            }
            // The number ran out: no name to give.
            Err("no free set-aside name".to_owned())
        })
        .await
}

#[tauri::command]
pub(crate) async fn chats_list<R: Runtime>(
    webview: tauri::Webview<R>,
) -> Result<Vec<String>, String> {
    only_main(&webview)?;
    let folder = folder_of(&webview)?;
    tauri::async_runtime::spawn_blocking(move || list_at(&folder))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn chats_read<R: Runtime>(
    webview: tauri::Webview<R>,
    name: String,
) -> Result<Option<String>, String> {
    only_main(&webview)?;
    let folder = folder_of(&webview)?;
    tauri::async_runtime::spawn_blocking(move || read_at(&folder, &name))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn chats_write<R: Runtime>(
    place: Place,
    webview: tauri::Webview<R>,
    name: String,
    text: String,
) -> Result<(), String> {
    only_main(&webview)?;
    write_at(folder_of(&webview)?, place, name, text).await
}

#[tauri::command]
pub(crate) async fn chats_delete<R: Runtime>(
    place: Place,
    webview: tauri::Webview<R>,
    name: String,
) -> Result<(), String> {
    only_main(&webview)?;
    delete_at(folder_of(&webview)?, place, name).await
}

#[tauri::command]
pub(crate) async fn chats_set_aside<R: Runtime>(
    place: Place,
    webview: tauri::Webview<R>,
    name: String,
) -> Result<(), String> {
    only_main(&webview)?;
    set_aside_at(folder_of(&webview)?, place, name).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{future::Future, sync::mpsc, time::Duration};
    use tauri::{
        ipc::{CallbackFn, InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody},
        test::{mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };
    use tempfile::tempdir;

    /// Longer than anything here takes, so it only ends a test that hangs.
    const DEADLINE: Duration = Duration::from_secs(60);

    fn chats_of(dir: &std::path::Path) -> PathBuf {
        dir.join("chats")
    }

    fn path_of(folder: &std::path::Path, name: &str) -> PathBuf {
        folder.join(format!("{name}.json"))
    }

    /// The command of the page, on the thread of the test, as the tests of
    /// `safe_write.rs` call `write_file` (`safe_write.rs:993`).
    fn block<T: Send + 'static>(
        call: impl Future<Output = Result<T, String>> + Send + 'static,
    ) -> Result<T, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let answered = runtime.block_on(async { tokio::time::timeout(DEADLINE, call).await });
        runtime.shutdown_background();
        answered.expect("the command ends")
    }

    fn write(folder: &std::path::Path, name: &str, text: &str) -> Result<(), String> {
        let place = Place::last(&[&path_of(folder, name)]);
        block(write_at(
            folder.to_path_buf(),
            place,
            name.to_owned(),
            text.to_owned(),
        ))
    }

    fn delete(folder: &std::path::Path, name: &str) -> Result<(), String> {
        let place = Place::last(&[&path_of(folder, name)]);
        block(delete_at(folder.to_path_buf(), place, name.to_owned()))
    }

    fn set_aside(folder: &std::path::Path, name: &str) -> Result<(), String> {
        let place = Place::last(&[&path_of(folder, name)]);
        block(set_aside_at(folder.to_path_buf(), place, name.to_owned()))
    }

    /// What a page that lists the chats and reads each one has in the end.
    #[derive(Default)]
    struct ChatFiles {
        files: Vec<ChatFile>,
        unreadable: Vec<String>,
    }

    struct ChatFile {
        name: String,
        text: String,
    }

    fn read_all(folder: &std::path::Path) -> Result<ChatFiles, String> {
        let mut answer = ChatFiles::default();
        for name in list_at(folder)? {
            match read_at(folder, &name) {
                Ok(text) => answer.files.push(ChatFile { name, text: text.expect("it is listed") }),
                Err(_) => answer.unreadable.push(name),
            }
        }
        Ok(answer)
    }

    fn names_of(answer: &ChatFiles) -> Vec<String> {
        answer.files.iter().map(|f| f.name.clone()).collect()
    }

    fn listed(folder: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(folder)
            .map(|listing| {
                listing
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[cfg(unix)]
    fn mode(path: &std::path::Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    fn set_mode(path: &std::path::Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    fn spawn_call<T: Send + 'static>(
        call: impl Future<Output = Result<T, String>> + Send + 'static,
    ) -> tauri::async_runtime::JoinHandle<Result<T, String>> {
        tauri::async_runtime::spawn(call)
    }

    fn finish<T: Send + 'static>(
        call: tauri::async_runtime::JoinHandle<Result<T, String>>,
    ) -> Result<T, String> {
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(DEADLINE, call)
                .await
                .expect("the command ends")
        })
        .expect("the runtime answers")
    }

    /// An operation that holds a path until this is dropped: what is asked
    /// meanwhile has all arrived before anything on that path runs (the `hold`
    /// of `file_queue.rs:749`).
    struct Held(#[allow(dead_code)] mpsc::Sender<()>);

    fn hold(path: &std::path::Path) -> Held {
        let (end, ends) = mpsc::channel::<()>();
        let (started, starts) = mpsc::channel();
        let place = Place::last(&[path]);
        tauri::async_runtime::spawn(place.run(move |_| {
            started.send(()).unwrap();
            let _ = ends.recv();
            Ok(())
        }));
        starts.recv_timeout(DEADLINE).unwrap();
        Held(end)
    }

    /// A chat folder, from the test's own folder.
    fn folder_of(dir: &std::path::Path) -> PathBuf {
        chats_of(dir)
    }

    // ---- F1: chats_read ----

    #[test]
    fn a_listing_that_stops_in_the_middle_is_an_error() {
        let found = |name: &str| Ok(name.into());
        let all = chats_among([found("index.json"), found("chat-a.json")].into_iter());
        assert_eq!(all.unwrap(), ["chat-a", "index"]);
        let stopped = std::io::Error::other("the disk went away");
        let error = chats_among([found("chat-a.json"), Err(stopped), found("index.json")].into_iter());
        assert_eq!(error.unwrap_err().to_string(), "the disk went away");
    }

    /// The system refuses the listing itself.
    #[test]
    #[cfg(unix)]
    fn a_folder_that_cannot_be_listed_is_an_error() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "index", "text").unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o300)).unwrap();
        let is_refused = fs::read_dir(&folder).is_err();
        let listed = list_at(&folder);
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        // Root is refused nothing.
        assert!(listed.is_err() || !is_refused, "{listed:?}");
        assert_eq!(list_at(&folder).unwrap(), ["index"]);
    }

    #[test]
    fn no_folder_yet_is_an_empty_answer_and_a_read_creates_nothing() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        let answer = read_all(&folder).unwrap();
        assert!(
            answer.files.is_empty() && answer.unreadable.is_empty(),
            "empty answer"
        );
        assert!(!folder.exists(), "a read made no folder");
    }

    #[test]
    #[cfg(unix)]
    fn every_chat_file_comes_and_the_ones_that_cannot_be_read_are_named() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-a", "good").unwrap();
        write(&folder, "chat-e", "good too").unwrap();
        // Not UTF-8.
        fs::write(path_of(&folder, "chat-b"), b"\xff\xfe").unwrap();
        // No permission.
        fs::write(path_of(&folder, "chat-c"), "hidden").unwrap();
        set_mode(&path_of(&folder, "chat-c"), 0o000);
        // Larger than 32 MB (sparse: what is refused is the size, not the read).
        fs::write(path_of(&folder, "chat-d"), "").unwrap();
        fs::File::options()
            .write(true)
            .open(path_of(&folder, "chat-d"))
            .unwrap()
            .set_len(32 * 1024 * 1024 + 1)
            .unwrap();
        // A folder wearing a chat's name cannot be read as text.
        fs::create_dir(path_of(&folder, "chat-dir")).unwrap();
        // Not chats at all: a leftover of a cut save, a name that is not one,
        // a set-aside. None of them is answered, readable or not.
        fs::write(folder.join(".markdraw-save-x.tmp"), "x").unwrap();
        fs::write(folder.join("junk.json"), "x").unwrap();
        fs::write(folder.join("chat-z.set-aside-1.json"), "x").unwrap();
        fs::write(folder.join("notes.txt"), "x").unwrap();

        let answer = read_all(&folder).unwrap();
        assert_eq!(
            names_of(&answer),
            ["chat-a", "chat-e"],
            "the others still came"
        );
        assert_eq!(
            answer.unreadable,
            ["chat-b", "chat-c", "chat-d", "chat-dir"]
        );
        set_mode(&path_of(&folder, "chat-c"), 0o600);
    }

    #[test]
    fn a_file_of_exactly_32_megabytes_still_comes() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        fs::write(path_of(&folder, "chat-big"), "").unwrap();
        fs::File::options()
            .write(true)
            .open(path_of(&folder, "chat-big"))
            .unwrap()
            .set_len(32 * 1024 * 1024)
            .unwrap();
        let answer = read_all(&folder).unwrap();
        assert_eq!(
            names_of(&answer),
            ["chat-big"],
            "the limit itself is readable"
        );
        assert_eq!(answer.files[0].text.len(), 32 * 1024 * 1024);
    }

    #[test]
    #[cfg(unix)]
    fn a_link_is_answered_unreadable_and_never_read_through() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        let real = dir.path().join("elsewhere.txt");
        fs::write(&real, "SECRET").unwrap();
        std::os::unix::fs::symlink(&real, path_of(&folder, "chat-l")).unwrap();
        let answer = read_all(&folder).unwrap();
        assert!(answer.files.is_empty(), "nothing came through the link");
        assert_eq!(answer.unreadable, ["chat-l"]);
    }

    // ---- F2: chats_write ----

    #[test]
    fn what_is_written_comes_back_whole() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        let five_megabytes = "x".repeat(5 * 1024 * 1024);
        for text in [
            "café crème",
            "emoji 🚀🪐",
            "a\u{0}b",
            "",
            five_megabytes.as_str(),
        ] {
            write(&folder, "chat-round", text).unwrap();
            let answer = read_all(&folder).unwrap();
            assert_eq!(names_of(&answer), ["chat-round"]);
            assert_eq!(answer.files[0].text, text, "round trip");
            // The oracle: the file on the disk, read without the code under test.
            assert_eq!(
                fs::read_to_string(path_of(&folder, "chat-round")).unwrap(),
                text
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_write_makes_the_folder_0700_and_the_file_0600() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-mode", "x").unwrap();
        assert_eq!(mode(&folder), 0o700, "the folder it made");
        assert_eq!(
            mode(&path_of(&folder, "chat-mode")),
            0o600,
            "the file it wrote"
        );
    }

    #[test]
    #[cfg(unix)]
    fn permissions_are_fixed_on_a_folder_and_a_file_made_before_with_other_ones() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        set_mode(&folder, 0o755);
        fs::write(path_of(&folder, "chat-old"), "before").unwrap();
        set_mode(&path_of(&folder, "chat-old"), 0o644);
        write(&folder, "chat-old", "after").unwrap();
        assert_eq!(mode(&folder), 0o700, "the folder that was open");
        assert_eq!(
            mode(&path_of(&folder, "chat-old")),
            0o600,
            "the file that was open"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_that_is_a_link_is_refused_and_nothing_is_written_through_it() {
        let dir = tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, folder_of(dir.path())).unwrap();
        let folder = folder_of(dir.path());
        let own = dir.path().to_str().unwrap();
        let errors = [
            write(&folder, "chat-x", "x").err(),
            delete(&folder, "chat-x").err(),
            set_aside(&folder, "chat-x").err(),
            list_at(&folder).err(),
            read_at(&folder, "chat-x").err(),
        ];
        for error in errors
            .into_iter()
            .map(|e| e.expect("the link folder is an error"))
        {
            assert!(error.contains("link"), "the reason is the link: {error}");
            assert!(!error.contains(own), "no path of the person: {error}");
        }
        assert_eq!(
            listed(&real),
            Vec::<String>::new(),
            "nothing went through the link"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_file_that_is_a_link_is_not_written_through() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        let real = dir.path().join("elsewhere.txt");
        fs::write(&real, "SECRET").unwrap();
        std::os::unix::fs::symlink(&real, path_of(&folder, "index")).unwrap();
        let error = write(&folder, "index", "new").unwrap_err();
        assert!(error.contains("link"), "the reason is the link: {error}");
        assert!(
            !error.contains(dir.path().to_str().unwrap()),
            "no path of the person"
        );
        assert_eq!(
            fs::read_to_string(&real).unwrap(),
            "SECRET",
            "nothing was written through"
        );
    }

    #[test]
    fn the_last_write_asked_for_wins() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        let path = path_of(&folder, "chat-race");
        let blocker = hold(&path);
        // Asked in this order, both while nothing on the path may run.
        let first = spawn_call(write_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-race".to_owned(),
            "first".to_owned(),
        ));
        let second = spawn_call(write_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-race".to_owned(),
            "second".to_owned(),
        ));
        drop(blocker);
        finish(first).unwrap();
        finish(second).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
    }

    #[test]
    fn a_read_in_the_middle_of_a_write_sees_the_whole_old_file() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-mid", "old").unwrap();
        let blocker = hold(&path_of(&folder, "chat-mid"));
        let later = spawn_call(write_at(
            folder.clone(),
            Place::last(&[&path_of(&folder, "chat-mid")]),
            "chat-mid".to_owned(),
            "new".to_owned(),
        ));
        let answer = read_all(&folder).unwrap();
        assert_eq!(answer.files[0].text, "old", "the write had not come yet");
        drop(blocker);
        finish(later).unwrap();
        let answer = read_all(&folder).unwrap();
        assert_eq!(answer.files[0].text, "new");
    }

    #[test]
    fn an_old_file_is_replaced_in_one_step_and_a_held_handle_keeps_the_old_text() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-swap", "old").unwrap();
        let mut held = fs::File::open(path_of(&folder, "chat-swap")).unwrap();
        write(&folder, "chat-swap", "new").unwrap();
        let mut seen = String::new();
        std::io::Read::read_to_string(&mut held, &mut seen).unwrap();
        assert_eq!(seen, "old", "it is replaced, not written in place");
    }

    #[test]
    fn a_write_the_disk_refuses_keeps_the_old_file_and_names_no_path() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        // A folder wearing the chat's name: the disk refuses the replacement.
        fs::create_dir_all(path_of(&folder, "chat-full")).unwrap();
        let error = write(&folder, "chat-full", "new").unwrap_err();
        assert!(!error.is_empty(), "the reason of the system came");
        assert!(
            !error.contains(dir.path().to_str().unwrap()),
            "no path of the person: {error}"
        );
        assert!(path_of(&folder, "chat-full").is_dir(), "the old stays");
    }

    // ---- F3: chats_delete ----

    #[test]
    fn deleting_a_file_that_is_not_there_is_a_success_and_nothing_is_made() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        delete(&folder, "chat-none").unwrap();
        assert!(!folder.exists(), "a delete made no folder");
        fs::create_dir_all(&folder).unwrap();
        delete(&folder, "chat-none").unwrap();
        assert_eq!(listed(&folder), Vec::<String>::new());
    }

    #[test]
    fn a_delete_takes_the_file_away() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-gone", "x").unwrap();
        delete(&folder, "chat-gone").unwrap();
        assert!(!path_of(&folder, "chat-gone").exists());
        assert_eq!(names_of(&read_all(&folder).unwrap()), Vec::<String>::new());
    }

    #[test]
    fn a_late_write_does_not_bring_a_deleted_file_back() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-dead", "x").unwrap();
        let path = path_of(&folder, "chat-dead");
        let blocker = hold(&path);
        // Both are asked while nothing may run, the delete first: when the
        // delete takes the file, the write that is still waiting may not
        // bring it back.
        let remover = spawn_call(delete_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-dead".to_owned(),
        ));
        let writer = spawn_call(write_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-dead".to_owned(),
            "back".to_owned(),
        ));
        drop(blocker);
        finish(remover).unwrap();
        let error = finish(writer).unwrap_err();
        assert_eq!(
            error,
            crate::file_queue::GONE,
            "the same answer the page knows from `write_file` (`lib.rs:622`)"
        );
        assert!(!path.exists(), "the file stayed gone");
    }

    #[test]
    fn a_write_asked_before_a_delete_wins_and_the_delete_still_takes_the_file() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-race", "old").unwrap();
        let path = path_of(&folder, "chat-race");
        let blocker = hold(&path);
        let writer = spawn_call(write_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-race".to_owned(),
            "written".to_owned(),
        ));
        let remover = spawn_call(delete_at(
            folder.clone(),
            Place::last(&[&path]),
            "chat-race".to_owned(),
        ));
        drop(blocker);
        finish(writer).unwrap();
        finish(remover).unwrap();
        assert!(!path.exists(), "the delete was the last word");
    }

    // ---- F4: chats_set_aside ----

    #[test]
    fn a_set_aside_takes_the_first_free_name_and_never_over_another() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-side", "the text").unwrap();
        fs::write(folder.join("chat-side.set-aside-1.json"), "old one").unwrap();
        fs::write(folder.join("chat-side.set-aside-2.json"), "older two").unwrap();
        set_aside(&folder, "chat-side").unwrap();
        assert!(
            !path_of(&folder, "chat-side").exists(),
            "the file is out of the name"
        );
        assert_eq!(
            fs::read_to_string(folder.join("chat-side.set-aside-1.json")).unwrap(),
            "old one",
            "nothing it took over"
        );
        assert_eq!(
            fs::read_to_string(folder.join("chat-side.set-aside-2.json")).unwrap(),
            "older two"
        );
        assert_eq!(
            fs::read_to_string(folder.join("chat-side.set-aside-3.json")).unwrap(),
            "the text"
        );
    }

    #[test]
    fn a_set_aside_of_a_file_that_is_not_there_is_a_success() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        set_aside(&folder, "chat-none").unwrap();
        assert!(!folder.exists(), "nothing was made");
        fs::create_dir_all(&folder).unwrap();
        set_aside(&folder, "chat-none").unwrap();
        assert_eq!(listed(&folder), Vec::<String>::new());
    }

    #[test]
    fn set_aside_files_are_not_chats() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-side", "x").unwrap();
        set_aside(&folder, "chat-side").unwrap();
        let answer = read_all(&folder).unwrap();
        assert!(
            answer.files.is_empty() && answer.unreadable.is_empty(),
            "not listed"
        );
        assert!(
            folder.join("chat-side.set-aside-1.json").exists(),
            "still on the disk"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_set_aside_moves_a_link_itself_and_writes_nothing_through_it() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        let real = dir.path().join("elsewhere.txt");
        fs::write(&real, "SECRET").unwrap();
        std::os::unix::fs::symlink(&real, path_of(&folder, "chat-link")).unwrap();
        set_aside(&folder, "chat-link").unwrap();
        assert_eq!(
            fs::read_link(folder.join("chat-link.set-aside-1.json")).unwrap(),
            real,
            "the link itself took the new name"
        );
        assert_eq!(
            fs::read_to_string(&real).unwrap(),
            "SECRET",
            "nothing through the link"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_delete_of_a_link_takes_the_link_and_not_the_target() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        fs::create_dir_all(&folder).unwrap();
        let real = dir.path().join("elsewhere.txt");
        fs::write(&real, "SECRET").unwrap();
        std::os::unix::fs::symlink(&real, path_of(&folder, "chat-link")).unwrap();
        delete(&folder, "chat-link").unwrap();
        assert!(!path_of(&folder, "chat-link").exists());
        assert_eq!(
            fs::read_to_string(&real).unwrap(),
            "SECRET",
            "the target of the person stays"
        );
    }

    // ---- F5: the names ----

    #[test]
    fn a_name_that_does_not_fit_is_refused_by_every_command_and_nothing_is_touched() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "index", "kept").unwrap();
        let before = listed(&folder);
        let long = "x".repeat(10000);
        let with_eighty_one = format!("chat-{}", "x".repeat(81));
        let with_nul = "chat-a\u{0}b";
        let bad: [&str; 23] = [
            "",
            "/",
            "\\",
            "..",
            ".",
            "chat-a/b",
            "chat-a\\b",
            with_nul,
            "Chat-1",
            "INDEX",
            "index ",
            " index",
            "index.json",
            "chat-",
            "chat_x",
            "chat-Ä",
            &with_eighty_one,
            &long,
            // Devices of Windows: none can be a chat name.
            "CON",
            "con",
            "nul",
            "com1",
            "LPT9",
        ];
        let mut refusals: Vec<String> = vec![];
        for name in bad {
            for (what, answer) in [
                ("write", write(&folder, name, "x").err()),
                ("delete", delete(&folder, name).err()),
                ("set-aside", set_aside(&folder, name).err()),
                ("read", read_at(&folder, name).err()),
            ] {
                if answer.as_deref() != Some("bad chat name") {
                    refusals.push(format!("{what} `{name}`"));
                }
            }
        }
        assert!(
            refusals.is_empty(),
            "every bad name must be refused with `bad chat name`, these were not: {refusals:?}"
        );
        assert_eq!(listed(&folder), before, "nothing was touched");
    }

    #[test]
    fn a_name_that_fits_is_answered() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "index", "the index").unwrap();
        let answer = read_all(&folder).unwrap();
        assert_eq!(names_of(&answer), ["index"]);
        assert_eq!(
            fs::read_to_string(path_of(&folder, "index")).unwrap(),
            "the index"
        );
        for name in [
            "chat-1".to_owned(),
            format!("chat-{}", "a".repeat(80)),
            "chat-x-9".to_owned(),
        ] {
            write(&folder, &name, "x").unwrap_or_else(|e| panic!("`{name}` is written: {e}"));
            assert!(path_of(&folder, &name).exists());
        }
    }

    #[test]
    fn every_name_the_page_ever_made_fits() {
        // The ids of the page: `newId()` at
        // `packages/ui/src/composables/create-ai-chat-sessions.ts:169` —
        // `chat-<base36 Date.now()>-<base36 counter>`, the only maker of
        // session ids (called at :571 and :614). A base36 time is 8
        // characters from 2001 to the year 10140, the counter a few more, all
        // of `a-z`, `0-9` and `-`. Below: 2026-01-01T00:00:00Z
        // (1767225600000 ms = `mjuohs00` in base36) with counters 0, 1 and 35.
        for name in [
            "chat-mjuohs00-0",
            "chat-mjuohs00-1",
            "chat-mjuohs00-35",
            "chat-mjuohs00-z",
        ] {
            assert!(name_ok(name), "the id of the app `{name}` fits");
        }
    }

    // ---- F6: the caller ----

    /// The commands behind the same entry as in the app, in two windows, with a data
    /// folder of its own: never the one of the person who runs the tests.
    struct Page {
        _app: tauri::App<MockRuntime>,
        main: WebviewWindow<MockRuntime>,
        other: WebviewWindow<MockRuntime>,
        folder: PathBuf,
        _dir: tempfile::TempDir,
    }

    struct Answer(mpsc::Receiver<Result<serde_json::Value, String>>);
    impl Answer {
        fn get(&self) -> Result<serde_json::Value, String> {
            self.0.recv_timeout(DEADLINE).expect("the call is answered")
        }
    }

    impl Page {
        fn new() -> Self {
            let dir = tempdir().unwrap();
            let mut context = mock_context(noop_assets());
            // A whole path takes the place of the data folder that it is joined to.
            context.config_mut().identifier = dir.path().to_str().unwrap().to_owned();
            let app = mock_builder()
                .invoke_handler(crate::file_queue::in_order(tauri::generate_handler![
                    chats_list,
                    chats_read,
                    chats_write,
                    chats_delete,
                    chats_set_aside
                ]))
                .build(context)
                .unwrap();
            let folder = super::folder_of(app.handle()).unwrap();
            assert!(folder.starts_with(dir.path()), "{}", folder.display());
            let window = |label: &str| {
                WebviewWindowBuilder::new(&app, label, Default::default())
                    .build()
                    .unwrap()
            };
            let (main, other) = (window("main"), window("other"));
            Self { _app: app, main, other, folder, _dir: dir }
        }

        /// Calls a command without waiting for it, as the page does.
        fn call(
            &self,
            window: &WebviewWindow<MockRuntime>,
            command: &str,
            arguments: serde_json::Value,
        ) -> Answer {
            let (sender, answer) = mpsc::channel();
            let origin = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            window.as_ref().clone().on_message(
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
                        InvokeResponse::Ok(InvokeResponseBody::Json(text)) => {
                            Ok(serde_json::from_str(&text).unwrap())
                        }
                        InvokeResponse::Ok(_) => Err("plain answer".to_owned()),
                        InvokeResponse::Err(InvokeError(value)) => {
                            Err(value.as_str().unwrap_or_default().to_owned())
                        }
                    });
                }),
            );
            Answer(answer)
        }

        fn write(&self, name: &str, text: &str) -> Answer {
            self.call(&self.main, "chats_write", json!({ "name": name, "text": text }))
        }

        fn named(&self, command: &str, name: &str) -> Answer {
            self.call(&self.main, command, json!({ "name": name }))
        }
    }

    #[test]
    fn the_page_writes_reads_and_deletes_a_chat() {
        let page = Page::new();
        page.write("chat-1", "one").get().unwrap();
        page.write("index", "{}").get().unwrap();
        let list = || page.call(&page.main, "chats_list", json!({})).get().unwrap();
        let read = |name: &str| page.named("chats_read", name).get().unwrap();
        assert_eq!(list(), json!(["chat-1", "index"]));
        assert_eq!((read("chat-1"), read("index")), (json!("one"), json!("{}")));
        page.named("chats_delete", "chat-1").get().unwrap();
        assert_eq!(list(), json!(["index"]));
        assert_eq!(read("chat-1"), json!(null));
    }

    /// The page does not wait for one call before the next one.
    #[test]
    fn the_calls_of_the_page_are_done_in_the_order_they_came() {
        let page = Page::new();
        let path = path_of(&page.folder, "chat-1");
        let held = hold(&path);
        let calls: Vec<_> = (0..20).map(|n| page.write("chat-1", &n.to_string())).collect();
        drop(held);
        for call in calls {
            call.get().unwrap();
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "19");

        // What was set aside keeps its text, and the write that came after it is done.
        let held = hold(&path);
        let aside = page.named("chats_set_aside", "chat-1");
        let after = page.write("chat-1", "new");
        drop(held);
        aside.get().unwrap();
        after.get().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        assert_eq!(fs::read_to_string(path_of(&page.folder, "chat-1.set-aside-1")).unwrap(), "19");

        // A write on either side of a delete does not bring the chat back.
        let held = hold(&path);
        let before = page.write("chat-1", "before");
        let delete = page.named("chats_delete", "chat-1");
        let after = page.write("chat-1", "after");
        drop(held);
        before.get().unwrap();
        delete.get().unwrap();
        assert_eq!(after.get().unwrap_err(), GONE);
        assert!(!path.exists());
    }

    #[test]
    fn a_bad_name_of_the_page_is_refused_by_name() {
        let page = Page::new();
        for name in ["../index", "chat-", "chat-A", "refused", "chat-1/../../x"] {
            for call in [
                page.write(name, "x"),
                page.named("chats_delete", name),
                page.named("chats_set_aside", name),
                page.named("chats_read", name),
            ] {
                assert_eq!(call.get().unwrap_err(), BAD_NAME, "{name}");
            }
        }
        assert!(!page.folder.exists());
    }

    #[test]
    fn only_the_main_webview_may_reach_the_chats() {
        let page = Page::new();
        page.write("chat-1", "mine").get().unwrap();
        for command in ["chats_list", "chats_read", "chats_write", "chats_delete", "chats_set_aside"] {
            let asked = page.call(&page.other, command, json!({ "name": "chat-1", "text": "theirs" }));
            assert_eq!(asked.get().unwrap_err(), NOT_MAIN, "{command}");
        }
        assert_eq!(listed(&page.folder), ["chat-1.json"]);
        assert_eq!(fs::read_to_string(path_of(&page.folder, "chat-1")).unwrap(), "mine");
    }

    #[test]
    fn a_text_that_could_not_be_read_back_is_not_written() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        write(&folder, "chat-1", "old").unwrap();
        let most = "x".repeat(32 * 1024 * 1024);
        assert_eq!(write(&folder, "chat-1", &format!("{most}x")).unwrap_err(), TOO_LARGE);
        assert_eq!(fs::read_to_string(path_of(&folder, "chat-1")).unwrap(), "old");
        write(&folder, "chat-1", &most).unwrap();
        assert_eq!(read_all(&folder).unwrap().files[0].text.len(), most.len());
    }

    // ---- [lifetime] ----

    #[test]
    #[cfg(target_os = "linux")]
    fn nothing_stays_open_after_the_answer() {
        let dir = tempdir().unwrap();
        let folder = folder_of(dir.path());
        // Only what is open in this folder: the other tests open files of their own.
        let inside = fs::canonicalize(dir.path()).unwrap();
        let open = || {
            let links = fs::read_dir("/proc/self/fd").unwrap().flatten();
            links.filter_map(|fd| fs::read_link(fd.path()).ok()).filter(|at| at.starts_with(&inside)).count()
        };
        let held = fs::File::create(dir.path().join("held")).unwrap();
        assert_eq!(open(), 1, "an open file is seen");
        drop(held);
        for i in 0..10 {
            write(&folder, "index", &format!("text {i}")).unwrap();
            read_all(&folder).unwrap();
            set_aside(&folder, "index").unwrap();
            delete(&folder, "index").unwrap();
        }
        assert_eq!(open(), 0, "a handle outlived an answer");
    }
}
