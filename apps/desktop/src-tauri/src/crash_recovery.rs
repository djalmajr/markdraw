//! A document that lost its name when the computer went down between the
//! two renames of a Windows save. The new content is a `.tmp` and the old
//! one a `.bak`, both carrying the document's name, and the document itself
//! is not in the folder. The app offers the pair back; it never renames or
//! deletes anything of a pair by itself.

use serde::Serialize;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use crate::safe_write::{
    copy_file_flushed, entry_identity, not_allowed, parse, rename_new, with_suffix, NEW, OLD,
};

/// The pair found, and where its document belongs. All paths are absolute.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct CrashRecovery {
    pub folder: String,
    pub document: String,
    pub new: String,
    pub old: String,
}

/// How long the pair must still be there before it is offered: a save of
/// another copy of the app holds the pair only for an instant, between the
/// two renames, and a second look after this delay does not see it.
const STILL_THERE_AFTER: Duration = Duration::from_secs(2);

/// Every temporary name the listing of a folder passed by, by folder.
/// The listing already walks each folder once; noting the names there
/// keeps `find_crash_recoveries` from walking the tree a second time.
static NOTED: std::sync::LazyLock<Mutex<HashMap<PathBuf, BTreeSet<OsString>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn note(dir: &Path, name: &OsStr) {
    if let Ok(mut noted) = NOTED.lock() {
        noted
            .entry(dir.to_path_buf())
            .or_default()
            .insert(name.to_os_string());
    }
}

#[tauri::command]
pub async fn find_crash_recoveries(path: String) -> Result<Vec<CrashRecovery>, String> {
    find_with_delay(path, STILL_THERE_AFTER).await
}

async fn find_with_delay(path: String, delay: Duration) -> Result<Vec<CrashRecovery>, String> {
    let root = PathBuf::from(&path);
    let mut found = tauri::async_runtime::spawn_blocking({
        let root = root.clone();
        move || candidates(&root)
    })
    .await
    .map_err(|e| e.to_string())?;
    // A pair of a save in progress exists only for an instant. One that is
    // still there on a second look is a crash, not a save.
    tokio::time::sleep(delay).await;
    found = tauri::async_runtime::spawn_blocking(move || confirm(found))
        .await
        .map_err(|e| e.to_string())?;
    found.sort_by(|a, b| a.document.cmp(&b.document));
    Ok(found)
}

#[tauri::command]
pub async fn recover_crashed_save(
    place: crate::file_queue::Place,
    new: String,
    old: String,
    document: String,
) -> Result<String, String> {
    place
        .run(move |_| {
            recover_checked(Path::new(&new), Path::new(&old), Path::new(&document))
                .map_err(|e| e.to_string())
        })
        .await
}

