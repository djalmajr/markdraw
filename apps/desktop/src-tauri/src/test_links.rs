//! Symbolic links for the tests, on every system. A test that needs a link
//! fails when it cannot have one: skipping would leave the refusal of links
//! unproved while the run stays green.
use std::path::Path;

/// `link` points to the file `target`, which may not exist.
pub fn link_file(target: impl AsRef<Path>, link: impl AsRef<Path>) {
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(target, link);
    check(made);
}

/// `link` points to the folder `target`, which may not exist. Windows keeps
/// the kind of the target in the link; Unix does not.
pub fn link_dir(target: impl AsRef<Path>, link: impl AsRef<Path>) {
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_dir(target, link);
    check(made);
}

fn check(made: std::io::Result<()>) {
    made.expect("this test needs symbolic links (on Windows, turn on Developer Mode)");
}
