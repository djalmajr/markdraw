//! The paper window (MRK-390): one hidden window that prints an HTML page
//! through the dialog of the system, where the frame of the preview cannot.
//! `page_print_prepare` opens it and waits for the page, `page_print_run`
//! prints it, `page_print_cancel` gives up; Linux and Windows answer an error
//! and open nothing. Every wait runs inside `spawn_blocking` (`run_off_main`):
//! a command may not hold the thread that loads the page. Each window carries
//! a label of its own, `paper-<number>`, and only the end of the live one
//! ends anything. The Mac part is `mod mac`; its sequence is proved by
//! `tests/e2e/mac/page-pdf-proof.swift`, run on a Mac.

use crate::html_preview::HtmlPreviewState;
use crate::warning::warn;
use futures_util::TryFutureExt;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewWindow};

/// The label of a paper window is this prefix and a number: no two windows of
/// the module ever share one, so the end of an old one cannot be mistaken for
/// the end of the live one.
pub(crate) const PAPER_PREFIX: &str = "paper-";

/// The longest a prepare may wait, however it asked (P3). The page waits on
/// pictures, and a picture of a dead server never comes.
const MAX_WAIT: Duration = Duration::from_millis(30_000);
/// A paper that answered and nobody used goes away (P6).
const UNUSED_AFTER: Duration = Duration::from_secs(60);
/// The page is asked for its word at this pace (H5).
const POLL: Duration = Duration::from_millis(100);
/// A word on its way when the limit came still gets heard.
const GRACE: Duration = Duration::from_millis(500);
/// The e2e makes the paper write a file instead of showing the dialog (P9).
/// Debug builds only; a release never reads the environment for this.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SAVE_ENV: &str = "MARKDRAW_E2E_PAPER";

/// What the module has open. The paper is one window, in one of these states.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
enum Phase {
    /// No paper window.
    #[default]
    Closed,
    /// Open, waiting for the page.
    Waiting,
    /// The page answered; a print or the unused timer ends it.
    Ready,
    /// The dialog of the system is on screen: nobody closes it from here.
    Dialog,
}

/// Whether a new prepare builds, replaces, or is refused.
#[derive(PartialEq, Eq, Debug)]
enum Open {
    Build,
    Replace,
}

/// What happens to the prepare that waits. One channel per prepare: what a
/// replaced one hears is its own window, never the news of a newer one.
enum Told {
    /// The window opened; the polls may ask it.
    Opened(Box<WebviewWindow>),
    /// One answer of a poll, as the engine serialized it.
    Word(String),
    /// The live window ended unasked: nothing to print.
    Gone,
    /// The window refused to open: answer at once (H3).
    Failed,
}

/// What the guard of `page_access` asks: whose load is this (P5, H6).
#[derive(PartialEq, Eq, Debug)]
pub(crate) enum Load {
    /// The origin the paper opened at: the page may be.
    Stay,
    /// Anything else, the page of the app of all included (H6): it closes.
    Refuse,
}

/// What the window of a load is, to the module.
#[derive(PartialEq, Eq, Debug)]
pub(crate) enum Decision {
    /// Not a paper window: the rule of the window of the app decides.
    Not,
    /// A paper of another prepare, on its way out: its loads change nothing.
    Old,
    /// The live paper, with what its load is to it.
    Live(Load),
}

#[derive(Default)]
pub(crate) struct Inner {
    phase: Phase,
    /// The one window that lives now; the end of another is an old one's.
    live: Option<String>,
    /// The canonical origin the live paper opened at (P5).
    opened: Option<String>,
    /// The next window label of all is `paper-<seq>`.
    seq: u64,
    /// One per prepare: what a replaced one touches of the state is nothing.
    gen: u64,
    /// The prepare that waits.
    told: Option<Sender<Told>>,
    /// When the paper answered; the start of the unused timer.
    ready_at: Option<Instant>,
    /// The end of the dialog of the system: whoever ends it first wakes `run`.
    done: Option<Sender<()>>,
}

/// The state of this module, managed by `page_access::guard`. Cloned into the
/// blocking parts of the commands.
#[derive(Clone, Default)]
pub struct PrintPageState {
    inner: Arc<Mutex<Inner>>,
}

impl PrintPageState {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn inner(&self) -> Arc<Mutex<Inner>> {
        self.inner.clone()
    }

    /// What the guard of `page_access` asks (P5, H6). Only the live paper
    /// keeps a page, and only of the origin it opened at.
    pub(crate) fn decide(&self, label: &str, address: &str) -> Decision {
        if !label.starts_with(PAPER_PREFIX) {
            return Decision::Not;
        }
        let inner = self.inner.lock().unwrap();
        match (&inner.live, &inner.opened) {
            (Some(live), Some(origin)) if live == label => {
                Decision::Live(if same_origin(address, origin) {
                    Load::Stay
                } else {
                    Load::Refuse
                })
            }
            _ => Decision::Old,
        }
    }
}

/// A wait of no number, or of a wild one, waits nothing or all.
fn clamped_wait(wait_ms: f64) -> Duration {
    Duration::from_millis(wait_ms.clamp(0.0, MAX_WAIT.as_secs_f64() * 1_000.0) as u64)
}

