//! The end of the session on Windows: log out, restart, shut down
//! (`system_quit.rs` has the rules).
//!
//! Windows sends each message to every top-level window, in an order of its own. tao
//! does not handle `WM_QUERYENDSESSION`, which Windows takes as a yes, and it ends
//! the process at `WM_ENDSESSION`, but only in the window with which it talks to its
//! own loop. So this file sees the first message in the main window, and the second
//! one in both windows, before tao. The answer to the first one is immediate, so it
//! comes from what the page told beforehand (`session_unsaved`).
//!
//! Windows ends the processes by level, the highest one first. A no holds only the
//! levels below: in a real shut down, half of the processes of WebView2, which have the
//! usual level or less, ended right after the app of the same level said no, and the
//! page never answered. So the app takes a higher one (`be_asked_first`): the page that
//! must answer is then still there.
//!
//! No call to the page is made inside a message: the system sent it, and some calls
//! of COM are refused there. A thread makes them, through the event loop.
use crate::{
    ai_mcp::McpManager,
    cli_agent::CliStreamManager,
    system_quit::{Answer, SystemQuit, TAO_WINDOW},
    warning::warn,
};
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use windows_sys::core::BOOL;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::{
        Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy},
        Threading::{GetCurrentThreadId, SetProcessShutdownParameters},
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            DispatchMessageW, EnumThreadWindows, GetClassNameW, IsWindowVisible,
            MsgWaitForMultipleObjectsEx, PeekMessageW, PostQuitMessage, ShowWindow,
            TranslateMessage, ENDSESSION_CLOSEAPP, ENDSESSION_CRITICAL, MSG, MWMO_INPUTAVAILABLE,
            PM_REMOVE, QS_ALLINPUT, SW_SHOWNOACTIVATE, WM_ENDSESSION, WM_NCDESTROY,
            WM_QUERYENDSESSION, WM_QUIT,
        },
    },
};

/// Any number that no other subclass with this procedure has.
const SUBCLASS: usize = 335;
/// How often the wait looks at the answer when no message comes.
const TURN: Duration = Duration::from_millis(20);

/// The lowest level of the range that Windows gives to the applications that end
/// first (0x300 to 0x3FF). A process starts at 0x280, whoever started it.
const LEVEL: u32 = 0x300;

static APP: OnceLock<AppHandle> = OnceLock::new();

/// What a watched window is, told to the procedure.
const MAIN: usize = 0;
const TAO: usize = 1;

/// `watch` asks for it, so an app that does not call `be_asked_first` does not compile.
/// No test can see that call missing: only a real shut down ends the page.
pub struct AskedFirst(());

/// Windows asks this process about the end of the session before the ones of the page,
/// and before the programs that the app starts. Call it before there is a window.
pub fn be_asked_first() -> AskedFirst {
    // SAFETY: two numbers, for this process only.
    if unsafe { SetProcessShutdownParameters(LEVEL, 0) } == 0 {
        warn(format!(
            "The page can end before it is asked about the end of the session: {}",
            std::io::Error::last_os_error()
        ));
    }
    AskedFirst(())
}

/// For the whole life of both windows. Call it on the main thread, which has them.
pub fn watch(app: &AppHandle, _: AskedFirst) {
    let _ = APP.set(app.clone());
    let is_watched = |window: Option<HWND>, which: usize| {
        window.is_some_and(|window| {
            // SAFETY: the window is alive and of this thread, and the procedure lives
            // as long as the program.
            unsafe { SetWindowSubclass(window, Some(on_message), SUBCLASS, which) != 0 }
        })
    };
    if !is_watched(main_window(app), MAIN) {
        warn("The end of the session does not ask about unsaved text");
    }
    if !is_watched(window_of_this_thread(TAO_WINDOW), TAO) {
        warn(format!(
            "The end of the session can lose the last text: tao has no window \"{TAO_WINDOW}\""
        ));
    }
}

