//! Writes a file the person cannot rebuild, so that a full disk, a crash or a
//! reader in the middle of a save never finds it empty or half written: the
//! content goes to a temporary file in the folder of the real target, is
//! flushed to the disk, and then replaces the target in one step.
//!
//! The rule for writing in place (`Stop::InPlace`), as `std::fs::write` does:
//! only when the replacement would lose something the file has, or cannot be
//! done there at all. That is:
//! - the target is not a regular file (a device, a pipe) or its path does not
//!   resolve (a link to a file that does not exist yet; on Windows, a drive that
//!   cannot tell the real path);
//! - the file has more than one hard link, a set-user/group-id bit, or an owner,
//!   attribute or flag that this process cannot give to a new file;
//! - this process cannot both read and write the target;
//! - the folder does not accept a new file, or the system refuses the
//!   replacement (a file mounted by itself; on Windows, a program that holds
//!   the file open without sharing its deletion).
//!
//! Any other failure, a full disk or a failing one above all, is never one of
//! them: it is returned, and the old content stays whole.
//!
//! Two operations of this app on one file wait for each other in `file_queue`.
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};

pub(crate) const PREFIX: &str = ".markdraw-save-";
/// The new content, until it replaces the target.
pub(crate) const NEW: &str = ".tmp";
/// Windows only: the old content, for the moment the replacement takes.
pub(crate) const OLD: &str = ".bak";
const ID_LENGTH: usize = 16;
/// A temporary file this old belongs to no save in progress.
const LEFTOVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Another program that replaces the file each time stops the save.
const ATTEMPTS: usize = 5;

enum Stop {
    /// Nothing was changed; the file must be written in place.
    InPlace,
    /// Nothing was changed; the save failed.
    Failed(io::Error),
    /// Nothing was changed; the path names another file than the one that was
    /// opened: another program replaced it meanwhile.
    Changed,
}

impl From<io::Error> for Stop {
    fn from(error: io::Error) -> Self {
        if refused(&error) {
            Stop::InPlace
        } else {
            Stop::Failed(error)
        }
    }
}

/// Replace the content of `path`, or create it. The folder must exist. The file
/// may be read for a copy meanwhile: `before_in_place` is called before a write
/// in place, which such a reader could see half done.
pub(crate) fn write_beside_copies(
    path: &Path,
    content: &[u8],
    before_in_place: impl FnOnce(),
) -> io::Result<()> {
    for _ in 0..ATTEMPTS {
        match replace(path, content) {
            Ok(()) => return Ok(()),
            Err(Stop::InPlace) => {
                before_in_place();
                return fs::write(path, content);
            }
            Err(Stop::Failed(error)) => return Err(error),
            // Again, now with the attributes of the file that is there.
            Err(Stop::Changed) => {}
        }
    }
    Err(ErrorKind::ResourceBusy.into())
}

/// Do both paths name one file, through links or by a second name of it?
pub(crate) fn is_same_file(a: &Path, b: &Path) -> bool {
    let identity_at = |path: &Path| {
        // Before opening: opening a pipe waits for its other end.
        let regular = fs::metadata(path).is_ok_and(|m| m.is_file());
        let found = regular.then(|| File::open(path).and_then(|file| identity(&file)).ok())??;
        Some((found.volume, found.file))
    };
    is_one_identity(|| identity_at(a), || identity_at(b))
}

/// A save puts a new file in the place of the old one. Between the two looks that makes
/// one file seem two, so `a` must still be what it was when `b` was looked at.
fn is_one_identity<T: PartialEq>(
    mut a: impl FnMut() -> Option<T>,
    mut b: impl FnMut() -> Option<T>,
) -> bool {
    let mut first = a();
    for _ in 0..ATTEMPTS {
        let second = b();
        if first.is_some() && first == second {
            return true;
        }
        let again = a();
        if again == first {
            return false;
        }
        first = again;
    }
    false
}

/// Which file or folder `path` names now, or `None` when there is none. Two
/// answers differ when it was deleted and made again.
#[cfg(not(target_os = "macos"))]
pub(crate) fn place_on_disk(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    let found = identity_of(&fs::metadata(path).ok()?);
    #[cfg(windows)]
    let found = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        // No access is asked for, only who it is. The flag is for folders.
        let mut options = fs::OpenOptions::new();
        options.access_mode(0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        identity(&options.open(path).ok()?).ok()?
    };
    Some((found.volume, found.file))
}

/// Which file or folder the name `path` holds now, or `None` when there is none. A failed
/// copy takes a name away only while it still holds what that copy made there. A link is
/// itself on Unix, and what it leads to on Windows.
pub(crate) fn entry_identity(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        let found = identity_of(&fs::symlink_metadata(path).ok()?);
        Some((found.volume, found.file))
    }
    #[cfg(windows)]
    {
        place_on_disk(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

/// Rename `from` to `to` only when `to` is free. A name that is taken, also
/// by a link or by a link to nothing, is `AlreadyExists` and both entries
/// stay as they were. Works for files, folders and links: the link itself is
/// renamed, never its target. Two hard links of one file are a taken name:
/// the plain rename would say yes and do nothing, this one refuses.
/// A system that does not know the exclusive request (`EINVAL`, `ENOSYS`
/// or `ENOTSUP`) gets the look-then-plain-rename of `rename_unsupported`:
/// the kernel has no `renameat2` (`ENOSYS`, Linux before 3.15), the flags
/// are not known (`EINVAL`), or the disk does not take them (`ENOTSUP` /
/// `EOPNOTSUPP` on macOS, where the two numbers differ).
pub(crate) fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let (from, to) = (
            std::ffi::CString::new(from.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(ErrorKind::InvalidFilename))?,
            std::ffi::CString::new(to.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(ErrorKind::InvalidFilename))?,
        );
        // Through the syscall, not the libc wrapper: a C library without
        // the `renameat2` symbol still builds and starts. `SYS_renameat2`
        // needs kernel 3.15 (2014); older kernels answer `ENOSYS`.
        // SAFETY: the two names end in NUL and live for the whole call.
        let result = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                from.as_ptr(),
                libc::AT_FDCWD,
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINVAL) | Some(libc::ENOSYS) | Some(libc::ENOTSUP) => {
                rename_unsupported(
                    Path::new(OsStr::from_bytes(from.as_bytes())),
                    Path::new(OsStr::from_bytes(to.as_bytes())),
                )
            }
            _ => Err(error),
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let (from, to) = (
            std::ffi::CString::new(from.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(ErrorKind::InvalidFilename))?,
            std::ffi::CString::new(to.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(ErrorKind::InvalidFilename))?,
        );
        // `renamex_np` is in macOS since 10.12, older than any that the app runs on.
        // SAFETY: the two names end in NUL and live for the whole call.
        if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) } == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINVAL) | Some(libc::ENOSYS) | Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP) => {
                rename_unsupported(
                    Path::new(OsStr::from_bytes(from.as_bytes())),
                    Path::new(OsStr::from_bytes(to.as_bytes())),
                )
            }
            _ => Err(error),
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let wide = |path: &Path| -> io::Result<Vec<u16>> {
            let units: Vec<u16> = path.as_os_str().encode_wide().collect();
            if units.contains(&0) {
                return Err(io::Error::from(ErrorKind::InvalidFilename));
            }
            Ok(units.into_iter().chain([0]).collect())
        };
        // No `MOVEFILE_REPLACE_EXISTING`: a taken name is refused.
        let (from_w, to_w) = (wide(from)?, wide(to)?);
        // SAFETY: the two names end in NUL and live for the whole call.
        if unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), 0) } != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        // `std::fs::rename` also takes a path longer than `MAX_PATH`, and this call does
        // only in the verbatim form. The canonical folder has that form, also for a
        // share and for a path written with `/`; the entry itself may be a link, so its
        // own name is not resolved.
        let verbatim = |path: &Path| Some(fs::canonicalize(path.parent()?).ok()?.join(path.file_name()?));
        let too_long = matches!(error.raw_os_error(), Some(3) | Some(206));
        let (Some(from), Some(to), true) = (verbatim(from), verbatim(to), too_long) else {
            return Err(error);
        };
        let (from_w, to_w) = (wide(&from)?, wide(&to)?);
        // SAFETY: the two names end in NUL and live for the whole call.
        if unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), 0) } != 0 {
            return Ok(());
        }
        Err(io::Error::last_os_error())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        rename_unsupported(from, to)
    }
}

/// The rename of a system without an exclusive one: look, then the plain
/// rename. A name that is there, also a link to nothing, is
/// `AlreadyExists` and both entries stay as they were. The moment between
/// the look and the rename remains: that is what the exclusive request
/// above takes away, and what this fallback cannot.
fn rename_unsupported(from: &Path, to: &Path) -> io::Result<()> {
    if fs::symlink_metadata(to).is_ok() {
        return Err(io::Error::from(ErrorKind::AlreadyExists));
    }
    fs::rename(from, to)
}

/// A name of ours, split: the save's id, and the name of the document it
/// writes when the temporary carries it. Anonymous names (left by an older
/// version, or too long to carry a name) have no document.
pub(crate) struct TemporaryName<'a> {
    pub id: &'a str,
    pub document: Option<&'a str>,
}

fn is_hex_id(text: &str) -> bool {
    text.len() == ID_LENGTH && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn parse<'a>(name: &'a OsStr, suffix: &str) -> Option<TemporaryName<'a>> {
    let rest = name.to_str()?.strip_prefix(PREFIX)?.strip_suffix(suffix)?;
    if is_hex_id(rest) {
        return Some(TemporaryName { id: rest, document: None });
    }
    // Named: `<id>-<document>`. The document may itself hold `-` and `.`.
    let (id, document) = rest.split_once('-')?;
    if is_hex_id(id) && !document.is_empty() {
        Some(TemporaryName { id, document: Some(document) })
    } else {
        None
    }
}

/// The same temporary, with the other suffix: the new content's `.bak`, or
/// the old content's `.tmp`.
pub(crate) fn with_suffix(parsed: TemporaryName<'_>, suffix: &str) -> String {
    match parsed.document {
        Some(document) => format!("{PREFIX}{}-{document}{suffix}", parsed.id),
        None => format!("{PREFIX}{}{suffix}", parsed.id),
    }
}

/// Is this the name of a file that only exists during a save (or was left by a
/// crash in the middle of one)? The tree, the search and the watchers skip it.
pub(crate) fn is_temporary(name: &OsStr) -> bool {
    parse(name, NEW).or_else(|| parse(name, OLD)).is_some()
}

fn fits(name: &str) -> bool {
    // One name per system: 255 bytes, or 255 UTF-16 units on Windows.
    #[cfg(windows)]
    {
        name.encode_utf16().count() <= 255
    }
    #[cfg(not(windows))]
    {
        name.len() <= 255
    }
}

