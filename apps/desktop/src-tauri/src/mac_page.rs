//! Brings the page back when its process ends (macOS).
//!
//! WKWebView draws the page in a process of its own. Tauri 2.13.1 tells when
//! it ends through `Builder::on_web_content_process_terminate`
//! (`tauri/src/app.rs`); wry makes it only on macOS and iOS
//! (`tauri/src/manager/webview.rs`). What to load is the rule of
//! `page_rule.rs`, one for the three systems; this file only hears the event.

use crate::page_rule::{describe_load, Load, PageEnds};
use std::time::Instant;
use tauri::{Manager, Webview};

/// The web content process of the page ended. Load it again, as the rule says.
pub fn on_terminate<R: tauri::Runtime>(webview: &Webview<R>) {
    let ends = webview.state::<PageEnds>().inner().clone();
    let Ok(address) = webview.url() else {
        return;
    };
    let load = ends.ended(false, Instant::now());
    crate::warning::warn(format!(
        "The page process ended; {}",
        describe_load(load.as_ref())
    ));
    let Some(Load { safe, wait }) = load else {
        return;
    };
    let webview = webview.clone();
    std::thread::spawn(move || {
        if wait > std::time::Duration::ZERO {
            std::thread::sleep(wait);
        }
        if !ends.wants_load() {
            return;
        }
        let url = crate::page_rule::safe_url(address.as_str(), safe);
        if let Ok(parsed) = url.parse() {
            if let Err(error) = webview.navigate(parsed) {
                crate::warning::warn(format!("The page did not come back: {error}"));
            }
        }
    });
}
