//! Brings the page back when its process ends (Windows).
//!
//! WebView2 draws the page in a process of its own, and `ProcessFailed` of the
//! view tells when one ends. What to load is the rule of `page_rule.rs`, one
//! for the three systems; this file only hears the event.
//!
//! The browser process is the one that cannot be loaded again: the view that
//! used it is dead, and Tauri exposes no way to make a new one for the same
//! window. The app starts again by itself instead. The text the app kept in
//! its memory does not survive that start (it is never on the disk); the
//! saved tabs, which the browser keeps, do. A browser end less than
//! `WINDOW` after the start that came back ends the app instead.
//!
//! No call to the page is made inside the event: the load is sent from a
//! thread of its own, as `win_quit.rs` does for its messages.

use crate::page_rule::{action_for_kind, describe_load, Load, PageAction, PageEnds};
use crate::system_quit::SystemQuit;
use std::time::Instant;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND;
use webview2_com::ProcessFailedEventHandler;

/// Whether this start already came back from a dead browser process.
const RESTARTED: &str = "MARKDRAW_BROWSER_RESTARTED";

/// Watch the page of `window`, which has its first address by now.
pub fn watch<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    let ends = window.state::<PageEnds>().inner().clone();
    let address = window.url()?;
    let app = window.app_handle().clone();
    let webview = window.clone();
    window.with_webview(move |platform| {
        let controller = platform.controller();
        // SAFETY: the webview is alive and this is its thread.
        let result = unsafe { watch_controller(&controller, ends, address, app, webview) };
        if let Err(error) = result {
            crate::warning::warn(format!(
                "The page is not watched, and stays dead if it ends: {error}"
            ));
        }
    })
}

unsafe fn watch_controller<R: Runtime>(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    ends: PageEnds,
    address: tauri::Url,
    app: AppHandle<R>,
    webview: WebviewWindow<R>,
) -> windows_core::Result<()> {
    let view = controller.CoreWebView2()?;
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        // SAFETY: the event is alive for the call.
        if unsafe { args.ProcessFailedKind(&mut kind) }.is_err() {
            return Ok(());
        }
        on_failed(kind.0, &ends, &address, &app, &webview);
        Ok(())
    }));
    unsafe { view.add_ProcessFailed(&handler, &mut 0) }
}

/// What an end of a process of WebView2 does.
fn on_failed<R: Runtime>(
    kind: i32,
    ends: &PageEnds,
    address: &tauri::Url,
    app: &AppHandle<R>,
    webview: &WebviewWindow<R>,
) {
    match action_for_kind(kind) {
        PageAction::Ignore => {}
        PageAction::LogOnly => {
            crate::warning::warn(format!(
                "A process of the page ended ({kind}); the app leaves the page alone"
            ));
        }
        PageAction::LoadAgain => {
            let load = ends.ended(false, Instant::now());
            crate::warning::warn(format!(
                "The page process ended ({kind}); {}",
                describe_load(load.as_ref())
            ));
            let Some(Load { safe, wait }) = load else {
                return;
            };
            let (ends, address, webview) = (ends.clone(), address.clone(), webview.clone());
            std::thread::spawn(move || {
                if wait > std::time::Duration::ZERO {
                    std::thread::sleep(wait);
                }
                if !ends.wants_load() {
                    return;
                }
                let url = crate::page_rule::safe_url(address.as_str(), safe);
                if let Err(error) = webview.navigate(url.parse().unwrap_or(address)) {
                    crate::warning::warn(format!("The page did not come back: {error}"));
                }
            });
        }
        PageAction::RestartApp => {
            crate::warning::warn("The browser process of the page ended");
            restart_or_end(app);
        }
    }
}

/// The person canceled the end of the session: the start that waited for it.
pub fn session_canceled<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<PageEnds>().take_browser_waits() {
        restart_or_end(app);
    }
}

/// The view cannot load any more. Start the app again by itself through
/// `request_restart`: the new start is made after `Exit`, when the
/// single-instance lock is let go (`tauri-2.13.1/src/app.rs`: on `Exit` it
/// runs the handler, then `cleanup_before_exit`, then the restart;
/// `tauri-plugin-single-instance-2.5.5/src/lib.rs`: the lock is released in
/// `cleanup_before_exit`, and a second instance exits at once). Spawning a
/// new copy by hand would hand its arguments to the old one and end at once.
///
/// The mark is the seconds of this start, set in the environment before the
/// restart, so the new start inherits it. A browser end less than `WINDOW`
/// after it ends the app instead of starting again; a browser end days
/// later starts again as usual.
fn restart_or_end<R: Runtime>(app: &AppHandle<R>) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0);
    match crate::page_rule::browser_restart(
        std::env::var_os(RESTARTED).and_then(|mark| mark.into_string().ok()).as_deref(),
        now,
        crate::page_rule::WINDOW,
        app.state::<SystemQuit>().session_is_ending(),
    ) {
        crate::page_rule::BrowserRestart::AfterCancel => app.state::<PageEnds>().browser_waits(),
        crate::page_rule::BrowserRestart::End => app.exit(0),
        crate::page_rule::BrowserRestart::Restart => {
            std::env::set_var(RESTARTED, now.to_string());
            app.request_restart();
        }
    }
}