/// The temporary's name for `id`. Carries the document's name so a crash
/// between the two renames of `ReplaceFileW` still says what it was; when
/// that would not fit, the anonymous name of today, with no recovery for it.
fn temporary_name(id: &str, document: Option<&str>, suffix: &str) -> String {
    if let Some(document) = document {
        let named = format!("{PREFIX}{id}-{document}{suffix}");
        if fits(&named) {
            return named;
        }
    }
    format!("{PREFIX}{id}{suffix}")
}

/// Removes the new content unless the save took it. It stays while the old one
/// is still aside (Windows): then neither could be put back, and alone the old
/// one would pass for replaced (`remove_leftovers`).
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let old = fs::symlink_metadata(self.0.with_extension(&OLD[1..]));
        if old.is_err_and(|e| e.kind() == ErrorKind::NotFound) {
            let _ = fs::remove_file(&self.0);
        }
    }
}

/// Replacements that began and that ended, of any file. While one runs, a list
/// of its folder can miss the file: its name goes from one entry to another.
static BEGUN: AtomicU64 = AtomicU64::new(0);
static ENDED: AtomicU64 = AtomicU64::new(0);

struct Replacement;
impl Replacement {
    fn begin() -> Self {
        BEGUN.fetch_add(1, Ordering::SeqCst);
        Self
    }
}
impl Drop for Replacement {
    fn drop(&mut self) {
        ENDED.fetch_add(1, Ordering::SeqCst);
    }
}

/// Calls `list` until no file was replaced meanwhile, and returns that result.
/// If saves never leave it alone, returns all the results: a file that one of
/// them missed is in another.
pub(crate) fn undisturbed<T>(mut list: impl FnMut() -> T) -> Vec<T> {
    const ATTEMPTS: usize = 10;
    let mut all = Vec::new();
    for _ in 0..ATTEMPTS {
        let ended = ENDED.load(Ordering::SeqCst);
        let quiet = BEGUN.load(Ordering::SeqCst) == ended;
        let listed = list();
        if quiet && BEGUN.load(Ordering::SeqCst) == ended {
            return vec![listed];
        }
        all.push(listed);
        std::thread::sleep(Duration::from_millis(1));
    }
    all
}

#[cfg(test)]
thread_local! {
    /// What another program does after the new content is on the disk and before
    /// the last check: no wait of a test can hit that moment for sure.
    static MEANWHILE: std::cell::RefCell<Option<Box<dyn FnMut()>>> = const { std::cell::RefCell::new(None) };
}

fn replace(path: &Path, content: &[u8]) -> Result<(), Stop> {
    // Through every link, so the link stays and its target gets the content.
    let (real, old) = match fs::canonicalize(path) {
        Ok(real) => {
            let old = open_old(&real)?;
            (real, Some(old))
        }
        Err(error)
            if error.kind() == ErrorKind::NotFound && fs::symlink_metadata(path).is_err() =>
        {
            (path.to_path_buf(), None)
        }
        // A link to a file that does not exist. On Windows, also a drive that
        // cannot tell the real path.
        Err(error) if cfg!(windows) || error.kind() == ErrorKind::NotFound => {
            return Err(Stop::InPlace)
        }
        Err(error) => return Err(error.into()),
    };
    let folder = real.parent().ok_or(Stop::InPlace)?;
    let (temporary, file) = create(folder, old.is_some(), real.file_name())?;
    // `file` moves in, so it is closed before the replacement and the removal.
    fill(file, old.as_ref(), content)?;

    #[cfg(test)]
    MEANWHILE.with_borrow_mut(|act| act.iter_mut().for_each(|act| act()));
    unchanged(&real, old.as_ref())?;
    // Closed before the replacement: on Windows our own handle would refuse it,
    // and elsewhere the end of the old file is one of the events a watcher gets,
    // which then come all together, as the ones of a write in place.
    #[cfg(windows)]
    let existed = old.is_some();
    drop(old);
    let replacement = Replacement::begin();
    #[cfg(windows)]
    let replaced = if existed {
        replace_existing(&temporary.0, &real)
    } else {
        fs::rename(&temporary.0, &real)
    };
    #[cfg(not(windows))]
    let replaced = fs::rename(&temporary.0, &real);

    drop(replacement);
    replaced?;
    // The name is free now: nothing to remove.
    std::mem::forget(temporary);
    remove_leftovers(folder);
    Ok(())
}

/// The current file, for its attributes. A file this process may not write must
/// stay refused, also where the folder would accept the replacement.
fn open_old(real: &Path) -> Result<File, Stop> {
    // Before opening: opening a pipe waits for its other end.
    if !fs::metadata(real)?.is_file() {
        return Err(Stop::InPlace);
    }
    writable(real)?;
    let old = File::open(real)?;
    if identity(&old)?.links != 1 {
        return Err(Stop::InPlace);
    }
    Ok(old)
}

/// Asked, not tried: closing a file open for writing is a change for a watcher.
#[cfg(unix)]
fn writable(path: &Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: the name ends in NUL and lives for the whole call.
    match unsafe { libc::faccessat(libc::AT_FDCWD, path.as_ptr(), libc::W_OK, libc::AT_EACCESS) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Only opening tells: another program may hold the file without sharing it.
#[cfg(windows)]
fn writable(path: &Path) -> io::Result<()> {
    OpenOptions::new().write(true).open(path).map(|_| ())
}

/// Does the path still name the file that was opened, or still nothing? The last
/// thing before the replacement: another program can rename, delete or replace
/// the file while the new content goes to the disk. What it does between this
/// and the replacement is not seen.
fn unchanged(real: &Path, old: Option<&File>) -> Result<(), Stop> {
    let now = match fs::symlink_metadata(real) {
        Ok(now) => now,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return match old {
                None => Ok(()),
                // Renamed or deleted: its old name must not come back.
                Some(_) => Err(Stop::Failed(error)),
            };
        }
        Err(error) => return Err(Stop::Failed(error)),
    };
    let Some(old) = old else {
        return Err(Stop::Changed);
    };
    let is = |a: Identity, b: Identity| (a.volume, a.file) == (b.volume, b.file);
    // `old` is open, so its number is of no other file.
    #[cfg(unix)]
    let same = is(identity_of(&now), identity(old)?);
    #[cfg(windows)]
    let same = now.is_file() && is(identity(&File::open(real)?)?, identity(old)?);
    if same {
        Ok(())
    } else {
        Err(Stop::Changed)
    }
}

fn create(folder: &Path, private: bool, document: Option<&OsStr>) -> Result<(Temporary, File), Stop> {
    create_with(folder, private, document, |options, path| options.open(path))
}

fn create_with(
    folder: &Path,
    private: bool,
    document: Option<&OsStr>,
    mut open: impl FnMut(&mut OpenOptions, &Path) -> io::Result<File>,
) -> Result<(Temporary, File), Stop> {
    let mut random = [0u8; ID_LENGTH / 2];
    getrandom::fill(&mut random).map_err(|e| Stop::Failed(io::Error::other(e.to_string())))?;
    let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let named = document.and_then(OsStr::to_str);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    // Until it gets the permissions of the old file, nobody else reads it. A
    // new file gets the ones any new file has.
    #[cfg(unix)]
    if private {
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let path = folder.join(temporary_name(&id, named, NEW));
    match open(&mut options, &path) {
        Ok(file) => Ok((Temporary(path), file)),
        // Some folders take names shorter than the 255 `fits` knows
        // (an encrypted folder on Linux takes 143 bytes): a save that
        // worked before must not fail over the longer name. Try once
        // with the short, anonymous name of before.
        Err(error) if error.kind() == ErrorKind::InvalidFilename && named.is_some() => {
            let short = folder.join(temporary_name(&id, None, NEW));
            match open(&mut options, &short) {
                Ok(file) => Ok((Temporary(short), file)),
                Err(error) => Err(error.into()),
            }
        }
        Err(error) => Err(error.into()),
    }
}

fn fill(mut file: File, old: Option<&File>, content: &[u8]) -> Result<(), Stop> {
    if let Some(old) = old {
        // Before the content: a file that must be written in place costs nothing.
        keep(old, &file).map_err(|error| {
            // "Invalid": this file system, or the list of users of a sandbox,
            // does not know the value.
            if not_allowed(&error) || error.kind() == ErrorKind::InvalidInput {
                Stop::InPlace
            } else {
                // The disk may be failing: the old content is the only one.
                Stop::Failed(error)
            }
        })?;
    }
    file.write_all(content)
        .and_then(|()| flush(&file))
        .map_err(Stop::Failed)
}

/// Copy `from` to `to` only if the name is free: an entry that is there, also a link to
/// nothing, is `AlreadyExists` and stays as it was. A source that is a link is followed. A
/// failed copy takes away only the file that it made.
pub(crate) fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    copy_to_free_name(from, to, false, &|_| Ok(()))
}

/// The same, with the copy on the disk before the answer.
pub(crate) fn copy_file_flushed(from: &Path, to: &Path) -> io::Result<()> {
    copy_to_free_name(from, to, true, &|_| Ok(()))
}

/// The copies of macOS and of Windows refuse a name that is taken, but they write through a
/// link to nothing.
#[cfg(any(target_os = "macos", windows))]
fn refuse_taken_name(to: &Path) -> io::Result<()> {
    match fs::symlink_metadata(to) {
        Ok(_) => Err(ErrorKind::AlreadyExists.into()),
        Err(_) => Ok(()),
    }
}

/// `after_copy` is for the tests: another program that acts at that moment, or a failure.
#[cfg(not(windows))]
fn copy_to_free_name(
    from: &Path,
    to: &Path,
    flushed: bool,
    after_copy: &dyn Fn(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut source = File::open(from)?;
    let meta = source.metadata()?;
    // The read of a pipe or of a device could wait forever.
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the source of the copy is not a file",
        ));
    }
    let (mut file, is_cloned) = match clone_to_free_name(&source, to)? {
        Some(file) => (file, true),
        None => {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            // Never open to others, not even while it is written.
            #[cfg(unix)]
            {
                use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
                options.mode(meta.permissions().mode());
            }
            (options.open(to)?, false)
        }
    };
    let copied = (|| {
        if !is_cloned {
            copy_content(&mut source, &mut file)?;
            // The mask of the process took some of them away above.
            file.set_permissions(meta.permissions())?;
        }
        if flushed {
            flush(&file)?;
        }
        after_copy(to)
    })();
    let ours = identity(&file).ok().map(|ours| (ours.volume, ours.file));
    if copied.is_err() && ours.is_some() && entry_identity(to) == ours {
        let _ = fs::remove_file(to);
    }
    copied
}

