//! The system asks the app to end: "Quit" in the menu of the Dock, a program
//! that asks for it, log out, restart, shut down. Only macOS lets the app answer
//! later, so only `mac_quit.rs` opens a request.
//!
//! The page has the text, so it decides (`quit.ts`). It says `Working` at once,
//! writes what is safe, and then says `Ready` (nothing would be lost) or `Keep`
//! (there is something to ask). The system gets one answer, within `LIMIT`.
use serde::Deserialize;
use std::{
    sync::{Mutex, MutexGuard},
    time::Duration,
};

/// How long the system waits, whatever the page does.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const LIMIT: Duration = Duration::from_secs(2);

/// What the page said last about a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Said {
    Working,
    Ready,
    Keep,
}

/// What the system is told.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    End,
    /// The app goes on. At the end of a session, the system stops that too.
    Stay,
}

/// The answer for this state, or none while the system can still wait.
fn decide(said: Option<Said>, time_is_over: bool) -> Option<Answer> {
    match said {
        Some(Said::Ready) => Some(Answer::End),
        Some(Said::Keep) => Some(Answer::Stay),
        // It is alive and has text that may not be on the disk.
        Some(Said::Working) if time_is_over => Some(Answer::Stay),
        // Not loaded yet, hung or ended: nobody can save or ask.
        None if time_is_over => Some(Answer::End),
        Some(Said::Working) | None => None,
    }
}

struct Request {
    id: u32,
    said: Option<Said>,
}

#[derive(Default)]
struct State {
    last: u32,
    open: Option<Request>,
}

/// The request that has no answer yet. There is one at most.
#[derive(Default)]
pub struct SystemQuit(Mutex<State>);

impl SystemQuit {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The number of a new request, or none while another one is open.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn begin(&self) -> Option<u32> {
        let mut state = self.state();
        if state.open.is_some() {
            return None;
        }
        state.last += 1;
        let id = state.last;
        state.open = Some(Request { id, said: None });
        Some(id)
    }

    /// The page said something. The first value tells whether the request was
    /// still open.
    pub fn page_said(&self, id: u32, said: Said) -> (bool, Option<Answer>) {
        self.update(id, false, Some(said))
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn time_is_over(&self, id: u32) -> Option<Answer> {
        self.update(id, true, None).1
    }

    fn update(&self, id: u32, time_is_over: bool, said: Option<Said>) -> (bool, Option<Answer>) {
        let mut state = self.state();
        let Some(request) = state.open.as_mut().filter(|request| request.id == id) else {
            return (false, None);
        };
        request.said = said.or(request.said);
        let answer = decide(request.said, time_is_over);
        if answer.is_some() {
            state.open = None;
        }
        (true, answer)
    }
}

/// The page answers a request. False when the system no longer waits for it.
#[tauri::command]
pub fn system_quit_answer(
    requests: tauri::State<'_, SystemQuit>,
    request: u32,
    said: Said,
) -> bool {
    let (open, _answer) = requests.page_said(request, said);
    #[cfg(target_os = "macos")]
    if let Some(answer) = _answer {
        crate::mac_quit::reply(answer);
    }
    open
}

#[cfg(test)]
mod tests {
    use super::*;
    use Answer::{End, Stay};
    use Said::{Keep, Ready, Working};

    #[test]
    fn the_app_ends_when_nothing_would_be_lost() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        assert_eq!(quit.page_said(id, Working), (true, None));
        assert_eq!(quit.page_said(id, Ready), (true, Some(End)));
        // The timer of an answered request says nothing.
        assert_eq!(quit.time_is_over(id), None);
    }

    #[test]
    fn the_app_stays_while_there_is_something_to_ask() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        assert_eq!(quit.page_said(id, Working), (true, None));
        assert_eq!(quit.page_said(id, Keep), (true, Some(Stay)));
        assert_eq!(quit.time_is_over(id), None);
    }

    #[test]
    fn a_page_that_says_nothing_does_not_keep_the_app() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        assert_eq!(quit.time_is_over(id), Some(End));
    }

    #[test]
    fn a_page_that_still_writes_at_the_limit_keeps_the_app() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        quit.page_said(id, Working);
        assert_eq!(quit.time_is_over(id), Some(Stay));
        // It learns that nobody waits: it must end the app by itself.
        assert_eq!(quit.page_said(id, Ready), (false, None));
    }

    #[test]
    fn a_second_request_waits_for_no_second_answer() {
        let quit = SystemQuit::default();
        let first = quit.begin().unwrap();
        assert_eq!(quit.begin(), None);
        assert_eq!(quit.page_said(first, Keep), (true, Some(Stay)));

        let second = quit.begin().unwrap();
        // The timer and the page of the first one do not touch the second.
        assert_eq!(quit.time_is_over(first), None);
        assert_eq!(quit.page_said(first, Ready), (false, None));
        assert_eq!(quit.page_said(second, Ready), (true, Some(End)));
    }

    /// The words of `SystemAnswer` in `quit.ts`.
    #[test]
    fn it_reads_the_words_of_the_page() {
        let read = |word: &str| serde_json::from_value::<Said>(word.into()).ok();
        assert_eq!(
            ["working", "ready", "keep", "Ready"].map(read),
            [Some(Working), Some(Ready), Some(Keep), None]
        );
    }
}
