//! Brings the page back when its process ends (Linux).
//!
//! WebKitGTK draws the window in a process of its own. When that one ends, the
//! window stays open and dead, and only the signal `web-process-terminated`
//! tells it. Tauri listens to the same event on macOS and iOS only.
//!
//! The page is loaded again and restores its saved tabs. A document that always
//! ends the page would make that a loop, so after `LIMIT` ends within `WINDOW`
//! the page opens without the tabs: `SAFE_OPENING` runs before its scripts, for
//! `apps/desktop/src/lib/safe-opening.ts`. If that page ends too, it
//! opens in the same way, after a wait that doubles each time.

use gtk::glib::{self, prelude::*};
use std::io::Write;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, Runtime, Url, WebviewWindow};
use webkit2gtk::{
    BackForwardListExt, LoadEvent, UserContentInjectedFrames, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebProcessTerminationReason, WebView, WebViewExt,
};

/// This many ends within `WINDOW` open the page without the tabs.
const LIMIT: usize = 3;
/// An end older than this no longer counts.
const WINDOW: Duration = Duration::from_secs(60);
const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// Tells one page that it must not open the saved tabs.
const SAFE_OPENING: &str = "window.__MARKDRAW_SAFE_OPENING__ = true;";

#[derive(Debug, PartialEq, Eq)]
struct Load {
    /// Without the saved tabs.
    safe: bool,
    wait: Duration,
}

/// When the last safe page opens, and how many of them ended in a row.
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
    fn ended(&mut self, reason: WebProcessTerminationReason, now: Instant) -> Option<Load> {
        if self.leaving || reason == WebProcessTerminationReason::TerminatedByApi {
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

/// The ends of the page of this app, shared with its run loop.
#[derive(Clone, Default)]
pub struct PageEnds(Arc<Mutex<Rule>>);

impl PageEnds {
    fn rule(&self) -> MutexGuard<'_, Rule> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether the page that asks came after one that ended by itself.
    pub fn take_came_back(&self) -> bool {
        std::mem::take(&mut self.rule().came_back)
    }

    /// From the moment the app leaves, the end of the page is wanted.
    pub fn on_run_event(&self, event: &RunEvent) {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            self.rule().leaving = true;
        }
    }
}

fn reason_text(reason: WebProcessTerminationReason) -> &'static str {
    match reason {
        WebProcessTerminationReason::Crashed => "crash",
        WebProcessTerminationReason::ExceededMemoryLimit => "memory limit",
        WebProcessTerminationReason::TerminatedByApi => "ended by the app",
        _ => "unknown reason",
    }
}

/// The line of the log: never the address, nor anything of a document.
fn log_line(reason: WebProcessTerminationReason, load: Option<&Load>) -> String {
    let next = match load {
        None => "nothing is loaded again".to_owned(),
        Some(Load { safe: false, .. }) => "loading the page again".to_owned(),
        Some(Load { safe: true, wait }) => {
            format!("opening without the tabs in {} s", wait.as_secs())
        }
    };
    format!("The page process ended ({}); {next}", reason_text(reason))
}

/// Watch the page of `window`, which has its first address by now.
pub fn watch<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    let ends = window.state::<PageEnds>().inner().clone();
    let address = window.url()?;
    window.with_webview(move |platform| connect(&platform.inner(), address, ends))
}

/// Loads the page again with nothing new in the history: with an entry of the
/// dead page there, the Back button of a mouse would load the whole app.
fn open(view: &WebView, address: &Url, safe: Option<&UserScript>) {
    if let (Some(mark), Some(scripts)) = (safe, view.user_content_manager()) {
        scripts.add_script(mark);
    }
    let shown = view
        .back_forward_list()
        .and_then(|list| list.current_item());
    if shown.is_some() {
        view.reload();
    } else {
        // It ended before it showed anything: there is nothing to load again.
        view.load_uri(address.as_str());
    }
}