/// The first top-level window of this thread with this class.
fn window_of_this_thread(class: &str) -> Option<HWND> {
    struct Search<'a> {
        class: &'a str,
        found: Option<HWND>,
    }
    /// SAFETY: only for the call below, with the address of its `Search`.
    unsafe extern "system" fn look(window: HWND, search: LPARAM) -> BOOL {
        // SAFETY: the `Search` below lives through the call, and nobody else uses it
        // meanwhile. The size is the one of the buffer.
        let (search, name) = unsafe {
            let mut name = [0u16; 256];
            let length = GetClassNameW(window, name.as_mut_ptr(), name.len() as i32);
            let name = String::from_utf16_lossy(&name[..length.max(0) as usize]);
            (&mut *(search as *mut Search), name)
        };
        if name == search.class {
            search.found = Some(window);
        }
        search.found.is_none().into()
    }
    let mut search = Search { class, found: None };
    // SAFETY: `look` has the signature that is asked for, and gets what it expects.
    unsafe { EnumThreadWindows(GetCurrentThreadId(), Some(look), &raw mut search as LPARAM) };
    search.found
}

fn main_window(app: &AppHandle) -> Option<HWND> {
    let window = app.get_webview_window("main")?;
    window.hwnd().ok().map(|handle| handle.0)
}

/// Windows ends the app whatever it answers: in a critical shut down, and when an
/// installer must replace its files (the Restart Manager).
fn is_forced(lparam: LPARAM) -> bool {
    lparam as u32 & (ENDSESSION_CRITICAL | ENDSESSION_CLOSEAPP) != 0
}

