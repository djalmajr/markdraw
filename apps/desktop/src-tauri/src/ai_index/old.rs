//! Deleting the search index of a folder that no longer exists.
//!
//! One pass at startup, in the background: an index under `ai-index/<key>/`
//! goes when its folder (`root_path`, in the table `meta`) is gone and
//! nobody used the index for [`OLD_INDEX_RETENTION`]. "Used" is the newest
//! change of `index.sqlite` and `index.sqlite-wal`, looked at before the
//! index is opened, so the look itself never makes an index newer.
//! `root_path` only ever answers "does it exist"; it is never deleted.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::{Connection, OpenFlags, OptionalExtension};

use super::IndexManager;

/// How long an index may go unused before a gone folder loses it.
pub const OLD_INDEX_RETENTION: Duration = Duration::from_secs(90 * 24 * 60 * 60);

/// The only names an index folder may hold.
const INDEX_FILES: &[&str] = &[
    "index.sqlite",
    "index.sqlite-wal",
    "index.sqlite-shm",
    "index.sqlite-journal",
];

fn warn_key(key: &str, what: &str) {
    // The key only: never the folder path, and never a raw error, which
    // could carry one.
    crate::warning::warn(format!("old ai-index {key}: {what}"));
}

/// A key is the 16 hexadecimal digits `root_key` writes.
fn is_index_key(name: &str) -> bool {
    name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A `root_path` only counts when it can name a folder: not empty, not
/// relative, and without a NUL.
fn is_usable_root_path(root_path: &str) -> bool {
    !root_path.is_empty() && !root_path.contains('\0') && Path::new(root_path).is_absolute()
}

enum Shape {
    /// The folder holds only index files, and `index.sqlite` among them.
    Index(Vec<String>),
    /// A plain folder that is not an index: leave it, say nothing.
    NotIndex,
    /// It should be an index but could not be read: leave it, say why.
    Unreadable,
}

/// List a candidate folder, without following links. Every entry must be
/// a regular file with one of the index names.
fn index_shape(dir: &Path) -> Shape {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Shape::Unreadable;
    };
    let mut names = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            return Shape::Unreadable;
        };
        let Ok(file_type) = entry.file_type() else {
            return Shape::Unreadable;
        };
        // A link is not a file of the index, even one to a real file.
        if !file_type.is_file() {
            return Shape::NotIndex;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Shape::NotIndex;
        };
        if !INDEX_FILES.contains(&name) {
            return Shape::NotIndex;
        }
        names.push(name.to_string());
    }
    if names.iter().any(|name| name == "index.sqlite") {
        Shape::Index(names)
    } else {
        Shape::NotIndex
    }
}

/// The newest change of `index.sqlite` and `index.sqlite-wal` — the two
/// files that record use. `None` when one of them cannot be read.
fn newest_use(dir: &Path, present: &[String]) -> Option<SystemTime> {
    let mut newest: Option<SystemTime> = None;
    for name in ["index.sqlite", "index.sqlite-wal"] {
        if !present.iter().any(|p| p == name) {
            continue;
        }
        let modified = std::fs::metadata(dir.join(name)).ok()?.modified().ok()?;
        newest = Some(match newest {
            Some(previous) => previous.max(modified),
            None => modified,
        });
    }
    newest
}

/// Read `root_path` from an index without writing to it. A read-only
/// opening never makes the index newer, and never creates a `-wal`.
fn read_root_path(dir: &Path) -> Option<String> {
    let conn =
        Connection::open_with_flags(dir.join("index.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    conn.query_row("SELECT v FROM meta WHERE k = 'root_path'", [], |r| {
        r.get::<_, String>(0)
    })
    .optional()
    .ok()?
}

/// Gone only when the system says `NotFound`, and the disk it was on is there:
/// Windows says the same of a drive or a shared folder that is not connected.
/// Every other error — no permission, a network folder that does not answer —
/// is a folder that may exist.
fn root_is_gone(root_path: &str) -> Option<bool> {
    let root_path = Path::new(root_path);
    match std::fs::metadata(root_path) {
        Ok(_) => Some(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // `C:\` or `\\server\share\`; `/` on the other systems.
            let disk = root_path.ancestors().last()?;
            std::fs::metadata(disk).is_ok().then_some(true)
        }
        Err(_) => None,
    }
}

/// A date in the future is an index in use. Exactly the retention is not
/// yet old: 89 days stays, 91 days goes.
fn is_old(newest: SystemTime, now: SystemTime) -> bool {
    now.duration_since(newest)
        .is_ok_and(|age| age > OLD_INDEX_RETENTION)
}

