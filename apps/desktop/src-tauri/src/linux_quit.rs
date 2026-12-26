//! SIGTERM, SIGINT and SIGHUP end the app after the page wrote what is safe
//! (`system_quit.rs`). That is how the end of the session, `systemctl`, Ctrl+C and
//! a terminal that closes tell it. Nothing can be cancelled here, so nothing is
//! asked: drafts live only in memory, and end with the app.
//!
//! A second SIGTERM or SIGINT ends the app at once. SIGHUP is never the second
//! one: systemd sends it right after SIGTERM to all of a session (`SendSIGHUP=`,
//! which logind turns on).
//!
//! Ctrl+C, a terminal that closes and systemd send the signal to all the programs of
//! the app, and the page process, which has the text, would end by it before anything
//! is written. So the signals are blocked in the thread that starts the processes of
//! WebKit, the main one: GLib gives the mask of that thread to what it starts. They
//! end with the app, when its connection to them closes, also after a crash. The price:
//! a page that hangs ends by SIGKILL only, not by a usual `kill` of its process.
//!
//! `Command` gives the mask of its thread too, and a program that the person opened
//! from the app must end as usual. So every thread of the async runtime has the signals
//! unblocked, whichever thread made it (`prepare`), and programs are started there:
//! the commands that do it are `async`. Never start one from the main thread.
use crate::system_quit::SystemQuit;
use libc::c_int;
use std::{
    io::{self, Read},
    os::fd::IntoRawFd,
    sync::atomic::{AtomicBool, AtomicI32, Ordering::SeqCst},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use webkit2gtk::WebViewExt;

/// The normal exit takes a few milliseconds. Longer than this, it hangs.
const EXIT_LIMIT: Duration = Duration::from_secs(1);

const SIGNALS: [c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

/// Where the handler writes the first signal.
static PIPE: AtomicI32 = AtomicI32::new(-1);
static HEARD: AtomicBool = AtomicBool::new(false);
/// A SIGTERM or a SIGINT came.
static ASKED: AtomicBool = AtomicBool::new(false);

/// Makes the async runtime of Tauri: call it before anything uses that.
pub fn prepare() {
    // As the one that Tauri makes, but for the signals.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .on_thread_start(|| {
            let _ = mask(libc::SIG_UNBLOCK);
        })
        .build();
    match runtime {
        Ok(runtime) => {
            tauri::async_runtime::set(runtime.handle().clone());
            // It lives as long as the program.
            std::mem::forget(runtime);
        }
        Err(error) => eprintln!("The programs of the app may ignore its signals: {error}"),
    }
}

/// For the whole life of the app. Call it on the main thread, before any page.
pub fn watch(app: &AppHandle) {
    let app = app.clone();
    let watched = on_first_signal(move |signal| {
        let requests = app.state::<SystemQuit>();
        let request = requests.begin_last();
        // No page hears it while none is loaded: the limit then ends the app.
        let _ = app.emit("system-end", request);
        requests.wait(request);
        end_the_page(&app);
        // The same way out as "Quit", for the MCP servers and the endpoint. Its code
        // 0 is a clean end for systemd, as a death by one of these signals is.
        app.exit(0);
        std::thread::sleep(EXIT_LIMIT);
        end_now(signal);
    });
    if let Err(error) = watched {
        eprintln!("A signal ends the app without saving the last text: {error}");
    }
}

/// A page that hangs sees only after ten seconds that the app is gone, and the signals
/// do not end it: the session would wait for it.
fn end_the_page(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // It runs before the exit, which the same thread hears about later.
        let _ = window.with_webview(|platform| platform.inner().terminate_web_process());
    }
}

/// Runs `then` once, on a thread of its own, the one that hears the signals: they stay
/// blocked in the thread that calls this, and in what it starts.
fn on_first_signal(then: impl FnOnce(c_int) + Send + 'static) -> io::Result<()> {
    let (mut heard, tell) = io::pipe()?;
    std::thread::Builder::new()
        .name("signals".into())
        .spawn(move || {
            // Who started the app can have them blocked: an update does it from the
            // main thread of the app before.
            if let Err(error) = mask(libc::SIG_UNBLOCK) {
                eprintln!("The signals may not end the app: {error}");
            }
            let mut signal = [0];
            if heard.read_exact(&mut signal).is_ok() {
                then(signal[0].into());
            }
        })?;
    // Never closed: the handler can run until the process ends.
    PIPE.store(tell.into_raw_fd(), SeqCst);
    for signal in SIGNALS {
        listen(signal)?;
    }
    mask(libc::SIG_BLOCK)
}

