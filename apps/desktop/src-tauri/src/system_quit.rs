//! The system asks the app to end: "Quit" in the menu of the Dock, a program
//! that asks for it, log out, restart, shut down. The part of each system is in
//! `mac_quit.rs`, `win_quit.rs` and `linux_quit.rs`; the rules are here.
//!
//! The page has the text, so it decides (`quit.ts`). There are two requests:
//! - The app may stay (macOS, Windows). The page says `Working` at once, writes
//!   what is safe, and then says `Ready` (nothing would be lost) or `Keep` (there
//!   is something to ask).
//! - The app ends whatever the page says (Windows once the session ends, a signal
//!   on Linux). The page writes what is safe and says `Ready`.
//!
//! Each one gets one answer, within `LIMIT`. Windows wants its own answer at once,
//! so there the page also tells, beforehand, that it has something unsaved. A page
//! that told it and then says nothing, hung or ended, keeps the app.
use serde::Deserialize;
use std::{
    sync::{Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

/// How long the system waits, whatever the page does.
pub const LIMIT: Duration = Duration::from_secs(2);

/// The class of the window in which tao ends the process on Windows. It is not the
/// window of the app, and has no title (`win_quit.rs`).
#[cfg(any(windows, test))]
pub const TAO_WINDOW: &str = "Tao Thread Event Target";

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
/// `has_unsaved`: the page told, beforehand, that it would lose something.
fn decide(
    is_last: bool,
    has_unsaved: bool,
    said: Option<Said>,
    time_is_over: bool,
) -> Option<Answer> {
    match said {
        // Nothing can be asked any more.
        Some(Said::Keep) if is_last => Some(Answer::End),
        Some(Said::Working) if is_last && time_is_over => Some(Answer::End),
        Some(Said::Ready) => Some(Answer::End),
        Some(Said::Keep) => Some(Answer::Stay),
        // It is alive and has text that may not be on the disk.
        Some(Said::Working) if time_is_over => Some(Answer::Stay),
        // Hung or ended, with something to lose: the person decides, on the screen of
        // the system.
        None if time_is_over && has_unsaved && !is_last => Some(Answer::Stay),
        // Nothing to lose is known, or nothing can wait any more.
        None if time_is_over => Some(Answer::End),
        Some(Said::Working) | None => None,
    }
}

/// Why the session must wait, for the screen of the system, or none when it may
/// end. `is_forced`: the system ends the app whatever it answers.
fn reason_to_wait(is_forced: bool, unsaved: Option<&str>) -> Option<&str> {
    unsaved.filter(|_| !is_forced)
}

struct Request {
    id: u32,
    /// The app ends after it, whatever the page says.
    is_last: bool,
    said: Option<Said>,
}

#[derive(Default)]
struct State {
    last: u32,
    open: Option<Request>,
    /// The last answer, with the number of its request.
    answered: Option<(u32, Answer)>,
    /// What the page would lose now, in words for the screen of the system.
    unsaved: Option<String>,
    /// The last request that let the app stay, until the person answered.
    asking: Option<u32>,
    /// The request of the end of this session, which each window hears about, and when
    /// they all stop waiting for it.
    session_end: Option<(u32, Instant)>,
    /// The system asked whether the session may end, and nobody canceled that since.
    session_asked: bool,
    /// The request whose shut down the person canceled (`WM_ENDSESSION` with
    /// `wParam` 0). An answer to it that asked nothing leaves the app open.
    canceled: Option<u32>,
    /// The request that asked the person, by saying `Keep`.
    asked: Option<u32>,
}

impl State {
    fn open(&mut self, is_last: bool) -> u32 {
        self.last += 1;
        self.open = Some(Request {
            id: self.last,
            is_last,
            said: None,
        });
        // A new request is not the one the person canceled.
        self.canceled = None;
        self.asked = None;
        self.last
    }

    fn is_open(&self, id: u32) -> bool {
        self.open.as_ref().is_some_and(|request| request.id == id)
    }
}

/// The request that has no answer yet. There is one at most.
#[derive(Default)]
pub struct SystemQuit {
    state: Mutex<State>,
    /// A request got its answer, or another one took its place.
    closed: Condvar,
}

impl SystemQuit {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The number of a new request, or none while another one is open.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn begin(&self) -> Option<u32> {
        let mut state = self.state();
        if state.open.is_some() {
            return None;
        }
        let id = state.open(false);
        state.asking = Some(id);
        Some(id)
    }

    /// The number of a request after which the app ends. It takes the place of one
    /// that is open.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn begin_last(&self) -> u32 {
        let id = self.state().open(true);
        self.closed.notify_all();
        id
    }

    /// The session asks whether it may end: what an older end asked no longer counts.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn session_asks(&self) {
        let mut state = self.state();
        state.session_end = None;
        state.session_asked = true;
    }

    /// The person canceled the shut down (`WM_ENDSESSION` with `wParam` 0).
    /// The request of that shut down is kept: its answer is not for a system
    /// that waits any more. The request can be open, or already answered by
    /// the limit while the page was still writing.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn session_canceled(&self) {
        let mut state = self.state();
        state.session_asked = false;
        if let Some(request) = &state.open {
            state.canceled = Some(request.id);
        } else if let Some((id, _)) = state.answered {
            state.canceled = Some(id);
        }
    }

    /// From the question of the system to its end, or to the cancel of the person.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn session_is_ending(&self) -> bool {
        let state = self.state();
        state.session_asked || state.session_end.is_some()
    }

    /// The session ends, told by one more window. The number of the request and the end
    /// of the wait, which all of them share, and whether it is new: the page is asked
    /// once.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn session_ends(&self) -> (u32, Instant, bool) {
        let mut state = self.state();
        if let Some((id, end)) = state.session_end {
            return (id, end, false);
        }
        let id = state.open(true);
        let end = Instant::now() + LIMIT;
        state.session_end = Some((id, end));
        drop(state);
        self.closed.notify_all();
        (id, end, true)
    }

    /// Blocks until the request has its answer, `LIMIT` at most. None when another
    /// request took its place.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub fn wait(&self, id: u32) -> Option<Answer> {
        let end = Instant::now() + LIMIT;
        let mut state = self.state();
        while state.is_open(id) {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                drop(state);
                self.time_is_over(id);
                state = self.state();
                break;
            }
            state = self
                .closed
                .wait_timeout(state, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        state
            .answered
            .filter(|(answered, _)| *answered == id)
            .map(|(_, answer)| answer)
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn is_open(&self, id: u32) -> bool {
        self.state().is_open(id)
    }

    /// The page tells what it would lose if the app ended now, or none. False where
    /// nobody reads it: the page then stops telling, so what it said would grow old,
    /// and is not kept.
    pub fn page_tells(&self, reason: Option<String>) -> bool {
        if cfg!(windows) {
            self.unsaved(reason);
        }
        cfg!(windows)
    }

    fn unsaved(&self, reason: Option<String>) {
        self.state().unsaved = reason;
    }

    /// The words for the screen of the system when the session must wait.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn reason_to_wait(&self, is_forced: bool) -> Option<String> {
        reason_to_wait(is_forced, self.state().unsaved.as_deref()).map(str::to_owned)
    }

    /// The person answered the question of this request, or there was none.
    pub fn is_over(&self, id: u32) {
        let mut state = self.state();
        if state.asking == Some(id) {
            state.asking = None;
        }
    }

    /// The reason on the screen of the system still holds.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn keeps_reason(&self) -> bool {
        let state = self.state();
        state.asking.is_some() && state.unsaved.is_some()
    }

    /// The page said something. The first value tells whether the request was
    /// still open.
    pub fn page_said(&self, id: u32, said: Said) -> (bool, Option<Answer>) {
        self.update(id, false, Some(said))
    }

    pub fn time_is_over(&self, id: u32) -> Option<Answer> {
        self.update(id, true, None).1
    }

    fn update(&self, id: u32, time_is_over: bool, said: Option<Said>) -> (bool, Option<Answer>) {
        let mut state = self.state();
        let has_unsaved = state.unsaved.is_some();
        let (canceled, asked) = (state.canceled, state.asked);
        let is_open = state.open.as_ref().is_some_and(|request| request.id == id);
        if !is_open {
            // A canceled shut down: the page finished writing and answered a
            // request nobody waits for any more. It asked nothing, so the app
            // stays open; a question it already asked is answered by the
            // person, and that answer ends the app as usual.
            if canceled == Some(id) && said == Some(Said::Ready) && asked != Some(id) {
                state.canceled = None;
                return (true, None);
            }
            return (false, None);
        }
        if said == Some(Said::Keep) {
            state.asked = Some(id);
        }
        // The same, while the request is still open: the page finished
        // writing after the person canceled. Nobody waits, so it stays.
        if canceled == Some(id) && said == Some(Said::Ready) && asked != Some(id) {
            state.open = None;
            state.answered = Some((id, Answer::Stay));
            state.canceled = None;
            drop(state);
            self.closed.notify_all();
            return (true, None);
        }
        let Some(request) = state.open.as_mut().filter(|request| request.id == id) else {
            return (false, None);
        };
        request.said = said.or(request.said);
        let answer = decide(request.is_last, has_unsaved, request.said, time_is_over);
        if let Some(answer) = answer {
            state.open = None;
            state.answered = Some((id, answer));
            self.closed.notify_all();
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

/// The pass of a request that let the app stay ended: the person answered, or
/// there was nothing to ask.
#[tauri::command]
pub fn system_quit_over(
    _app: tauri::AppHandle,
    requests: tauri::State<'_, SystemQuit>,
    request: u32,
) {
    requests.is_over(request);
    #[cfg(windows)]
    crate::win_quit::reason_may_go(&_app);
}

/// What the page would lose if the app ended now, in words for the person, or
/// null. False where nobody reads it: the page then stops telling.
#[tauri::command]
pub fn session_unsaved(
    _app: tauri::AppHandle,
    requests: tauri::State<'_, SystemQuit>,
    reason: Option<String>,
) -> bool {
    let is_read = requests.page_tells(reason);
    #[cfg(windows)]
    crate::win_quit::reason_may_go(&_app);
    is_read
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
    fn a_page_that_told_of_unsaved_text_and_then_says_nothing_keeps_the_app() {
        let quit = SystemQuit::default();
        quit.unsaved(Some("a draft".into()));
        let id = quit.begin().unwrap();
        assert_eq!(quit.time_is_over(id), Some(Stay));
        // The reason stays on the screen, and holds the next shut down too.
        assert!(quit.keeps_reason());
        assert_eq!(quit.reason_to_wait(false).as_deref(), Some("a draft"));
        let next = quit.begin().unwrap();
        assert_eq!(quit.time_is_over(next), Some(Stay));

        // All was saved before it went silent.
        quit.unsaved(None);
        let saved = quit.begin().unwrap();
        assert_eq!(quit.time_is_over(saved), Some(End));
    }

    #[test]
    fn a_last_request_ends_the_app_with_unsaved_text_and_a_silent_page() {
        let quit = SystemQuit::default();
        quit.unsaved(Some("a draft".into()));
        let signal = quit.begin_last();
        assert_eq!(quit.time_is_over(signal), Some(End));
        let (session, _, _) = quit.session_ends();
        assert_eq!(quit.time_is_over(session), Some(End));
    }

    /// Elsewhere the page tells it once and stops: an old word must not keep the app.
    #[test]
    fn what_the_page_tells_is_kept_on_windows_only() {
        let quit = SystemQuit::default();
        assert_eq!(quit.page_tells(Some("a draft".into())), cfg!(windows));
        let id = quit.begin().unwrap();
        let answer = if cfg!(windows) { Stay } else { End };
        assert_eq!(quit.time_is_over(id), Some(answer));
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

    #[test]
    fn the_last_request_ends_the_app_whatever_the_page_says() {
        let quit = SystemQuit::default();
        for said in [Ready, Keep] {
            let id = quit.begin_last();
            assert_eq!(quit.page_said(id, Working), (true, None));
            assert_eq!(quit.page_said(id, said), (true, Some(End)));
        }
        let silent = quit.begin_last();
        assert_eq!(quit.time_is_over(silent), Some(End));
        let slow = quit.begin_last();
        quit.page_said(slow, Working);
        assert_eq!(quit.time_is_over(slow), Some(End));
    }

    #[test]
    fn the_last_request_takes_the_place_of_the_open_one() {
        let quit = SystemQuit::default();
        let first = quit.begin().unwrap();
        let last = quit.begin_last();
        assert_eq!(quit.wait(first), None);
        assert_eq!(quit.page_said(first, Keep), (false, None));
        assert!(quit.is_open(last) && !quit.is_open(first));
        assert_eq!(quit.begin(), None);
    }

    #[test]
    fn the_page_is_asked_once_at_the_end_of_a_session_whichever_window_hears_it() {
        let quit = SystemQuit::default();
        // An open question does not hold it.
        let question = quit.begin().unwrap();
        // Also with nothing known to be unsaved: a stroke is told a moment later.
        let (id, end, is_new) = quit.session_ends();
        assert!(is_new && quit.is_open(id) && !quit.is_open(question));
        assert!(end <= Instant::now() + LIMIT);
        // The next window waits for the same answer, not a moment longer when the page
        // says nothing, and then for nothing.
        std::thread::sleep(Duration::from_millis(2));
        assert_eq!(quit.session_ends(), (id, end, false));
        assert_eq!(quit.page_said(id, Ready), (true, Some(End)));
        assert_eq!(quit.session_ends(), (id, end, false));
        assert!(!quit.is_open(id));

        // It did not end after all, and another one comes.
        quit.session_asks();
        let (later, later_end, is_new) = quit.session_ends();
        assert!(is_new && later != id && later_end > end && quit.is_open(later));
    }

    /// The source of the tao of the lock file: `win_quit.rs` depends on which of its
    /// windows ends the process.
    #[test]
    fn tao_ends_the_process_in_the_window_that_this_app_watches() {
        // Git gives the file the line ends of Windows there.
        let lock = include_str!("../Cargo.lock").replace("\r\n", "\n");
        let version = lock
            .split("[[package]]")
            .find_map(|package| package.split_once("name = \"tao\"\nversion = \""))
            .and_then(|(_, rest)| rest.split('"').next())
            .expect("tao in the lock file");
        let sources = std::env::var_os("CARGO_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::home_dir().map(|home| home.join(".cargo")))
            .unwrap()
            .join("registry/src");
        let file = format!("tao-{version}/src/platform_impl/windows/event_loop.rs");
        let source = std::fs::read_dir(&sources)
            .unwrap()
            .find_map(|registry| std::fs::read_to_string(registry.unwrap().path().join(&file)).ok())
            .unwrap_or_else(|| panic!("no {file} in {}", sources.display()));
        let code: String = source
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .map(|line| format!("{line}\n"))
            .collect();
        // The body of a function of the file, up to the brace that closes it.
        let body = |start: &str| {
            let (_, rest) = code
                .split_once(start)
                .unwrap_or_else(|| panic!("no {start}"));
            rest.split_once("\n}\n").unwrap().0
        };

        let window = body("fn create_event_target_window<");
        assert!(
            window.contains(&format!("w!(\"{TAO_WINDOW}\")")),
            "{version}"
        );
        assert!(window.contains("Some(thread_event_target_callback::<T>)"));
        let (_, end) = body("fn thread_event_target_callback<")
            .split_once("WM_ENDSESSION =>")
            .expect("the end of the session in that window");
        assert!(end
            .split("\n    }\n")
            .next()
            .unwrap()
            .contains("process::exit("));
        // And nowhere else: a second place would need a look too.
        assert_eq!(code.matches("WM_ENDSESSION").count(), 1);
        assert_eq!(code.matches("WM_QUERYENDSESSION").count(), 0);
    }

    #[test]
    fn a_wait_ends_with_the_answer_of_the_page() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        let start = Instant::now();
        let answer = std::thread::scope(|threads| {
            let waiting = threads.spawn(|| quit.wait(id));
            std::thread::sleep(Duration::from_millis(50));
            quit.page_said(id, Keep);
            waiting.join().unwrap()
        });
        assert_eq!(answer, Some(Stay));
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_wait_for_a_page_that_hangs_ends_after_two_seconds() {
        let quit = SystemQuit::default();
        let id = quit.begin_last();
        let start = Instant::now();
        assert_eq!(quit.wait(id), Some(End));
        let took = start.elapsed();
        assert!(took >= Duration::from_secs(2) && took < Duration::from_secs(3));
    }

    #[test]
    fn the_session_waits_only_for_something_unsaved_and_never_when_forced() {
        let quit = SystemQuit::default();
        // Also a page that is not loaded yet.
        assert_eq!(quit.reason_to_wait(false), None);
        quit.unsaved(Some("a draft".into()));
        assert_eq!(quit.reason_to_wait(false).as_deref(), Some("a draft"));
        assert_eq!(quit.reason_to_wait(true), None);
        quit.unsaved(None);
        assert_eq!(quit.reason_to_wait(false), None);
    }

    #[test]
    fn the_reason_stays_until_the_answer_or_until_nothing_is_unsaved() {
        let quit = SystemQuit::default();
        quit.unsaved(Some("a draft".into()));
        assert!(!quit.keeps_reason());
        let first = quit.begin().unwrap();
        assert!(quit.keeps_reason());
        quit.page_said(first, Keep);
        // A second shut down, with the question of the first one still open.
        let second = quit.begin().unwrap();
        quit.page_said(second, Keep);
        quit.is_over(first);
        assert!(quit.keeps_reason());
        quit.is_over(second);
        assert!(!quit.keeps_reason());

        quit.begin().unwrap();
        assert!(quit.keeps_reason());
        quit.unsaved(None);
        assert!(!quit.keeps_reason());
    }

    #[test]
    fn the_session_is_ending_from_its_question_to_the_cancel() {
        let quit = SystemQuit::default();
        assert!(!quit.session_is_ending());
        quit.session_asks();
        quit.unsaved(Some("a draft".into()));
        let id = quit.begin().unwrap();
        // The app said no, and the person did not choose yet.
        assert_eq!(quit.time_is_over(id), Some(Stay));
        assert!(quit.session_is_ending());
        quit.session_canceled();
        assert!(!quit.session_is_ending());
        quit.session_asks();
        quit.session_ends();
        assert!(quit.session_is_ending());
    }

    #[test]
    fn a_canceled_shut_down_keeps_the_app_when_the_page_finishes_writing() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        assert_eq!(quit.page_said(id, Working), (true, None));
        quit.session_canceled();
        // The page wrote what it could and answers the old request: nobody
        // waits, so it stays open, and the answer is spent.
        assert_eq!(quit.page_said(id, Ready), (true, None));
        assert_eq!(quit.page_said(id, Ready), (false, None));
        // A second shut down works as the first.
        let next = quit.begin().unwrap();
        assert_eq!(quit.time_is_over(next), Some(End));
    }

    #[test]
    fn a_canceled_shut_down_keeps_the_app_after_the_limit_while_it_wrote() {
        let quit = SystemQuit::default();
        quit.unsaved(Some("a draft".into()));
        let id = quit.begin().unwrap();
        quit.page_said(id, Working);
        assert_eq!(quit.time_is_over(id), Some(Stay));
        quit.session_canceled();
        assert_eq!(quit.page_said(id, Ready), (true, None));
    }

    #[test]
    fn without_a_cancel_the_page_that_wrote_ends_the_app_by_itself() {
        let quit = SystemQuit::default();
        quit.unsaved(Some("a draft".into()));
        let id = quit.begin().unwrap();
        quit.page_said(id, Working);
        assert_eq!(quit.time_is_over(id), Some(Stay));
        assert_eq!(quit.page_said(id, Ready), (false, None));
    }

    #[test]
    fn a_quit_after_the_cancel_ends_the_app() {
        let quit = SystemQuit::default();
        let id = quit.begin().unwrap();
        // The question was already on the screen.
        assert_eq!(quit.page_said(id, Keep), (true, Some(Stay)));
        quit.session_canceled();
        assert_eq!(quit.page_said(id, Ready), (false, None));

        let second = quit.begin().unwrap();
        quit.session_canceled();
        // Asked after the cancel: the person chooses, and Quit ends it.
        assert_eq!(quit.page_said(second, Keep), (true, Some(Stay)));
        assert_eq!(quit.page_said(second, Ready), (false, None));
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