/// Deletes the index, unless somebody used it since the first look: that one
/// can be long ago, as a folder of the network can take long to answer. The
/// look and the deletion are under the lock that `conn_for` takes, so a
/// connection never lands on a deleted file. `None` is an index that stays.
fn delete_unused(
    state: &IndexManager,
    key: &str,
    dir: &Path,
    names: &[String],
    now: SystemTime,
) -> Option<std::io::Result<()>> {
    let stores = state.stores.blocking_lock();
    let is_folder = std::fs::symlink_metadata(dir).is_ok_and(|meta| meta.file_type().is_dir());
    let is_unused = newest_use(dir, names).is_some_and(|newest| is_old(newest, now));
    if stores.contains_key(key) || !is_folder || !is_unused {
        return None;
    }
    Some(std::fs::remove_dir_all(dir))
}

/// Delete the indexes of gone folders that have gone unused, once.
/// Returns how many were deleted. A failure leaves its index and the
/// pass goes on to the next one. It waits for the disk, and a folder of the
/// network can take long to answer: for a thread of its own.
pub(crate) fn cleanup_old_indexes(
    ai_index_dir: &Path,
    state: &IndexManager,
    now: SystemTime,
) -> usize {
    // `ai-index` itself must be a real folder, not a link or a file.
    let Ok(meta) = std::fs::symlink_metadata(ai_index_dir) else {
        return 0;
    };
    if !meta.file_type().is_dir() {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(ai_index_dir) else {
        return 0;
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let Some(key) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !is_index_key(&key) {
            continue;
        }
        // A real folder, not a link: `file_type` does not follow links.
        if !entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            continue;
        }
        candidates.push(entry.path());
    }
    candidates.sort();
    let mut deleted = 0;
    for dir in candidates {
        let Some(key) = dir
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
        else {
            continue;
        };
        // Age first, from file dates only: opening the index here would
        // write in it and make it new again.
        let names = match index_shape(&dir) {
            Shape::Index(names) => names,
            Shape::NotIndex => continue,
            Shape::Unreadable => {
                warn_key(&key, "could not be read; left alone");
                continue;
            }
        };
        let Some(newest) = newest_use(&dir, &names) else {
            warn_key(&key, "could not be read; left alone");
            continue;
        };
        if !is_old(newest, now) {
            continue;
        }
        // Only now, and only to read `root_path`, is the index opened.
        let Some(root_path) = read_root_path(&dir) else {
            warn_key(&key, "could not be read; left alone");
            continue;
        };
        if !is_usable_root_path(&root_path) {
            warn_key(&key, "has no usable root_path; left alone");
            continue;
        }
        match root_is_gone(&root_path) {
            Some(true) => {}
            Some(false) => continue,
            None => {
                warn_key(&key, "root could not be checked; left alone");
                continue;
            }
        }
        match delete_unused(state, &key, &dir, &names, now) {
            Some(Ok(())) => deleted += 1,
            Some(Err(_)) => warn_key(&key, "could not be deleted; left alone"),
            None => {}
        }
    }
    deleted
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aged(now: SystemTime, days: u64) -> SystemTime {
        now - Duration::from_secs(days * 24 * 60 * 60)
    }

    fn set_modified(path: &Path, when: SystemTime) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(when).unwrap();
    }

    /// Make an index folder under `ai_index_dir` whose `root_path` is
    /// `root_path`, then age its `index.sqlite` to `when`.
    fn make_index(ai_index_dir: &Path, key: &str, root_path: &str, when: SystemTime) -> PathBuf {
        let dir = ai_index_dir.join(key);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = super::super::open_db(&dir.join("index.sqlite"), root_path).unwrap();
        drop(conn);
        set_modified(&dir.join("index.sqlite"), when);
        dir
    }

    #[test]
    fn an_index_used_after_the_first_look_stays() {
        let temp = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let gone = temp.path().join("gone");
        let key = "0123456789abcdef";
        let dir = make_index(temp.path(), key, gone.to_str().unwrap(), aged(now, 91));
        let names = ["index.sqlite".to_string()];
        // Somebody opened it, here or in another run of the app, and closed it.
        drop(super::super::open_db(&dir.join("index.sqlite"), gone.to_str().unwrap()).unwrap());
        assert!(delete_unused(&manager(), key, &dir, &names, now).is_none());
        assert!(dir.join("index.sqlite").is_file());
        // The same index, with no use since.
        set_modified(&dir.join("index.sqlite"), aged(now, 91));
        assert!(delete_unused(&manager(), key, &dir, &names, now).is_some_and(|it| it.is_ok()));
        assert!(!dir.exists());
    }

    #[test]
    fn a_folder_is_gone_only_when_its_disk_is_there() {
        let tmp = tempfile::tempdir().unwrap();
        let here = tmp.path().to_string_lossy();
        assert_eq!(root_is_gone(&here), Some(false));
        assert_eq!(root_is_gone(&gone_root(&tmp)), Some(true));
        // A drive with no disk: the folder can be there when it is connected again.
        #[cfg(windows)]
        {
            let is_free = |drive: &String| std::fs::metadata(drive).is_err();
            let drive = ('D'..='Z')
                .map(|letter| format!("{letter}:\\"))
                .find(is_free);
            assert_eq!(root_is_gone(&format!("{}notes", drive.unwrap())), None);
            assert_eq!(root_is_gone(r"\\127.0.0.1\no-such-share\notes"), None);
        }
    }

    fn manager() -> IndexManager {
        IndexManager::default()
    }

    fn gone_root(tmp: &tempfile::TempDir) -> String {
        tmp.path()
            .join("no-such-folder")
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn deletes_an_old_index_whose_root_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 91),
        );
        let deleted = cleanup_old_indexes(&ai_index_dir, &manager(), now);
        assert_eq!(deleted, 1);
        assert!(!dir.exists());
    }

    #[test]
    fn keeps_an_old_index_whose_root_exists() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let root = tmp.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &root.to_string_lossy(),
            aged(now, 91),
        );
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn keeps_an_89_day_index_whose_root_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 89),
        );
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn keeps_a_fresh_index_whose_root_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 10),
        );
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn a_new_wal_makes_an_old_index_used() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 91),
        );
        // The main file is old, but a new -wal says the index was used.
        std::fs::write(dir.join("index.sqlite-wal"), b"").unwrap();
        set_modified(&dir.join("index.sqlite-wal"), aged(now, 10));
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn a_future_date_is_an_index_in_use() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            now + Duration::from_secs(24 * 60 * 60),
        );
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn an_error_other_than_not_found_is_not_a_gone_root() {
        // A file in the way. Windows says NotFound of it, and has another error
        // for a name that it does not accept.
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let blocker = tmp.path().join("blocker");
        std::fs::write(&blocker, b"").unwrap();
        let root = if cfg!(windows) {
            tmp.path().join("no<name")
        } else {
            blocker.join("child")
        };
        assert_ne!(
            std::fs::metadata(&root).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        let root = root.to_string_lossy().into_owned();
        let dir = make_index(&ai_index_dir, "0123456789abcdef", &root, aged(now, 91));
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn a_symlinked_index_dir_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        std::fs::create_dir_all(&ai_index_dir).unwrap();
        let now = SystemTime::now();
        // The real index lives outside `ai-index`, so only the link
        // is a candidate: a link is not an index, however old.
        let real = tmp.path().join("real-index");
        std::fs::create_dir_all(&real).unwrap();
        let conn = super::super::open_db(&real.join("index.sqlite"), &gone_root(&tmp)).unwrap();
        drop(conn);
        set_modified(&real.join("index.sqlite"), aged(now, 91));
        let link = ai_index_dir.join("fedcba9876543210");
        crate::test_links::link_dir(&real, &link);
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(real.exists());
    }

    #[test]
    fn names_that_are_not_16_hex_digits_are_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        for key in ["0123456789abcde", "0123456789abcdef0", "0123456789abcdeg"] {
            make_index(&ai_index_dir, key, &gone_root(&tmp), aged(now, 91));
        }
        let file = ai_index_dir.join("0123456789abcdef");
        std::fs::write(&file, b"").unwrap();
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(ai_index_dir.join("0123456789abcde").exists());
        assert!(file.exists());
    }

    #[test]
    fn an_index_with_anything_but_index_files_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let with_file = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 91),
        );
        std::fs::write(with_file.join("extra.txt"), b"").unwrap();
        let with_dir = make_index(
            &ai_index_dir,
            "fedcba9876543210",
            &gone_root(&tmp),
            aged(now, 91),
        );
        std::fs::create_dir(with_dir.join("nested")).unwrap();
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(with_file.exists());
        assert!(with_dir.exists());
    }

    #[test]
    fn an_index_that_cannot_be_read_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = ai_index_dir.join("0123456789abcdef");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.sqlite"), b"not a database").unwrap();
        set_modified(&dir.join("index.sqlite"), aged(now, 91));
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn an_index_without_root_path_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = ai_index_dir.join("0123456789abcdef");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("index.sqlite")).unwrap();
        super::super::init_schema(&conn).unwrap();
        drop(conn);
        set_modified(&dir.join("index.sqlite"), aged(now, 91));
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn unusable_root_paths_are_left_alone() {
        for root_path in ["", "relative/path", "with\0nul"] {
            assert!(!is_usable_root_path(root_path), "{root_path:?}");
        }
        let tmp = tempfile::tempdir().unwrap();
        assert!(is_usable_root_path(tmp.path().to_str().unwrap()));
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        for (key, root_path) in [
            ("0123456789abcdef", ""),
            ("fedcba9876543210", "relative/path"),
        ] {
            let dir = ai_index_dir.join(key);
            std::fs::create_dir_all(&dir).unwrap();
            let conn = Connection::open(dir.join("index.sqlite")).unwrap();
            super::super::init_schema(&conn).unwrap();
            super::super::set_meta(&conn, "root_path", root_path).unwrap();
            drop(conn);
            set_modified(&dir.join("index.sqlite"), aged(now, 91));
            assert!(dir.exists());
        }
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        assert!(ai_index_dir.join("0123456789abcdef").exists());
        assert!(ai_index_dir.join("fedcba9876543210").exists());
    }

    #[test]
    fn an_open_index_is_never_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 91),
        );
        // The key is in `stores`, as `conn_for` leaves it: the folder
        // is open, however old its files look.
        let state = IndexManager::default();
        let mut stores = state.stores.blocking_lock();
        stores.insert(
            "0123456789abcdef".into(),
            std::sync::Arc::new(std::sync::Mutex::new(Connection::open_in_memory().unwrap())),
        );
        drop(stores);
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &state, now), 0);
        assert!(dir.exists());
    }

    #[test]
    fn missing_empty_file_and_linked_ai_index_are_noops() {
        let tmp = tempfile::tempdir().unwrap();
        let state = manager();
        assert_eq!(
            cleanup_old_indexes(&tmp.path().join("ai-index"), &state, SystemTime::now()),
            0
        );
        let empty = tmp.path().join("ai-index");
        std::fs::create_dir(&empty).unwrap();
        assert_eq!(cleanup_old_indexes(&empty, &state, SystemTime::now()), 0);
        let file = tmp.path().join("ai-index-file");
        std::fs::write(&file, b"").unwrap();
        assert_eq!(cleanup_old_indexes(&file, &state, SystemTime::now()), 0);
        let link = tmp.path().join("ai-index-link");
        crate::test_links::link_dir(&empty, &link);
        assert_eq!(cleanup_old_indexes(&link, &state, SystemTime::now()), 0);
    }

    #[test]
    fn looking_at_a_kept_index_never_makes_it_newer() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let root = tmp.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let dir = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &root.to_string_lossy(),
            aged(now, 91),
        );
        let before = std::fs::metadata(dir.join("index.sqlite"))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 0);
        // The read-only look left the old date alone: still old enough
        // to be deleted the day its root goes.
        assert_eq!(
            std::fs::metadata(dir.join("index.sqlite"))
                .unwrap()
                .modified()
                .unwrap(),
            before
        );
    }

    #[test]
    fn a_failure_goes_on_to_the_next_index() {
        let tmp = tempfile::tempdir().unwrap();
        let ai_index_dir = tmp.path().join("ai-index");
        let now = SystemTime::now();
        let gone = make_index(
            &ai_index_dir,
            "0123456789abcdef",
            &gone_root(&tmp),
            aged(now, 91),
        );
        let unreadable = ai_index_dir.join("1111111111111111");
        std::fs::create_dir_all(&unreadable).unwrap();
        std::fs::write(unreadable.join("index.sqlite"), b"junk").unwrap();
        set_modified(&unreadable.join("index.sqlite"), aged(now, 91));
        let also_gone = make_index(
            &ai_index_dir,
            "2222222222222222",
            &gone_root(&tmp),
            aged(now, 91),
        );
        assert_eq!(cleanup_old_indexes(&ai_index_dir, &manager(), now), 2);
        assert!(!gone.exists());
        assert!(!also_gone.exists());
        assert!(unreadable.exists());
    }

    #[test]
    fn opening_an_old_index_makes_it_new_again() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("0123456789abcdef");
        std::fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        let conn = super::super::open_db(&dir.join("index.sqlite"), "/some/where").unwrap();
        drop(conn);
        set_modified(&dir.join("index.sqlite"), aged(now, 100));
        if let Ok(wal) = std::fs::metadata(dir.join("index.sqlite-wal")) {
            let _ = wal;
            set_modified(&dir.join("index.sqlite-wal"), aged(now, 100));
        }
        // A new opening writes in the index: the newest of the two
        // files must come back new.
        let conn = super::super::open_db(&dir.join("index.sqlite"), "/some/where").unwrap();
        drop(conn);
        let newest = ["index.sqlite", "index.sqlite-wal"]
            .iter()
            .filter_map(|name| std::fs::metadata(dir.join(name)).ok())
            .filter_map(|meta| meta.modified().ok())
            .max()
            .unwrap();
        assert!(
            newest > aged(now, 90),
            "opening did not make the index new: {newest:?} vs cutoff {:?}",
            aged(now, 90)
        );
    }
}