/// One window at most (P6): the dialog is never broken into.
fn open_action(phase: Phase) -> Result<Open, &'static str> {
    match phase {
        Phase::Closed => Ok(Open::Build),
        Phase::Waiting | Phase::Ready => Ok(Open::Replace),
        Phase::Dialog => Err("the paper is printing"),
    }
}

/// The unused timer closes only a paper that answered and waited (P6): a
/// dialog on screen is not unused, and a page still loading is not answered.
fn expired(phase: Phase, ready_at: Option<Instant>, now: Instant) -> bool {
    phase == Phase::Ready
        && ready_at.is_some_and(|ready| now.saturating_duration_since(ready) >= UNUSED_AFTER)
}

/// The death of the live window is the only one that ends anything (H3).
fn ends_live(live: Option<&str>, dying: &str) -> bool {
    live == Some(dying)
}

/// Whether `address` is the origin `origin` writes (`html_preview::origin`).
/// The `url` crate answers a custom scheme opaque, so the parts are written
/// out. A load of another scheme, host, port or user is not the paper's page.
fn same_origin(address: &str, origin: &str) -> bool {
    Url::parse(address).is_ok_and(|url| {
        url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url
                .host_str()
                .is_some_and(|host| format!("{}://{}", url.scheme(), host) == origin)
    })
}

/// The two words of the page, as the engine serialized them (H5). Anything
/// else — another word, another json type, garbage — is not an answer yet.
fn word_of(serialized: &str) -> Option<&'static str> {
    match serde_json::from_str::<serde_json::Value>(serialized) {
        Ok(word) => match word.as_str() {
            Some("loaded") => Some("loaded"),
            Some("missing") => Some("missing"),
            _ => None,
        },
        Err(_) => None,
    }
}

/// What the waiting prepare came to.
#[derive(PartialEq, Eq, Debug)]
enum Poll {
    Answer(&'static str),
    /// The limit came and the page never spoke.
    Missing,
    Gone,
    Failed,
}

/// Every wait of the commands goes through here, so the thread that loads the
/// pages is never the one that waits (H1).
fn run_off_main<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> impl std::future::Future<Output = Result<T, String>> {
    tauri::async_runtime::spawn_blocking(f).map_err(|error| error.to_string())
}

/// From the order to open to the window itself: a refusal answers at once
/// (H3), and a build that never answers is a refusal by the limit.
fn wait_open(rx: &Receiver<Told>, until: Instant) -> Result<Box<WebviewWindow>, Poll> {
    loop {
        let now = Instant::now();
        if now >= until {
            return Err(Poll::Failed);
        }
        match rx.recv_timeout(POLL.min(until - now)) {
            Ok(Told::Opened(window)) => return Ok(window),
            Ok(Told::Failed) => return Err(Poll::Failed),
            Ok(Told::Gone) => return Err(Poll::Gone),
            Ok(Told::Word(_)) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            // The prepare was replaced: its sender went away with the state.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Err(Poll::Gone),
        }
    }
}

/// The wait for the word of the page: the window is asked every tick, only
/// the two words are believed (H5), and the limit ends it come what may.
fn poll_answer(
    rx: &Receiver<Told>,
    until: Instant,
    window: &WebviewWindow,
    tx: &Sender<Told>,
) -> Poll {
    loop {
        let now = Instant::now();
        if now >= until {
            return Poll::Missing;
        }
        match rx.recv_timeout(POLL.min(until - now)) {
            Ok(Told::Word(word)) => {
                if let Some(word) = word_of(&word) {
                    return Poll::Answer(word);
                }
            }
            Ok(Told::Gone) | Ok(Told::Failed) => return Poll::Gone,
            Ok(Told::Opened(_)) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Poll::Gone,
        }
        // A window that died between the hook and here answers an error of
        // its own; the hook's `Gone` is what ends this wait.
        let tx = tx.clone();
        let _ = window.eval_with_callback(POLL_JS.to_owned(), move |word| {
            let _ = tx.send(Told::Word(word));
        });
    }
}

/// The answer the page is asked for: the mark of the script below, as a
/// string the engine serializes (`html_preview`'s page cannot fake the shape
/// of anything else, and `word_of` believes only the two words).
const POLL_JS: &str = r#"String(window.__markdrawPaper||"")"#;

/// The script the paper window runs before any of the page (H4, in order):
/// `load`; the images that are there then, the lazy ones made eager; the
/// fonts; and 300 ms with the document lying still, the images that came in
/// the meantime asked for too. `window.stop` happens only at the limit, and
/// `"missing"` is for an image that failed or for the limit. A page that
/// rewrites its own document is ended by the limit.
const PAPER_JS: &str = r#"(function(){
var CAP=@CAP@,IDLE=300,done=0,imgs=[],word="";
Object.defineProperty(window,"__markdrawPaper",{get:function(){return word}});
function fail(){if(done)return;done=1;word="missing"}
function ok(){if(done)return;done=1;word="loaded"}
function yes(x){return x}
function walk(root){try{root.querySelectorAll("*").forEach(function(n){
if(n.localName==="img"&&imgs.indexOf(n)<0&&(n.getAttribute("src")||n.getAttribute("srcset")||(n.parentNode&&n.parentNode.localName==="picture"))){
if(n.loading==="lazy"){n.loading="eager"}imgs.push(n)}
if(n.shadowRoot){walk(n.shadowRoot)}})}catch(e){}}
function settled(){return Promise.all(imgs.map(function(n){return new Promise(function(res){
function end(){if(n.naturalWidth>0){res(true)}else{n.decode().then(function(){res(true)},function(){res(false)})}}
if(n.complete){end()}else{n.addEventListener("load",end);n.addEventListener("error",end)}})}))}
function quiet(){return new Promise(function(res){try{var t=setTimeout(rest,IDLE);
var mo=new MutationObserver(function(){clearTimeout(t);t=setTimeout(rest,IDLE)});
function rest(){mo.disconnect();res()}
mo.observe(document,{childList:true,subtree:true,attributes:true,characterData:true})
}catch(e){setTimeout(res,IDLE)}})}
function round(){var before=imgs.length;quiet().then(function(){if(done)return;
walk(document);settled().then(function(all){if(done)return;
if(!all.every(yes)){fail();return}
if(imgs.length>before){round()}else{ok()}},function(){fail()})})}
function go(){if(done)return;walk(document);settled().then(function(all){if(done)return;
if(!all.every(yes)){fail();return}
return(document.fonts||{ready:Promise.all([])}).ready}).then(function(){if(done)return;
round()}).catch(function(){fail()})}
setTimeout(function(){try{window.stop()}catch(e){}fail()},CAP);
if(document.readyState==="complete"){go()}else{window.addEventListener("load",go,{once:true})}
})()
"#;

