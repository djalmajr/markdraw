//! The rule of a page that ends, one for the three systems. What each system
//! hears is its own (`page_ends.rs` on Linux, `win_page.rs`, `mac_page.rs`):
//! they turn their event into an end here, and load the page again as told.
//!
//! The page is loaded again and restores its saved tabs. A document that
//! always ends the page would make that a loop, so after `LIMIT` ends within
//! `WINDOW` the page opens without the tabs: `SAFE_OPENING` runs before its
//! scripts, for `apps/desktop/src/lib/safe-opening.ts`. If that page ends
//! too, it opens in the same way, after a wait that doubles each time.
//!
//! On Windows and macOS the mark is a query of the address instead: there is
//! no script that runs before the page's own on those engines, so the page
//! reads the query (`SAFE_QUERY`) and drops it.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{RunEvent, Url};

/// This many ends within `WINDOW` open the page without the tabs.
pub const LIMIT: usize = 3;
/// An end older than this no longer counts.
pub const WINDOW: Duration = Duration::from_secs(60);
pub const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// Tells one page that it must not open the saved tabs (Linux, before its scripts).
pub const SAFE_OPENING: &str = "window.__MARKDRAW_SAFE_OPENING__ = true;";
/// The same, as a query of the address (Windows and macOS).
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const SAFE_QUERY: &str = "__markdraw_safe";

#[derive(Debug, PartialEq, Eq)]
pub struct Load {
    /// Without the saved tabs.
    pub safe: bool,
    pub wait: Duration,
}

/// What a load of the page does next, in words for the log.
pub fn describe_load(load: Option<&Load>) -> String {
    match load {
        None => "nothing is loaded again".to_owned(),
        Some(Load { safe: false, .. }) => "loading the page again".to_owned(),
        Some(Load { safe: true, wait }) => {
            format!("opening without the tabs in {} s", wait.as_secs())
        }
    }
}

/// The address of the next load: the same one, with the safe mark as a query
/// when it must open without the tabs. A mark already there stays one mark.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub fn safe_url(address: &Url, safe: bool) -> Url {
    let mut address = address.clone();
    if safe && !address.query_pairs().any(|(name, _)| name == SAFE_QUERY) {
        address.query_pairs_mut().append_pair(SAFE_QUERY, "1");
    }
    address
}

/// Loads the page again after its process ended (Windows and macOS).
#[cfg(not(target_os = "linux"))]
pub fn load_again<R: tauri::Runtime>(webview: &tauri::Webview<R>, safe: bool) {
    use tauri::Manager;
    let loaded = match webview.state::<PageEnds>().address() {
        Some(address) => webview.navigate(safe_url(&address, safe)),
        // It ended before it asked for anything.
        None => webview.reload(),
    };
    if let Err(error) = loaded {
        crate::warning::warn(format!("The page did not come back: {error}"));
    }
}

/// WebView2's `COREWEBVIEW2_PROCESS_FAILED_KIND` values (webview2-com-sys
/// `bindings.rs`). The kind of the process that ended, not of the page.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_BROWSER: i32 = 0;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_RENDER: i32 = 1;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_UNRESPONSIVE: i32 = 2;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_FRAME: i32 = 3;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_UTILITY: i32 = 4;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_SANDBOX: i32 = 5;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_GPU: i32 = 6;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_PPAPI_PLUGIN: i32 = 7;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_PPAPI_BROKER: i32 = 8;
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const KIND_UNKNOWN: i32 = 9;

/// What an end of a process of WebView2 means for the page.
#[cfg_attr(target_os = "linux", allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub enum PageAction {
    /// The process that draws the page: load it again, as the rule says.
    LoadAgain,
    /// The browser process: the view cannot load any more.
    RestartApp,
    /// The page is alive but stuck: say so, and touch nothing.
    LogOnly,
    /// A process of a frame, of the GPU or a utility: WebView2 makes it again.
    Ignore,
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
pub fn action_for_kind(kind: i32) -> PageAction {
    match kind {
        KIND_BROWSER => PageAction::RestartApp,
        KIND_RENDER => PageAction::LoadAgain,
        // The kind is not known: the page may be live. Say it, and touch nothing.
        KIND_UNKNOWN => PageAction::LogOnly,
        KIND_UNRESPONSIVE => PageAction::LogOnly,
        _ => PageAction::Ignore,
    }
}