/// SAFETY: only Windows calls it, for a window of the main thread that is alive.
unsafe extern "system" fn on_message(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _subclass: usize,
    which: usize,
) -> LRESULT {
    match (message, APP.get()) {
        (WM_QUERYENDSESSION, Some(app)) if which == MAIN => {
            let requests = app.state::<SystemQuit>();
            requests.session_asks();
            let reason = requests.reason_to_wait(is_forced(lparam));
            if let Some(reason) = reason {
                hold_session(app, window, &reason);
                return 0;
            }
        }
        (WM_ENDSESSION, Some(app)) if wparam == 0 => {
            // The person canceled the shut down. The request of it is kept:
            // an answer to it that asked nothing leaves the app open.
            app.state::<SystemQuit>().session_canceled();
            crate::win_page::session_canceled(app);
        }
        (WM_ENDSESSION, Some(app)) if wparam != 0 => {
            // In its own window, tao ends the process right after this. The page is
            // asked whatever it told: a stroke of just now is told a moment later.
            write_the_last_text(app);
            // The process ends here, before the exit that hides it in the other ways.
            crate::hide_for_the_end(app);
            // Windows gives five seconds, of which the text took two at most. The job
            // of each server ends it anyway when the process ends (`process_tree.rs`).
            // The two endings run at the same time.
            let handle = app.clone();
            let cli = std::thread::spawn(move || handle.state::<CliStreamManager>().session_ends());
            app.state::<McpManager>().session_ends();
            let _ = cli.join();
        }
        // A close of the window is `page_rule::on_window_event`, one for the
        // three systems: `WM_CLOSE` here would run before it and against it.
        (WM_NCDESTROY, _) => {
            // SAFETY: the same window and procedure as in `watch`.
            unsafe { RemoveWindowSubclass(window, Some(on_message), SUBCLASS) };
        }
        _ => {}
    }
    // SAFETY: the message as it came, to who had it before.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

/// The session waits, with the reason on the screen of Windows, and the page
/// writes and asks as for "Quit".
fn hold_session(app: &AppHandle, window: HWND, reason: &str) {
    let words: Vec<u16> = reason.encode_utf16().chain([0]).collect();
    // SAFETY: the window is alive and of this thread; the words end with a zero and
    // live through the call.
    unsafe {
        // Windows does not wait for an app with no window on the screen (the tray).
        if IsWindowVisible(window) == 0 {
            ShowWindow(window, SW_SHOWNOACTIVATE);
        }
        ShutdownBlockReasonCreate(window, words.as_ptr());
    }
    // The one before it gets the answer.
    let Some(request) = app.state::<SystemQuit>().begin() else {
        return;
    };
    let app = app.clone();
    in_background(move || {
        let _ = app.emit("system-quit", request);
        // The shut down goes on once the app that held it is gone. If not, the reason
        // stays until the page says that the person answered: a page that is gone
        // never does, and only the person can then end the app.
        if app.state::<SystemQuit>().wait(request) == Some(Answer::End) {
            app.exit(0);
        }
    });
}

/// Returns when the page wrote what it can, or after two seconds. Each window gets
/// here, and the page is asked once, with one limit for all. A window that hears the
/// message while another one waits waits too, for the process ends after it. The
/// commands of the page come through the messages of this thread, so they go on
/// meanwhile.
fn write_the_last_text(app: &AppHandle) {
    let requests = app.state::<SystemQuit>();
    let (request, end, is_new) = requests.session_ends();
    if is_new {
        let sender = app.clone();
        in_background(move || {
            let _ = sender.emit("system-end", request);
        });
    }
    while requests.is_open(request) && Instant::now() < end {
        // SAFETY: a usual message loop of this thread. The structure is plain data,
        // for which zero is a value; no handle is given to the wait.
        unsafe {
            MsgWaitForMultipleObjectsEx(
                0,
                std::ptr::null(),
                TURN.as_millis() as u32,
                QS_ALLINPUT,
                MWMO_INPUTAVAILABLE,
            );
            let mut message: MSG = std::mem::zeroed();
            // One at a time: a flood of them must not hide the end of the wait.
            if PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                if message.message == WM_QUIT {
                    // It is for the loop outside.
                    PostQuitMessage(message.wParam as i32);
                    return;
                }
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
}

fn in_background(work: impl FnOnce() + Send + 'static) {
    let thread = std::thread::Builder::new().name("end-of-session".into());
    if let Err(error) = thread.spawn(work) {
        warn(format!(
            "The page does not hear about the end of the session: {error}"
        ));
    }
}

/// Takes the reason off the screen of Windows, unless it still holds.
pub fn reason_may_go(app: &AppHandle) {
    let here = app.clone();
    let _ = app.run_on_main_thread(move || {
        // Here, and not before: the session can ask again in between.
        if here.state::<SystemQuit>().keeps_reason() {
            return;
        }
        if let Some(window) = main_window(&here) {
            // SAFETY: a call of the thread of the window, as it must be. With no
            // reason there, it does nothing.
            unsafe { ShutdownBlockReasonDestroy(window) };
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::ENDSESSION_LOGOFF;

    /// The level and the flags of this process.
    fn level() -> (u32, u32) {
        let (mut level, mut flags) = (0, 0);
        // SAFETY: two places to write to, alive through the call.
        let is_read = unsafe {
            windows_sys::Win32::System::Threading::GetProcessShutdownParameters(
                &mut level, &mut flags,
            )
        };
        assert_ne!(is_read, 0, "{}", std::io::Error::last_os_error());
        (level, flags)
    }

    /// The processes of the page must not get the level of the app: the test starts
    /// itself again, as the app starts them, and that one reads its own.
    #[test]
    fn the_app_is_asked_before_the_programs_that_it_starts() {
        const CHILD: &str = "MARKDRAW_TEST_SHUTDOWN_LEVEL";
        if std::env::var_os(CHILD).is_some() {
            assert_eq!(level(), (0x280, 0));
            return;
        }
        be_asked_first();
        assert_eq!(level(), (0x300, 0));
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([std::thread::current().name().unwrap(), "--exact"])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&child.stdout);
        assert!(child.status.success(), "{said}");
        assert!(said.contains("1 passed"), "{said}");
    }

    #[test]
    fn a_window_is_found_by_its_class_on_this_thread_only() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow};
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        assert_eq!(window_of_this_thread("Static"), None);
        // SAFETY: a class that Windows has, words that end with a zero, no parent.
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!window.is_null());
        assert_eq!(window_of_this_thread("Static"), Some(window));
        assert_eq!(window_of_this_thread("Stati"), None);
        let elsewhere = std::thread::spawn(|| window_of_this_thread("Static").is_none());
        assert!(elsewhere.join().unwrap());
        // SAFETY: the window made above, on its thread.
        unsafe { DestroyWindow(window) };
    }

    #[test]
    fn only_a_critical_end_and_an_installer_are_forced() {
        let forced = |flags: u32| is_forced(flags as LPARAM);
        assert!(!forced(0));
        assert!(!forced(ENDSESSION_LOGOFF));
        assert!(forced(ENDSESSION_CLOSEAPP));
        assert!(forced(ENDSESSION_CRITICAL));
        assert!(forced(ENDSESSION_LOGOFF | ENDSESSION_CRITICAL));
    }
}
