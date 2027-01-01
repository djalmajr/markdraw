//! Brings the page back when its process ends (Linux).
//!
//! WebKitGTK draws the window in a process of its own. When that one ends, the
//! window stays open and dead, and only the signal `web-process-terminated`
//! tells it. Tauri listens to the same event on macOS and iOS only.
//!
//! What to load is the rule of `page_rule.rs`, one for the three systems.
//! This file only hears the signal of GTK and loads the page as told.

use crate::page_rule::{describe_load, Load, PageEnds, SAFE_OPENING};
use gtk::glib::{self, prelude::*};
use std::time::Instant;
use tauri::{Manager, Runtime, Url, WebviewWindow};
use webkit2gtk::{
    BackForwardListExt, LoadEvent, UserContentInjectedFrames, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebProcessTerminationReason, WebView, WebViewExt,
};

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
    format!(
        "The page process ended ({}); {}",
        reason_text(reason),
        describe_load(load)
    )
}

/// Watch the page of `window`, which has its first address by now.
pub fn watch<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    let ends = window.state::<PageEnds>().inner().clone();
    let address = window.url()?;
    window.with_webview(move |platform| connect(&platform.inner(), address, ends))
}

thread_local! {
    /// `SAFE_OPENING`. One script: only the one that was added can be taken away. The
    /// page lives on one thread, the one of GTK.
    static MARK: UserScript = UserScript::new(
        SAFE_OPENING,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    );
}

pub fn load_again<R: Runtime>(window: &WebviewWindow<R>, safe: bool) {
    // Not the one of the view: it has none once the process of the page ended.
    let opened = match window.state::<PageEnds>().address() {
        Some(address) => {
            window.with_webview(move |platform| open(&platform.inner(), &address, safe))
        }
        // It ended before it asked for anything.
        None => window.reload(),
    };
    if let Err(error) = opened {
        crate::warning::warn(format!("The page did not come back: {error}"));
    }
}

/// Loads the page again with nothing new in the history: with an entry of the
/// dead page there, the Back button of a mouse would load the whole app.
fn open(view: &WebView, address: &Url, safe: bool) {
    if let (true, Some(scripts)) = (safe, view.user_content_manager()) {
        MARK.with(|mark| scripts.add_script(mark));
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
    // The mark is for that page only: a later one is a usual one.
    view.connect_load_changed(|view, event| {
        if event == LoadEvent::Finished {
            if let Some(scripts) = view.user_content_manager() {
                MARK.with(|mark| scripts.remove_script(mark));
            }
        }
    });
    view.connect_web_process_terminated(move |view, reason| {
        let load = ends.ended(
            reason == WebProcessTerminationReason::TerminatedByApi,
            Instant::now(),
        );
        // A panic here, in a signal of GTK, would be a crash.
        crate::warning::warn(log_line(reason, load.as_ref()));
        let Some(Load { safe, wait }) = load else {
            return;
        };
        let turn = ends.turn();
        let (view, ends, address) = (view.downgrade(), ends.clone(), address.clone());
        // Out of the signal, which WebKit sends while it still cleans up.
        glib::timeout_add_local_once(wait, move || {
            if !ends.wants_load(turn) {
                return;
            }
            if let Some(view) = view.upgrade() {
                open(&view, &address, safe);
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

    /// The log line is the reason and what comes next, nothing of a document.
    #[test]
    fn the_log_tells_the_reason_and_what_comes_next() {
        assert_eq!(
            log_line(
                Crashed,
                Some(&Load {
                    safe: false,
                    wait: std::time::Duration::ZERO
                })
            ),
            "The page process ended (crash); loading the page again"
        );
        assert_eq!(
            log_line(
                ExceededMemoryLimit,
                Some(&Load {
                    safe: true,
                    wait: std::time::Duration::from_secs(4)
                })
            ),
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
            let deadline = Instant::now() + std::time::Duration::from_secs(20);
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                if Instant::now() > deadline {
                    child.kill().unwrap();
                    child.wait().unwrap();
                    panic!("the program of this test did not end in 20 s");
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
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
            let deadline = Instant::now() + std::time::Duration::from_secs(10);
            while !done() {
                assert!(Instant::now() < deadline, "{what}");
                self.wait(1);
            }
        }

        fn wait(&self, milliseconds: u64) {
            let end = Instant::now() + std::time::Duration::from_millis(milliseconds);
            while Instant::now() < end {
                while glib::MainContext::default().iteration(false) {}
                std::thread::sleep(std::time::Duration::from_millis(1));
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

    /// The fourth end waits a second for its load. A close in that second loads the page
    /// at once, also without the tabs, and the load that waited does not come.
    #[test]
    #[ignore = "requires a display"]
    fn a_close_while_the_load_waits_opens_without_the_tabs() {
        in_its_own_program(|| {
            let page = Page::new(APP);
            page.view.load_uri("tauri://localhost");
            page.says(1);
            three_ends(&page, |_| {});
            page.script("document.title = ''");
            page.until("the old title", || {
                page.view.title().is_none_or(|title| title.is_empty())
            });
            page.end();
            page.until("no end", || page.ends.is_dead());
            assert_eq!(
                page.ends.close_decision(true, Instant::now()),
                crate::page_rule::CloseDecision::BringBack
            );
            let address = "tauri://localhost".parse().unwrap();
            open(&page.view, &address, page.ends.opens_safe());
            assert!(page.says(5).starts_with("safe "));
            page.wait(1_500);
            assert_eq!(page.loads.get(), 5);
            // The mark was for that page only.
            page.view.reload();
            page.until("no reload", || page.loads.get() == 6);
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
            page.ends.on_run_event(&tauri::RunEvent::Exit);
            page.wait(500);
            assert_eq!(page.loads.get(), 1);
        });
    }
}