/// The copy of the system that takes no time and keeps the tags of the Finder, as
/// `fs::copy` does; it refuses a name that is taken. `None` where the disk has none.
#[cfg(target_os = "macos")]
fn clone_to_free_name(source: &File, to: &Path) -> io::Result<Option<File>> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    refuse_taken_name(to)?;
    let name = std::ffi::CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: the source is open, and the name ends in NUL and lives for the whole call.
    if unsafe { libc::fclonefileat(source.as_raw_fd(), libc::AT_FDCWD, name.as_ptr(), 0) } == 0 {
        return File::open(to).map(Some);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ENOTSUP | libc::EXDEV) => Ok(None),
        _ => Err(error),
    }
}

/// With the tags of the Finder and the other attributes, as `fs::copy` does.
#[cfg(target_os = "macos")]
fn copy_content(source: &mut File, file: &mut File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let all = libc::COPYFILE_ACL | libc::COPYFILE_STAT | libc::COPYFILE_XATTR | libc::COPYFILE_DATA;
    // SAFETY: the two files are open for the whole call, and it takes no state.
    let copied = unsafe {
        libc::fcopyfile(source.as_raw_fd(), file.as_raw_fd(), std::ptr::null_mut(), all)
    };
    if copied == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn copy_content(source: &mut File, file: &mut File) -> io::Result<()> {
    io::copy(source, file).map(|_| ())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn clone_to_free_name(_source: &File, _to: &Path) -> io::Result<Option<File>> {
    Ok(None)
}

#[cfg(windows)]
fn copy_to_free_name(
    from: &Path,
    to: &Path,
    flushed: bool,
    after_copy: &dyn Fn(&Path) -> io::Result<()>,
) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{CopyFileExW, COPY_FILE_FAIL_IF_EXISTS};
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    refuse_taken_name(to)?;
    let (from_name, to_name) = (wide(from), wide(to));
    // SAFETY: the two names end in NUL and live for the whole call.
    let copied = unsafe {
        CopyFileExW(
            from_name.as_ptr(),
            to_name.as_ptr(),
            None,
            std::ptr::null(),
            std::ptr::null_mut(),
            COPY_FILE_FAIL_IF_EXISTS,
        )
    };
    if copied == 0 {
        // The system takes away what it had copied. Nothing goes by its name here: the
        // failure can be of the source, and the name of another program.
        return Err(io::Error::last_os_error());
    }
    let ours = place_on_disk(to);
    let finished = if flushed { flush_copy(to) } else { Ok(()) }.and_then(|()| after_copy(to));
    if finished.is_err() && ours.is_some() && place_on_disk(to) == ours {
        let _ = fs::remove_file(to);
    }
    finished
}

/// Flush the copy that `CopyFileExW` just made, opened for writing:
/// `FlushFileBuffers` on Windows asks for write access, and a read-only
/// copy (which it gives a read-only source) is made writable for the flush
/// and put back as it was.
#[cfg(windows)]
fn flush_copy(to: &Path) -> io::Result<()> {
    let perms = fs::metadata(to)?.permissions();
    let was_readonly = perms.readonly();
    if was_readonly {
        fs::set_permissions(to, writable_permissions(perms.clone()))?;
    }
    let flushed = OpenOptions::new()
        .write(true)
        .open(to)
        .and_then(|file| flush(&file));
    if was_readonly {
        let _ = fs::set_permissions(to, perms);
    }
    flushed
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn writable_permissions(mut perms: fs::Permissions) -> fs::Permissions {
    perms.set_readonly(false);
    perms
}

/// Put a folder's new entry on the disk. Unix only: Windows has no flush
/// for a folder, and the copies there answer the same way as before.
pub(crate) fn flush_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        flush(&File::open(path)?)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

pub(crate) fn flush(file: &File) -> io::Result<()> {
    let Err(error) = file.sync_all() else {
        return Ok(());
    };
    if !cannot_flush(&error) {
        return Err(error);
    }
    // macOS: a network folder may refuse the full flush of `sync_all` and
    // accept the ordinary one.
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: the descriptor is open for the whole call.
        if unsafe { libc::fsync(file.as_raw_fd()) } != 0 {
            let error = io::Error::last_os_error();
            if !cannot_flush(&error) {
                return Err(error);
            }
        }
    }
    // The file system has no flush: replacing is still safer than in place.
    Ok(())
}

fn cannot_flush(error: &io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ENOTTY) {
        return true;
    }
    matches!(
        error.kind(),
        ErrorKind::Unsupported | ErrorKind::InvalidInput
    )
}

/// Not permitted, or not supported there.
pub(crate) fn not_allowed(error: &io::Error) -> bool {
    // macOS has two codes for "not supported", and `ErrorKind` knows one.
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ENOTSUP) {
        return true;
    }
    matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::Unsupported
    )
}

/// The folder or the system does not allow a new file, or the replacement,
/// there. Anything else is a failure of the save.
fn refused(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{
            ERROR_INVALID_FUNCTION, ERROR_INVALID_PARAMETER, ERROR_LOCK_VIOLATION,
            ERROR_SHARING_VIOLATION, ERROR_UNABLE_TO_MOVE_REPLACEMENT,
            ERROR_UNABLE_TO_MOVE_REPLACEMENT_2, ERROR_UNABLE_TO_REMOVE_REPLACED,
            ERROR_USER_MAPPED_FILE,
        };
        let code = error.raw_os_error().map(|code| code as u32);
        if matches!(
            code,
            Some(
                ERROR_INVALID_FUNCTION
                    | ERROR_INVALID_PARAMETER
                    | ERROR_LOCK_VIOLATION
                    | ERROR_SHARING_VIOLATION
                    | ERROR_UNABLE_TO_MOVE_REPLACEMENT
                    | ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
                    | ERROR_UNABLE_TO_REMOVE_REPLACED
                    | ERROR_USER_MAPPED_FILE
            )
        ) {
            return true;
        }
    }
    not_allowed(error)
        || matches!(
            error.kind(),
            ErrorKind::ReadOnlyFilesystem
                | ErrorKind::ResourceBusy
                | ErrorKind::CrossesDevices
                | ErrorKind::AlreadyExists
        )
}

/// Which file this is, whatever its name.
struct Identity {
    volume: u64,
    file: u64,
    links: u64,
}

#[cfg(unix)]
fn identity_of(metadata: &fs::Metadata) -> Identity {
    use std::os::unix::fs::MetadataExt;
    Identity {
        volume: metadata.dev(),
        file: metadata.ino(),
        links: metadata.nlink(),
    }
}

#[cfg(unix)]
fn identity(file: &File) -> io::Result<Identity> {
    file.metadata().map(|m| identity_of(&m))
}

#[cfg(windows)]
fn identity(file: &File) -> io::Result<Identity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    // SAFETY: plain data, for which zero is a valid value.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is open and `info` is writable for the whole call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Identity {
        volume: info.dwVolumeSerialNumber.into(),
        file: u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
        links: info.nNumberOfLinks.into(),
    })
}

/// Give the new file what the old one has besides its content. `ReplaceFileW`
/// does it on Windows. Any error means that something would be lost.
#[cfg(windows)]
fn keep(_old: &File, _new: &File) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn keep(old: &File, new: &File) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let (was, is) = (old.metadata()?, new.metadata()?);
    if was.mode() & 0o6000 != 0 {
        return Err(ErrorKind::Unsupported.into());
    }
    if (was.uid(), was.gid()) != (is.uid(), is.gid()) {
        std::os::unix::fs::fchown(new, Some(was.uid()), Some(was.gid()))?;
    }
    keep_attributes(old, new)?;
    // Last: an access list also sets the permission bits.
    new.set_permissions(was.permissions())
}

/// Extended attributes, the access list among them. The new file can also have
/// one the old does not (a folder with a default access list gives it).
#[cfg(target_os = "linux")]
fn keep_attributes(old: &File, new: &File) -> io::Result<()> {
    use std::{ffi::CString, os::fd::AsRawFd};

    /// Calls `read` for the size and then for the data.
    fn sized(read: impl Fn(*mut u8, usize) -> isize) -> io::Result<Vec<u8>> {
        let size = read(std::ptr::null_mut(), 0);
        let size = usize::try_from(size).map_err(|_| io::Error::last_os_error())?;
        let mut data = vec![0u8; size];
        if size > 0 {
            let read = read(data.as_mut_ptr(), size);
            let read = usize::try_from(read).map_err(|_| io::Error::last_os_error())?;
            data.truncate(read);
        }
        Ok(data)
    }
    let names = |file: &File| -> io::Result<Vec<CString>> {
        // SAFETY: `sized` passes a buffer of the size it says.
        let list =
            sized(|data, size| unsafe { libc::flistxattr(file.as_raw_fd(), data.cast(), size) });
        match list {
            Ok(list) => Ok(list
                .split(|b| *b == 0)
                .filter(|name| !name.is_empty())
                .filter_map(|name| CString::new(name).ok())
                .collect()),
            Err(e) if e.raw_os_error() == Some(libc::EOPNOTSUPP) => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    };
    let value = |file: &File, name: &CString| {
        // SAFETY: as above, and `name` ends in NUL.
        sized(|data, size| unsafe {
            libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), data.cast(), size)
        })
    };
    let done = |result: libc::c_int| match result {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    };

    let wanted = names(old)?;
    let present = names(new)?;
    for name in present.iter().filter(|name| !wanted.contains(name)) {
        // SAFETY: the descriptor is open and `name` ends in NUL.
        done(unsafe { libc::fremovexattr(new.as_raw_fd(), name.as_ptr()) })?;
    }
    for name in &wanted {
        let data = value(old, name)?;
        if present.contains(name) && value(new, name).is_ok_and(|now| now == data) {
            continue;
        }
        // SAFETY: `data` is readable for its whole length during the call.
        done(unsafe {
            libc::fsetxattr(
                new.as_raw_fd(),
                name.as_ptr(),
                data.as_ptr().cast(),
                data.len(),
                0,
            )
        })?;
    }
    Ok(())
}