/// The document the pair names, and only a pair a listing of this run
/// noted. A page naming files no listing passed by, or a document other
/// than the one the names say, changes nothing.
fn recover_checked(new: &Path, old: &Path, document: &Path) -> std::io::Result<String> {
    let expected = expected_document(new, old)?;
    if document != expected {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    if !was_noted(new, old) {
        return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
    }
    recover(new, old)
}

/// The document a pair names, checked the way `recover` checks it.
fn expected_document(new: &Path, old: &Path) -> std::io::Result<PathBuf> {
    let (new_name, old_name) = (new.file_name(), old.file_name());
    let (Some(new_name), Some(old_name)) = (new_name, old_name) else {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    };
    let (Some(new_parsed), Some(old_parsed)) = (parse(new_name, NEW), parse(old_name, OLD)) else {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    };
    let (Some(document_name), Some(old_document)) = (new_parsed.document, old_parsed.document)
    else {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    };
    if new_parsed.id != old_parsed.id
        || document_name != old_document
        || new.parent() != old.parent()
    {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    if old_name.to_string_lossy() != with_suffix(new_parsed, OLD) {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    let folder = new.parent().unwrap();
    Ok(folder.join(document_name))
}

/// Both names of the pair were noted by a listing of this run, in the
/// folder the pair lives in.
fn was_noted(new: &Path, old: &Path) -> bool {
    let (Some(new_name), Some(old_name)) = (new.file_name(), old.file_name()) else {
        return false;
    };
    let (Some(folder), Some(old_folder)) = (new.parent(), old.parent()) else {
        return false;
    };
    if folder != old_folder {
        return false;
    }
    match NOTED.lock() {
        Ok(noted) => noted
            .get(folder)
            .is_some_and(|names| names.contains(new_name) && names.contains(old_name)),
        Err(_) => false,
    }
}

/// Every pair the listing noted for `root` or a folder under it, whose
/// document is not there. Names only: no folder is walked and no file is
/// read here; the listing of the folder already passed by these names,
/// with the same rules for what is hidden or ignored.
pub fn candidates(root: &Path) -> Vec<CrashRecovery> {
    let Ok(noted) = NOTED.lock() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for (dir, names) in noted.iter().filter(|(dir, _)| dir.starts_with(root)) {
        let mut news = Vec::new();
        let mut olds = Vec::new();
        for name in names {
            if let Some(parsed) = parse(name, NEW) {
                news.push((
                    parsed.id.to_owned(),
                    parsed.document.map(str::to_owned),
                    dir.join(name),
                ));
            } else if let Some(parsed) = parse(name, OLD) {
                olds.push((
                    parsed.id.to_owned(),
                    parsed.document.map(str::to_owned),
                    dir.join(name),
                ));
            }
        }
        for (id, document_name, new_path) in &news {
            let Some(document_name) = document_name else {
                continue;
            };
            let Some(old_path) = olds.iter().find_map(|(old_id, old_document, old_path)| {
                (old_id == id && old_document.as_deref() == Some(document_name.as_str()))
                    .then(|| old_path.clone())
            }) else {
                continue;
            };
            let document = new_path.with_file_name(document_name);
            // The document came back on its own: nothing is offered, the pair stays.
            if fs::symlink_metadata(&document).is_ok() {
                continue;
            }
            found.push(CrashRecovery {
                folder: dir.to_string_lossy().into_owned(),
                document: document.to_string_lossy().into_owned(),
                new: new_path.to_string_lossy().into_owned(),
                old: old_path.to_string_lossy().into_owned(),
            });
        }
    }
    found
}

/// The second look: both contents still there, and the document still gone.
fn still_there(new: &Path, old: &Path, document: &Path) -> bool {
    fs::symlink_metadata(new).is_ok()
        && fs::symlink_metadata(old).is_ok()
        && fs::symlink_metadata(document).is_err()
}

/// Keeps only the pairs the second look still sees.
pub fn confirm(found: Vec<CrashRecovery>) -> Vec<CrashRecovery> {
    found
        .into_iter()
        .filter(|recovery| {
            still_there(
                Path::new(&recovery.new),
                Path::new(&recovery.old),
                Path::new(&recovery.document),
            )
        })
        .collect()
}

/// Move `from` to `to` without ever replacing a file that is there. A
/// hard link refuses to make a second name for an existing file, and
/// removing the first name leaves the content under `to`. Where the disk
/// has no links, `rename_new` asks the system to take the name only when
/// it is free (and looks, then renames, on a system that does not know
/// the exclusive request): a document created meanwhile is then an error,
/// not an overwrite. The hard link stays the first choice: a first name
/// that does not go away (another program has it open) is no failure,
/// because the content is already under `to`; `rename_new` would answer
/// the refusal instead.
/// A first name that does not go away (another program has it open) is no
/// failure: the content is under `to`, and a save cleans the folder later.
fn rename_no_overwrite(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::hard_link(from, to) {
        Ok(()) => {
            let _ = fs::remove_file(from);
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
        Err(error) if no_links(&error) => rename_new(from, to),
        Err(error) => Err(error),
    }
}

/// The disk knows no hard links: FAT, exFAT and some network folders.
/// On Unix the codes `safe_write::not_allowed` already knows (notably
/// `ENOTSUP` and `EOPNOTSUPP`, which have different values on macOS)
/// cover them, and some layered ones answer as if it were another disk.
/// Windows keeps its own codes: `ERROR_INVALID_FUNCTION` and
/// `ERROR_NOT_SUPPORTED`.
fn no_links(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        error
            .raw_os_error()
            .is_some_and(|code| [1, 50].contains(&code))
    }
    #[cfg(not(windows))]
    {
        not_allowed(error) || error.kind() == std::io::ErrorKind::CrossesDevices
    }
}

/// The three steps of a recovery, in order. A stop between any two leaves
/// either the pair whole or the document with its new text.
trait RecoverSteps {
    /// The old content under its visible name, keeping its `.bak` name.
    fn publish_old(&mut self, from: &Path, to: &Path) -> std::io::Result<()>;
    /// The new content under the document's name, never over a file.
    fn place_new(&mut self, from: &Path, to: &Path) -> std::io::Result<()>;
    /// The `.bak` name goes away, last.
    fn drop_old(&mut self, path: &Path) -> std::io::Result<()>;
}

struct RealSteps;
impl RecoverSteps for RealSteps {
    fn publish_old(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
        publish_old(from, to)
    }
    fn place_new(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
        rename_no_overwrite(from, to)
    }
    fn drop_old(&mut self, path: &Path) -> std::io::Result<()> {
        fs::remove_file(path)
    }
}

/// Put the old content beside the document first, keeping the `.bak`
/// name, then the new content under the document's name, then drop the
/// `.bak` name. A failure in the second step removes only the visible
/// file this call made, so the pair is as before. Answers the document's
/// path.
pub fn recover(new: &Path, old: &Path) -> std::io::Result<String> {
    recover_with(new, old, &mut RealSteps)
}

fn recover_with(
    new: &Path,
    old: &Path,
    steps: &mut dyn RecoverSteps,
) -> std::io::Result<String> {
    let document = expected_document(new, old)?;
    let document_name = document
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let folder = new.parent().unwrap();
    if fs::symlink_metadata(&document).is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    let visible = before_save_name(folder, &document_name);
    steps.publish_old(old, &visible)?;
    // The file this call made under the visible name, to know it again.
    let made = entry_identity(&visible);
    if let Err(error) = steps.place_new(new, &document) {
        // Only the visible file this call made goes away: when another
        // program took the name in the meantime, what is there now stays.
        // The `.bak` name still holds the old content, and the pair is as
        // it was.
        if entry_identity(&visible) == made {
            let _ = fs::remove_file(&visible);
        }
        return Err(error);
    }
    // The document is back and the old text has a visible name. A `.bak` that
    // stays is hidden, and the next save in the folder takes it away.
    let _ = steps.drop_old(old);
    Ok(document.to_string_lossy().into_owned())
}

/// A second name for `from`, keeping `from` itself: a hard link where the
/// disk has links, and a flushed copy where it has none. Never over a
/// file that is there.
fn publish_old(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::hard_link(from, to) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
        Err(error) if no_links(&error) => {
            if fs::symlink_metadata(to).is_ok() {
                return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
            }
            copy_file_flushed(from, to)
        }
        Err(error) => Err(error),
    }
}

/// `<stem> (before the save)<ext>`, numbered when that is taken. The names
/// another interrupted pair in the same folder waits for — its document and
/// the before-save name that goes with it — are taken too, even while their
/// files are gone: each of the pairs then recovers, whichever comes first.
fn before_save_name(folder: &Path, document_name: &str) -> PathBuf {
    let waiting = waiting_names(folder, document_name);
    let mut number = 0;
    loop {
        let name = before_save_candidate(document_name, number);
        let path = folder.join(&name);
        if fs::symlink_metadata(&path).is_err() && !waiting.contains(&name) {
            return path;
        }
        number += 1;
    }
}

/// The name `before_save_name` would use for `document_name` at `number`.
fn before_save_candidate(document_name: &str, number: usize) -> String {
    let (stem, extension) = match document_name.rfind('.') {
        Some(dot) if dot > 0 => (&document_name[..dot], &document_name[dot..]),
        _ => (document_name, ""),
    };
    if number == 0 {
        format!("{stem} (before the save){extension}")
    } else {
        format!("{stem} (before the save) {number}{extension}")
    }
}

/// The names another interrupted pair of this folder waits for: its
/// document and the before-save name of it. A pair is interrupted when both
/// of its contents are in the folder and its document is not; the pair
/// being recovered, and one with the same document, wait for nothing here.
fn waiting_names(folder: &Path, our_document: &str) -> HashSet<String> {
    let mut waiting = HashSet::new();
    let Ok(listed) = fs::read_dir(folder) else {
        return waiting;
    };
    for entry in listed.flatten() {
        let name = entry.file_name();
        let Some(parsed) = parse(&name, NEW) else {
            continue;
        };
        let Some(document) = parsed.document else {
            continue;
        };
        if document == our_document
            || fs::symlink_metadata(folder.join(with_suffix(parsed, OLD))).is_err()
            || fs::symlink_metadata(folder.join(document)).is_ok()
        {
            continue;
        }
        waiting.insert(document.to_owned());
        waiting.insert(before_save_candidate(document, 0));
    }
    waiting
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn plant_pair(dir: &Path, document: &str, id: &str) -> (PathBuf, PathBuf) {
        let new = dir.join(format!(".markdraw-save-{id}-{document}.tmp"));
        let old = dir.join(format!(".markdraw-save-{id}-{document}.bak"));
        fs::write(&new, "the new content").unwrap();
        fs::write(&old, "the old content").unwrap();
        (new, old)
    }

    /// The listing of the folder, as the app does it, then the candidates
    /// from the names it noted.
    fn listed(dir: &Path) -> Vec<CrashRecovery> {
        crate::read_dir_recursive(
            dir,
            dir,
            &crate::ReadDirOptions {
                include_hidden_entries: false,
                respect_gitignore: false,
                opened: &[],
            },
        )
        .unwrap();
        candidates(dir)
    }

    #[test]
    fn a_pair_whose_document_is_gone_is_offered() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let found = listed(dir.path());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].new, new.to_string_lossy().into_owned());
        assert_eq!(found[0].old, old.to_string_lossy().into_owned());
        assert_eq!(
            found[0].document,
            dir.path().join("notes.md").to_string_lossy().into_owned()
        );
        // Nothing changed on the disk before the answer.
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert!(!dir.path().join("notes.md").exists());
    }

    #[test]
    fn a_pair_in_a_subfolder_is_offered() {
        let dir = tempdir().unwrap();
        let sub = dir.path().join("docs").join("inner");
        fs::create_dir_all(&sub).unwrap();
        plant_pair(&sub, "leaf.md", "0123456789abcdef");
        let found = listed(dir.path());
        assert_eq!(found.len(), 1);
        assert_eq!(
            found[0].document,
            sub.join("leaf.md").to_string_lossy().into_owned()
        );
    }

    #[test]
    fn a_pair_whose_document_came_back_is_not_offered() {
        let dir = tempdir().unwrap();
        plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        fs::write(dir.path().join("notes.md"), "back").unwrap();
        assert!(listed(dir.path()).is_empty());
    }

    #[test]
    fn an_incomplete_or_anonymous_pair_is_not_offered() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path()
                .join(".markdraw-save-0123456789abcdef-notes.md.tmp"),
            "new",
        )
        .unwrap();
        fs::write(
            dir.path()
                .join(".markdraw-save-0123456789abcdef-other.md.bak"),
            "old",
        )
        .unwrap();
        fs::write(
            dir.path().join(".markdraw-save-0123456789abcdef.tmp"),
            "new",
        )
        .unwrap();
        fs::write(
            dir.path().join(".markdraw-save-0123456789abcdef.bak"),
            "old",
        )
        .unwrap();
        assert!(listed(dir.path()).is_empty());
    }

    #[test]
    fn a_pair_that_a_save_in_progress_still_holds_is_not_offered() {
        let dir = tempdir().unwrap();
        let (_new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let old = old.clone();
        let deleter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            let _ = fs::remove_file(&old);
        });
        let found = listed(dir.path());
        assert_eq!(found.len(), 1);
        std::thread::sleep(Duration::from_millis(100));
        deleter.join().unwrap();
        assert!(confirm(found).is_empty());
    }

    #[test]
    fn a_pair_in_an_ignored_folder_is_not_offered() {
        let dir = tempdir().unwrap();
        let sub = dir.path().join("node_modules");
        fs::create_dir(&sub).unwrap();
        plant_pair(&sub, "notes.md", "0123456789abcdef");
        assert!(listed(dir.path()).is_empty());
    }

    #[test]
    fn recovering_puts_the_new_content_in_place_and_keeps_the_old_beside_it() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let recovered = recover(&new, &old).unwrap();
        assert_eq!(
            recovered,
            dir.path().join("notes.md").to_string_lossy().into_owned()
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.md")).unwrap(),
            "the new content"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("notes (before the save).md")).unwrap(),
            "the old content"
        );
        assert!(!new.exists() && !old.exists());
    }

    #[test]
    fn recovering_numbers_the_old_content_when_that_name_is_taken() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("notes (before the save).md"), "taken").unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        recover(&new, &old).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("notes (before the save).md")).unwrap(),
            "taken"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("notes (before the save) 1.md")).unwrap(),
            "the old content"
        );
    }

    #[test]
    fn recovering_over_a_document_that_came_back_is_refused() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        fs::write(dir.path().join("notes.md"), "back").unwrap();
        let error = recover(&new, &old).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.md")).unwrap(),
            "back"
        );
        assert!(new.exists() && old.exists());
    }

    #[test]
    fn recovering_refuses_a_pair_that_only_looks_like_one() {
        let dir = tempdir().unwrap();
        let (new, _) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let other_old = dir
            .path()
            .join(".markdraw-save-0123456789abcdef-other.md.bak");
        fs::write(&other_old, "old").unwrap();
        assert_eq!(
            recover(&new, &other_old).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
        assert!(new.exists() && other_old.exists());
    }

    #[test]
    fn recovering_an_anonymous_pair_is_refused() {
        let dir = tempdir().unwrap();
        let new = dir.path().join(".markdraw-save-0123456789abcdef.tmp");
        let old = dir.path().join(".markdraw-save-0123456789abcdef.bak");
        fs::write(&new, "new").unwrap();
        fs::write(&old, "old").unwrap();
        assert_eq!(
            recover(&new, &old).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
    }

    /// Steps that do the real work unless told to fail, in order.
    struct FailingSteps {
        fail: &'static str,
        order: Vec<&'static str>,
    }
    impl RecoverSteps for FailingSteps {
        fn publish_old(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.order.push("publish");
            if self.fail == "publish" {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
            }
            publish_old(from, to)
        }
        fn place_new(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.order.push("place");
            if self.fail == "place" {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
            }
            rename_no_overwrite(from, to)
        }
        fn drop_old(&mut self, path: &Path) -> std::io::Result<()> {
            self.order.push("drop");
            if self.fail == "drop" {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
            }
            fs::remove_file(path)
        }
    }

    #[test]
    fn recover_runs_publish_then_place_then_drop() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut steps = FailingSteps { fail: "", order: Vec::new() };
        recover_with(&new, &old, &mut steps).unwrap();
        assert_eq!(steps.order, ["publish", "place", "drop"]);
        assert_eq!(fs::read_to_string(dir.path().join("notes.md")).unwrap(), "the new content");
        assert!(!new.exists() && !old.exists());
    }

    /// When publishing the old content fails, the pair is untouched.
    #[test]
    fn a_failed_publish_leaves_the_pair_as_it_was() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut steps = FailingSteps { fail: "publish", order: Vec::new() };
        let error = recover_with(&new, &old, &mut steps).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(steps.order, ["publish"]);
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert!(!dir.path().join("notes.md").exists());
        assert!(!dir.path().join("notes (before the save).md").exists());
    }

    /// When placing the new content fails, only the visible file this
    /// call made goes away: the `.bak` name still holds the old content.
    #[test]
    fn a_failed_place_removes_only_the_visible_file() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut steps = FailingSteps { fail: "place", order: Vec::new() };
        let error = recover_with(&new, &old, &mut steps).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(steps.order, ["publish", "place"]);
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert!(!dir.path().join("notes.md").exists());
        assert!(!dir.path().join("notes (before the save).md").exists());
    }

    /// Steps that publish for real and let another program take the visible
    /// name in the moment between the steps, when the recovery has already
    /// recorded its own file there.
    struct TakingSteps {
        take: &'static str,
        order: Vec<&'static str>,
    }
    impl RecoverSteps for TakingSteps {
        fn publish_old(&mut self, from: &Path, to: &Path) -> std::io::Result<()> {
            self.order.push("publish");
            publish_old(from, to)
        }
        fn place_new(&mut self, _from: &Path, document: &Path) -> std::io::Result<()> {
            self.order.push("place");
            // The other program acts between the steps: its own file takes
            // the visible name, where the recovery had just left its own.
            let visible = document.with_file_name("notes (before the save).md");
            fs::remove_file(&visible).unwrap();
            match self.take {
                "file" => fs::write(&visible, "made elsewhere").unwrap(),
                "link" => {
                    let outside = visible.with_extension("elsewhere");
                    fs::write(&outside, "made elsewhere").unwrap();
                    crate::test_links::link_file(&outside, &visible);
                }
                other => unreachable!("{other}"),
            }
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        }
        fn drop_old(&mut self, _path: &Path) -> std::io::Result<()> {
            self.order.push("drop");
            Ok(())
        }
    }

    /// When placing fails and the visible name already holds a file another
    /// program made — by a name of its own or through a link — the failed
    /// recovery leaves that file: only what this call made would go away.
    #[test]
    fn a_failed_place_leaves_a_file_that_took_the_visible_name() {
        for take in ["file", "link"] {
            let dir = tempdir().unwrap();
            let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
            let visible = dir.path().join("notes (before the save).md");
            let mut steps = TakingSteps {
                take,
                order: Vec::new(),
            };
            let error = recover_with(&new, &old, &mut steps).unwrap_err();
            assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied, "{take}");
            assert_eq!(steps.order, ["publish", "place"], "{take}");
            assert_eq!(
                fs::read_to_string(&visible).unwrap(),
                "made elsewhere",
                "{take}"
            );
            assert_eq!(
                fs::read_to_string(&old).unwrap(),
                "the old content",
                "{take}"
            );
            assert_eq!(
                fs::read_to_string(&new).unwrap(),
                "the new content",
                "{take}"
            );
            if take == "link" {
                assert!(fs::symlink_metadata(&visible).unwrap().is_symlink());
                assert_eq!(
                    fs::read_to_string(dir.path().join("notes (before the save).elsewhere"))
                        .unwrap(),
                    "made elsewhere"
                );
            }
        }
    }

    /// Two interrupted pairs whose names overlap — one for `notes.md`, one
    /// for `notes (before the save).md` — are both recovered, whichever
    /// pair comes first: neither takes a name the other waits for.
    #[test]
    fn two_interrupted_pairs_with_overlapping_names_are_both_recovered() {
        for notes_first in [true, false] {
            let dir = tempdir().unwrap();
            let notes = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
            let before = plant_pair(dir.path(), "notes (before the save).md", "fedcba9876543210");
            fs::write(&notes.0, "notes new").unwrap();
            fs::write(&notes.1, "notes old").unwrap();
            fs::write(&before.0, "before new").unwrap();
            fs::write(&before.1, "before old").unwrap();
            let both = [(&notes, &before), (&before, &notes)];
            let (first, second) = if notes_first { both[0] } else { both[1] };
            recover(&first.0, &first.1).expect("first recovers");
            recover(&second.0, &second.1).expect("second recovers");
            // Each document holds its own new content, each old content a
            // visible name of its own, and nothing is offered again.
            assert_eq!(
                fs::read_to_string(dir.path().join("notes.md")).unwrap(),
                "notes new"
            );
            assert_eq!(
                fs::read_to_string(dir.path().join("notes (before the save).md")).unwrap(),
                "before new"
            );
            assert_eq!(
                fs::read_to_string(dir.path().join("notes (before the save) 1.md")).unwrap(),
                "notes old"
            );
            assert_eq!(
                fs::read_to_string(
                    dir.path()
                        .join("notes (before the save) (before the save).md")
                )
                .unwrap(),
                "before old"
            );
            assert!(listed(dir.path()).is_empty());
        }
    }

    /// When dropping the `.bak` name fails, the document already has its
    /// new text: that is a recovery, not a failure.
    #[test]
    fn a_failed_drop_leaves_the_document_with_its_new_text() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut steps = FailingSteps { fail: "drop", order: Vec::new() };
        let recovered = recover_with(&new, &old, &mut steps).unwrap();
        assert_eq!(Path::new(&recovered), dir.path().join("notes.md"));
        assert_eq!(fs::read_to_string(dir.path().join("notes.md")).unwrap(), "the new content");
        assert_eq!(
            fs::read_to_string(dir.path().join("notes (before the save).md")).unwrap(),
            "the old content"
        );
        assert!(old.exists() && !new.exists());
    }

    /// Each stop between steps: the folder, and what `find` offers.
    #[test]
    fn a_stop_between_steps_leaves_the_pair_or_the_document() {
        // After publishing only: both names of the pair still there, and
        // the pair is still offered.
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let visible = dir.path().join("notes (before the save).md");
        publish_old(&old, &visible).unwrap();
        assert_eq!(fs::read_to_string(&visible).unwrap(), "the old content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert!(!dir.path().join("notes.md").exists());
        assert_eq!(listed(dir.path()).len(), 1);
        // After placing the new content: the document has its new text
        // and nothing is offered any more.
        rename_no_overwrite(&new, &dir.path().join("notes.md")).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("notes.md")).unwrap(), "the new content");
        assert!(listed(dir.path()).is_empty());
        // After dropping the `.bak` name: only the two visible files.
        fs::remove_file(&old).unwrap();
        assert!(listed(dir.path()).is_empty());
        assert!(!new.exists() && !old.exists());
    }

    #[test]
    fn publish_old_refuses_a_visible_name_that_is_taken() {
        let dir = tempdir().unwrap();
        let (_new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let visible = dir.path().join("notes (before the save).md");
        fs::write(&visible, "taken").unwrap();
        assert_eq!(
            publish_old(&old, &visible).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_to_string(&visible).unwrap(), "taken");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
    }

    fn save(path: &Path, content: &str) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let place = crate::file_queue::Place::last(&[path]);
        runtime
            .block_on(crate::write_file(
                place,
                path.to_string_lossy().into_owned(),
                content.to_owned(),
            ))
            .unwrap();
        runtime.shutdown_background();
    }

    #[test]
    fn recovering_end_to_end_leaves_nothing_for_the_next_save() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        assert_eq!(listed(dir.path()).len(), 1);
        recover(&new, &old).unwrap();
        let other = dir.path().join("other.md");
        save(&other, "other");
        let mut names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            ["notes (before the save).md", "notes.md", "other.md"]
        );
        assert_eq!(fs::read_to_string(dir.path().join("notes.md")).unwrap(), "the new content");
        assert_eq!(
            fs::read_to_string(dir.path().join("notes (before the save).md")).unwrap(),
            "the old content"
        );
    }

    #[test]
    fn recovering_refuses_a_pair_no_listing_noted() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let document = dir.path().join("notes.md");
        assert_eq!(
            recover_checked(&new, &old, &document).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert!(!document.exists());
    }

    #[test]
    fn recovering_refuses_a_document_the_pair_does_not_name() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let _ = listed(dir.path());
        let other = dir.path().join("other.md");
        assert_eq!(
            recover_checked(&new, &old, &other).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
    }

    #[test]
    fn recovering_a_noted_pair_works() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let _ = listed(dir.path());
        let recovered = recover_checked(&new, &old, &dir.path().join("notes.md")).unwrap();
        assert_eq!(
            recovered,
            dir.path().join("notes.md").to_string_lossy().into_owned()
        );
    }

    #[test]
    fn no_links_knows_the_codes_of_each_system() {
        #[cfg(unix)]
        {
            for code in [libc::ENOTSUP, libc::EOPNOTSUPP, libc::EPERM, libc::ENOSYS, libc::EXDEV] {
                assert!(no_links(&std::io::Error::from_raw_os_error(code)), "{code}");
            }
            assert!(!no_links(&std::io::Error::from_raw_os_error(libc::ENOENT)));
        }
        #[cfg(windows)]
        {
            for code in [1, 50] {
                assert!(no_links(&std::io::Error::from_raw_os_error(code)), "{code}");
            }
            assert!(!no_links(&std::io::Error::from_raw_os_error(2)));
        }
    }

    #[test]
    fn the_second_look_uses_its_delay() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let _ = listed(dir.path());
        let root = dir.path().to_string_lossy().into_owned();
        assert_eq!(find_with_delay_on_a_runtime(&root, Duration::from_millis(0)).len(), 1);
        // A pair a save holds only for an instant is gone on the second
        // look with a real delay, and still there with none.
        let deleter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            let _ = fs::remove_file(&old);
        });
        // Far longer than the 30 ms: a busy computer starts the thread late.
        assert!(find_with_delay_on_a_runtime(&root, Duration::from_millis(1_000)).is_empty());
        deleter.join().unwrap();
        let _ = &new;
    }

    /// The command itself, with its real wait: a save of another copy of the app on a
    /// slow disk holds the pair for more than an instant.
    #[test]
    fn the_command_looks_again_after_two_seconds() {
        let dir = tempdir().unwrap();
        plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let _ = listed(dir.path());
        let root = dir.path().to_string_lossy().into_owned();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let started = std::time::Instant::now();
        let found = runtime.block_on(find_crash_recoveries(root)).unwrap();
        assert_eq!(found.len(), 1);
        assert!(started.elapsed() >= Duration::from_secs(2), "{:?}", started.elapsed());
    }

    fn find_with_delay_on_a_runtime(root: &str, delay: Duration) -> Vec<CrashRecovery> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let found = runtime.block_on(find_with_delay(root.to_owned(), delay)).unwrap();
        runtime.shutdown_background();
        found
    }

    #[test]
    fn rename_no_overwrite_moves_without_a_second_name() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("from.md");
        let to = dir.path().join("notes.md");
        fs::write(&from, "content").unwrap();
        rename_no_overwrite(&from, &to).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "content");
        assert!(!from.exists());
    }

    #[test]
    fn rename_no_overwrite_refuses_a_file_that_is_there() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("from.md");
        let to = dir.path().join("notes.md");
        fs::write(&from, "new").unwrap();
        fs::write(&to, "back").unwrap();
        assert_eq!(
            rename_no_overwrite(&from, &to).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_to_string(&to).unwrap(), "back");
        assert_eq!(fs::read_to_string(&from).unwrap(), "new");
    }
}
