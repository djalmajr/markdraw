//! A document that lost its name when the computer went down between the
//! two renames of a Windows save. The new content is a `.tmp` and the old
//! one a `.bak`, both carrying the document's name, and the document itself
//! is not in the folder. The app offers the pair back; it never renames or
//! deletes anything of a pair by itself.

use serde::Serialize;
use std::{
    collections::{BTreeSet, HashMap},
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use crate::safe_write::{parse, with_suffix, NEW, OLD};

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
const STILL_THERE_AFTER: Duration = Duration::from_millis(50);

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
    let root = PathBuf::from(&path);
    let mut found = tauri::async_runtime::spawn_blocking({
        let root = root.clone();
        move || candidates(&root)
    })
    .await
    .map_err(|e| e.to_string())?;
    // A pair of a save in progress exists only for an instant. One that is
    // still there on a second look is a crash, not a save.
    tokio::time::sleep(STILL_THERE_AFTER).await;
    found = tauri::async_runtime::spawn_blocking(move || confirm(found))
        .await
        .map_err(|e| e.to_string())?;
    found.sort_by(|a, b| a.document.cmp(&b.document));
    Ok(found)
}

#[tauri::command]
pub async fn recover_crashed_save(new: String, old: String) -> Result<String, String> {
    recover(Path::new(&new), Path::new(&old)).map_err(|e| e.to_string())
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
/// has no links, the plain rename is used after looking once more: a
/// document created meanwhile is then an error, not an overwrite.
fn rename_no_overwrite(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::hard_link(from, to) {
        Ok(()) => fs::remove_file(from),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
        Err(error) if no_links(&error) => {
            if fs::symlink_metadata(to).is_ok() {
                return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
            }
            fs::rename(from, to)
        }
        Err(error) => Err(error),
    }
}

/// The disk knows no hard links: FAT, exFAT and some network folders.
fn no_links(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    let codes = [libc::EXDEV, libc::EPERM, libc::EOPNOTSUPP, libc::ENOSYS];
    // ERROR_INVALID_FUNCTION and ERROR_NOT_SUPPORTED.
    #[cfg(windows)]
    let codes = [1, 50];
    error
        .raw_os_error()
        .is_some_and(|code| codes.contains(&code))
}

/// Put the old content beside the document first, then the new content
/// under the document's name. A failure in the middle puts the old one
/// back as `.bak`: after any failure the pair is there as before.
/// Answers the document's path.
pub fn recover(new: &Path, old: &Path) -> std::io::Result<String> {
    recover_with(new, old, rename_no_overwrite)
}

fn recover_with(
    new: &Path,
    old: &Path,
    mut place: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<String> {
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
    // The old file must be the exact counterpart of the new one: a caller
    // naming files that only look like a pair does not get a rename.
    if old_name.to_string_lossy() != with_suffix(new_parsed, OLD) {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    let folder = new.parent().unwrap();
    let document = folder.join(document_name);
    if fs::symlink_metadata(&document).is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    let visible = before_save_name(folder, document_name);
    place(old, &visible)?;
    if let Err(error) = place(new, &document) {
        // Put the old content back as `.bak`: the pair is as it was.
        let _ = fs::rename(&visible, old);
        return Err(error);
    }
    Ok(document.to_string_lossy().into_owned())
}

/// `<stem> (before the save)<ext>`, numbered when that is taken.
fn before_save_name(folder: &Path, document_name: &str) -> PathBuf {
    let (stem, extension) = match document_name.rfind('.') {
        Some(dot) if dot > 0 => (&document_name[..dot], &document_name[dot..]),
        _ => (document_name, ""),
    };
    let mut number = 0;
    loop {
        let name = if number == 0 {
            format!("{stem} (before the save){extension}")
        } else {
            format!("{stem} (before the save) {number}{extension}")
        };
        let path = folder.join(&name);
        if fs::symlink_metadata(&path).is_err() {
            return path;
        }
        number += 1;
    }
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
        crate::read_dir_recursive(dir, dir, false, None).unwrap();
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
        let sub = dir.path().join("docs/inner");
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

    /// The old one goes first: when its move fails, the pair is untouched.
    #[test]
    fn a_failed_first_move_leaves_the_pair_as_it_was() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut calls = 0;
        let error = recover_with(&new, &old, |_, _| {
            calls += 1;
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        })
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(calls, 1);
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert!(!dir.path().join("notes.md").exists());
    }

    /// When the new one fails, the old one comes back as `.bak`.
    #[test]
    fn a_failed_second_move_puts_the_old_one_back() {
        let dir = tempdir().unwrap();
        let (new, old) = plant_pair(dir.path(), "notes.md", "0123456789abcdef");
        let mut calls = 0;
        let error = recover_with(&new, &old, |from, to| {
            calls += 1;
            if calls == 1 {
                return fs::rename(from, to);
            }
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        })
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(calls, 2);
        assert_eq!(fs::read_to_string(&old).unwrap(), "the old content");
        assert_eq!(fs::read_to_string(&new).unwrap(), "the new content");
        assert!(!dir.path().join("notes.md").exists());
        assert!(!dir.path().join("notes (before the save).md").exists());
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
