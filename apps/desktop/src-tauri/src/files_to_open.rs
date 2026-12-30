//! The files the person asked the app to open from outside: the command line of
//! this start, and the ones a second start sends.
//!
//! A page can end before it opened them, or be dead when they arrive, so each one
//! stays here until the page says that it is open. Then no later page gets it.
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct SentFile {
    path: String,
    /// An earlier page already got it, and did not say that it is open.
    tried: bool,
}

#[derive(Default)]
struct Files {
    startup: Vec<String>,
    sent: Vec<SentFile>,
}

/// Keeps the files that macOS gives (`RunEvent::Opened`), as a second start keeps its
/// arguments, and gives their paths, in order. An address that is no file is left out.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn keep_opened(files: &FilesToOpen, urls: &[tauri::Url]) -> Vec<String> {
    let path = |url: &tauri::Url| url.to_file_path().ok()?.into_os_string().into_string().ok();
    let paths: Vec<String> = urls.iter().filter_map(path).collect();
    for path in &paths {
        files.send(path.clone());
    }
    paths
}

/// The files that the arguments of a start name, for one who was in the folder `cwd`.
/// A flag is no file. An absolute path goes on as it came, because the page and
/// `file_opened` compare the text; another one is joined to `cwd`.
pub fn named_files(arguments: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    let absolute = |argument: String| {
        if Path::new(&argument).is_absolute() {
            return Some(argument);
        }
        let mut path = PathBuf::new();
        for part in cwd.join(&argument).components() {
            match part {
                Component::CurDir => {}
                Component::ParentDir => {
                    path.pop();
                }
                part => path.push(part),
            }
        }
        path.into_os_string().into_string().ok()
    };
    arguments
        .into_iter()
        .filter(|argument| !argument.is_empty() && !argument.starts_with('-'))
        .filter_map(absolute)
        .collect()
}

pub struct FilesToOpen(Mutex<Files>);

impl FilesToOpen {
    pub fn new(startup: Vec<String>) -> Self {
        Self(Mutex::new(Files {
            startup,
            sent: Vec::new(),
        }))
    }

    fn files(&self) -> MutexGuard<'_, Files> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The arguments of this start, until their file is open.
    pub fn startup(&self) -> Vec<String> {
        self.files().startup.clone()
    }

    /// A second start of the app asks for this file.
    #[cfg_attr(debug_assertions, allow(dead_code))]
    pub fn send(&self, path: String) {
        let mut files = self.files();
        files.sent.retain(|file| file.path != path);
        files.sent.push(SentFile { path, tried: false });
    }

    /// The files that no page opened yet, in the order they came.
    pub fn take_sent(&self) -> Vec<SentFile> {
        let mut files = self.files();
        let sent = files.sent.clone();
        for file in &mut files.sent {
            file.tried = true;
        }
        sent
    }

    pub fn opened(&self, path: &str) {
        let mut files = self.files();
        // Only this one: a page that ends in the middle keeps the rest.
        files.startup.retain(|argument| argument != path);
        files.sent.retain(|file| file.path != path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The address of a file as the system writes it, and its path.
    fn given(name: &str) -> (tauri::Url, String) {
        let folder = if cfg!(windows) {
            r"C:\café notes"
        } else {
            "/café notes"
        };
        let path = Path::new(folder).join(name);
        let url = tauri::Url::from_file_path(&path).unwrap();
        (url, path.into_os_string().into_string().unwrap())
    }

    #[test]
    fn the_files_of_the_system_wait_for_a_page_in_their_order() {
        let (first, first_path) = given("página 1.md");
        let (second, second_path) = given("b.excalidraw");
        let site = tauri::Url::parse("https://example.test/note.md").unwrap();
        let files = FilesToOpen::new(vec![]);
        let paths = [first_path.clone(), second_path.clone()];
        assert_eq!(keep_opened(&files, &[first, site, second.clone()]), paths);
        assert_eq!(
            files.take_sent(),
            [sent(&first_path, false), sent(&second_path, false)]
        );
        files.opened(&first_path);
        // Asked for again before a page opened it: still one.
        keep_opened(&files, &[second]);
        assert_eq!(files.take_sent(), [sent(&second_path, false)]);
    }

    fn sent(path: &str, tried: bool) -> SentFile {
        SentFile {
            path: path.into(),
            tried,
        }
    }

    #[test]
    fn the_file_of_the_command_line_is_given_until_it_is_open() {
        let files = FilesToOpen::new(vec!["/a.md".into()]);
        files.opened("/other.md");
        assert_eq!(files.startup(), ["/a.md"]);
        files.opened("/a.md");
        assert_eq!(files.startup(), [""; 0]);
    }

    #[test]
    fn opening_one_startup_file_keeps_the_others() {
        let files = FilesToOpen::new(vec!["/a.md".into(), "/b.html".into(), "/c.md".into()]);
        files.opened("/b.html");
        assert_eq!(files.startup(), ["/a.md", "/c.md"]);
        files.opened("/a.md");
        assert_eq!(files.startup(), ["/c.md"]);
    }

    fn named(arguments: &[&str], cwd: &str) -> Vec<String> {
        named_files(
            arguments.iter().map(|text| text.to_string()),
            Path::new(cwd),
        )
    }

    #[cfg(unix)]
    #[test]
    fn a_name_with_no_folder_is_of_the_folder_of_the_one_who_asked() {
        let given = ["page.html", "./a/../b.md", "../c.md", "my file.md", ".."];
        let files = ["/home/d/page.html", "/home/d/b.md", "/home/c.md"];
        assert_eq!(
            named(&given, "/home/d"),
            [&files[..], &["/home/d/my file.md", "/home"]].concat()
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_name_with_no_folder_is_of_the_folder_of_the_one_who_asked() {
        let given = ["x.md", r"a\..\b.md", "../c.md", r"\d.md"];
        let files = [r"C:\work\x.md", r"C:\work\b.md", r"C:\c.md", r"C:\d.md"];
        assert_eq!(named(&given, r"C:\work"), files);
        let absolute = [r"C:\a\.\x.md", "C:/x.md", r"\\server\share\x.md"];
        assert_eq!(named(&absolute, r"C:\work"), absolute);
    }

    #[test]
    fn a_flag_is_no_file_and_an_absolute_path_goes_on_as_it_came() {
        assert_eq!(named(&["-x", "--", ""], "/home/d"), [""; 0]);
        #[cfg(unix)]
        assert_eq!(named(&["/a/./b/../c.md"], "/home/d"), ["/a/./b/../c.md"]);
    }

    #[test]
    fn a_sent_file_waits_for_a_page_and_leaves_when_it_is_open() {
        let files = FilesToOpen::new(vec![]);
        files.send("/a.md".into());
        files.send("/b.md".into());
        assert_eq!(
            files.take_sent(),
            [sent("/a.md", false), sent("/b.md", false)]
        );
        files.opened("/a.md");
        files.send("/c.md".into());
        assert_eq!(
            files.take_sent(),
            [sent("/b.md", true), sent("/c.md", false)]
        );
        // Asked for again: it is a new request.
        files.send("/b.md".into());
        assert_eq!(
            files.take_sent(),
            [sent("/c.md", true), sent("/b.md", false)]
        );
    }
}