fn paper_js(wait: Duration) -> String {
    PAPER_JS.replace("@CAP@", &wait.as_millis().to_string())
}

/// The other systems answer an error, and open nothing (P1).
fn only_on_a_mac() -> Result<(), String> {
    if cfg!(target_os = "macos") {
        Ok(())
    } else {
        Err("no paper window on this system".to_string())
    }
}

/// `page_print_prepare`: load `address` in a paper window of its own and say
/// what its pictures did. The address is checked whole before any window
/// exists (P2); the answer comes never later than the wait, capped (P3).
#[tauri::command]
pub async fn page_print_prepare(
    app: AppHandle,
    state: tauri::State<'_, PrintPageState>,
    address: String,
    wait_ms: f64,
) -> Result<String, String> {
    only_on_a_mac()?;
    let origin = app
        .state::<HtmlPreviewState>()
        .registered(&address, cfg!(windows))
        .ok_or_else(|| "missing".to_string())?;
    // `State::inner` hands out the state itself; `PrintPageState::inner` is the
    // lockable core of this module.
    let state = state.inner().inner();
    run_off_main(move || prepare_blocking(app, state, address, origin, wait_ms)).await?
}

fn mine(inner: &Inner, gen: u64) -> bool {
    inner.gen == gen
}

/// The state of a prepare that came to nothing; of a replaced one, nothing.
fn closed(inner: &mut Inner) {
    inner.phase = Phase::Closed;
    inner.live = None;
    inner.opened = None;
    inner.told = None;
}

/// The whole of prepare, on a thread of the blocking pool (H1): it waits, and
/// the thread it waits on is no thread the app needs.
fn prepare_blocking(
    app: AppHandle,
    state: Arc<Mutex<Inner>>,
    address: String,
    origin: String,
    wait_ms: f64,
) -> Result<String, String> {
    let wait = clamped_wait(wait_ms);
    let (tx, rx) = channel();
    let (label, old, my_gen) = {
        let mut inner = state.lock().unwrap();
        open_action(inner.phase)?;
        // The label is claimed at once: two prepares must not share one.
        inner.seq += 1;
        let label = format!("{PAPER_PREFIX}{}", inner.seq);
        let old = inner.live.replace(label.clone());
        inner.phase = Phase::Waiting;
        inner.opened = Some(origin);
        // Who waited for the old one hears its end now, and not at its limit.
        if let Some(told) = inner.told.replace(tx.clone()) {
            let _ = told.send(Told::Gone);
        }
        inner.ready_at = None;
        inner.gen += 1;
        (label, old, inner.gen)
    };
    // P6: the old paper goes first. Its label is no longer the live one, so
    // its end is an old window's and wakes nothing (H3).
    if let Some(old) = &old {
        destroy_window(&app, old);
    }
    open_paper(&app, &label, &address, &paper_js(wait), tx.clone());
    let until = Instant::now() + wait + GRACE;
    let answer = match wait_open(&rx, until) {
        Ok(window) => {
            let window = *window;
            mac::hide_from_window_menu(&window);
            let answer = poll_answer(&rx, until, &window, &tx);
            let stop = answer == Poll::Missing;
            let result = {
                let mut inner = state.lock().unwrap();
                if !mine(&inner, my_gen) {
                    None // a newer prepare owns everything now (H3)
                } else {
                    inner.told = None;
                    let word = match answer {
                        Poll::Answer(word) => Some(word),
                        _ => None,
                    };
                    Some(if answer == Poll::Gone || answer == Poll::Failed {
                        closed(&mut inner);
                        Err("canceled".to_string())
                    } else {
                        inner.phase = Phase::Ready;
                        inner.ready_at = Some(Instant::now());
                        Ok(word.map_or_else(|| "missing".to_string(), str::to_string))
                    })
                }
            };
            match result {
                None => {
                    // Replaced: this window is the old one's, and the old
                    // one's to close; of the new one, nothing is touched.
                    destroy_window(&app, &label);
                    return Ok("missing".to_string());
                }
                Some(answer) => {
                    if answer.is_ok() {
                        watch_unused(app.clone(), state.clone());
                    } else {
                        destroy_window(&app, &label);
                    }
                    if stop {
                        // The cap ends in `missing` and the print may still
                        // come: stop what is on its way (P3, H4).
                        let _ = window.eval("try{window.stop()}catch(e){}");
                    }
                    answer
                }
            }
        }
        Err(came) => {
            {
                let mut inner = state.lock().unwrap();
                if mine(&inner, my_gen) {
                    closed(&mut inner);
                }
            }
            // The window may still be on its way to being built: the close
            // queued after the build closes it wherever it ends up (H3).
            destroy_window(&app, &label);
            Err(match came {
                Poll::Failed => "the paper did not open".to_string(),
                _ => "canceled".to_string(),
            })
        }
    };
    drop(rx);
    answer
}