/// Extended attributes (Finder tags among them), the access list, the hidden
/// flag and the creation time.
#[cfg(target_os = "macos")]
fn keep_attributes(old: &File, new: &File) -> io::Result<()> {
    use std::os::{darwin::fs::FileTimesExt, fd::AsRawFd, macos::fs::MetadataExt};
    // SAFETY: both descriptors are open for the whole call; no state is used.
    let copied = unsafe {
        libc::fcopyfile(
            old.as_raw_fd(),
            new.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_ACL | libc::COPYFILE_XATTR,
        )
    };
    if copied != 0 {
        return Err(io::Error::last_os_error());
    }
    let was = old.metadata()?;
    // SAFETY: the descriptor is open.
    if was.st_flags() & libc::UF_HIDDEN != 0
        && unsafe { libc::fchflags(new.as_raw_fd(), libc::UF_HIDDEN) } != 0
    {
        return Err(io::Error::last_os_error());
    }
    new.set_times(fs::FileTimes::new().set_created(was.created()?))
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn keep_attributes(_old: &File, _new: &File) -> io::Result<()> {
    Ok(())
}

/// `ReplaceFileW` keeps the attributes, the access list, the streams and the
/// creation time of the old file. It works in two renames, so the old file gets
/// a name of ours in between: whatever fails, one of the two contents is put
/// back under the name of the target.
#[cfg(windows)]
fn replace_existing(new: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let old = new.with_extension(&OLD[1..]);
    let (target_w, new_w, old_w) = (wide(target), wide(new), wide(&old));
    // SAFETY: the three names end in NUL and live for the whole call.
    let replaced = unsafe {
        ReplaceFileW(
            target_w.as_ptr(),
            new_w.as_ptr(),
            old_w.as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced != 0 {
        let _ = fs::remove_file(&old);
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // Without the old file aside, another program took the target away: its
    // name must not come back.
    if fs::symlink_metadata(target).is_err()
        && fs::symlink_metadata(&old).is_ok()
        && fs::rename(&old, target).is_err()
    {
        return fs::rename(new, target);
    }
    Err(error)
}

/// Remove what a crash in the middle of a save left in `folder`, once for each
/// folder while the app is open. Only our names.
/// - A new content alone never reached its document. Only when it is old: a
///   recent one may belong to a save of another copy of the app.
/// - An old content alone (Windows) was replaced: the new content only loses its
///   name when it takes the one of the document. Something else held the old one
///   when the save tried to remove it.
/// - Both together (Windows) are a replacement that stopped half way, or one
///   that could put neither back: they stay, for they may be the only copies.
fn remove_leftovers(folder: &Path) {
    static SEEN: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);
    let first = SEEN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_default()
        .insert(folder.to_path_buf());
    if !first {
        return;
    }
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let (parsed, is_new) = if let Some(parsed) = parse(&name, NEW) {
            (parsed, true)
        } else if let Some(parsed) = parse(&name, OLD) {
            (parsed, false)
        } else {
            continue;
        };
        let is_old = || {
            entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > LEFTOVER_AGE))
        };
        let other = folder.join(with_suffix(parsed, if is_new { OLD } else { NEW }));
        let absent = fs::symlink_metadata(other).is_err_and(|e| e.kind() == ErrorKind::NotFound);
        let useless = if is_new { is_old() && absent } else { absent };
        if useless && entry.file_type().is_ok_and(|t| t.is_file()) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_links::link_file;
    use tempfile::{tempdir, TempDir};

    /// Only ends a test that hangs.
    const DEADLINE: Duration = Duration::from_secs(60);

    /// The command the frontend calls, on the thread of the test.
    fn save(path: &Path, content: &str) -> Result<(), String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let place = crate::file_queue::Place::last(&[path]);
        let (path, content) = (path.to_string_lossy().into_owned(), content.to_owned());
        let saved = runtime.block_on(async {
            tokio::time::timeout(DEADLINE, crate::write_file(place, path, content)).await
        });
        // Without waiting for a save that hangs.
        runtime.shutdown_background();
        saved.expect("the save ends")
    }

    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn folder_with_doc() -> (TempDir, PathBuf) {
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        (dir, doc)
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    /// Was the file replaced by the save, as seen by a handle opened before it?
    /// A handle on a file written in place reads the new content.
    fn replaced_by_a_save(doc: &Path) -> bool {
        let before = read(doc);
        let mut held = File::open(doc).unwrap();
        save(doc, "the new content").unwrap();
        assert_eq!(read(doc), "the new content");
        let mut seen = String::new();
        io::Read::read_to_string(&mut held, &mut seen).unwrap();
        seen == before
    }

    #[test]
    fn a_save_between_the_two_looks_does_not_make_one_file_two() {
        use std::cell::Cell;
        for count in [0, 1, 2] {
            let (file, saves) = (Cell::new(1), Cell::new(count));
            let look = || Some(file.get());
            let look_after_save = || {
                if saves.get() > 0 {
                    saves.set(saves.get() - 1);
                    file.set(file.get() + 1);
                }
                look()
            };
            assert!(is_one_identity(look, look_after_save), "{count} saves");
        }
        // Two files, of which one is saved meanwhile; and a name with no file.
        let file = Cell::new(1);
        let saved = || {
            file.set(file.get() + 1);
            Some(file.get())
        };
        assert!(!is_one_identity(saved, || Some(0)));
        assert!(!is_one_identity(|| None::<u64>, || None));
    }

    #[cfg(unix)]
    #[test]
    fn two_names_stay_one_file_while_it_is_saved() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let (dir, doc) = folder_with_doc();
        let other_name = dir.path().join("other-name");
        std::os::unix::fs::symlink(&doc, &other_name).unwrap();
        for round in 0..300 {
            let saved = AtomicBool::new(false);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    let next = dir.path().join("next");
                    fs::write(&next, "next").unwrap();
                    fs::rename(&next, &doc).unwrap();
                    saved.store(true, Ordering::Release);
                });
                while !saved.load(Ordering::Acquire) {
                    assert!(is_same_file(&doc, &other_name), "round {round}");
                }
            });
        }
    }

    #[test]
    fn a_reader_in_the_middle_of_a_save_keeps_the_whole_old_content() {
        let (dir, doc) = folder_with_doc();
        assert!(replaced_by_a_save(&doc));
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    // On Windows the name is free for a moment between the two renames of
    // `ReplaceFileW`, so an open can fail there; the test above covers it.
    #[cfg(unix)]
    #[test]
    fn a_reader_never_sees_less_than_one_whole_content() {
        let (_dir, doc) = folder_with_doc();
        let contents = ["a".repeat(300_000), "b".repeat(200_000)];
        fs::write(&doc, &contents[0]).unwrap();
        let done = std::sync::atomic::AtomicBool::new(false);
        /// Also when a save fails: the scope waits for the reader.
        struct Finish<'a>(&'a std::sync::atomic::AtomicBool);
        impl Drop for Finish<'_> {
            fn drop(&mut self) {
                self.0.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }
        std::thread::scope(|scope| {
            let finish = Finish(&done);
            let reader = scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    let seen = read(&doc);
                    if !contents.contains(&seen) {
                        return Some(seen.len());
                    }
                }
                None
            });
            for i in 0..60 {
                save(&doc, &contents[(i + 1) % 2]).unwrap();
            }
            drop(finish);
            assert_eq!(reader.join().unwrap(), None, "bytes a reader saw");
        });
    }

    #[test]
    fn a_new_file_is_created_with_its_folders() {
        let dir = tempdir().unwrap();
        let doc = dir.path().join("a/b/doc.md");
        save(&doc, "first").unwrap();
        assert_eq!(read(&doc), "first");
        assert_eq!(names(doc.parent().unwrap()), ["doc.md"]);
        // The permissions of any new file, not the private ones of the save.
        #[cfg(unix)]
        {
            let plain = dir.path().join("plain");
            fs::write(&plain, "").unwrap();
            assert_eq!(mode(&doc), mode(&plain));
        }
    }

    #[test]
    fn a_link_stays_a_link_and_its_target_gets_the_content() {
        let (dir, doc) = folder_with_doc();
        let links = dir.path().join("links");
        fs::create_dir(&links).unwrap();
        let direct = links.join("direct.md");
        link_file(&doc, &direct);
        let relative = links.join("relative.md");
        link_file(Path::new("..").join("doc.md"), &relative);
        let chain = links.join("chain.md");
        link_file("relative.md", &chain);
        for link in [direct, relative, chain] {
            let content = format!("through {}", link.display());
            save(&link, &content).unwrap();
            assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
            assert_eq!(read(&doc), content);
            assert!(replaced_by_a_save(&doc));
        }
        assert_eq!(names(&links), ["chain.md", "direct.md", "relative.md"]);
        assert_eq!(names(dir.path()), ["doc.md", "links"]);
    }

    #[test]
    fn a_link_to_a_missing_file_creates_it() {
        let dir = tempdir().unwrap();
        let link = dir.path().join("link.md");
        link_file("later.md", &link);
        save(&link, "text").unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(read(&dir.path().join("later.md")), "text");
    }

    #[test]
    fn a_hard_link_still_shares_the_content() {
        let (dir, doc) = folder_with_doc();
        let other = dir.path().join("other.md");
        fs::hard_link(&doc, &other).unwrap();
        save(&doc, "shared").unwrap();
        assert_eq!(read(&other), "shared");
        assert_eq!(names(dir.path()), ["doc.md", "other.md"]);
    }

    #[test]
    fn a_folder_is_refused() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        assert!(save(&folder, "text").is_err());
        assert_eq!(names(dir.path()), ["folder"]);
        assert!(names(&folder).is_empty());
    }

    #[test]
    fn only_the_names_of_a_save_are_temporary() {
        for ours in [
            ".markdraw-save-0123456789abcdef.tmp",
            ".markdraw-save-0123456789abcdef.bak",
            ".markdraw-save-0123456789abcdef-notes.md.tmp",
            ".markdraw-save-0123456789abcdef-notes.md.bak",
            ".markdraw-save-0123456789abcdef-my file.v2.md.tmp",
            ".markdraw-save-0123456789abcdef-ümlaut.md.tmp",
        ] {
            assert!(is_temporary(OsStr::new(ours)), "{ours}");
        }
        for theirs in [
            "doc.md",
            ".markdraw-save-notes.tmp",
            ".markdraw-save-0123456789abcdeg.tmp",
            ".markdraw-save-0123456789ABCDEF.tmp",
            ".markdraw-save-0123456789abcdef0.tmp",
            ".markdraw-save-0123456789abcdef.tmp.md",
            "markdraw-save-0123456789abcdef.tmp",
            ".markdraw-save-0123456789abcdef-.tmp",
            ".markdraw-save-0123456789abcdefnotes.md.tmp",
            ".markdraw-save-0123456789abcdef-notes.md.tmp.md",
        ] {
            assert!(!is_temporary(OsStr::new(theirs)), "{theirs}");
        }
    }

    #[test]
    fn the_temporary_carries_the_document_name_when_it_fits() {
        let id = "0123456789abcdef";
        assert_eq!(
            temporary_name(id, Some("notes.md"), NEW),
            ".markdraw-save-0123456789abcdef-notes.md.tmp"
        );
        assert_eq!(
            temporary_name(id, Some("my file.v2.md"), OLD),
            ".markdraw-save-0123456789abcdef-my file.v2.md.bak"
        );
        assert_eq!(
            temporary_name(id, None, NEW),
            ".markdraw-save-0123456789abcdef.tmp"
        );
        // 15 (prefix) + 16 (id) + 1 (dash) + 219 + 4 (suffix) = 255 bytes.
        let fits = "n".repeat(219);
        assert_eq!(
            temporary_name(id, Some(&fits), NEW),
            format!(".markdraw-save-{id}-{fits}.tmp")
        );
        // One byte over: the anonymous name, with no recovery for it.
        let over = "n".repeat(220);
        assert_eq!(
            temporary_name(id, Some(&over), NEW),
            ".markdraw-save-0123456789abcdef.tmp"
        );
    }

    #[test]
    fn an_emoji_document_name_fits_by_units_on_windows_and_bytes_elsewhere() {
        let id = "0123456789abcdef";
        // 36 fixed units/bytes: prefix 15 + id 16 + dash 1 + suffix 4.
        // Windows counts UTF-16 units (an emoji is two), other systems
        // count bytes (an emoji is four): 109/54 fit, one more does not.
        #[cfg(windows)]
        let (fits, over) = (109, 110);
        #[cfg(not(windows))]
        let (fits, over) = (54, 55);
        let emoji = "🦀".repeat(fits);
        assert_eq!(
            temporary_name(id, Some(&emoji), NEW),
            format!(".markdraw-save-{id}-{emoji}.tmp")
        );
        let emoji = "🦀".repeat(over);
        assert_eq!(
            temporary_name(id, Some(&emoji), NEW),
            ".markdraw-save-0123456789abcdef.tmp"
        );
    }

    #[test]
    fn a_name_the_disk_refuses_tries_once_with_the_short_name() {
        let dir = tempdir().unwrap();
        let mut attempts: Vec<String> = Vec::new();
        let mut calls = 0;
        let (temporary, file) = create_with(
            dir.path(),
            false,
            Some(OsStr::new("notes.md")),
            |options, path| {
                calls += 1;
                attempts.push(path.file_name().unwrap().to_string_lossy().into_owned());
                if calls == 1 {
                    // The system call's answer for a name that is too
                    // long for this folder.
                    #[cfg(unix)]
                    let errno = libc::ENAMETOOLONG;
                    #[cfg(windows)]
                    let errno = 206; // ERROR_FILENAME_EXCED_RANGE
                    #[cfg(not(any(unix, windows)))]
                    let errno = 36;
                    return Err(io::Error::from_raw_os_error(errno));
                }
                options.open(path)
            },
        )
        .unwrap_or_else(|_| panic!("the short name accepts a new file"));
        assert_eq!(calls, 2);
        assert!(attempts[0].ends_with("-notes.md.tmp"), "{attempts:?}");
        // The short name is the same id, anonymous: no document name.
        let id = attempts[0].trim_start_matches(".markdraw-save-").split_once('-').unwrap().0;
        assert_eq!(attempts[1], format!(".markdraw-save-{id}.tmp"));
        assert_eq!(attempts[1], temporary.0.file_name().unwrap().to_string_lossy());
        drop(file);
        drop(temporary);
        assert_eq!(names(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_short_name_refused_too_is_an_error() {
        let dir = tempdir().unwrap();
        let mut calls = 0;
        let result = create_with(dir.path(), false, Some(OsStr::new("notes.md")), |_options, _path| {
            calls += 1;
            #[cfg(unix)]
            let errno = libc::ENAMETOOLONG;
            #[cfg(windows)]
            let errno = 206;
            #[cfg(not(any(unix, windows)))]
            let errno = 36;
            Err(io::Error::from_raw_os_error(errno))
        });
        assert!(result.is_err());
        // One retry only: the named name, then the short one.
        assert_eq!(calls, 2);
        assert_eq!(names(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_save_makes_a_named_temporary() {
        let dir = tempdir().unwrap();
        let Ok((temporary, _file)) =
            create(dir.path(), false, Some(OsStr::new("notes.md")))
        else {
            panic!("the folder accepts a new file");
        };
        let name = temporary.0.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with(".markdraw-save-"), "{name}");
        assert!(name.ends_with("-notes.md.tmp"), "{name}");
        assert!(is_temporary(OsStr::new(&name)), "{name}");
        let parsed = parse(OsStr::new(&name), NEW).unwrap();
        assert_eq!(parsed.document, Some("notes.md"));
        drop(temporary);
        assert_eq!(names(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_read_only_copy_stays_read_only_and_is_flushed() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("note.md");
        fs::write(&source, "hi").unwrap();
        let mut readonly = fs::metadata(&source).unwrap().permissions();
        readonly.set_readonly(true);
        fs::set_permissions(&source, readonly).unwrap();
        let dest = dir.path().join("copied.md");
        copy_file_flushed(&source, &dest).unwrap();
        assert_eq!(read(&dest), "hi");
        assert!(fs::metadata(&dest).unwrap().permissions().readonly());
    }

    /// The other program made the name before the copy: the copy refuses,
    /// and what that program made stays exactly as it made it. Every kind
    /// of entry the program can have made: a file, a link to a file, a link
    /// to nothing, a folder.
    #[test]
    fn a_name_that_is_taken_is_refused_and_stays_as_it_was() {
        for kind in ["file", "link", "broken", "folder"] {
            let dir = tempdir().unwrap();
            let source = dir.path().join("source.md");
            fs::write(&source, "the copy's content").unwrap();
            let dest = dir.path().join("dest.md");
            let outside = dir.path().join("outside.md");
            match kind {
                "file" => fs::write(&dest, "made elsewhere").unwrap(),
                "folder" => fs::create_dir(&dest).unwrap(),
                "link" => {
                    fs::write(&outside, "made elsewhere").unwrap();
                    link_file(&outside, &dest);
                }
                "broken" => link_file(dir.path().join("gone.md"), &dest),
                other => unreachable!("{other}"),
            }
            let error = copy_file_flushed(&source, &dest).expect_err(kind);
            assert_eq!(error.kind(), ErrorKind::AlreadyExists, "{kind}");
            match kind {
                // The copy wrote neither into the file nor through the link.
                "file" | "link" => assert_eq!(read(&dest), "made elsewhere", "{kind}"),
                "broken" => {
                    assert!(fs::symlink_metadata(&dest).unwrap().is_symlink());
                    assert!(!dir.path().join("gone.md").exists(), "{kind}");
                }
                "folder" => assert!(dest.is_dir()),
                _ => {}
            }
            assert_eq!(read(&source), "the copy's content", "{kind}");
        }
    }

    /// `rename_new` takes a free name for a file, a folder and a link
    /// (the link itself), and leaves the source gone.
    #[test]
    fn rename_new_takes_a_free_name_for_a_file_a_folder_and_a_link() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("a.md");
        fs::write(&file, "content").unwrap();
        rename_new(&file, &dir.path().join("b.md")).unwrap();
        assert_eq!(read(&dir.path().join("b.md")), "content");
        assert!(!file.exists());
        let folder = dir.path().join("docs");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("inner.md"), "inside").unwrap();
        rename_new(&folder, &dir.path().join("sub")).unwrap();
        assert_eq!(read(&dir.path().join("sub/inner.md")), "inside");
        #[cfg(unix)]
        {
            let target = dir.path().join("target.md");
            fs::write(&target, "through").unwrap();
            let link = dir.path().join("link.md");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            rename_new(&link, &dir.path().join("moved.md")).unwrap();
            assert!(fs::symlink_metadata(dir.path().join("moved.md"))
                .unwrap()
                .is_symlink());
            assert_eq!(read(&target), "through");
            assert_eq!(read(&dir.path().join("moved.md")), "through");
        }
    }

    /// A taken name is `AlreadyExists` and both entries stay as they were:
    /// a file, a link, a link to nothing, a folder and an empty folder
    /// (the plain rename of Linux replaces an empty folder in silence).
    #[test]
    fn rename_new_refuses_a_taken_name_and_both_stay() {
        for kind in ["file", "link", "broken", "folder", "empty-folder"] {
            let dir = tempdir().unwrap();
            let from = dir.path().join("from.md");
            fs::write(&from, "mine").unwrap();
            let to = dir.path().join("to.md");
            let outside = dir.path().join("outside.md");
            match kind {
                "file" => fs::write(&to, "theirs").unwrap(),
                "folder" => {
                    fs::create_dir(&to).unwrap();
                    fs::write(to.join("theirs.md"), "theirs").unwrap();
                }
                "empty-folder" => fs::create_dir(&to).unwrap(),
                "link" => {
                    fs::write(&outside, "theirs").unwrap();
                    link_file(&outside, &to);
                }
                "broken" => link_file(dir.path().join("gone.md"), &to),
                other => unreachable!("{other}"),
            }
            assert_eq!(
                rename_new(&from, &to).unwrap_err().kind(),
                ErrorKind::AlreadyExists,
                "{kind}"
            );
            assert_eq!(read(&from), "mine", "{kind}");
            match kind {
                "file" => assert_eq!(read(&to), "theirs", "{kind}"),
                "folder" | "empty-folder" => assert!(to.is_dir(), "{kind}"),
                "link" => {
                    assert!(fs::symlink_metadata(&to).unwrap().is_symlink(), "{kind}");
                    assert_eq!(read(&outside), "theirs", "{kind}");
                }
                "broken" => {
                    assert!(fs::symlink_metadata(&to).unwrap().is_symlink(), "{kind}");
                    assert!(!dir.path().join("gone.md").exists(), "{kind}");
                }
                _ => {}
            }
        }
    }

    /// Two hard links of one file: the plain rename says yes and does
    /// nothing; `rename_new` refuses, and both names stay.
    #[cfg(unix)]
    #[test]
    fn rename_new_refuses_the_second_name_of_the_same_file() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("a.md");
        let to = dir.path().join("b.md");
        fs::write(&from, "content").unwrap();
        fs::hard_link(&from, &to).unwrap();
        assert_eq!(rename_new(&from, &to).unwrap_err().kind(), ErrorKind::AlreadyExists);
        assert_eq!(read(&from), "content");
        assert_eq!(read(&to), "content");
        assert_eq!(names(dir.path()), ["a.md", "b.md"]);
    }

    /// A path longer than the 260 characters of Windows, as `std::fs::rename` takes it.
    #[test]
    fn rename_new_takes_a_long_path_and_refuses_a_taken_name_in_it() {
        let dir = tempdir().unwrap();
        let folder = (0..6).fold(dir.path().to_path_buf(), |path, _| path.join("n".repeat(60)));
        fs::create_dir_all(&folder).unwrap();
        let (from, to) = (folder.join("a.md"), folder.join("b.md"));
        fs::write(&from, "mine").unwrap();
        rename_new(&from, &to).unwrap();
        assert_eq!(read(&to), "mine");
        fs::write(&from, "other").unwrap();
        assert_eq!(rename_new(&from, &to).unwrap_err().kind(), ErrorKind::AlreadyExists);
        assert_eq!((read(&from), read(&to)), ("other".to_string(), "mine".to_string()));
    }

    /// A missing source is an error and makes no destination.
    #[test]
    fn rename_new_makes_no_destination_for_a_missing_source() {
        let dir = tempdir().unwrap();
        let to = dir.path().join("to.md");
        assert!(rename_new(&dir.path().join("missing.md"), &to).is_err());
        assert!(!to.exists());
    }

    /// A name with a NUL is refused before any rename is asked.
    #[cfg(unix)]
    #[test]
    fn rename_new_refuses_a_name_with_a_nul() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempdir().unwrap();
        let from = dir.path().join("a.md");
        fs::write(&from, "content").unwrap();
        let bad = PathBuf::from(OsStr::from_bytes(b"bad\0.md"));
        assert_eq!(
            rename_new(&from, &dir.path().join(bad)).unwrap_err().kind(),
            ErrorKind::InvalidFilename
        );
        assert_eq!(read(&from), "content");
    }

    /// The fallback of a system without an exclusive rename: a free name
    /// is renamed, a taken one (also a link to nothing) is refused.
    #[test]
    fn rename_unsupported_looks_then_renames() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("a.md");
        fs::write(&from, "content").unwrap();
        rename_unsupported(&from, &dir.path().join("b.md")).unwrap();
        assert_eq!(read(&dir.path().join("b.md")), "content");
        let again = dir.path().join("again.md");
        fs::write(&again, "content").unwrap();
        let taken = dir.path().join("b.md");
        assert_eq!(
            rename_unsupported(&again, &taken).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        assert_eq!(read(&again), "content");
        assert_eq!(read(&taken), "content");
    }

    /// Also the ones that the mask of the process takes from a new file.
    #[cfg(unix)]
    #[test]
    fn the_copy_has_the_permissions_of_the_source() {
        use std::os::unix::fs::PermissionsExt;
        for mode in [0o604, 0o666, 0o400] {
            let dir = tempdir().unwrap();
            let (source, dest) = (dir.path().join("source.md"), dir.path().join("copied.md"));
            fs::write(&source, "hi").unwrap();
            fs::set_permissions(&source, fs::Permissions::from_mode(mode)).unwrap();
            copy_file_flushed(&source, &dest).unwrap();
            let copied = fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
            assert_eq!((read(&dest).as_str(), copied), ("hi", mode), "{mode:o}");
        }
    }

    /// The source is followed when it is a link, as before: its content is
    /// copied through, and a link to nothing stays an error that makes no
    /// destination and no target.
    #[test]
    fn a_source_that_is_a_link_is_copied_through() {
        let dir = tempdir().unwrap();
        let outside = dir.path().join("outside.md");
        fs::write(&outside, "through").unwrap();
        let source = dir.path().join("link.md");
        link_file(&outside, &source);
        let dest = dir.path().join("copied.md");
        copy_file_flushed(&source, &dest).unwrap();
        assert_eq!(read(&dest), "through");
        let broken = dir.path().join("broken.md");
        link_file(dir.path().join("gone.md"), &broken);
        let dest2 = dir.path().join("copied2.md");
        assert!(copy_file_flushed(&broken, &dest2).is_err());
        assert!(!dest2.exists());
        assert!(!dir.path().join("gone.md").exists());
    }

    #[test]
    fn an_empty_file_is_copied_whole() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("empty.md");
        fs::write(&source, "").unwrap();
        let dest = dir.path().join("copied.md");
        copy_file_flushed(&source, &dest).unwrap();
        assert_eq!(fs::metadata(&dest).unwrap().len(), 0);
        assert_eq!(names(dir.path()), ["copied.md", "empty.md"]);
    }

    /// A copy that fails after making its file takes that file away; when
    /// another program took the name in the middle, the failure leaves what
    /// that program made. And a copy that stands answers whole.
    #[test]
    fn a_failed_copy_takes_away_only_its_own_file() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("source.md");
        fs::write(&source, "the copy's content").unwrap();
        let fails = || Err(io::Error::other("the disk stopped"));
        // Its own file goes away with it.
        let dest = dir.path().join("copied.md");
        assert!(copy_to_free_name(&source, &dest, false, &|_| fails()).is_err());
        assert!(!dest.exists());
        // The file another program made under the name in the middle of the
        // copy stays as that program made it.
        let replaced = |path: &Path| -> io::Result<()> {
            fs::remove_file(path).unwrap();
            fs::write(path, "made elsewhere").unwrap();
            fails()
        };
        assert!(copy_to_free_name(&source, &dest, false, &replaced).is_err());
        assert_eq!(read(&dest), "made elsewhere");
        // The control: the same seam, content standing: the copy answers.
        let whole = dir.path().join("whole.md");
        copy_to_free_name(&source, &whole, false, &|_| Ok(())).unwrap();
        assert_eq!(read(&whole), "the copy's content");
    }

    #[test]
    fn what_a_crash_left_is_removed_only_when_it_is_old_and_not_needed() {
        let (dir, doc) = folder_with_doc();
        let plant = |name: &str, hours: u64| {
            let file = File::create(dir.path().join(name)).unwrap();
            let time = std::time::SystemTime::now() - Duration::from_secs(hours * 60 * 60);
            file.set_modified(time).unwrap();
        };
        plant(".markdraw-save-00000000000000aa.tmp", 48);
        plant(".markdraw-save-00000000000000bb.tmp", 1);
        // Windows, between the two renames: the new content may be needed.
        plant(".markdraw-save-00000000000000cc.tmp", 48);
        plant(".markdraw-save-00000000000000cc.bak", 48);
        // Windows, after them: only the old content is left.
        plant(".markdraw-save-00000000000000dd.bak", 1);
        plant(".markdraw-save-mine.tmp", 48);
        // Named pair, both contents: they may be the only copies.
        plant(".markdraw-save-00000000000000ee-notes.md.tmp", 48);
        plant(".markdraw-save-00000000000000ee-notes.md.bak", 48);
        save(&doc, "new").unwrap();
        assert_eq!(
            names(dir.path()),
            [
                ".markdraw-save-00000000000000bb.tmp",
                ".markdraw-save-00000000000000cc.bak",
                ".markdraw-save-00000000000000cc.tmp",
                ".markdraw-save-00000000000000ee-notes.md.bak",
                ".markdraw-save-00000000000000ee-notes.md.tmp",
                ".markdraw-save-mine.tmp",
                "doc.md",
            ]
        );
    }

    #[test]
    fn the_tree_and_the_search_skip_the_file_of_a_save() {
        let (dir, _) = folder_with_doc();
        for name in [
            ".markdraw-save-00000000000000aa.tmp",
            ".markdraw-save-00000000000000aa.bak",
            ".hidden.md",
        ] {
            fs::write(dir.path().join(name), "old").unwrap();
        }
        let tree = crate::read_dir_recursive(
            dir.path(),
            dir.path(),
            &crate::ReadDirOptions {
                include_hidden_entries: true,
                respect_gitignore: false,
                opened: &[],
            },
        )
        .unwrap();
        let tree: Vec<_> = tree.into_iter().map(|e| e.name).collect();
        assert_eq!(tree, [".hidden.md", "doc.md"]);
        let found = crate::find_in_files_impl(dir.path(), "old", true, true).unwrap();
        let mut found: Vec<_> = found.into_iter().map(|m| m.path).collect();
        found.sort();
        assert_eq!(found, [".hidden.md", "doc.md"]);
    }

    /// Finder shows it on macOS, Explorer on Windows. Linux cannot set it.
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn the_creation_time_stays() {
        #[cfg(target_os = "macos")]
        use std::os::darwin::fs::FileTimesExt;
        #[cfg(windows)]
        use std::os::windows::fs::FileTimesExt;
        let (_dir, doc) = folder_with_doc();
        let created = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        let file = OpenOptions::new().write(true).open(&doc).unwrap();
        file.set_times(fs::FileTimes::new().set_created(created))
            .unwrap();
        drop(file);
        assert!(replaced_by_a_save(&doc));
        assert_eq!(fs::metadata(&doc).unwrap().created().unwrap(), created);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_finder_tags_stay() {
        let (_dir, doc) = folder_with_doc();
        let xattr = |args: &[&str]| {
            let output = std::process::Command::new("/usr/bin/xattr")
                .args(args)
                .arg(&doc)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap()
        };
        const TAGS: &str = "com.apple.metadata:_kMDItemUserTags";
        xattr(&["-w", TAGS, "red"]);
        assert!(replaced_by_a_save(&doc));
        assert_eq!(xattr(&["-p", TAGS]).trim(), "red");
    }

    #[cfg(windows)]
    mod windows {
        use super::*;
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ: u32 = 1;
        const SHARE_WRITE: u32 = 2;

        #[test]
        fn an_alternate_stream_stays() {
            let (_dir, doc) = folder_with_doc();
            let stream = PathBuf::from(format!("{}:note", doc.display()));
            fs::write(&stream, "kept").unwrap();
            assert!(replaced_by_a_save(&doc));
            assert_eq!(read(&stream), "kept");
        }

        /// The program shares writing but not deletion: a save worked before
        /// and still does, in place.
        #[test]
        fn a_file_another_program_holds_open_is_still_saved() {
            let (dir, doc) = folder_with_doc();
            let held = OpenOptions::new()
                .read(true)
                .share_mode(SHARE_READ | SHARE_WRITE)
                .open(&doc)
                .unwrap();
            save(&doc, "new").unwrap();
            assert_eq!(read(&doc), "new");
            drop(held);
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        /// The program does not share writing: refused, as before.
        #[test]
        fn a_file_another_program_locks_is_refused_and_stays_whole() {
            let (dir, doc) = folder_with_doc();
            let held = OpenOptions::new()
                .read(true)
                .share_mode(SHARE_READ)
                .open(&doc)
                .unwrap();
            save(&doc, "new").unwrap_err();
            drop(held);
            assert_eq!(read(&doc), "old");
            assert_eq!(names(dir.path()), ["doc.md"]);
        }
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    #[cfg(unix)]
    fn chmod(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_permissions_stay() {
        for bits in [0o600, 0o644, 0o666, 0o755] {
            let (_dir, doc) = folder_with_doc();
            chmod(&doc, bits);
            assert!(replaced_by_a_save(&doc));
            assert_eq!(mode(&doc), bits, "{bits:o}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_file_is_refused_and_stays_whole() {
        let (dir, doc) = folder_with_doc();
        chmod(&doc, 0o444);
        save(&doc, "new").unwrap_err();
        assert_eq!(read(&doc), "old");
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_takes_no_new_file_still_saves() {
        let (dir, doc) = folder_with_doc();
        chmod(dir.path(), 0o555);
        let saved = save(&doc, "new");
        chmod(dir.path(), 0o755);
        saved.unwrap();
        assert_eq!(read(&doc), "new");
    }

    /// The new content may be private: until it has the permissions of the old
    /// file, only its owner reads it.
    #[cfg(unix)]
    #[test]
    fn the_new_content_is_private_until_it_is_ready() {
        let dir = tempdir().unwrap();
        let Ok((temporary, _file)) = create(dir.path(), true, None) else {
            panic!("the folder accepts a new file");
        };
        assert_eq!(mode(&temporary.0), 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_with_a_set_user_bit_is_written_in_place() {
        let (dir, doc) = folder_with_doc();
        chmod(&doc, 0o4755);
        assert!(!replaced_by_a_save(&doc));
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_stays_a_pipe_and_gets_the_content() {
        use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
        let dir = tempdir().unwrap();
        let pipe = dir.path().join("pipe");
        let made = std::process::Command::new("mkfifo").arg(&pipe).status();
        assert!(made.unwrap().success());
        // Open for both, so neither this nor the save waits for the other end.
        // A pipe that got nothing is an error, not a wait.
        let mut held = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&pipe)
            .unwrap();
        save(&pipe, "text").unwrap();
        assert!(fs::metadata(&pipe).unwrap().file_type().is_fifo());
        let mut text = [0; 4];
        io::Read::read_exact(&mut held, &mut text).unwrap();
        assert_eq!(&text, b"text");
    }

    /// Saves while another program acts just before each check of the target.
    fn write_while(path: &Path, content: &str, act: impl FnMut() + 'static) -> io::Result<()> {
        MEANWHILE.set(Some(Box::new(act)));
        let written = write_beside_copies(path, content.as_bytes(), || {});
        MEANWHILE.set(None);
        written
    }

    #[test]
    fn a_file_another_program_took_away_during_the_save_does_not_come_back() {
        let (dir, doc) = folder_with_doc();
        let (from, to) = (doc.clone(), dir.path().join("moved.md"));
        let result = write_while(&doc, "new", move || fs::rename(&from, &to).unwrap());
        assert_eq!(result.unwrap_err().kind(), ErrorKind::NotFound);
        assert_eq!(names(dir.path()), ["moved.md"]);
        assert_eq!(read(&dir.path().join("moved.md")), "old");
    }

    /// Puts another file, which only its owner can read, at `path`.
    #[cfg(unix)]
    fn put_private(path: &Path, content: &str) {
        let other = path.with_file_name("other.md");
        fs::write(&other, content).unwrap();
        chmod(&other, 0o600);
        fs::rename(&other, path).unwrap();
    }

    /// The file that is there now gives the attributes.
    #[cfg(unix)]
    #[test]
    fn a_file_another_program_replaced_during_the_save_keeps_its_attributes() {
        let (dir, doc) = folder_with_doc();
        chmod(&doc, 0o644);
        let (target, mut acts) = (doc.clone(), 0);
        write_while(&doc, "new", move || {
            acts += 1;
            if acts == 1 {
                put_private(&target, "other");
            }
        })
        .unwrap();
        assert_eq!(mode(&doc), 0o600);
        assert_eq!(read(&doc), "new");
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    /// The save began without a file, and another program created it.
    #[cfg(unix)]
    #[test]
    fn a_file_another_program_created_during_the_save_keeps_its_attributes() {
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        let (target, mut acts) = (doc.clone(), 0);
        write_while(&doc, "new", move || {
            acts += 1;
            if acts == 1 {
                put_private(&target, "other");
            }
        })
        .unwrap();
        assert_eq!(mode(&doc), 0o600);
        assert_eq!(read(&doc), "new");
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    /// It never answers "saved" without the text on the disk.
    #[test]
    fn a_file_another_program_replaces_each_time_is_an_error() {
        let (dir, doc) = folder_with_doc();
        let (target, mut acts) = (doc.clone(), 0);
        let result = write_while(&doc, "new", move || {
            acts += 1;
            let other = target.with_file_name("other.md");
            fs::write(&other, format!("other {acts}")).unwrap();
            fs::rename(&other, &target).unwrap();
        });
        assert_eq!(result.unwrap_err().kind(), ErrorKind::ResourceBusy);
        assert_eq!(read(&doc), "other 5");
        assert_eq!(names(dir.path()), ["doc.md"]);
    }

    /// Windows, when neither content could be put back under the name of the
    /// document: both stay, now and after the cleaning.
    #[test]
    fn two_contents_that_could_not_be_put_back_both_stay() {
        let dir = tempdir().unwrap();
        let Ok((temporary, file)) = create(dir.path(), false, None) else {
            panic!("the folder accepts a new file");
        };
        drop(file);
        let (new, old) = (temporary.0.clone(), temporary.0.with_extension("bak"));
        fs::write(&new, "new").unwrap();
        fs::write(&old, "old").unwrap();
        drop(temporary);
        save(&dir.path().join("other.md"), "text").unwrap();
        assert_eq!(read(&new), "new");
        assert_eq!(read(&old), "old");
    }

    #[test]
    fn a_folder_is_listed_again_when_a_file_was_replaced_meanwhile() {
        let (_dir, doc) = folder_with_doc();
        let mut lists = 0;
        // Saves of other tests may disturb more lists, never fewer.
        undisturbed(|| {
            lists += 1;
            if lists <= 2 {
                save(&doc, "new").unwrap();
            }
        });
        assert!(lists >= 3, "{lists}");
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::*;
        use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};

        /// Runs `work` in a thread where the kernel answers `errno` to every
        /// call of `syscall`: a real failure in the real code, for this thread
        /// alone.
        fn failing<T: Send>(
            syscall: libc::c_long,
            errno: libc::c_int,
            work: impl FnOnce() -> T + Send,
        ) -> T {
            with_filter(refusing(syscall, errno), work)
        }

        fn step(code: u32, k: u32, jf: u8) -> libc::sock_filter {
            libc::sock_filter {
                code: code as u16,
                jt: 0,
                jf,
                k,
            }
        }
        const LOAD: u32 = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
        const EQUAL: u32 = libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K;
        const RETURN: u32 = libc::BPF_RET | libc::BPF_K;

        fn refusing(syscall: libc::c_long, errno: libc::c_int) -> Vec<libc::sock_filter> {
            vec![
                // The number of the call is the first field of `seccomp_data`.
                step(LOAD, 0, 0),
                step(EQUAL, syscall as u32, 1),
                step(RETURN, libc::SECCOMP_RET_ERRNO | errno as u32, 0),
                step(RETURN, libc::SECCOMP_RET_ALLOW, 0),
            ]
        }

        /// Refuses the writes to files. The ones of 8 bytes wake threads, also of
        /// other tests, through the shared list of operations.
        fn writes(errno: libc::c_int) -> Vec<libc::sock_filter> {
            let size = 16 + 2 * 8 + if cfg!(target_endian = "big") { 4 } else { 0 };
            vec![
                step(LOAD, 0, 0),
                step(EQUAL, libc::SYS_write as u32, 2),
                step(LOAD, size, 0),
                step(EQUAL, 8, 1),
                step(RETURN, libc::SECCOMP_RET_ALLOW, 0),
                step(RETURN, libc::SECCOMP_RET_ERRNO | errno as u32, 0),
            ]
        }

        /// Refuses `openat` with `O_EXCL`, the third argument.
        fn creations(errno: libc::c_int) -> Vec<libc::sock_filter> {
            // The arguments have 64 bits and start at byte 16.
            let flags = 16 + 2 * 8 + if cfg!(target_endian = "big") { 4 } else { 0 };
            let set = libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K;
            vec![
                step(LOAD, 0, 0),
                step(EQUAL, libc::SYS_openat as u32, 3),
                step(LOAD, flags, 0),
                step(set, libc::O_EXCL as u32, 1),
                step(RETURN, libc::SECCOMP_RET_ERRNO | errno as u32, 0),
                step(RETURN, libc::SECCOMP_RET_ALLOW, 0),
            ]
        }

        fn with_filter<T: Send>(
            mut program: Vec<libc::sock_filter>,
            work: impl FnOnce() -> T + Send,
        ) -> T {
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let filter = libc::sock_fprog {
                            len: program.len() as u16,
                            filter: program.as_mut_ptr(),
                        };
                        // SAFETY: `filter` points to a complete program.
                        unsafe {
                            assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
                            assert_eq!(
                                libc::prctl(
                                    libc::PR_SET_SECCOMP,
                                    libc::SECCOMP_MODE_FILTER,
                                    &filter
                                ),
                                0,
                                "{}",
                                io::Error::last_os_error()
                            );
                        }
                        work()
                    })
                    .join()
                    .unwrap()
            })
        }

        // What `std::fs::rename` calls.
        #[cfg(any(target_arch = "x86_64", target_arch = "arm"))]
        const RENAME: libc::c_long = libc::SYS_rename;
        #[cfg(not(any(target_arch = "x86_64", target_arch = "arm")))]
        const RENAME: libc::c_long = libc::SYS_renameat;

        fn text(errno: libc::c_int) -> String {
            io::Error::from_raw_os_error(errno).to_string()
        }

        /// The save fails with `errno`, and nothing is lost or left behind.
        fn fails_whole(syscall: libc::c_long, errno: libc::c_int) {
            filtered_whole(refusing(syscall, errno), errno);
        }

        fn filtered_whole(program: Vec<libc::sock_filter>, errno: libc::c_int) {
            let (dir, doc) = folder_with_doc();
            set_attribute(&doc, "user.tag", b"red");
            let result = with_filter(program, || save(&doc, "new"));
            assert_eq!(result, Err(text(errno)));
            assert_eq!(read(&doc), "old");
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        #[test]
        fn a_failed_flush_is_an_error_and_keeps_the_old_content() {
            fails_whole(libc::SYS_fsync, libc::EIO);
            fails_whole(libc::SYS_fsync, libc::ENOSPC);
        }

        #[test]
        fn a_copy_whose_flush_fails_leaves_no_destination() {
            let (dir, source) = folder_with_doc();
            let dest = dir.path().join("copied.md");
            let result = failing(libc::SYS_fsync, libc::EIO, || {
                copy_file_flushed(&source, &dest)
            });
            assert_eq!(result.unwrap_err().raw_os_error(), Some(libc::EIO));
            assert!(!dest.exists());
            assert_eq!(read(&source), "old");
        }

        /// Another program has both hidden files open (an antivirus): the document
        /// comes back all the same, and the old text is beside it.
        #[test]
        fn a_recovery_whose_hidden_files_cannot_go_away_is_a_recovery() {
            let dir = tempdir().unwrap();
            let new = dir.path().join(".markdraw-save-0123456789abcdef-notes.md.tmp");
            let old = dir.path().join(".markdraw-save-0123456789abcdef-notes.md.bak");
            fs::write(&new, "the new content").unwrap();
            fs::write(&old, "the old content").unwrap();
            let result = failing(libc::SYS_unlink, libc::EACCES, || {
                crate::crash_recovery::recover(&new, &old)
            });
            assert!(result.is_ok(), "{result:?}");
            assert_eq!(read(&dir.path().join("notes.md")), "the new content");
            assert_eq!(read(&dir.path().join("notes (before the save).md")), "the old content");
            assert!(new.exists() && old.exists(), "the refusal was not real");
        }

        #[test]
        fn a_full_disk_is_an_error_at_every_step() {
            for errno in [libc::ENOSPC, libc::EDQUOT] {
                filtered_whole(writes(errno), errno);
                filtered_whole(creations(errno), errno);
                fails_whole(libc::SYS_fsetxattr, errno);
                fails_whole(RENAME, errno);
            }
        }

        /// Only "not permitted" and "not supported" write in place: after any
        /// other error the old content may be the only one that can be read.
        #[test]
        fn a_failing_disk_is_an_error_while_the_attributes_are_copied() {
            for step in [
                libc::SYS_flistxattr,
                libc::SYS_fgetxattr,
                libc::SYS_fsetxattr,
            ] {
                fails_whole(step, libc::EIO);
            }
            fails_whole(libc::SYS_faccessat2, libc::EIO);
            filtered_whole(creations(libc::EIO), libc::EIO);
            for errno in [libc::EPERM, libc::EACCES, libc::EOPNOTSUPP, libc::EINVAL] {
                let (_dir, doc) = folder_with_doc();
                set_attribute(&doc, "user.tag", b"red");
                let replaced = failing(libc::SYS_fsetxattr, errno, || replaced_by_a_save(&doc));
                assert!(!replaced, "{errno}");
            }
        }

        #[test]
        fn a_copy_that_fails_leaves_no_half_file_and_keeps_the_one_there() {
            let (dir, source) = folder_with_doc();
            let (fresh, taken) = (dir.path().join("fresh.pdf"), dir.path().join("taken.pdf"));
            fs::write(&taken, "there before").unwrap();
            for (program, errno) in [
                (writes(libc::ENOSPC), libc::ENOSPC),
                (refusing(libc::SYS_fsync, libc::EIO), libc::EIO),
            ] {
                for target in [&fresh, &taken] {
                    let failed = with_filter(program.clone(), || {
                        crate::save_file_copy_impl(&source, target)
                    });
                    assert_eq!(failed, Err(crate::CopyError::Write(text(errno))));
                }
                assert_eq!(read(&taken), "there before");
                assert_eq!(names(dir.path()), ["doc.md", "taken.pdf"]);
            }
        }

        #[test]
        fn a_file_system_without_flush_still_replaces() {
            let (dir, doc) = folder_with_doc();
            let replaced = failing(libc::SYS_fsync, libc::EINVAL, || replaced_by_a_save(&doc));
            assert!(replaced);
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        /// For example a file mounted by itself in a container.
        #[test]
        fn a_refused_replacement_writes_in_place() {
            let (dir, doc) = folder_with_doc();
            let replaced = failing(RENAME, libc::EBUSY, || replaced_by_a_save(&doc));
            assert!(!replaced);
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        const CHILD: &str = "MARKDRAW_TEST_SAVE_WITH_LIMIT";

        /// The write stops in the middle: the process may not make a file
        /// larger than 64 KiB, and the content has 1 MiB. The limit holds for a
        /// whole process, so the save runs in a child.
        #[test]
        fn a_write_that_stops_in_the_middle_keeps_the_old_content() {
            let (dir, doc) = folder_with_doc();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["safe_write::tests::linux::child_with_limit", "--exact"])
                .args(["--ignored", "--nocapture"])
                .env(CHILD, &doc)
                .output()
                .unwrap();
            let shown = format!("{output:?}");
            assert!(output.status.success(), "{shown}");
            assert!(shown.contains("1 passed"), "{shown}");
            assert_eq!(read(&doc), "old");
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        #[test]
        #[ignore = "run by the test above, in a child process"]
        fn child_with_limit() {
            let Some(doc) = std::env::var_os(CHILD) else {
                return;
            };
            let limit = libc::rlimit {
                rlim_cur: 64 * 1024,
                rlim_max: 64 * 1024,
            };
            // SAFETY: `limit` is valid; the signal would end the process
            // instead of failing the write.
            unsafe {
                libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
                assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &limit), 0);
            }
            let result = save(Path::new(&doc), &"n".repeat(1024 * 1024));
            assert_eq!(result, Err(text(libc::EFBIG)));
        }

        #[test]
        fn a_device_is_written_as_it_is() {
            assert_eq!(
                save(Path::new("/dev/full"), "text"),
                Err(text(libc::ENOSPC))
            );
            save(Path::new("/dev/null"), "text").unwrap();
        }

        fn c(text: &OsStr) -> std::ffi::CString {
            std::ffi::CString::new(text.as_bytes()).unwrap()
        }

        fn set_attribute(path: &Path, name: &str, value: &[u8]) {
            let (path, name) = (c(path.as_os_str()), c(OsStr::new(name)));
            // SAFETY: both names end in NUL and `value` is readable.
            let set = unsafe {
                libc::setxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                )
            };
            assert_eq!(set, 0, "{}", io::Error::last_os_error());
        }

        fn attribute(path: &Path, name: &str) -> Option<Vec<u8>> {
            let (path, name) = (c(path.as_os_str()), c(OsStr::new(name)));
            let mut value = vec![0u8; 1024];
            // SAFETY: both names end in NUL and `value` is writable.
            let size = unsafe {
                libc::getxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    value.as_mut_ptr().cast(),
                    value.len(),
                )
            };
            value.truncate(usize::try_from(size).ok()?);
            Some(value)
        }

        #[test]
        fn the_extended_attributes_stay() {
            let (_dir, doc) = folder_with_doc();
            set_attribute(&doc, "user.tag", b"red");
            set_attribute(&doc, "user.empty", b"");
            assert!(replaced_by_a_save(&doc));
            assert_eq!(attribute(&doc, "user.tag").unwrap(), b"red");
            assert_eq!(attribute(&doc, "user.empty").unwrap(), b"");
        }

        #[test]
        fn an_attribute_that_cannot_be_copied_writes_in_place() {
            let (dir, doc) = folder_with_doc();
            set_attribute(&doc, "user.tag", b"red");
            let replaced = failing(libc::SYS_fsetxattr, libc::EPERM, || {
                replaced_by_a_save(&doc)
            });
            assert!(!replaced);
            assert_eq!(attribute(&doc, "user.tag").unwrap(), b"red");
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        /// An access list that also lets user 1 read, as `setfacl` writes it.
        const ACCESS_LIST: &[u8] = &[
            2, 0, 0, 0, // version
            1, 0, 6, 0, 255, 255, 255, 255, // the owner: rw
            2, 0, 4, 0, 1, 0, 0, 0, // user 1: r
            4, 0, 0, 0, 255, 255, 255, 255, // the group: nothing
            16, 0, 4, 0, 255, 255, 255, 255, // mask: r
            32, 0, 0, 0, 255, 255, 255, 255, // others: nothing
        ];

        #[test]
        fn the_access_list_stays() {
            let (_dir, doc) = folder_with_doc();
            set_attribute(&doc, "system.posix_acl_access", ACCESS_LIST);
            assert!(replaced_by_a_save(&doc));
            assert_eq!(
                attribute(&doc, "system.posix_acl_access").unwrap(),
                ACCESS_LIST
            );
            assert_eq!(mode(&doc), 0o640);
        }

        #[test]
        fn the_file_does_not_take_the_access_list_of_its_folder() {
            let (dir, doc) = folder_with_doc();
            chmod(&doc, 0o640);
            set_attribute(dir.path(), "system.posix_acl_default", ACCESS_LIST);
            assert!(replaced_by_a_save(&doc));
            assert_eq!(attribute(&doc, "system.posix_acl_access"), None);
            assert_eq!(mode(&doc), 0o640);
        }

        /// A second group of this user, to give a file another group.
        fn other_group() -> u32 {
            let mut groups = [0; 128];
            // SAFETY: the buffer has the size given.
            let count = unsafe { libc::getgroups(128, groups.as_mut_ptr()) };
            // SAFETY: no arguments.
            let own = unsafe { libc::getegid() };
            groups[..usize::try_from(count).unwrap()]
                .iter()
                .copied()
                .find(|group| *group != own)
                .expect("this test needs a user in two groups")
        }

        #[test]
        fn the_group_stays_or_the_file_is_written_in_place() {
            let (dir, doc) = folder_with_doc();
            let group = other_group();
            std::os::unix::fs::chown(&doc, None, Some(group)).unwrap();
            assert!(replaced_by_a_save(&doc));
            assert_eq!(fs::metadata(&doc).unwrap().gid(), group);
            save(&doc, "old").unwrap();
            // "Invalid" is the answer in a sandbox that does not know the group.
            for errno in [libc::EPERM, libc::EINVAL] {
                let replaced = failing(libc::SYS_fchown, errno, || replaced_by_a_save(&doc));
                assert!(!replaced, "{errno}");
                assert_eq!(fs::metadata(&doc).unwrap().gid(), group);
                save(&doc, "old").unwrap();
            }
            assert_eq!(names(dir.path()), ["doc.md"]);
        }

        /// In the folder of the real target, where a replacement is one step.
        #[test]
        fn the_new_content_waits_beside_the_real_target() {
            use notify::Watcher;
            let (dir, doc) = folder_with_doc();
            let links = tempdir().unwrap();
            let link = links.path().join("link.md");
            link_file(&doc, &link);
            let (sender, events) = std::sync::mpsc::channel();
            let mut watcher = notify::recommended_watcher(sender).unwrap();
            for folder in [dir.path(), links.path()] {
                watcher
                    .watch(folder, notify::RecursiveMode::NonRecursive)
                    .unwrap();
            }
            save(&link, "new").unwrap();
            let created = std::iter::from_fn(|| events.recv_timeout(Duration::from_secs(5)).ok())
                .map(Result::unwrap)
                .find(|event| event.kind.is_create())
                .expect("the save creates a file");
            assert_eq!(created.paths[0].parent(), Some(dir.path()));
            let name = created.paths[0].file_name().unwrap();
            assert!(is_temporary(name), "{name:?}");
        }
    }
}