fn connect(view: &WebView, address: Url, ends: PageEnds) {
    let mark = UserScript::new(
        SAFE_OPENING,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    );
    // For that page only: a later one is a usual one.
    let used = mark.clone();
    view.connect_load_changed(move |view, event| {
        if event == LoadEvent::Finished {
            if let Some(scripts) = view.user_content_manager() {
                scripts.remove_script(&used);
            }
        }
    });
    view.connect_web_process_terminated(move |view, reason| {
        let load = ends.rule().ended(reason, Instant::now());
        // The terminal can be gone, and that is when the app ends: `eprintln!` would
        // panic, and a panic in a signal of GTK is a crash.
        let _ = writeln!(std::io::stderr(), "{}", log_line(reason, load.as_ref()));
        let Some(Load { safe, wait }) = load else {
            return;
        };
        let mark = safe.then(|| mark.clone());
        let (view, ends, address) = (view.downgrade(), ends.clone(), address.clone());
        // Out of the signal, which WebKit sends while it still cleans up.
        glib::timeout_add_local_once(wait, move || {
            if ends.rule().leaving {
                return;
            }
            if let Some(view) = view.upgrade() {
                open(&view, &address, mark.as_ref());
            }
        });
    });
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};
    use webkit2gtk::{
        BackForwardListItem, URISchemeRequest, URISchemeRequestExt, WebContext, WebContextExt,
    };
    use WebProcessTerminationReason::{Crashed, ExceededMemoryLimit, TerminatedByApi};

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

    /// Ends the page at each of these seconds.
    fn ends_at<const N: usize>(rule: &mut Rule, start: Instant, at: [u64; N]) -> [Option<Load>; N] {
        at.map(|second| rule.ended(Crashed, start + Duration::from_secs(second)))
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
        assert!(!ends.take_came_back());
        ends.rule().ended(TerminatedByApi, Instant::now());
        assert!(!ends.take_came_back());
        ends.rule().ended(Crashed, Instant::now());
        assert!(ends.take_came_back());
        assert!(!ends.take_came_back());
    }

    #[test]
    fn the_memory_limit_loads_the_page_again_and_an_end_by_the_app_does_not() {
        let mut rule = Rule::default();
        assert_eq!(rule.ended(ExceededMemoryLimit, Instant::now()), AGAIN);
        assert_eq!(rule.ended(TerminatedByApi, Instant::now()), None);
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
            let load = ends.rule().ended(Crashed, Instant::now());
            log.lock().unwrap().push((name, load));
            window.destroy().unwrap();
        });
        assert_eq!(
            *seen.lock().unwrap(),
            [("ready", AGAIN), ("exit requested", None)]
        );
    }

    #[test]
    fn the_log_tells_the_reason_and_what_comes_next() {
        assert_eq!(
            log_line(Crashed, AGAIN.as_ref()),
            "The page process ended (crash); loading the page again"
        );
        assert_eq!(
            log_line(ExceededMemoryLimit, safe_after(4).as_ref()),
            "The page process ended (memory limit); opening without the tabs in 4 s"
        );
        assert_eq!(
            log_line(TerminatedByApi, None),
            "The page process ended (ended by the app); nothing is loaded again"
        );
    }

    /// A real end of a real page, in a webview of no window. It ends only the page
    /// process that is a child of the test program itself.
    ///
    /// In a program of its own: WebKit aborts the exit of a program that did not
    /// use it on the main thread, and `_exit` is how that one leaves.
    pub(crate) fn in_its_own_program(test: impl FnOnce()) {
        const CHILD: &str = "MARKDRAW_TEST_PAGE_ENDS";
        if std::env::var_os(CHILD).is_none() {
            let name = std::thread::current().name().unwrap().to_owned();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([&name, "--exact", "--ignored", "--nocapture"])
                .env(CHILD, "1")
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(20);
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                if Instant::now() > deadline {
                    child.kill().unwrap();
                    child.wait().unwrap();
                    panic!("the program of this test did not end in 20 s");
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            assert_eq!(status.code(), Some(42));
            return;
        }
        gtk::init().expect("a display");
        test();
        // SAFETY: nothing is left to clean up; not 0, which no test at all gives.
        unsafe { libc::_exit(42) };
    }

    /// An app on the scheme of the installed one, which keeps nothing on the disk.
    struct Page {
        view: WebView,
        ends: PageEnds,
        /// How many times the app itself was asked for.
        loads: Rc<Cell<usize>>,
        /// While false, the app gets no answer: it still loads.
        answers: Rc<Cell<bool>>,
    }

    const APP: &str = r#"<!doctype html><script>
        const safe = window.__MARKDRAW_SAFE_OPENING__ === true;
        onload = () => { document.title = `${safe ? "safe" : "usual"} ${history.length}`; };
        </script>"#;
    /// With the preview, a frame of another origin that follows a link when asked.
    const APP_WITH_PREVIEW: &str = r#"<!doctype html>
        <iframe src="markdraw-preview://doc/one"></iframe>
        <script>
        const safe = window.__MARKDRAW_SAFE_OPENING__ === true;
        document.querySelector("iframe").onload = () => {
            document.title = `${safe ? "safe" : "usual"} ${history.length}`;
        };
        </script>"#;
    const PREVIEW: &str = r#"<script>
        onmessage = (event) => { location.href = event.data; };
        </script>"#;

    impl Page {
        fn new(app: &'static str) -> Self {
            let context = WebContext::new_ephemeral();
            let (loads, answers) = (Rc::new(Cell::new(0)), Rc::new(Cell::new(true)));
            let (count, answer) = (loads.clone(), answers.clone());
            context.register_uri_scheme("tauri", move |request| {
                count.set(count.get() + 1);
                if answer.get() {
                    reply(request, app);
                } else {
                    // Never answered; WebKit fails the request once it is dropped.
                    std::mem::forget(request.clone());
                }
            });
            context.register_uri_scheme("markdraw-preview", |request| reply(request, PREVIEW));
            let view = WebView::with_context(&context);
            let ends = PageEnds::default();
            connect(&view, "tauri://localhost".parse().unwrap(), ends.clone());
            Self {
                view,
                ends,
                loads,
                answers,
            }
        }

        fn until(&self, what: &str, done: impl Fn() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !done() {
                assert!(Instant::now() < deadline, "{what}");
                self.wait(1);
            }
        }

        fn wait(&self, milliseconds: u64) {
            let end = Instant::now() + Duration::from_millis(milliseconds);
            while Instant::now() < end {
                while glib::MainContext::default().iteration(false) {}
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        /// What the page number `load` says of itself, once it is ready.
        fn says(&self, load: usize) -> String {
            self.until("the app was not asked for", || self.loads.get() == load);
            self.until("the page is not ready", || {
                self.view.title().is_some_and(|title| !title.is_empty()) && !self.view.is_loading()
            });
            self.view.title().unwrap().to_string()
        }

        fn end(&self) {
            let me = std::process::id().to_string();
            let mut ended = 0;
            for entry in std::fs::read_dir("/proc").unwrap().flatten() {
                let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                    continue;
                };
                let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                    continue;
                };
                let (name, rest) = stat.rsplit_once(')').unwrap();
                let parent = rest.split_whitespace().nth(1).unwrap();
                if name.ends_with("(WebKitWebProces") && parent == me {
                    // SAFETY: a page process that this very program started.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                    ended += 1;
                }
            }
            assert_eq!(ended, 1);
        }

        fn script(&self, script: &str) {
            let cancellable = None::<&gtk::gio::Cancellable>;
            self.view
                .evaluate_javascript(script, None, None, cancellable, |_| {});
        }
    }

    fn reply(request: &URISchemeRequest, body: &'static str) {
        let bytes = glib::Bytes::from_static(body.as_bytes());
        let stream = gtk::gio::MemoryInputStream::from_bytes(&bytes);
        request.finish(&stream, body.len() as i64, Some("text/html"));
    }

    /// Ends the page three times: `after` gets each one that comes back, and the
    /// number of times the app was loaded by then.
    fn three_ends(page: &Page, after: impl Fn(usize)) {
        for (load, kind) in [(2, "usual "), (3, "usual "), (4, "safe ")] {
            page.script("document.title = ''");
            page.until("the old title", || {
                page.view.title().is_none_or(|title| title.is_empty())
            });
            page.end();
            let said = page.says(load);
            assert!(said.starts_with(kind), "{load}: {said}");
            after(load);
        }
    }

    /// wry turns the Back and Forward buttons of the mouse into these calls.
    #[test]
    #[ignore = "requires a display"]
    fn the_buttons_of_the_mouse_do_not_load_a_page_that_came_back() {
        in_its_own_program(|| {
            let page = Page::new(APP);
            page.view.load_uri("tauri://localhost");
            assert_eq!(page.says(1), "usual 1");
            three_ends(&page, |load| {
                for call in ["back", "forward"] {
                    page.script(&format!("window.history.{call}()"));
                    page.wait(700);
                    assert_eq!(page.loads.get(), load, "{call} loaded the app");
                }
                assert!(!page.view.can_go_back() && !page.view.can_go_forward());
            });
            // The mark was for that page only.
            page.view.reload();
            page.until("no reload", || page.loads.get() == 5);
            page.until("not usual", || {
                page.view
                    .title()
                    .is_some_and(|title| title.starts_with("usual "))
            });
        });
    }

    /// The person followed a link in the preview: its entries stay, and going
    /// through all of them moves the preview only.
    #[test]
    #[ignore = "requires a display"]
    fn the_entries_of_the_preview_do_not_load_the_app_that_came_back() {
        in_its_own_program(|| {
            let page = Page::new(APP_WITH_PREVIEW);
            page.view.load_uri("tauri://localhost");
            assert_eq!(page.says(1), "usual 1");
            let list = page.view.back_forward_list().unwrap();
            page.script("document.querySelector('iframe').contentWindow.postMessage('two', '*')");
            page.until("the link was not followed", || list.length() == 2);
            page.wait(300);
            three_ends(&page, |load| {
                assert_eq!(list.length(), 2);
                let go = |item: Option<BackForwardListItem>| {
                    page.view.go_to_back_forward_list_item(&item.unwrap());
                    page.wait(700);
                    assert_eq!(page.loads.get(), load, "the app was loaded");
                };
                go(list.back_item());
                assert!(list.back_item().is_none());
                go(list.forward_item());
                assert!(list.forward_item().is_none());
            });
        });
    }

    #[test]
    #[ignore = "requires a display"]
    fn a_page_that_ends_before_it_shows_anything_loads_again() {
        in_its_own_program(|| {
            let page = Page::new(APP);
            page.answers.set(false);
            page.view.load_uri("tauri://localhost");
            page.until("no first load", || page.loads.get() == 1);
            page.answers.set(true);
            page.end();
            assert!(page.says(2).starts_with("usual "));
            page.script("history.back()");
            page.wait(300);
            assert_eq!(page.loads.get(), 2);
        });
    }

    #[test]
    #[ignore = "requires a display"]
    fn an_app_that_leaves_before_the_load_does_not_load() {
        in_its_own_program(|| {
            let page = Page::new(APP);
            page.view.load_uri("tauri://localhost");
            page.says(1);
            // The signal alone: the leaving must fall between it and the load.
            page.view
                .emit_by_name::<()>("web-process-terminated", &[&Crashed]);
            page.ends.on_run_event(&RunEvent::Exit);
            page.wait(500);
            assert_eq!(page.loads.get(), 1);
        });
    }
}