/// Blocks or unblocks the signals in this thread.
fn mask(how: c_int) -> io::Result<()> {
    // SAFETY: the set is plain data, for which zero is a value, made here and alive
    // through the calls.
    let error = unsafe {
        let mut signals: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut signals);
        for signal in SIGNALS {
            libc::sigaddset(&mut signals, signal);
        }
        libc::pthread_sigmask(how, &signals, std::ptr::null_mut())
    };
    if error == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(error))
    }
}

fn listen(signal: c_int) -> io::Result<()> {
    // SAFETY: both structures are plain data, for which zero is a value, and live
    // through the calls. The handler has the signature that these flags ask for.
    let done = unsafe {
        let mut before: libc::sigaction = std::mem::zeroed();
        if libc::sigaction(signal, std::ptr::null(), &mut before) == 0
            && before.sa_sigaction == libc::SIG_IGN
        {
            // Who started the app wants it to go on: `nohup`, or a job of a script.
            return Ok(());
        }
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_signal as extern "C" fn(c_int) as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        // One at a time.
        libc::sigfillset(&mut action.sa_mask);
        libc::sigaction(signal, &action, std::ptr::null_mut())
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// It can run in the middle of anything: only atomics, and functions of the list
/// in signal-safety(7).
extern "C" fn on_signal(signal: c_int) {
    if signal != libc::SIGHUP && ASKED.swap(true, SeqCst) {
        end_now(signal);
        return;
    }
    if HEARD.swap(true, SeqCst) {
        return;
    }
    let byte = signal as u8;
    // SAFETY: the pipe is never closed and the byte lives through the call. The
    // code that was interrupted gets its `errno` back.
    unsafe {
        let errno = libc::__errno_location();
        let before = *errno;
        libc::write(PIPE.load(SeqCst), (&raw const byte).cast(), 1);
        *errno = before;
    }
}

/// Ends the process by the signal itself. In its handler, once that returns.
fn end_now(signal: c_int) {
    // SAFETY: two calls with no memory of ours, both allowed in a handler.
    unsafe {
        libc::signal(signal, libc::SIG_DFL);
        libc::raise(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk::gio;
    use std::{
        io::{BufRead, BufReader, Lines},
        os::unix::process::{CommandExt, ExitStatusExt},
        process::{Child, ChildStdout, Command, ExitStatus, Stdio},
    };

    const CHILD: &str = "MARKDRAW_TEST_SIGNALS";

    /// The program that the tests below send signals to: it says each thing that
    /// happens, and ends with 7 half a second after the first signal.
    #[test]
    #[ignore = "started by the other tests"]
    fn a_program_that_listens() {
        if std::env::var_os(CHILD).is_none() {
            return;
        }
        let shows_children = std::env::var_os(CHILD).is_some_and(|value| value == "children");
        if shows_children {
            prepare();
        }
        on_first_signal(|signal| {
            println!("\nheard {signal}");
            std::thread::sleep(Duration::from_millis(500));
            std::process::exit(7);
        })
        .unwrap();
        println!("\nlistening");
        if shows_children {
            let show = ["grep", "SigBlk", "/proc/self/status"];
            // As WebKit starts its processes.
            let argv = show.map(std::ffi::OsStr::new);
            gio::Subprocess::newv(&argv, gio::SubprocessFlags::NONE)
                .and_then(|child| child.wait(gio::Cancellable::NONE))
                .unwrap();
            // As the app starts all others.
            let start = move || Command::new(show[0]).args(&show[1..]).status().unwrap();
            let task = tauri::async_runtime::spawn(async move { start() });
            tauri::async_runtime::block_on(task).unwrap();
            let task = tauri::async_runtime::spawn_blocking(start);
            tauri::async_runtime::block_on(task).unwrap();
            println!("\nshown");
        }
        std::thread::sleep(Duration::from_secs(20));
    }

    struct Program(Child, Lines<BufReader<ChildStdout>>);

    impl Program {
        fn start(ignored: Option<c_int>) -> Self {
            Self::start_with("1", ignored, false)
        }

        fn start_with(mode: &str, ignored: Option<c_int>, blocked: bool) -> Self {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args(["linux_quit::tests::a_program_that_listens", "--exact"])
                .args(["--ignored", "--nocapture"])
                .env(CHILD, mode)
                .stdout(Stdio::piped());
            // SAFETY: calls that are allowed between fork and exec.
            unsafe {
                command.pre_exec(move || {
                    // A shell ignores SIGINT for what it runs in the background.
                    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                        libc::signal(signal, libc::SIG_DFL);
                    }
                    if let Some(signal) = ignored {
                        libc::signal(signal, libc::SIG_IGN);
                    }
                    if blocked {
                        let mut all: libc::sigset_t = std::mem::zeroed();
                        libc::sigfillset(&mut all);
                        libc::sigprocmask(libc::SIG_SETMASK, &all, std::ptr::null_mut());
                    }
                    Ok(())
                });
            }
            let mut child = command.spawn().unwrap();
            let lines = BufReader::new(child.stdout.take().unwrap()).lines();
            let mut program = Self(child, lines);
            program.says("listening");
            program
        }

        fn says(&mut self, what: &str) {
            assert!(self.1.any(|line| line.unwrap() == what), "never: {what}");
        }

        fn send(&self, signal: c_int) {
            // SAFETY: a child of this test, which was not waited for yet.
            assert_eq!(unsafe { libc::kill(self.0.id() as i32, signal) }, 0);
        }

        fn end(mut self) -> ExitStatus {
            self.0.wait().unwrap()
        }
    }

    #[test]
    fn each_signal_is_heard_and_the_program_ends_by_itself() {
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            let mut program = Program::start(None);
            program.send(signal);
            program.says(&format!("heard {signal}"));
            assert_eq!(program.end().code(), Some(7), "signal {signal}");
        }
    }

    #[test]
    fn a_second_signal_ends_the_program_at_once() {
        for (first, second) in [
            (libc::SIGTERM, libc::SIGTERM),
            (libc::SIGINT, libc::SIGTERM),
            (libc::SIGTERM, libc::SIGINT),
        ] {
            let mut program = Program::start(None);
            program.send(first);
            program.says(&format!("heard {first}"));
            program.send(second);
            assert_eq!(program.end().signal(), Some(second));
        }
    }

    /// The end of a session, and a terminal that closes during it.
    #[test]
    fn a_hangup_beside_another_signal_is_no_second_one() {
        for (first, second) in [
            (libc::SIGTERM, libc::SIGHUP),
            (libc::SIGHUP, libc::SIGTERM),
            (libc::SIGHUP, libc::SIGHUP),
        ] {
            let mut program = Program::start(None);
            program.send(first);
            program.says(&format!("heard {first}"));
            program.send(second);
            assert_eq!(program.end().code(), Some(7), "{first}, then {second}");
        }
    }

    /// The page process has the text: a signal to all the programs of the app must
    /// leave it there. Any other program ends by it as always.
    #[test]
    fn only_the_page_has_the_signals_blocked() {
        // Blocked: as after an update, by the app before it.
        for blocked in [false, true] {
            let mut program = Program::start_with("children", None, blocked);
            let masks: Vec<u64> = program
                .1
                .by_ref()
                .map(Result::unwrap)
                .take_while(|line| line != "shown")
                .filter_map(|line| Some(line.strip_prefix("SigBlk:")?.trim().to_owned()))
                .map(|mask| u64::from_str_radix(&mask, 16).unwrap())
                .collect();
            let [page, others @ ..] = &masks[..] else {
                panic!("masks: {masks:x?}")
            };
            // Bit 0 is signal 1: SIGHUP 1, SIGINT 2, SIGTERM 15.
            assert_eq!(page & 0x4003, 0x4003, "{page:x}");
            let ends_as_usual = |mask: &u64| mask & 0x4003 == 0;
            assert!(
                others.len() == 2 && others.iter().all(ends_as_usual),
                "{others:x?}"
            );
            program.send(libc::SIGTERM);
            assert_eq!(program.end().code(), Some(7));
        }
    }

    #[test]
    fn a_program_started_with_the_signals_blocked_hears_them() {
        let mut program = Program::start_with("1", None, true);
        program.send(libc::SIGTERM);
        program.says(&format!("heard {}", libc::SIGTERM));
        assert_eq!(program.end().code(), Some(7));
    }

    #[test]
    fn a_signal_that_was_ignored_stays_ignored() {
        let mut program = Program::start(Some(libc::SIGHUP));
        program.send(libc::SIGHUP);
        std::thread::sleep(Duration::from_millis(200));
        program.send(libc::SIGTERM);
        // The first one it hears is the other.
        let heard = program
            .1
            .find(|line| line.as_ref().unwrap().starts_with("heard"));
        assert_eq!(heard.unwrap().unwrap(), format!("heard {}", libc::SIGTERM));
        assert_eq!(program.end().code(), Some(7));
    }
}
