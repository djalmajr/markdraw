//! The files the person asked the app to open from outside: the command line of
//! this start, and the ones a second start sends.
//!
//! A page can end before it opened them, or be dead when they arrive, so each one
//! stays here until the page says that it is open. Then no later page gets it.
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
        if files.startup.iter().any(|argument| argument == path) {
            files.startup.clear();
        }
        files.sent.retain(|file| file.path != path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(path: &str, tried: bool) -> SentFile {
        SentFile {
            path: path.into(),
            tried,
        }
    }

    #[test]
    fn the_file_of_the_command_line_is_given_until_it_is_open() {
        let files = FilesToOpen::new(vec!["--flag".into(), "/a.md".into()]);
        files.opened("/other.md");
        assert_eq!(files.startup(), ["--flag", "/a.md"]);
        assert_eq!(files.startup(), ["--flag", "/a.md"]);
        files.opened("/a.md");
        assert!(files.startup().is_empty());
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