/// The unused timer, from a thread that may sleep; only the main thread
/// closes, and only while the paper is still waiting unused (`expired`).
fn watch_unused(app: AppHandle, state: Arc<Mutex<Inner>>) {
    std::thread::spawn(move || {
        std::thread::sleep(UNUSED_AFTER);
        let closing = {
            let mut inner = state.lock().unwrap();
            if expired(inner.phase, inner.ready_at, Instant::now()) {
                inner.phase = Phase::Closed;
                inner.opened = None;
                inner.live.take()
            } else {
                None
            }
        };
        if let Some(label) = closing {
            destroy_window(&app, &label);
        }
    });
}

/// `page_print_run`: print the paper that answered, with the dialog of the
/// system over `main`. It answers when the dialog and the print have ended
/// (P1); a dialog the person canceled is this same ending, not an error.
#[tauri::command]
pub async fn page_print_run(
    app: AppHandle,
    state: tauri::State<'_, PrintPageState>,
) -> Result<(), String> {
    only_on_a_mac()?;
    // `State::inner` hands out the state itself; `PrintPageState::inner` is the
    // lockable core of this module.
    let state = state.inner().inner();
    run_off_main(move || run_blocking(app, state)).await?
}

fn run_blocking(app: AppHandle, state: Arc<Mutex<Inner>>) -> Result<(), String> {
    let (label, done, waiter) = {
        let mut inner = state.lock().unwrap();
        if inner.phase != Phase::Ready {
            return Err("the paper is not ready".to_string());
        }
        let label = inner.live.clone().ok_or("the paper is gone")?;
        inner.phase = Phase::Dialog;
        inner.ready_at = None;
        let (done, waiter) = channel();
        inner.done = Some(done.clone());
        (label, done, waiter)
    };
    // One that did not begin (an old system, a dead page) ends as the others do.
    let begun = mac::print_now(&app, &label, done);
    // The end comes from the operation or from the window, whichever is first.
    if begun.is_ok() {
        let _ = waiter.recv();
    }
    {
        let mut inner = state.lock().unwrap();
        inner.phase = Phase::Closed;
        inner.live = None;
        inner.opened = None;
        inner.done = None;
    }
    destroy_window(&app, &label);
    begun
}

/// `page_print_cancel`: the person gave up. During the dialog the close
/// waits for it to end (P6: never close while it is on screen).
#[tauri::command]
pub fn page_print_cancel(
    app: AppHandle,
    state: tauri::State<'_, PrintPageState>,
) -> Result<(), String> {
    only_on_a_mac()?;
    let closing = {
        let mut inner = state.inner.lock().unwrap();
        match inner.phase {
            Phase::Dialog | Phase::Closed => None,
            Phase::Waiting | Phase::Ready => {
                inner.phase = Phase::Closed;
                inner.opened = None;
                if let Some(told) = inner.told.take() {
                    let _ = told.send(Told::Gone);
                }
                inner.live.take()
            }
        }
    };
    if let Some(label) = closing {
        destroy_window(&app, &label);
    }
    Ok(())
}

/// The window is built on the main thread, where the windows are built. It is
/// born hidden, it takes no download (H8) and opens no window (P4), and its
/// end goes to the channel of the prepare that ordered it (H3).
fn open_paper(app: &AppHandle, label: &str, address: &str, js: &str, tx: Sender<Told>) {
    let label = label.to_string();
    let address = address.to_string();
    let js = js.to_string();
    let owned = app.clone();
    if let Err(error) = app.clone().run_on_main_thread(move || {
        let built = Url::parse(&address).map(|url| {
            tauri::WebviewWindowBuilder::new(&owned, &label, tauri::WebviewUrl::External(url))
                .visible(false)
                .focused(false)
                .decorations(false)
                .skip_taskbar(true)
                .inner_size(1024.0, 768.0)
                .initialization_script(js)
                .on_download(|_, _| false)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()
        });
        match built {
            Ok(Ok(window)) => {
                let _ = tx.send(Told::Opened(Box::new(window)));
            }
            Ok(Err(error)) => {
                warn(format!("the paper window did not open: {error}"));
                let _ = tx.send(Told::Failed);
            }
            Err(_) => {
                warn("the paper window had no address of a page".to_string());
                let _ = tx.send(Told::Failed);
            }
        }
    }) {
        warn(format!("the paper window did not open: {error}"));
    }
}

