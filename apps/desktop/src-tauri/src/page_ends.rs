//! Brings the page back when its process ends (Linux).
//!
//! WebKitGTK draws the window in a process of its own. When that one ends, the
//! window stays open and dead, and only the signal `web-process-terminated`
//! tells it. Tauri listens to the same event on macOS and iOS only.
//!
//! The page is loaded again and restores its saved tabs. A document that always
//! ends the page would make that a loop, so after `LIMIT` ends within `WINDOW`
//! the page opens without the tabs: the address then carries `SAFE_OPENING`,
//! which `apps/desktop/src/lib/safe-opening.ts` reads. If that page ends too, it
//! opens in the same way, after a wait that doubles each time.

use gtk::glib::{self, prelude::*};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, Runtime, Url, WebviewWindow};
use webkit2gtk::{WebProcessTerminationReason, WebView, WebViewExt};

/// This many ends within `WINDOW` open the page without the tabs.
const LIMIT: usize = 3;
/// An end older than this no longer counts.
const WINDOW: Duration = Duration::from_secs(60);
const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// In the address of a page that must not open the saved tabs.
const SAFE_OPENING: &str = "safe-opening";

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
}

impl Rule {
    /// What to load now that the page ended; nothing when the app wanted it.
    fn ended(&mut self, reason: WebProcessTerminationReason, now: Instant) -> Option<Load> {
        if self.leaving || reason == WebProcessTerminationReason::TerminatedByApi {
            return None;
        }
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

fn connect(view: &WebView, address: Url, ends: PageEnds) {
    let mut safe_address = address.clone();
    safe_address
        .query_pairs_mut()
        .append_pair(SAFE_OPENING, "1");
    view.connect_web_process_terminated(move |view, reason| {
        let load = ends.rule().ended(reason, Instant::now());
        eprintln!("{}", log_line(reason, load.as_ref()));
        let Some(Load { safe, wait }) = load else {
            return;
        };
        let address = if safe { &safe_address } else { &address }.to_string();
        let (view, ends) = (view.downgrade(), ends.clone());
        // Out of the signal, which WebKit sends while it still cleans up.
        glib::timeout_add_local_once(wait, move || {
            if ends.rule().leaving {
                return;
            }
            if let Some(view) = view.upgrade() {
                view.load_uri(&address);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;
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

    #[test]
    fn a_safe_page_that_lived_a_minute_starts_the_count_again() {
        let found = ends_at(&mut Rule::default(), Instant::now(), [0, 0, 0, 60, 61, 62]);
        assert_eq!(found[2..], [safe_after(0), AGAIN, AGAIN, safe_after(0)]);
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

    /// The real signal on a real webview, which is in no window. Nothing ends:
    /// the signal is only sent. The page is a server that is not there.
    ///
    /// In a program of its own: WebKit aborts the exit of a program that did not
    /// use it on the main thread, and `_exit` is how that one leaves.
    #[test]
    #[ignore = "requires a display"]
    fn the_signal_loads_the_page_and_then_the_page_without_the_tabs() {
        const CHILD: &str = "MARKDRAW_TEST_PAGE_SIGNAL";
        if std::env::var_os(CHILD).is_none() {
            let name = std::thread::current().name().unwrap().to_owned();
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([&name, "--exact", "--ignored", "--nocapture"])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert_eq!(child.code(), Some(42));
            return;
        }
        gtk::init().expect("a display");
        let page = || {
            let (view, ends) = (WebView::new(), PageEnds::default());
            connect(&view, "http://127.0.0.1:9/".parse().unwrap(), ends.clone());
            (view, ends)
        };
        let after_an_end = |view: &WebView, then: &dyn Fn()| {
            view.load_uri("about:blank");
            view.emit_by_name::<()>("web-process-terminated", &[&Crashed]);
            then();
            let deadline = Instant::now() + Duration::from_millis(300);
            while Instant::now() < deadline {
                glib::MainContext::default().iteration(false);
                std::thread::sleep(Duration::from_millis(1));
                if view.uri().is_some_and(|uri| uri != "about:blank") {
                    break;
                }
            }
            view.uri().unwrap_or_default().to_string()
        };
        let (view, _) = page();
        let next = || after_an_end(&view, &|| {});
        assert_eq!(next(), "http://127.0.0.1:9/");
        assert_eq!(next(), "http://127.0.0.1:9/");
        assert_eq!(next(), "http://127.0.0.1:9/?safe-opening=1");
        // The app leaves between the end and the load.
        let (view, ends) = page();
        let leave = || ends.on_run_event(&RunEvent::Exit);
        assert_eq!(after_an_end(&view, &leave), "about:blank");
        // SAFETY: nothing is left to clean up; not 0, which no test at all gives.
        unsafe { libc::_exit(42) };
    }
}