/// What a close of the window does while no page is there.
#[derive(Debug, PartialEq, Eq)]
pub enum CloseDecision {
    /// Kept text waits: keep the app open and load the page again, so it
    /// asks as usual.
    BringBack,
    /// The page that a close brought back is on its way: keep the app open.
    Wait,
    /// The page did not come back in time, and kept text waits: ask the person,
    /// with a question that needs no page.
    Ask,
    /// Nothing kept: end the app.
    End,
}

/// How long a close waits for the page that the close before it brought back. A
/// double click must not ask at once, and a page that never comes must not
/// keep the window.
pub const COMING_BACK: Duration = Duration::from_secs(10);

/// `has_kept`: text waits in the memory of the app. `brought_back`: how long ago a
/// close brought the page back, with no page since.
pub fn close_decision(has_kept: bool, brought_back: Option<Duration>) -> CloseDecision {
    match brought_back {
        _ if !has_kept => CloseDecision::End,
        None => CloseDecision::BringBack,
        Some(since) if since < COMING_BACK => CloseDecision::Wait,
        Some(_) => CloseDecision::Ask,
    }
}

/// What a dead browser process does: start the app again, or end it.
#[cfg_attr(target_os = "linux", allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub enum BrowserRestart {
    Restart,
    End,
    /// Not now: the app holds the end of the session, with its reason on the screen.
    AfterCancel,
}

/// `mark`: the seconds of the last start that came back from a dead browser
/// process, as kept in the environment; `now`: the seconds now. A start that
/// came back less than `window` ago ends instead: the browser process may die
/// on every start, and that must not loop. A mark that is not a number is no
/// mark.
///
/// While the session ends, Windows also ends the processes of WebView2. A start then
/// would let go of a shut down that waits for an unsaved text.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub fn browser_restart(
    mark: Option<&str>,
    now: u64,
    window: Duration,
    session_is_ending: bool,
) -> BrowserRestart {
    if session_is_ending {
        return BrowserRestart::AfterCancel;
    }
    let Some(last) = mark.and_then(|mark| mark.parse::<u64>().ok()) else {
        return BrowserRestart::Restart;
    };
    if now.saturating_sub(last) < window.as_secs() {
        BrowserRestart::End
    } else {
        BrowserRestart::Restart
    }
}

struct Safe {
    opens: Instant,
    ended: u32,
}

#[derive(Default)]
struct Rule {
    ends: Vec<Instant>,
    safe: Option<Safe>,
    leaving: bool,
    /// It ended, and the page that comes next did not ask yet.
    came_back: bool,
}

impl Rule {
    /// What to load now that the page ended; nothing when the app wanted it.
    fn ended(&mut self, wanted: bool, now: Instant) -> Option<Load> {
        if self.leaving || wanted {
            return None;
        }
        self.came_back = true;
        let recent = |then: Instant| now.saturating_duration_since(then) < WINDOW;
        if let Some(Safe { opens, ended }) = self.safe.take() {
            if recent(opens) {
                let wait = Duration::from_secs(1 << ended.min(5)).min(LONGEST_WAIT);
                self.safe = Some(Safe {
                    opens: now + wait,
                    ended: ended + 1,
                });
                return Some(Load { safe: true, wait });
            }
        }
        self.ends.retain(|end| recent(*end));
        self.ends.push(now);
        let safe = self.ends.len() >= LIMIT;
        if safe {
            self.ends.clear();
            self.safe = Some(Safe {
                opens: now,
                ended: 0,
            });
        }
        Some(Load {
            safe,
            wait: Duration::ZERO,
        })
    }
}

#[derive(Default)]
struct State {
    rule: Rule,
    /// Where the page is. WKWebView has no address from the moment its process ends.
    address: Option<Url>,
    /// The page ended, and no page has asked since.
    dead: bool,
    /// When a close brought the page back, with no page since.
    brought_back: Option<Instant>,
    /// The question of `CloseDecision::Ask` is on the screen.
    asking: bool,
    /// Changes with each load that is on its way: only the last one counts.
    turn: u64,
    /// The browser process ended while the session was ending.
    browser_waits: bool,
}

impl State {
    /// The page that a close brings back takes the place of a load that waits.
    fn bring_back(&mut self, now: Instant) {
        self.brought_back = Some(now);
        self.turn += 1;
    }
}

/// The ends of the page of this app, shared with its run loop.
#[derive(Clone, Default)]
pub struct PageEnds(Arc<Mutex<State>>);