fn destroy_window<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let label = label.to_string();
    let owned = app.clone();
    if let Err(error) = app.clone().run_on_main_thread(move || {
        if let Some(paper) = owned.get_webview_window(&label) {
            if let Err(error) = paper.destroy() {
                warn(format!("the paper window did not close: {error}"));
            }
        }
    }) {
        warn(format!("the paper window did not close: {error}"));
    }
}

/// The hook that keeps the quit rules whole (P7, H3): the end of the live
/// paper ends the prepare that waits on it; the end of another label is of an
/// old window and does nothing. `page_access::guard` registers it.
pub(crate) fn on_window_event<R: Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    let tauri::WindowEvent::Destroyed = event else {
        return;
    };
    let state = window.state::<PrintPageState>();
    let mut inner = state.inner.lock().unwrap();
    // `main` is gone: the paper must not be what keeps the app alive now
    // (P7), and it has no dialog left that anyone could answer.
    let ends_it = ends_live(inner.live.as_deref(), window.label())
        || (window.label() == "main" && inner.live.is_some());
    if !ends_it {
        return;
    }
    let paper = inner.live.take();
    inner.phase = Phase::Closed;
    inner.opened = None;
    if let Some(done) = inner.done.take() {
        // The dialog died with the window (the app ending): wake `run`.
        let _ = done.send(());
    }
    let told = inner.told.take();
    let main_gone = window.label() == "main";
    drop(inner);
    if let Some(told) = told {
        let _ = told.send(Told::Gone);
    }
    if main_gone {
        if let Some(paper) = paper {
            destroy_window(window.app_handle(), &paper);
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::SAVE_ENV;
    use crate::warning::warn;
    use core::ffi::c_void;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{msg_send, sel, ClassType};
    use objc2_app_kit::{NSPrintInfo, NSWindow};
    use objc2_core_foundation::CGRect;
    use objc2_foundation::{NSCopying, NSObject, NSObjectProtocol, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    use std::sync::mpsc::Sender;
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Manager, WebviewWindow};

    /// The delegate, kept for the life of the app. `Retained` is `!Sync` by
    /// type, not by nature: the object is built once, used read-only (AppKit
    /// only sends it messages), and never dropped.
    struct Delegate(Retained<AnyObject>);
    // SAFETY: as above: one immutable object, alive for the whole run; the
    // markers only let the static hold it (the object itself moves nowhere —
    // AppKit sends it messages on the main thread, as any delegate).
    unsafe impl Sync for Delegate {}
    // SAFETY: as above.
    unsafe impl Send for Delegate {}

    static DELEGATE: OnceLock<Delegate> = OnceLock::new();
    /// The waiter of the dialog on screen, set before the operation runs.
    static DONE: Mutex<Option<Sender<()>>> = Mutex::new(None);

    /// Opens the dialog on the live paper, over `main`, and comes back: the
    /// wait for the end belongs to `run_blocking`, off the main thread (H1).
    /// `with_webview` hands nothing back, so what has to cross crosses here.
    pub fn print_now(app: &AppHandle, label: &str, done: Sender<()>) -> Result<(), String> {
        let paper = app.get_webview_window(label).ok_or("the paper is gone")?;
        let main = app.get_webview_window("main").ok_or("the app is gone")?;
        // The dialog is parented to `main`: a sheet of a window that is
        // nowhere would be seen nowhere.
        let (wtx, wrx) = std::sync::mpsc::channel();
        main.with_webview(move |platform| {
            // SAFETY: the window of a live webview. Held until `attempt` takes it: it
            // may close between the two turns of the main thread.
            let window = unsafe { Retained::retain(platform.ns_window() as *mut NSWindow) };
            let _ = wtx.send(window.map(|window| Retained::into_raw(window) as usize));
        })
        .map_err(|_| "the app is gone".to_string())?;
        let parent = wrx.recv().ok().flatten().ok_or("the app is gone")?;
        // The e2e writes a file instead of answering a dialog that no person
        // is there to answer (P9). Debug builds only.
        #[cfg(debug_assertions)]
        let save = std::env::var(SAVE_ENV).ok();
        #[cfg(not(debug_assertions))]
        let save: Option<String> = None;
        let (atx, arx) = std::sync::mpsc::channel();
        paper
            .with_webview(move |platform| {
                *DONE.lock().unwrap() = Some(done);
                let _ = atx.send(unsafe { attempt(platform.inner() as *mut c_void, parent, save) });
            })
            .map_err(|_| "the paper is gone".to_string())?;
        arx.recv().map_err(|_| "the paper is gone".to_string())?
    }

    /// Runs the operation, which answers the end through `DONE`.
    ///
    /// # Safety
    ///
    /// Called from `with_webview`: `webview` is the WKWebView of a live
    /// webview, and `parent` the NSWindow of `main`, held by whoever sent it.
    unsafe fn attempt(
        webview: *mut c_void,
        parent: usize,
        save: Option<String>,
    ) -> Result<(), String> {
        let parent = Retained::from_raw(parent as *mut NSWindow).ok_or("the app is gone")?;
        let wk: &WKWebView = &*(webview as *const WKWebView);
        if !wk.respondsToSelector(sel!(printOperationWithPrintInfo:)) {
            // P8: before macOS 11 there is nothing to print with. The same
            // gate wry uses (wry-0.58.2/src/wkwebview/mod.rs:988-991).
            return Err("this macOS cannot print the page".to_string());
        }
        // A copy (H7): the shared information is the whole app's, and the
        // margins and the job that saves must not stay for the print of a
        // Markdown document that comes after. 36 points are a real margin
        // for a page that is not ours and may have no `@page` of its own.
        let info = NSPrintInfo::sharedPrintInfo().copy();
        let margins: [fn(&NSPrintInfo, _); 4] = [
            NSPrintInfo::setTopMargin,
            NSPrintInfo::setLeftMargin,
            NSPrintInfo::setRightMargin,
            NSPrintInfo::setBottomMargin,
        ];
        for set in margins {
            set(&info, 36.0);
        }
        if let Some(path) = &save {
            info.setJobDisposition(objc2_app_kit::NSPrintSaveJob);
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            let dict = info.dictionary();
            // The typed setter wants the key as `dyn NSCopying`
            // (NSDictionary.rs:694-698) and the constant is the bare
            // attribute key (NSPrintInfo.rs:195): the plain message takes
            // the pair whole.
            let _: () =
                msg_send![&*dict, setObject: &*url, forKey: &*objc2_app_kit::NSPrintJobSavingURL];
        }
        let operation = wk.printOperationWithPrintInfo(&info);
        if let Some(view) = operation.view() {
            // The snapshot of the paper takes the whole view, as the proof
            // program did.
            let bounds: CGRect = msg_send![wk, bounds];
            view.setFrame(bounds);
        }
        if save.is_some() {
            operation.setShowsPrintPanel(false);
        }
        // The dialog must not stop the main thread the app lives on.
        operation.setCanSpawnSeparateThread(true);
        let delegate: &AnyObject = &DELEGATE.get_or_init(make_delegate).0;
        // The selector must be named: with none, AppKit sends
        // `printOperationDidRun:contextInfo:`, which the class lacks.
        operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            &parent,
            Some(delegate),
            Some(sel!(printOperation:didRunOperation:contextInfo:)),
            std::ptr::null_mut(),
        );
        Ok(())
    }

    /// The delegate, once, kept alive for the life of the app: `NSPrintOperation`
    /// does not hold it. The builder writes the types of the method, which are not
    /// the same on Intel and on Apple silicon (`BOOL`).
    fn make_delegate() -> Delegate {
        let mut class = ClassBuilder::new(c"MarkdrawPaperDelegate", NSObject::class())
            .expect("the delegate name is free");
        // SAFETY: the types are of `void (id, SEL, NSPrintOperation *, BOOL, void *)`,
        // the declaration that AppKit gives for this selector.
        unsafe {
            class.add_method(
                sel!(printOperation:didRunOperation:contextInfo:),
                did_run as extern "C-unwind" fn(_, _, _, _, _),
            );
        }
        // SAFETY: a new object of a class made from NSObject.
        Delegate(unsafe { msg_send![class.register(), new] })
    }

    /// AppKit calls it on the main thread when the operation is over, printed
    /// or not: it wakes `run_blocking`, which closes the paper.
    extern "C-unwind" fn did_run(
        _this: &AnyObject,
        _name: Sel,
        _operation: *mut AnyObject,
        _ran: Bool,
        _context: *mut c_void,
    ) {
        if let Some(done) = DONE.lock().unwrap().take() {
            let _ = done.send(());
        }
    }

    /// A window that is never shown must not be in the Window menu either
    /// (P4). Called off the main thread: the closure answers nothing at all.
    pub fn hide_from_window_menu(window: &WebviewWindow) {
        let hidden = window.with_webview(|platform| unsafe {
            if let Some(ns) = (platform.ns_window() as *mut NSWindow).as_ref() {
                ns.setExcludedFromWindowsMenu(true);
            }
        });
        if let Err(error) = hidden {
            warn(format!(
                "the paper window may be in the Window menu: {error}"
            ));
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// The end of the operation, as AppKit says it, wakes who waits. In a debug
        /// build `msg_send` compares the types of the method with the ones sent.
        #[test]
        fn the_delegate_hears_the_end_of_the_operation() {
            let delegate = make_delegate();
            for ran in [true, false] {
                let (done, waiter) = std::sync::mpsc::channel();
                *DONE.lock().unwrap() = Some(done);
                // SAFETY: the method above, with its own types.
                let _: () = unsafe {
                    msg_send![
                        &*delegate.0,
                        printOperation: std::ptr::null_mut::<AnyObject>(),
                        didRunOperation: ran,
                        contextInfo: std::ptr::null_mut::<c_void>(),
                    ]
                };
                assert_eq!(waiter.try_recv(), Ok(()), "ran: {ran}");
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod mac {
    use std::sync::mpsc::Sender;
    use tauri::{AppHandle, WebviewWindow};

    /// Every command answers before reaching this on the other systems (P1).
    pub fn print_now(_app: &AppHandle, _label: &str, _done: Sender<()>) -> Result<(), String> {
        unreachable!("only a Mac gets this far")
    }

    pub fn hide_from_window_menu(_window: &WebviewWindow) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state_opened_at(label: &str, origin: &str) -> PrintPageState {
        let state = PrintPageState::new();
        let mut inner = state.inner.lock().unwrap();
        inner.phase = Phase::Waiting;
        inner.live = Some(label.to_string());
        inner.opened = Some(origin.to_string());
        drop(inner);
        state
    }

    #[test]
    fn the_wait_is_clamped_and_a_bad_number_waits_nothing() {
        assert_eq!(clamped_wait(1_500.0), Duration::from_millis(1_500));
        // Mutation: without the cap a page asked for ever and the command
        // never answered (9 999 seconds here would hang the test itself).
        assert_eq!(clamped_wait(9_999_999.0), MAX_WAIT);
        assert_eq!(clamped_wait(-1.0), Duration::ZERO);
        assert_eq!(clamped_wait(f64::NAN), Duration::ZERO);
        assert_eq!(clamped_wait(f64::INFINITY), MAX_WAIT);
    }

    #[test]
    fn one_window_only_and_the_dialog_is_never_broken_into() {
        assert_eq!(open_action(Phase::Closed), Ok(Open::Build));
        // Mutation: a second prepare that merely built left two paper windows.
        assert_eq!(open_action(Phase::Waiting), Ok(Open::Replace));
        assert_eq!(open_action(Phase::Ready), Ok(Open::Replace));
        assert!(open_action(Phase::Dialog).is_err());
    }

    #[test]
    fn the_unused_timer_only_closes_an_answered_paper() {
        let now = Instant::now();
        let ready = now - UNUSED_AFTER - Duration::from_millis(1);
        // Only a paper that answered, and waited the whole minute.
        assert!(expired(Phase::Ready, Some(ready), now));
        // Mutation: the same minute during the dialog closed the dialog; and
        // the minute of a first paper whose second one is live (the replace
        // clears `ready_at`) closed the live one.
        assert!(!expired(Phase::Dialog, Some(ready), now));
        assert!(!expired(Phase::Waiting, Some(ready), now));
        assert!(!expired(Phase::Ready, None, now));
        assert!(!expired(Phase::Ready, Some(now), now));
    }

    #[test]
    fn the_end_of_an_old_paper_does_not_end_the_new_one() {
        // Mutation: taking any death as the live one's let the close of the
        // old window of a replace end the prepare that waits on the new one.
        assert!(ends_live(Some("paper-2"), "paper-2"));
        assert!(!ends_live(Some("paper-2"), "paper-1"));
        assert!(!ends_live(None, "paper-2"));
        assert!(!ends_live(Some("paper-2"), "main"));
    }

    #[test]
    fn the_paper_keeps_only_its_own_origin() {
        let preview: &str = "markdraw-preview://0a1b/page.html";
        let app: &str = "tauri://localhost/index.html";
        let state = state_opened_at("paper-1", "markdraw-preview://0a1b");
        // Its own origin stays (P5), and nothing else, the app page of all
        // included (H6): a page that jumps to the app in the paper is a
        // stranger, not the exception it used to be.
        assert_eq!(state.decide("paper-1", preview), Decision::Live(Load::Stay));
        assert_eq!(state.decide("paper-1", app), Decision::Live(Load::Refuse));
        assert_eq!(
            state.decide("paper-1", "https://example.com/"),
            Decision::Live(Load::Refuse)
        );
        // A port, another token: not the origin it opened at.
        assert_eq!(
            state.decide("paper-1", "markdraw-preview://0a1b:80/page.html"),
            Decision::Live(Load::Refuse)
        );
        assert_eq!(
            state.decide("paper-1", "markdraw-preview://other/page.html"),
            Decision::Live(Load::Refuse)
        );
        // An old paper, or one nobody opened: an old window's load changes
        // nothing. A window that is not a paper at all is `main`'s rule.
        assert_eq!(state.decide("paper-9", preview), Decision::Old);
        assert_eq!(state.decide("main", preview), Decision::Not);
    }

    #[test]
    fn only_the_two_words_of_the_page_are_answers() {
        assert_eq!(word_of("\"loaded\""), Some("loaded"));
        assert_eq!(word_of("\"missing\""), Some("missing"));
        // The page is written by anybody: a page that answers anything else
        // has not answered, and the wait keeps its own end (H5).
        assert_eq!(word_of("\"pwned\""), None);
        assert_eq!(word_of("\"loaded loaded\""), None);
        assert_eq!(word_of("42"), None);
        assert_eq!(word_of("null"), None);
        assert_eq!(word_of("true"), None);
        assert_eq!(word_of("not json at all"), None);
        assert_eq!(word_of("\"\""), None);
    }

    #[test]
    fn the_page_is_not_stopped_before_the_limit() {
        let js = paper_js(Duration::from_millis(1_500));
        // The cap reaches the page as the wait it asked for, capped.
        assert!(js.contains("var CAP=1500,IDLE=300"), "{js}");
        // The one `window.stop` of the script stands behind the cap alone —
        // after both words of the script, which answer without stopping
        // anything (H4). Mutation: a stop inside `ok`/`fail` moved it before
        // them, and a second stop doubled the count.
        assert_eq!(js.matches("window.stop").count(), 1, "{js}");
        assert!(
            js.contains("setTimeout(function(){try{window.stop()}catch(e){}fail()},CAP)"),
            "{js}"
        );
        assert!(
            js.find("window.stop") > js.find("\"loaded\""),
            "the page was stopped on the answer: {js}"
        );
        // The rest of the order of H4: load, images, fonts, and the quiet
        // 300 ms of the observer before the word.
        assert!(js.contains("MutationObserver"), "{js}");
        assert!(
            js.contains("addEventListener(\"load\",go,{once:true})"),
            "{js}"
        );
        assert!(js.contains(".fonts"), "{js}");
        assert!(js.contains("round()"), "{js}");
    }

    #[test]
    fn only_a_mac_has_a_paper() {
        assert_eq!(only_on_a_mac().is_ok(), cfg!(target_os = "macos"));
    }

    /// The page reads the word and cannot write it.
    #[test]
    fn the_word_of_the_page_has_no_way_to_be_set() {
        let js = paper_js(Duration::from_secs(1));
        assert!(js.contains(r#"Object.defineProperty(window,"__markdrawPaper",{get:function(){return word}})"#));
        assert!(!js.contains("window.__markdrawPaper="));
    }

    #[test]
    fn a_refused_window_answers_at_once() {
        let (tx, rx) = channel();
        tx.send(Told::Failed).unwrap();
        assert!(matches!(
            wait_open(&rx, Instant::now() + Duration::from_secs(5)),
            Err(Poll::Failed)
        ));
        // And the end of the wait on a vanished sender is the end, not a
        // hang: a replaced prepare does not wait for a word that cannot come.
        drop(tx);
        assert!(matches!(
            wait_open(&rx, Instant::now() + Duration::from_secs(5)),
            Err(Poll::Gone)
        ));
        // A build that never answered is refused by the limit, at once once
        // the limit passed.
        let (tx, rx) = channel();
        assert!(matches!(wait_open(&rx, Instant::now()), Err(Poll::Failed)));
        drop(tx);
    }

    /// H1: what waits runs off the thread that waits — here, the thread of
    /// the caller, which is the one `main`-like work must stay free on.
    #[test]
    fn a_wait_runs_off_the_thread_that_waits() {
        use futures_util::Future;
        use std::sync::atomic::{AtomicBool, Ordering};
        let seen = Arc::new(AtomicBool::new(false));
        let probe = seen.clone();
        let mut future = Box::pin(run_off_main(move || {
            std::thread::sleep(Duration::from_millis(80));
            probe.load(Ordering::Relaxed)
        }));
        let waker = futures_util::task::noop_waker();
        let mut cx = std::task::Context::from_waker(&waker);
        let started = Instant::now();
        assert!(
            future.as_mut().poll(&mut cx).is_pending(),
            "the wait ran on the waiting thread"
        );
        assert!(
            started.elapsed() < Duration::from_millis(40),
            "the poll itself waited: {:?}",
            started.elapsed()
        );
        // The caller is free while the wait runs: it can still act for it.
        seen.store(true, Ordering::Relaxed);
        assert!(
            tauri::async_runtime::block_on(future).unwrap(),
            "the wait never saw what the free thread did"
        );
    }

    /// The state of a replaced prepare: the generation guard is what keeps
    /// the new one's word, phase and window alone (H3).
    #[test]
    fn a_replaced_prepare_leaves_the_new_one_alone() {
        let state = PrintPageState::new();
        let my_gen = {
            let mut inner = state.inner.lock().unwrap();
            inner.seq += 1;
            inner.gen += 1;
            inner.live = Some(format!("{PAPER_PREFIX}{}", inner.seq));
            inner.gen
        };
        // A newer prepare took the state over, with a label of its own (H3:
        // the sequence moves, so the two windows never share one).
        let newer = {
            let mut inner = state.inner.lock().unwrap();
            inner.seq += 1;
            let newer = format!("{PAPER_PREFIX}{}", inner.seq);
            inner.live = Some(newer.clone());
            inner.gen += 1;
            newer
        };
        assert!(!mine(&state.inner.lock().unwrap(), my_gen));
        assert_ne!(my_gen.to_string(), newer, "labels and generations moved");
        // The old prepare's exit: the guard refuses every touch of the state.
        let seen = {
            let inner = state.inner.lock().unwrap();
            if mine(&inner, my_gen) {
                panic!("the guard let a replaced prepare act");
            }
            (inner.phase, inner.live.clone())
        };
        let after = {
            let inner = state.inner.lock().unwrap();
            (inner.phase, inner.live.clone())
        };
        assert_eq!(seen, after);
    }
}
