//! `save_file_copy`, called as the page calls it.
use super::*;
use crate::test_links::link_file;
use serde_json::{json, Value};
use std::fs;
use std::time::SystemTime;
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindowBuilder,
};
use tempfile::{tempdir, TempDir};

/// Not a text: a copy that goes through one loses it.
const PDF: &[u8] = b"%PDF-1.7\r\n\xff\xfe\x00\x80\n%%EOF";
const OLD: &[u8] = b"what was there";

/// An open folder with a PDF, and a folder that is not open.
struct Disk {
    _dir: TempDir,
    open: PathBuf,
    other: PathBuf,
}

impl Disk {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let (open, other) = (dir.path().join("open"), dir.path().join("other"));
        fs::create_dir_all(open.join("sub")).unwrap();
        fs::create_dir(&other).unwrap();
        fs::write(open.join("sub/paper.pdf"), PDF).unwrap();
        fs::write(other.join("secret.pdf"), "secret").unwrap();
        Self {
            _dir: dir,
            open,
            other,
        }
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(&self.other)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn copy(&self, relative: &str, target: &Path) -> Result<(), Value> {
        self.copy_from("main", &self.open, relative, target)
    }

    /// The call of the page, through the same entry as in the app.
    fn copy_from(
        &self,
        window: &str,
        root: &Path,
        relative: &str,
        target: &Path,
    ) -> Result<(), Value> {
        let registry = mcp_server::Registry::default();
        registry
            .replace(vec![mcp_server::RootInput {
                name: "open".into(),
                path: self.open.clone(),
            }])
            .unwrap();
        let app = mock_builder()
            .manage(std::sync::Arc::new(registry))
            .invoke_handler(file_queue::in_order(tauri::generate_handler![
                save_file_copy
            ]))
            .build(mock_context(noop_assets()))
            .unwrap();
        let webview = WebviewWindowBuilder::new(&app, window, Default::default())
            .build()
            .unwrap();
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        get_ipc_response(
            &webview,
            InvokeRequest {
                cmd: "save_file_copy".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: origin.parse().unwrap(),
                body: InvokeBody::Json(
                    json!({ "root": root, "relativePath": relative, "target": target }),
                ),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|_| ())
    }
}

#[test]
fn the_copy_has_every_byte_of_the_disk_and_leaves_nothing_else() {
    let disk = Disk::new();
    let (fresh, taken) = (disk.other.join("fresh.pdf"), disk.other.join("taken.pdf"));
    fs::write(&taken, OLD).unwrap();
    disk.copy("sub/paper.pdf", &fresh).unwrap();
    assert_eq!(fs::read(&fresh).unwrap(), PDF);

    let newer = [PDF, b"\xfemore"].concat();
    fs::write(disk.open.join("sub/paper.pdf"), &newer).unwrap();
    disk.copy("sub/paper.pdf", &taken).unwrap();
    assert_eq!(fs::read(&taken).unwrap(), newer);
    assert_eq!(fs::read(&fresh).unwrap(), PDF);
    assert_eq!(disk.names(), ["fresh.pdf", "secret.pdf", "taken.pdf"]);
}

#[test]
fn only_a_file_of_an_open_folder_is_copied() {
    let disk = Disk::new();
    let secret = disk.other.join("secret.pdf");
    link_file(&secret, disk.open.join("link.pdf"));
    let target = disk.other.join("out.pdf");
    let absolute = secret.to_string_lossy().into_owned();
    let parent = disk.open.parent().unwrap();
    for (window, root, relative) in [
        ("main", disk.other.as_path(), "secret.pdf"),
        ("main", parent, "open/sub/paper.pdf"),
        ("main", &disk.open, "../other/secret.pdf"),
        ("main", &disk.open, absolute.as_str()),
        ("main", &disk.open, "link.pdf"),
        ("another", &disk.open, "sub/paper.pdf"),
    ] {
        let refused = disk
            .copy_from(window, root, relative, &target)
            .expect_err(relative);
        assert_eq!(refused["step"], "read", "{relative}");
        assert!(!target.exists(), "{relative}");
    }
    // The same folder and window, with a file of its own.
    disk.copy("sub/paper.pdf", &target).unwrap();
    assert_eq!(fs::read(&target).unwrap(), PDF);
}

#[test]
fn the_original_itself_is_not_written() {
    let disk = Disk::new();
    let paper = disk.open.join("sub/paper.pdf");
    let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    let file = fs::OpenOptions::new().write(true).open(&paper).unwrap();
    file.set_modified(long_ago).unwrap();
    drop(file);
    let (link, second) = (disk.other.join("link.pdf"), disk.other.join("second.pdf"));
    link_file(&paper, &link);
    fs::hard_link(&paper, &second).unwrap();
    let dotted = disk.open.join("sub/../sub/paper.pdf");
    for target in [&paper, &dotted, &link, &second] {
        disk.copy("sub/paper.pdf", target).unwrap();
        assert_eq!(fs::read(&paper).unwrap(), PDF);
        let modified = fs::metadata(&paper).unwrap().modified().unwrap();
        assert_eq!(modified, long_ago, "{target:?}");
    }
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
}

#[test]
fn a_file_that_cannot_be_read_makes_no_copy_and_spares_the_one_there() {
    let disk = Disk::new();
    let (fresh, taken) = (disk.other.join("fresh.pdf"), disk.other.join("taken.pdf"));
    fs::write(&taken, OLD).unwrap();
    // Gone, and a folder in its place.
    for relative in ["sub/gone.pdf", "sub"] {
        for target in [&fresh, &taken] {
            let error = disk.copy(relative, target).unwrap_err();
            assert_eq!(error["step"], "read", "{relative}");
        }
    }
    assert_eq!(fs::read(&taken).unwrap(), OLD);
    assert_eq!(disk.names(), ["secret.pdf", "taken.pdf"]);
}

#[test]
fn a_place_that_cannot_be_written_is_told_apart_with_the_code_of_the_system() {
    let disk = Disk::new();
    let error = disk
        .copy("sub/paper.pdf", &disk.other.join("missing/out.pdf"))
        .unwrap_err();
    assert_eq!(error["step"], "write");
    let message = error["message"].as_str().unwrap();
    assert!(message.contains("(os error "), "{message}");
    assert_eq!(disk.names(), ["secret.pdf"]);
}

#[test]
fn the_dialog_knows_a_pdf_by_its_name() {
    for (name, pdf) in [
        ("a.pdf", true),
        ("A.PDF", true),
        ("notes.pdf.md", false),
        ("pdf", false),
    ] {
        assert_eq!(is_pdf_name(name), pdf, "{name}");
    }
}

#[test]
fn the_dialog_of_a_pdf_filters_pdfs_and_does_not_bring_a_folder_back() {
    let disk = Disk::new();
    let there = disk.open.join("sub");
    let dialog = SaveDialog::new(there.to_str(), "paper.pdf");
    assert_eq!(dialog.filter, ("PDF", &["pdf"][..]));
    assert_eq!(dialog.folder, Some(there));

    let gone = disk.other.join("gone");
    let dialog = SaveDialog::new(gone.to_str(), "paper.pdf");
    assert_eq!(dialog.folder.as_ref(), Some(&gone));
    assert!(!gone.exists());
    assert_eq!(SaveDialog::new(None, "paper.pdf").folder, None);
}

#[test]
fn the_dialog_of_a_text_filters_markdown_and_has_its_folder_while_it_is_open() {
    let disk = Disk::new();
    let chats = disk.open.join(".markdraw/chats");
    let dialog = SaveDialog::new(chats.to_str(), "chat.md");
    assert_eq!(dialog.filter, ("Markdown", &["md", "markdown"][..]));
    assert_eq!(dialog.folder.as_ref(), Some(&chats));
    assert!(chats.is_dir());
    drop(dialog);
    assert!(!disk.open.join(".markdraw").exists());

    // What was there stays, and so does what came while the dialog was open.
    std::fs::create_dir(disk.open.join(".markdraw")).unwrap();
    drop(SaveDialog::new(chats.to_str(), "chat.md"));
    assert!(disk.open.join(".markdraw").is_dir() && !chats.exists());
    let dialog = SaveDialog::new(chats.to_str(), "chat.md");
    std::fs::write(chats.join("new.md"), "new").unwrap();
    drop(dialog);
    assert!(chats.join("new.md").is_file());
}

#[cfg(unix)]
#[test]
fn a_dialog_that_opened_through_a_link_leaves_nothing_there() {
    let disk = Disk::new();
    std::os::unix::fs::symlink(&disk.other, disk.open.join(".markdraw")).unwrap();
    let before = std::fs::read_dir(&disk.other).unwrap().count();
    let chats = disk.open.join(".markdraw/chats");
    let dialog = SaveDialog::new(chats.to_str(), "chat.md");
    assert!(disk.other.join("chats").is_dir());
    drop(dialog);
    assert_eq!(std::fs::read_dir(&disk.other).unwrap().count(), before);
}

/// Windows has no pipe among the files of a folder.
#[cfg(unix)]
#[test]
fn a_pipe_is_refused_without_waiting_for_its_other_end() {
    use std::os::unix::fs::OpenOptionsExt;
    let disk = Disk::new();
    let pipe = disk.open.join("pipe.pdf");
    let made = std::process::Command::new("mkfifo").arg(&pipe).status();
    assert!(made.unwrap().success());
    let target = disk.other.join("out.pdf");
    let (sender, answer) = std::sync::mpsc::channel();
    let answered = std::thread::scope(|scope| {
        scope.spawn(|| sender.send(disk.copy("pipe.pdf", &target)).unwrap());
        let answered = answer.recv_timeout(Duration::from_secs(10));
        // Lets go of a copy that waits, so the test ends.
        let _ = fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&pipe);
        answered
    });
    let refused = answered.expect("answered at once").unwrap_err();
    assert_eq!(refused["step"], "read");
    assert!(!target.exists());
}