impl PageEnds {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// What to load now that the page ended; nothing when the app wanted it.
    pub fn ended(&self, wanted: bool, now: Instant) -> Option<Load> {
        let mut state = self.state();
        let load = state.rule.ended(wanted, now);
        if load.is_some() {
            state.dead = true;
            state.turn += 1;
        }
        load
    }

    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn address(&self) -> Option<Url> {
        self.state().address.clone()
    }

    /// A page asked, from this address: the window has a page again.
    pub fn page_back(&self, address: Option<Url>) -> bool {
        let mut state = self.state();
        // The first one: that of a page without the tabs can still have the mark.
        if state.address.is_none() {
            state.address = address;
        }
        state.dead = false;
        state.brought_back = None;
        std::mem::take(&mut state.rule.came_back)
    }

    /// The browser process ended, and the app starts again only if the person cancels
    /// the end of the session.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn browser_waits(&self) {
        let mut state = self.state();
        state.dead = true;
        state.browser_waits = true;
    }

    /// The person canceled: whether a browser process that ended waits for it. Once.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn take_browser_waits(&self) -> bool {
        std::mem::take(&mut self.state().browser_waits)
    }

    pub fn is_dead(&self) -> bool {
        self.state().dead
    }

    /// Whether the last end asked for a page without the tabs.
    pub fn opens_safe(&self) -> bool {
        self.state().rule.safe.is_some()
    }

    /// The load that the last end asked for, for `wants_load` after its wait.
    pub fn turn(&self) -> u64 {
        self.state().turn
    }

    /// After the wait of a `Load`: whether it is still for a window with no page. A close
    /// can bring the page back in that time, or one more end ask for another load. A
    /// second load would take away what the person does in it. The same when the app
    /// leaves.
    pub fn wants_load(&self, turn: u64) -> bool {
        let state = self.state();
        state.dead && !state.rule.leaving && state.turn == turn
    }

    /// From the moment the app leaves, the end of the page is wanted.
    pub fn on_run_event(&self, event: &RunEvent) {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            self.state().rule.leaving = true;
        }
    }

    /// A close while no page is there. The page that it brings back takes the place of a
    /// load that waits.
    pub fn close_decision(&self, has_kept: bool, now: Instant) -> CloseDecision {
        let mut state = self.state();
        let since = state
            .brought_back
            .map(|then| now.saturating_duration_since(then));
        let decision = close_decision(has_kept, since);
        match decision {
            CloseDecision::BringBack => state.bring_back(now),
            // One question at a time.
            CloseDecision::Ask if state.asking => return CloseDecision::Wait,
            CloseDecision::Ask => state.asking = true,
            CloseDecision::Wait | CloseDecision::End => {}
        }
        decision
    }

    /// The person answered the question of `CloseDecision::Ask`. With the page back
    /// meanwhile, nothing: its text is on the screen, and its own close asks.
    pub fn answered(&self, end: bool, now: Instant) -> CloseDecision {
        let mut state = self.state();
        state.asking = false;
        if !state.dead {
            return CloseDecision::Wait;
        }
        if end {
            return CloseDecision::End;
        }
        state.bring_back(now);
        CloseDecision::BringBack
    }
}

/// Loads the page that a close brings back, which asks about its text as usual. It
/// opens without the tabs when the load whose place it takes was to do so: one of them
/// may be what ends the page.
pub fn load_for_close<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    load_for_close_with(app, |window, safe| {
        #[cfg(target_os = "linux")]
        crate::page_ends::load_again(window, safe);
        #[cfg(not(target_os = "linux"))]
        load_again(window.as_ref(), safe);
    });
}

fn load_for_close_with<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    load: impl FnOnce(&tauri::WebviewWindow<R>, bool),
) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        load(&window, app.state::<PageEnds>().opens_safe());
    }
}

struct Texts {
    title: &'static str,
    body: &'static str,
    end: &'static str,
    wait: &'static str,
}

fn texts(locale: &str) -> Texts {
    if locale.starts_with("pt") {
        Texts {
            title: "Texto não salvo",
            body: "A janela ainda não voltou, e há texto ou desenho que não foi salvo. Se você sair agora, ele se perde.",
            end: "Sair",
            wait: "Continuar esperando",
        }
    } else if locale.starts_with("es") {
        Texts {
            title: "Texto sin guardar",
            body: "La ventana todavía no volvió, y hay texto o un dibujo sin guardar. Si sales ahora, se pierde.",
            end: "Salir",
            wait: "Seguir esperando",
        }
    } else {
        Texts {
            title: "Text that is not saved",
            body: "The window did not come back yet, and there is text or a drawing that is not saved. If you quit now, it is lost.",
            end: "Quit",
            wait: "Keep waiting",
        }
    }
}

/// The question of `CloseDecision::Ask`. The system draws it, for no page is there. It
/// returns at once: the answer comes later, on another thread.
pub fn ask_to_end<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let text = texts(&crate::mcp_server::system_locale());
    let buttons = MessageDialogButtons::OkCancelCustom(text.end.to_owned(), text.wait.to_owned());
    crate::warning::warn("The page did not come back, and text waits; asking the person");
    let app = app.clone();
    app.dialog()
        .message(text.body)
        .title(text.title)
        .kind(MessageDialogKind::Warning)
        .buttons(buttons)
        .show(
            move |end| match app.state::<PageEnds>().answered(end, Instant::now()) {
                CloseDecision::End => app.exit(0),
                CloseDecision::BringBack => load_for_close(&app),
                CloseDecision::Wait | CloseDecision::Ask => {}
            },
        );
}

/// A close of the main window, on every system. Tauri prevents the close
/// itself while the dead page still has a `tauri://close-requested` listener
/// (`tauri-2.13.1/src/manager/window.rs`), and this handler runs after that,
/// before the runtime decides (`tauri-runtime-wry` waits for all handlers
/// before closing). So while no page is there, only this handler can end the
/// app: with kept text it loads the page back, waits for it, and asks when it does not
/// come; with none it ends the app.
pub fn on_window_event<R: tauri::Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    use tauri::WindowEvent;
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() != "main" {
        return;
    }
    use tauri::Manager;
    let ends = window.state::<PageEnds>();
    if !ends.is_dead() {
        return;
    }
    let has_kept = window
        .state::<crate::unsaved_text::UnsavedText>()
        .has_tabs();
    match ends.close_decision(has_kept, Instant::now()) {
        CloseDecision::Wait => api.prevent_close(),
        CloseDecision::BringBack => {
            api.prevent_close();
            // Out of the event: the load is sent from a thread.
            let app = window.app_handle().clone();
            std::thread::spawn(move || load_for_close(&app));
        }
        CloseDecision::Ask => {
            api.prevent_close();
            ask_to_end(window.app_handle());
        }
        CloseDecision::End => {
            window.app_handle().exit(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tauri::Manager;
    use PageAction::{Ignore, LoadAgain, LogOnly, RestartApp};

    const AGAIN: Option<Load> = Some(Load {
        safe: false,
        wait: Duration::ZERO,
    });

    const fn safe_after(seconds: u64) -> Option<Load> {
        Some(Load {
            safe: true,
            wait: Duration::from_secs(seconds),
        })
    }

    /// Ends the page at each of these seconds, none wanted.
    fn ends_at<const N: usize>(rule: &mut Rule, start: Instant, at: [u64; N]) -> [Option<Load>; N] {
        at.map(|second| rule.ended(false, start + Duration::from_secs(second)))
    }

    #[test]
    fn the_third_end_in_a_minute_opens_without_the_tabs() {
        let found = ends_at(&mut Rule::default(), Instant::now(), [0, 0, 59]);
        assert_eq!(found, [AGAIN, AGAIN, safe_after(0)]);
    }

    #[test]
    fn an_end_is_forgotten_after_a_minute() {
        let found = ends_at(&mut Rule::default(), Instant::now(), [0, 30, 60, 90, 120]);
        assert_eq!(found, [AGAIN, AGAIN, AGAIN, AGAIN, AGAIN]);
    }

    #[test]
    fn a_safe_page_that_ends_opens_safe_again_and_waits_longer_each_time() {
        // Each one ends at the moment it opens.
        let at = [0, 0, 0, 0, 1, 3, 7, 15, 31, 61, 91];
        let found = ends_at(&mut Rule::default(), Instant::now(), at);
        assert_eq!(found[2..], [0, 1, 2, 4, 8, 16, 30, 30, 30].map(safe_after));
    }

    /// The minute of a safe page starts when it opens, not when the one before it
    /// ended: the last one here opened at 61 s, and lived 59.
    #[test]
    fn the_wait_is_no_part_of_the_minute_a_safe_page_must_live() {
        let at = [0, 0, 0, 0, 1, 3, 7, 15, 31, 120];
        let found = ends_at(&mut Rule::default(), Instant::now(), at);
        assert_eq!(found[8..], [safe_after(30), safe_after(30)]);
    }

    #[test]
    fn a_safe_page_that_lived_a_minute_starts_the_count_again() {
        let found = ends_at(&mut Rule::default(), Instant::now(), [0, 0, 0, 60, 61, 62]);
        assert_eq!(found[2..], [safe_after(0), AGAIN, AGAIN, safe_after(0)]);
    }

    #[test]
    fn only_the_page_after_an_end_is_told_that_it_came_back() {
        let ends = PageEnds::default();
        assert!(!ends.page_back(None));
        assert_eq!(ends.ended(true, Instant::now()), None);
        assert!(!ends.page_back(None));
        assert!(ends.ended(false, Instant::now()).is_some());
        assert!(ends.page_back(None));
        assert!(!ends.page_back(None));
    }

    /// A close in the wait brought the page back: the load of the wait must not take away
    /// what the person does in it.
    #[test]
    fn the_load_after_a_wait_is_not_for_a_page_that_is_back() {
        let ends = PageEnds::default();
        let end = || {
            assert!(ends.ended(false, Instant::now()).is_some());
            ends.turn()
        };
        assert!(!ends.wants_load(ends.turn()));
        let first = end();
        assert!(ends.wants_load(first));
        // One more end asks for a load of its own.
        let second = end();
        assert!(!ends.wants_load(first));
        assert!(ends.wants_load(second));
        // A close brings the page back at once.
        ends.close_decision(true, Instant::now());
        assert!(!ends.wants_load(second));
        ends.page_back(None);
        let third = end();
        assert!(ends.wants_load(third));
        ends.page_back(None);
        assert!(!ends.wants_load(third));
    }

    #[test]
    fn an_end_by_the_app_does_not_load_the_page_again() {
        let mut rule = Rule::default();
        assert_eq!(rule.ended(false, Instant::now()), AGAIN);
        assert_eq!(rule.ended(true, Instant::now()), None);
    }

    /// The events are the ones of a real run loop, on Tauri's runtime for tests:
    /// closing the last window asks for the exit, as `exit` and an update do.
    #[test]
    fn nothing_is_loaded_once_the_app_leaves() {
        let app = tauri::test::mock_app();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let ends = PageEnds::default();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        app.run_return(move |_, event| {
            let name = match event {
                RunEvent::Ready => "ready",
                RunEvent::ExitRequested { .. } => "exit requested",
                _ => return,
            };
            ends.on_run_event(&event);
            let load = ends.ended(false, Instant::now());
            log.lock().unwrap().push((name, load));
            window.destroy().unwrap();
        });
        assert_eq!(
            *seen.lock().unwrap(),
            [("ready", AGAIN), ("exit requested", None)]
        );
    }

    #[test]
    fn the_log_tells_what_comes_next() {
        assert_eq!(describe_load(AGAIN.as_ref()), "loading the page again");
        assert_eq!(
            describe_load(safe_after(4).as_ref()),
            "opening without the tabs in 4 s"
        );
        assert_eq!(describe_load(None), "nothing is loaded again");
    }

    #[test]
    fn the_safe_mark_goes_in_the_query_once() {
        for (address, wanted) in [
            ("tauri://localhost/", "tauri://localhost/?__markdraw_safe=1"),
            (
                "http://127.0.0.1:2444/",
                "http://127.0.0.1:2444/?__markdraw_safe=1",
            ),
            (
                "tauri://localhost/?a=1#place",
                "tauri://localhost/?a=1&__markdraw_safe=1#place",
            ),
            (
                "tauri://localhost/?__markdraw_safe=1",
                "tauri://localhost/?__markdraw_safe=1",
            ),
        ] {
            let address: Url = address.parse().unwrap();
            assert_eq!(safe_url(&address, true).as_str(), wanted);
            assert_eq!(safe_url(&address, false), address);
        }
    }

    #[test]
    fn each_kind_of_process_that_ends_gets_its_own_answer() {
        assert_eq!(action_for_kind(KIND_BROWSER), RestartApp);
        assert_eq!(action_for_kind(KIND_RENDER), LoadAgain);
        assert_eq!(action_for_kind(KIND_UNKNOWN), LogOnly);
        assert_eq!(action_for_kind(KIND_UNRESPONSIVE), LogOnly);
        for kind in [
            KIND_FRAME,
            KIND_UTILITY,
            KIND_SANDBOX,
            KIND_GPU,
            KIND_PPAPI_PLUGIN,
            KIND_PPAPI_BROKER,
        ] {
            assert_eq!(action_for_kind(kind), Ignore, "kind {kind}");
        }
    }

    #[test]
    fn a_close_while_dead_brings_the_page_back_only_with_kept_text_and_waits_for_it() {
        let ends = PageEnds::default();
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        assert!(!ends.is_dead());
        assert!(ends.ended(false, start).is_some());
        assert!(ends.is_dead());
        assert_eq!(ends.close_decision(false, start), CloseDecision::End);
        assert_eq!(ends.close_decision(true, start), CloseDecision::BringBack);
        // A double click, and one more: the text is still only in the memory of the app.
        assert_eq!(ends.close_decision(true, at(0)), CloseDecision::Wait);
        assert_eq!(ends.close_decision(true, at(9)), CloseDecision::Wait);
        // One more end does not start the time again: that would keep the window.
        assert!(ends.ended(false, at(9)).is_some());
        assert_eq!(ends.close_decision(true, at(9)), CloseDecision::Wait);
        // It never came: the text is not lost without a question, and there is one.
        assert_eq!(ends.close_decision(true, at(10)), CloseDecision::Ask);
        assert_eq!(ends.close_decision(true, at(11)), CloseDecision::Wait);
        // The page came back, and ended again: one more chance.
        assert!(ends.page_back(None));
        assert!(!ends.is_dead());
        assert!(ends.ended(false, at(11)).is_some());
        assert_eq!(ends.close_decision(true, at(11)), CloseDecision::BringBack);
    }

    /// The window of the app, of no system: it keeps the address that it is sent to.
    fn window_with_a_page() -> tauri::WebviewWindow<tauri::test::MockRuntime> {
        let app = tauri::test::mock_builder()
            .manage(PageEnds::default())
            .manage(crate::unsaved_text::UnsavedText::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .unwrap();
        crate::unsaved_text_read(window.app_handle().clone(), window.as_ref().clone());
        window
    }

    #[test]
    fn a_page_that_asks_for_its_text_leaves_its_address() {
        let window = window_with_a_page();
        let address = window.state::<PageEnds>().address();
        assert_eq!(address, Some(window.url().unwrap()));
    }

    #[test]
    fn a_close_loads_the_window_as_the_last_end_asked() {
        for (times, safe) in [(1, false), (2, false), (3, true), (4, true)] {
            let window = window_with_a_page();
            let now = Instant::now();
            for _ in 0..times {
                window.state::<PageEnds>().ended(false, now);
            }
            let mut loads = Vec::new();
            load_for_close_with(window.app_handle(), |to, safe| {
                loads.push((to.label().to_owned(), safe));
            });
            assert_eq!(loads, [("main".to_owned(), safe)], "{times} ends");
            // The load itself, where the system has no address by then.
            #[cfg(not(target_os = "linux"))]
            {
                let address = window.url().unwrap();
                window.navigate("about:blank".parse().unwrap()).unwrap();
                load_for_close(window.app_handle());
                assert_eq!(
                    window.url().unwrap(),
                    safe_url(&address, safe),
                    "{times} ends"
                );
            }
        }
    }

    #[test]
    fn the_address_is_the_one_of_the_first_page() {
        let ends = PageEnds::default();
        assert_eq!(ends.address(), None);
        let first: Url = "tauri://localhost/".parse().unwrap();
        ends.page_back(Some(first.clone()));
        // A page without the tabs asks before it takes the mark out of its address.
        ends.page_back(Some(safe_url(&first, true)));
        ends.page_back(None);
        assert_eq!(ends.address(), Some(first));
    }

    #[test]
    fn a_close_opens_the_page_as_the_last_end_asked() {
        let ends = PageEnds::default();
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        // Each end, and whether the page that comes next has no tabs.
        for (second, safe) in [(0, false), (1, false), (2, true), (3, true), (80, false)] {
            assert_eq!(ends.ended(false, at(second)).unwrap().safe, safe);
            assert_eq!(ends.opens_safe(), safe, "{second} s");
            assert_eq!(
                ends.close_decision(true, at(second)),
                CloseDecision::BringBack
            );
            assert_eq!(ends.opens_safe(), safe, "{second} s, after the close");
            ends.page_back(None);
        }
    }

    /// A window with kept text whose page did not come back, with the question open.
    fn with_the_question(start: Instant) -> PageEnds {
        let ends = PageEnds::default();
        assert!(ends.ended(false, start).is_some());
        assert_eq!(ends.close_decision(true, start), CloseDecision::BringBack);
        assert_eq!(
            ends.close_decision(true, start + COMING_BACK),
            CloseDecision::Ask
        );
        ends
    }

    #[test]
    fn the_answer_ends_the_app_or_brings_the_page_back_with_its_time_from_the_start() {
        let start = Instant::now();
        let later = start + Duration::from_secs(60);
        assert_eq!(
            with_the_question(start).answered(true, later),
            CloseDecision::End
        );

        let ends = with_the_question(start);
        let turn = ends.turn();
        assert_eq!(ends.answered(false, later), CloseDecision::BringBack);
        // A load that waits since before does not load a second time.
        assert!(!ends.wants_load(turn));
        assert_eq!(ends.close_decision(true, later), CloseDecision::Wait);
        assert_eq!(
            ends.close_decision(true, later + COMING_BACK),
            CloseDecision::Ask
        );
    }

    #[test]
    fn an_answer_with_the_page_back_ends_nothing_and_loads_nothing() {
        for end in [true, false] {
            let start = Instant::now();
            let ends = with_the_question(start);
            assert!(ends.page_back(None));
            let turn = ends.turn();
            assert_eq!(ends.answered(end, start + COMING_BACK), CloseDecision::Wait);
            assert_eq!(ends.turn(), turn);
            // The next time it can ask again.
            assert!(ends.ended(false, start + COMING_BACK).is_some());
            assert_eq!(
                ends.close_decision(true, start + COMING_BACK),
                CloseDecision::BringBack
            );
            assert_eq!(
                ends.close_decision(true, start + COMING_BACK * 2),
                CloseDecision::Ask
            );
        }
    }

    #[test]
    fn the_question_follows_the_system_language() {
        assert_eq!(texts("pt_BR.UTF-8").end, "Sair");
        assert_eq!(texts("es_ES.UTF-8").end, "Salir");
        assert_eq!(texts("en_US.UTF-8").end, "Quit");
        assert_eq!(texts("").end, "Quit");
    }

    #[test]
    fn the_close_decision_table() {
        let long = Some(COMING_BACK);
        let short = Some(COMING_BACK - Duration::from_millis(1));
        for (kept, brought_back, wanted) in [
            (false, None, CloseDecision::End),
            (false, short, CloseDecision::End),
            (true, None, CloseDecision::BringBack),
            (true, short, CloseDecision::Wait),
            (true, long, CloseDecision::Ask),
        ] {
            assert_eq!(
                close_decision(kept, brought_back),
                wanted,
                "kept={kept}, brought_back={brought_back:?}"
            );
        }
    }

    #[test]
    fn a_browser_end_restarts_unless_the_last_start_was_recent() {
        assert_eq!(
            browser_restart(None, 1_000, WINDOW, false),
            BrowserRestart::Restart
        );
        assert_eq!(
            browser_restart(Some("940"), 1_000, WINDOW, false),
            BrowserRestart::Restart
        );
        assert_eq!(
            browser_restart(Some("941"), 1_000, WINDOW, false),
            BrowserRestart::End
        );
        assert_eq!(
            browser_restart(Some("999"), 1_000, WINDOW, false),
            BrowserRestart::End
        );
        assert_eq!(
            browser_restart(Some("not a number"), 1_000, WINDOW, false),
            BrowserRestart::Restart
        );
        assert_eq!(
            browser_restart(Some("2000"), 1_000, WINDOW, false),
            BrowserRestart::End
        );
    }

    #[test]
    fn a_browser_end_waits_while_the_session_ends_and_starts_again_once_after_a_cancel() {
        for mark in [None, Some("999")] {
            assert_eq!(
                browser_restart(mark, 1_000, WINDOW, true),
                BrowserRestart::AfterCancel
            );
        }
        let ends = PageEnds::default();
        assert!(!ends.take_browser_waits());
        ends.browser_waits();
        assert!(ends.is_dead());
        assert!(ends.take_browser_waits());
        assert!(!ends.take_browser_waits());
    }
}
