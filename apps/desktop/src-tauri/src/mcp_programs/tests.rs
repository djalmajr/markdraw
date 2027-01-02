//! Real programs, through the commands of the page and the events of the app. The
//! server is this test program again; it writes to a file while it lives, and ends by
//! itself when its folder is gone or after a minute.
#[cfg(unix)]
use super::{Time, SESSION_END, USUAL};
use crate::ai_mcp::{
    ai_mcp_call_tool, ai_mcp_connect, ai_mcp_disconnect, ai_mcp_list_servers, McpManager,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tauri::{async_runtime::block_on, test::MockRuntime, Manager, RunEvent};

const KIND: &str = "MARKDRAW_TEST_SERVER";
const PLACE: &str = "MARKDRAW_TEST_SERVER_PLACE";
const BEAT: Duration = Duration::from_millis(20);

fn this_program(kind: &str, place: &Path) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["mcp_programs::tests::a_server", "--exact"])
        .args(["--ignored", "--nocapture"])
        .env(KIND, kind)
        .env(PLACE, place);
    command
}

fn config_at(id: &str, kind: &str, place: &Path) -> Value {
    let command = this_program(kind, place);
    let args: Vec<_> = command
        .get_args()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    json!({
        "id": id,
        "transport": "stdio",
        "command": command.get_program().to_str().unwrap(),
        "args": args,
        "env": { KIND: kind, PLACE: place },
    })
}

/// The kinds:
/// - `good` ends with its input, and `slow` one second after it.
/// - `asked` ends by SIGTERM only, `tidy` a moment after it, and `stubborn` by nothing.
/// - `silent` is stubborn, and never answers. `refusing` is too, and only answers errors.
/// - `mute` is stubborn, and closes its output once it told its tools.
/// - `deaf` is stubborn, and reads nothing more once it told its tools.
/// - `late` is good, and takes a second to tell its tools, in more than a pipe takes.
/// - `busy` is good, and takes half a second for a call. Then it writes its state.
/// - `script` starts a stubborn one, which does all the work, and waits for it.
/// - `closer` closes its output at the end of its input, and only then writes its state.
/// - `away` is stubborn, and leaves the group that the app signals: it cannot be ended.
/// - `helper` is good, and leaves a stubborn program behind.
#[test]
#[ignore = "started by the other tests"]
fn a_server() {
    let Ok(kind) = std::env::var(KIND) else {
        return;
    };
    let place = PathBuf::from(std::env::var_os(PLACE).unwrap());
    if kind == "script" {
        let child = this_program("stubborn", &place.join("child")).status();
        child.unwrap();
        std::process::exit(0);
    }
    std::fs::create_dir_all(&place).unwrap();
    std::fs::write(place.join("started"), "").unwrap();
    // Nobody waits for it: the server ends first, and that is what is tested.
    #[allow(clippy::zombie_processes)]
    if kind == "helper" {
        this_program("stubborn", &place.join("child"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
    }
    #[cfg(unix)]
    if !["good", "slow", "late", "busy", "helper", "asked", "tidy"].contains(&&*kind) {
        // SAFETY: no handler of ours.
        unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
    }
    #[cfg(unix)]
    if kind == "asked" || kind == "tidy" {
        extern "C" fn on_term(_: libc::c_int) {
            TERM.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        // SAFETY: the handler only stores to an atomic.
        unsafe {
            libc::signal(
                libc::SIGTERM,
                on_term as extern "C" fn(libc::c_int) as libc::sighandler_t,
            )
        };
    }
    #[cfg(unix)]
    if kind == "away" {
        // SAFETY: plain syscalls; the group of the app is in the same session.
        assert_eq!(
            unsafe { libc::setpgid(0, libc::getpgid(libc::getppid())) },
            0
        );
    }
    let beating = place.clone();
    std::thread::spawn(move || beat(&beating));

    let mut output = std::io::stdout();
    // The test program already began a line.
    output.write_all(b"\n").unwrap();
    for line in std::io::stdin().lines() {
        let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if kind == "silent" || request["id"].is_null() {
            continue;
        }
        let method = request["method"].as_str().unwrap();
        if kind == "late" && method == "tools/list" {
            std::fs::write(place.join("asked-for-tools"), "").unwrap();
            std::thread::sleep(Duration::from_secs(1));
        }
        if kind == "busy" && method == "tools/call" {
            std::fs::write(place.join("called"), "").unwrap();
            std::thread::sleep(Duration::from_millis(500));
        }
        let mut result = answer(method, &request["params"]);
        if kind == "late" && method == "tools/list" {
            result["tools"][0]["description"] = "x".repeat(1 << 20).into();
        }
        let mut answer = json!({ "jsonrpc": "2.0", "id": request["id"], "result": result });
        if kind == "refusing" {
            answer.as_object_mut().unwrap().remove("result");
            answer["error"] = json!({ "code": -32000, "message": "no" });
        }
        writeln!(output, "{answer}").unwrap();
        if kind == "busy" && method == "tools/call" {
            std::fs::write(place.join("saved"), "").unwrap();
        }
        #[cfg(unix)]
        if kind == "mute" && method == "tools/list" {
            // SAFETY: nothing of this program writes there after this.
            unsafe { libc::close(1) };
        }
        if kind == "deaf" && method == "tools/list" {
            loop {
                std::thread::sleep(BEAT);
            }
        }
    }
    // The test can be over, with its folder.
    let _ = std::fs::write(place.join("input-closed"), "");
    #[cfg(unix)]
    if kind == "closer" {
        // SAFETY: nothing of this program writes there after this.
        unsafe { libc::close(1) };
        std::thread::sleep(Duration::from_millis(400));
        std::fs::write(place.join("saved"), "").unwrap();
        std::process::exit(0);
    }
    match &*kind {
        "good" | "late" | "busy" | "helper" => std::process::exit(0),
        "slow" => {
            std::thread::sleep(Duration::from_secs(1));
            std::fs::write(place.join("ended"), "").unwrap();
            std::process::exit(0);
        }
        _ => {}
    }
    loop {
        if TERM.load(std::sync::atomic::Ordering::SeqCst) {
            if kind == "tidy" {
                std::thread::sleep(Duration::from_millis(200));
            }
            std::fs::write(place.join("ended"), "").unwrap();
            std::process::exit(0);
        }
        std::thread::sleep(BEAT);
    }
}

static TERM: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn beat(place: &Path) {
    let _ = std::fs::create_dir_all(place);
    let stop = place.parent().unwrap().join("stop");
    let far_stop = place.ancestors().nth(2).unwrap().join("stop");
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(60) && !stop.exists() && !far_stop.exists() {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(place.join("beat"));
        if file.and_then(|mut file| file.write_all(b"x")).is_err() {
            break;
        }
        std::thread::sleep(BEAT);
    }
    std::process::exit(9);
}

fn answer(method: &str, params: &Value) -> Value {
    match method {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"],
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "fake", "version": "1" },
        }),
        "tools/list" => json!({
            "tools": [{ "name": "one", "inputSchema": { "type": "object" } }],
        }),
        "tools/call" => json!({ "content": [{ "type": "text", "text": "done" }] }),
        _ => json!({}),
    }
}

/// An app with servers. Whatever happens, its servers end with it.
pub(crate) struct App {
    pub app: Option<tauri::App<MockRuntime>>,
    pub handle: tauri::AppHandle<MockRuntime>,
    folder: tempfile::TempDir,
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = std::fs::write(self.folder.path().join("stop"), "");
    }
}

impl App {
    pub fn new() -> Self {
        let app = tauri::test::mock_app();
        app.manage(McpManager::default());
        app.manage(crate::system_quit::SystemQuit::default());
        Self {
            handle: app.handle().clone(),
            app: Some(app),
            folder: tempfile::tempdir().unwrap(),
        }
    }

    pub fn place(&self, id: &str) -> PathBuf {
        self.folder.path().join(id)
    }

    fn connect_to(&self, config: Value) -> Result<(), String> {
        let config = serde_json::from_value(config).unwrap();
        block_on(ai_mcp_connect(self.handle.state(), config)).map(|status| {
            assert!(status.connected && status.tool_count == 1);
        })
    }

    pub fn config(&self, id: &str, kind: &str) -> Value {
        config_at(id, kind, &self.place(id))
    }

    fn try_connect(&self, id: &str, kind: &str) -> Result<(), String> {
        self.connect_to(self.config(id, kind))
    }

    /// Connects to a new server of this kind, which has the name of its kind.
    pub fn connect(&self, kind: &str) {
        self.try_connect(kind, kind).unwrap();
        self.until_it_lives(kind);
    }

    /// Starts to connect, on a thread of its own, and returns once the program runs.
    fn begin_to_connect(
        &self,
        id: &str,
        kind: &str,
    ) -> std::thread::JoinHandle<Result<(), String>> {
        let config = self.config(id, kind);
        let handle = self.handle.clone();
        let connecting = std::thread::spawn(move || {
            let config = serde_json::from_value(config).unwrap();
            block_on(ai_mcp_connect(handle.state(), config)).map(|_| ())
        });
        self.until_it_lives(id);
        connecting
    }

    fn until_it_lives(&self, id: &str) {
        until(&format!("{id} never ran"), || beats(&self.place(id)) > 0);
    }

    pub fn is_alive(&self, id: &str) -> bool {
        let place = self.place(id);
        let before = beats(&place);
        assert!(before > 0, "{id} never ran");
        std::thread::sleep(BEAT * 25);
        beats(&place) > before
    }

    pub fn has(&self, id: &str, file: &str) -> bool {
        self.place(id).join(file).exists()
    }

    fn disconnect(&self, id: &str) {
        switch_off(&self.handle, id);
    }

    /// The person quits: the run loop of Tauri ends, with its real events. How long the
    /// app took for its servers.
    fn quit(&mut self) -> Duration {
        let app = self.app.take().unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let took = std::sync::Arc::new(std::sync::Mutex::new(None));
        let told = took.clone();
        app.run_return(move |app, event| {
            if matches!(event, RunEvent::Ready) {
                // The last window closes: that asks for the exit, as `exit` does.
                window.destroy().unwrap();
            }
            let start = Instant::now();
            app.state::<McpManager>().on_run_event(&event);
            if matches!(event, RunEvent::Exit) {
                *told.lock().unwrap() = Some(start.elapsed());
            }
        });
        let took = took.lock().unwrap().take();
        took.expect("the event of the exit")
    }
}

fn switch_off(app: &tauri::AppHandle<MockRuntime>, id: &str) {
    block_on(ai_mcp_disconnect(app.state(), id.into())).unwrap();
}

fn beats(place: &Path) -> u64 {
    std::fs::metadata(place.join("beat")).map_or(0, |file| file.len())
}

fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(BEAT);
    }
}

fn millis(time: Duration) -> u128 {
    time.as_millis()
}

#[test]
fn quit_ends_a_server_that_ignores_its_input_and_leaves_the_good_one_alone() {
    let mut app = App::new();
    app.connect("good");
    app.connect("stubborn");
    let took = millis(app.quit());
    // Two seconds alone, half a second after SIGTERM, and the margin.
    assert!((2_000..3_500).contains(&took), "{took} ms");
    assert!(!app.is_alive("stubborn"));
    assert!(!app.is_alive("good") && app.has("good", "input-closed"));
}

#[test]
fn quit_ends_what_the_script_of_a_server_started() {
    let mut app = App::new();
    let child = Path::new("script").join("child");
    let child = child.to_str().unwrap();
    app.try_connect("script", "script").unwrap();
    app.until_it_lives(child);
    app.quit();
    assert!(!app.is_alive(child));
}

/// The server itself ends at once; what it left has nobody any more.
#[test]
fn quit_ends_what_a_good_server_left_behind() {
    let mut app = App::new();
    let child = Path::new("helper").join("child");
    let child = child.to_str().unwrap();
    app.connect("helper");
    app.until_it_lives(child);
    let took = millis(app.quit());
    assert!(took < 1_500, "{took} ms");
    assert!(!app.is_alive(child));
}

/// A server that a real shell starts and waits for.
#[cfg(unix)]
fn connect_behind_a_shell(app: &App, kind: &str) {
    let place = app.place("shell");
    let command = this_program(kind, &place);
    let mut args = vec!["-c", "\"$@\"; true", "sh"];
    args.push(command.get_program().to_str().unwrap());
    args.extend(command.get_args().map(|arg| arg.to_str().unwrap()));
    app.connect_to(json!({
        "id": "shell",
        "transport": "stdio",
        "command": "/bin/sh",
        "args": args,
        "env": { KIND: kind, PLACE: place },
    }))
    .unwrap();
    app.until_it_lives("shell");
}

#[cfg(unix)]
#[test]
fn a_real_shell_and_the_program_it_waits_for_end_too() {
    let mut app = App::new();
    connect_behind_a_shell(&app, "stubborn");
    let took = millis(app.quit());
    assert!((2_000..3_500).contains(&took), "{took} ms");
    assert!(!app.is_alive("shell"));
}

/// The shell ends at once by the signal; its server has its time all the same.
#[cfg(unix)]
#[test]
fn a_server_behind_a_script_has_its_time_after_the_signal() {
    type End = fn(&mut App) -> Duration;
    let ways: [(&str, Time, End); 3] = [
        ("quit", USUAL, App::quit),
        ("switched off", USUAL, |app| {
            let start = Instant::now();
            app.disconnect("shell");
            start.elapsed()
        }),
        ("end of the session", SESSION_END, |app| {
            let start = Instant::now();
            app.handle.state::<McpManager>().session_ends();
            start.elapsed()
        }),
    ];
    for (way, time, end) in ways {
        let whole = millis(time.alone + time.asked);
        // A busy computer can take all the time from the server. To stop before the time
        // is over, with the server still at work, is never right.
        let late: Vec<_> = (0..4)
            .map_while(|_| {
                let mut app = App::new();
                connect_behind_a_shell(&app, "tidy");
                let took = millis(end(&mut app));
                let has_ended = app.has("shell", "ended");
                assert!(has_ended || took >= whole, "{way}: stopped after {took} ms");
                (!has_ended).then_some(took)
            })
            .collect();
        assert!(late.len() < 4, "{way}: {late:?} ms, and it never ended");
    }
}

/// Two seconds alone and no more: nobody is left to use the half second.
#[cfg(unix)]
#[test]
fn a_server_that_ends_by_the_signal_costs_no_more_wait() {
    // A busy computer can be late, but a wait of the whole time never is under it.
    let took: Vec<_> = (0..4)
        .map(|_| {
            let mut app = App::new();
            app.connect("asked");
            millis(app.quit())
        })
        .take_while(|took| *took >= 2_500)
        .collect();
    assert!(took.len() < 4, "{took:?} ms");
}

#[test]
fn quit_does_not_wait_for_servers_that_end_at_once() {
    let mut none = App::new();
    let took = millis(none.quit());
    assert!(took < 100, "{took} ms with no server");

    let mut app = App::new();
    app.connect("good");
    let took = millis(app.quit());
    assert!(took < 1_500, "{took} ms");
    assert!(!app.is_alive("good"));
}

#[test]
fn a_server_that_ends_in_the_middle_of_the_wait_is_not_interrupted() {
    let mut app = App::new();
    app.connect("slow");
    let took = millis(app.quit());
    assert!((1_000..2_000).contains(&took), "{took} ms");
    assert!(app.has("slow", "ended"));
}

#[cfg(unix)]
#[test]
fn a_server_is_asked_with_a_signal_before_it_is_killed() {
    let mut app = App::new();
    app.connect("asked");
    app.quit();
    assert!(app.has("asked", "ended"));
}

#[test]
fn a_server_that_is_switched_off_or_removed_ends() {
    let app = App::new();
    app.connect("stubborn");
    app.connect("good");
    app.disconnect("stubborn");
    assert!(!app.is_alive("stubborn"));
    // Only that one.
    assert!(app.is_alive("good"));
}

#[test]
fn a_server_that_is_switched_off_during_a_call_answers_and_writes_its_state() {
    let app = App::new();
    app.connect("busy");
    std::thread::scope(|threads| {
        let handle = &app.handle;
        let calling = threads.spawn(|| {
            let (server, tool) = ("busy".into(), "one".into());
            block_on(ai_mcp_call_tool(
                handle.state(),
                server,
                tool,
                json!({}),
                None,
                None,
            ))
        });
        until("the call", || app.has("busy", "called"));
        switch_off(handle, "busy");
        assert_eq!(calling.join().unwrap().unwrap(), "done");
    });
    assert!(app.has("busy", "saved") && app.has("busy", "input-closed"));
}

/// Its answer comes when nobody waits for it any more.
#[test]
fn a_server_that_is_switched_off_while_it_starts_can_still_write() {
    let app = App::new();
    let connecting = app.begin_to_connect("late", "late");
    until("the question", || app.has("late", "asked-for-tools"));
    app.disconnect("late");
    assert!(connecting.join().unwrap().is_err());
    until("the end of its input", || app.has("late", "input-closed"));
}

#[cfg(unix)]
#[test]
fn a_server_that_closes_its_output_first_can_still_write() {
    let app = App::new();
    app.connect("closer");
    app.disconnect("closer");
    assert!(app.has("closer", "saved"));
}

/// The first connection says so, and the next one starts.
#[cfg(unix)]
fn connect_after_one_that_goes_on(app: &App) {
    let new = || app.connect_to(config_at("one", "good", &app.place("new")));
    assert_eq!(new().unwrap_err(), "MCP server did not end: one");
    assert_eq!(beats(&app.place("new")), 0);
    new().unwrap();
    app.until_it_lives("new");
    assert!(app.is_alive("one"));
}

#[cfg(unix)]
#[test]
fn a_server_that_cannot_be_ended_does_not_keep_its_id() {
    let app = App::new();
    app.try_connect("one", "away").unwrap();
    app.until_it_lives("one");
    let start = Instant::now();
    app.disconnect("one");
    let took = millis(start.elapsed());
    assert!((3_000..4_500).contains(&took), "{took} ms");
    connect_after_one_that_goes_on(&app);
}

#[cfg(unix)]
#[test]
fn a_server_that_cannot_be_ended_is_no_error_of_another_one() {
    let app = App::new();
    app.try_connect("one", "away").unwrap();
    app.until_it_lives("one");
    app.disconnect("one");
    app.try_connect("two", "good").unwrap();
    app.until_it_lives("two");
    connect_after_one_that_goes_on(&app);
}

/// The new connection is already waiting when the time is over.
#[cfg(unix)]
#[test]
fn a_connection_that_waits_for_a_server_that_cannot_be_ended_fails() {
    let app = App::new();
    app.try_connect("one", "away").unwrap();
    app.until_it_lives("one");
    std::thread::scope(|threads| {
        threads.spawn(|| switch_off(&app.handle, "one"));
        until("its input", || app.has("one", "input-closed"));
        connect_after_one_that_goes_on(&app);
    });
}

#[cfg(unix)]
#[test]
fn a_server_that_ended_late_is_not_an_error_any_more() {
    let app = App::new();
    let away = Path::new("away").join("one");
    let away = away.to_str().unwrap();
    app.connect_to(config_at("one", "away", &app.place(away)))
        .unwrap();
    app.until_it_lives(away);
    app.disconnect("one");
    std::fs::write(app.place("away").join("stop"), "").unwrap();
    until("it goes on", || !app.is_alive(away));
    app.connect_to(config_at("one", "good", &app.place("new")))
        .unwrap();
}

#[cfg(unix)]
#[test]
fn quit_does_not_wait_more_for_a_server_that_cannot_be_ended() {
    let mut app = App::new();
    app.connect("away");
    let took = millis(app.quit());
    assert!((2_500..3_500).contains(&took), "{took} ms");
}

/// Whatever holds it.
#[tokio::test]
async fn the_wait_for_a_place_has_a_limit() {
    let programs = super::Programs::default();
    let held = programs.place("one").await.unwrap();
    let start = Instant::now();
    let waiting = tokio::time::timeout(Duration::from_secs(10), programs.place("one"));
    let error = waiting.await.expect("a limit").err().unwrap();
    assert_eq!(error.to_string(), "MCP server did not end: one");
    // Never before the program that ends has all its time.
    assert!(start.elapsed() >= Duration::from_secs(3));
    drop(held);
    assert!(programs.place("one").await.is_ok());
}

/// The settings go on while a server takes its time to end.
#[test]
fn the_other_servers_answer_while_one_ends() {
    let app = App::new();
    app.connect("stubborn");
    app.connect("good");
    std::thread::scope(|threads| {
        let handle = &app.handle;
        let ending = threads.spawn(|| switch_off(handle, "stubborn"));
        until("its input", || app.has("stubborn", "input-closed"));
        let start = Instant::now();
        let servers = block_on(ai_mcp_list_servers(app.handle.state())).unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(servers.len(), 1);
        assert!(!ending.is_finished());
    });
}

#[test]
fn a_new_connection_ends_the_server_of_the_old_one_first() {
    let app = App::new();
    app.try_connect("one", "stubborn").unwrap();
    app.until_it_lives("one");
    let new = app.place("new");
    // The new one writes to a folder of its own.
    app.connect_to(config_at("one", "good", &new)).unwrap();
    assert!(!app.is_alive("one"));
    app.until_it_lives("new");
    assert!(app.is_alive("new"));
}

/// Connects the server `one` again, to a good program: it starts once the program of
/// the connection before is gone.
fn connect_one_again(app: &App) {
    app.connect_to(config_at("one", "good", &app.place("new")))
        .unwrap();
    let written = |file: PathBuf| std::fs::metadata(file).unwrap().modified().unwrap();
    let last = written(app.place("one").join("beat"));
    assert!(last <= written(app.place("new").join("started")));
    assert!(!app.is_alive("one"));
    app.until_it_lives("new");
    assert!(app.is_alive("new"));
}

#[test]
fn a_new_connection_waits_for_the_program_of_one_that_failed() {
    let app = App::new();
    app.try_connect("one", "refusing").unwrap_err();
    app.until_it_lives("one");
    connect_one_again(&app);
}

#[test]
fn a_new_connection_waits_for_the_program_of_one_that_expired() {
    let app = App::new();
    let error = app.try_connect("one", "silent").unwrap_err();
    assert_eq!(error, "MCP connect timed out: one");
    connect_one_again(&app);
}

#[test]
fn a_new_connection_waits_for_the_program_of_one_that_was_switched_off() {
    let app = App::new();
    let connecting = app.begin_to_connect("one", "silent");
    app.disconnect("one");
    connect_one_again(&app);
    assert!(connecting.join().unwrap().is_err());
}

/// The person saves an edit while the server still connects.
#[test]
fn a_new_connection_stops_the_one_that_is_still_being_made() {
    let app = App::new();
    let connecting = app.begin_to_connect("one", "silent");
    let start = Instant::now();
    connect_one_again(&app);
    assert!(start.elapsed() < Duration::from_secs(10));
    assert_eq!(
        connecting.join().unwrap().unwrap_err(),
        "MCP connect stopped: one"
    );
}

/// It waits for its own program only.
#[test]
fn a_new_connection_does_not_wait_for_another_server() {
    let app = App::new();
    let connecting = app.begin_to_connect("silent", "silent");
    app.disconnect("silent");
    app.connect("good");
    assert!(app.is_alive("silent"));
    assert!(connecting.join().unwrap().is_err());
}

#[test]
fn quit_ends_a_server_that_is_still_starting() {
    let mut app = App::new();
    let connecting = app.begin_to_connect("silent", "silent");
    let took = millis(app.quit());
    assert!((2_000..3_500).contains(&took), "{took} ms");
    assert!(!app.is_alive("silent"));
    assert!(connecting.join().unwrap().is_err());
    // Nothing starts any more.
    let refused = app.try_connect("late", "good").unwrap_err();
    assert_eq!(refused, "the app is leaving");
    assert_eq!(beats(&app.place("late")), 0);
}

#[test]
fn a_server_that_is_switched_off_while_it_starts_ends() {
    let app = App::new();
    let connecting = app.begin_to_connect("silent", "silent");
    app.disconnect("silent");
    let start = Instant::now();
    assert_eq!(
        connecting.join().unwrap().unwrap_err(),
        "MCP connect stopped: silent"
    );
    assert!(start.elapsed() < Duration::from_secs(1));
    let place = app.place("silent");
    until("it goes on", || {
        let before = beats(&place);
        std::thread::sleep(BEAT * 25);
        beats(&place) == before
    });
    // It can be switched on again.
    app.try_connect("silent", "good").unwrap();
}

/// Nobody asks it to end: it lost its connection by itself.
#[cfg(unix)]
#[test]
fn a_server_that_closes_its_output_ends() {
    let app = App::new();
    app.connect("mute");
    std::thread::sleep(Duration::from_secs(4));
    assert!(!app.is_alive("mute"));
}

/// What the app was writing to it can wait for ever.
#[test]
fn a_server_that_stopped_reading_ends_in_the_same_time() {
    let app = App::new();
    app.connect("deaf");
    std::thread::scope(|threads| {
        let handle = &app.handle;
        let calling = threads.spawn(|| {
            // More than a pipe takes.
            let args = json!({ "text": "x".repeat(4 << 20) });
            let (server, tool) = ("deaf".into(), "one".into());
            let call = ai_mcp_call_tool(handle.state(), server, tool, args, None, Some(20_000));
            block_on(call)
        });
        std::thread::sleep(Duration::from_millis(500));
        let start = Instant::now();
        switch_off(handle, "deaf");
        let took = millis(start.elapsed());
        assert!((2_000..3_500).contains(&took), "{took} ms");
        assert!(calling.join().unwrap().is_err());
        assert!(start.elapsed() < Duration::from_secs(5));
    });
    assert!(!app.is_alive("deaf"));
}

#[test]
fn a_second_quit_during_the_wait_waits_for_the_same_end() {
    let app = App::new();
    app.connect("stubborn");
    let start = Instant::now();
    std::thread::scope(|threads| {
        let manager = app.handle.state::<McpManager>();
        let manager = manager.inner();
        threads.spawn(|| manager.on_run_event(&RunEvent::Exit));
        until("its input", || app.has("stubborn", "input-closed"));
        manager.on_run_event(&RunEvent::Exit);
        let took = millis(start.elapsed());
        assert!((2_000..3_500).contains(&took), "{took} ms");
    });
    assert!(!app.is_alive("stubborn"));
}

/// The first call gave the servers their time, and the app does not leave before it.
#[test]
fn the_end_of_the_session_during_a_quit_waits_for_the_same_end() {
    let app = App::new();
    app.connect("stubborn");
    std::thread::scope(|threads| {
        let manager = app.handle.state::<McpManager>();
        let manager = manager.inner();
        let start = Instant::now();
        threads.spawn(|| manager.on_run_event(&RunEvent::Exit));
        until("its input", || app.has("stubborn", "input-closed"));
        manager.session_ends();
        let took = millis(start.elapsed());
        assert!((2_000..3_500).contains(&took), "{took} ms");
        assert!(!app.is_alive("stubborn"));
    });
}

/// The system does not wait as long as a person.
#[test]
fn the_end_of_the_session_gives_a_server_less_time() {
    let app = App::new();
    app.connect("stubborn");
    app.connect("good");
    let start = Instant::now();
    app.handle.state::<McpManager>().session_ends();
    let took = millis(start.elapsed());
    assert!((500..1_900).contains(&took), "{took} ms");
    assert!(!app.is_alive("stubborn") && !app.is_alive("good"));
    // The exit after it finds nothing to wait for.
    let start = Instant::now();
    let manager = app.handle.state::<McpManager>();
    manager.on_run_event(&RunEvent::Exit);
    assert!(start.elapsed() < Duration::from_millis(100));
}

/// The app can still stay at that moment: only the exit itself is sure.
#[test]
fn a_server_goes_on_until_the_app_really_leaves() {
    let mut app = App::new();
    app.connect("good");
    let place = app.place("good");
    let running = app.app.take().unwrap();
    let window = tauri::WebviewWindowBuilder::new(&running, "main", Default::default())
        .build()
        .unwrap();
    let mut asked = 0;
    running.run_return(move |app, event| {
        app.state::<McpManager>().on_run_event(&event);
        match event {
            RunEvent::Ready => window.destroy().unwrap(),
            RunEvent::ExitRequested { .. } => {
                asked += 1;
                std::thread::sleep(BEAT * 25);
                assert!(!place.join("input-closed").exists());
            }
            RunEvent::Exit => {
                assert_eq!(asked, 1);
                assert!(place.join("input-closed").exists());
            }
            _ => {}
        }
    });
}

/// A server on another computer has no program, and costs no wait.
#[test]
fn quit_with_a_remote_server_waits_for_nothing() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = BufReader::new(stream.unwrap());
            let (mut head, mut length) = (String::new(), 0);
            while stream.read_line(&mut head).unwrap() > 2 {
                let line = head.to_ascii_lowercase();
                if let Some(value) = line.strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.clear();
            }
            let mut body = vec![0; length];
            stream.read_exact(&mut body).unwrap();
            let request: Value = serde_json::from_slice(&body).unwrap_or_default();
            let (status, body) = match (request["method"].as_str(), &request["id"]) {
                (None, _) => ("405 Method Not Allowed", String::new()),
                (_, Value::Null) => ("202 Accepted", String::new()),
                (Some(method), id) => {
                    let result = answer(method, &request["params"]);
                    let answer = json!({ "jsonrpc": "2.0", "id": id, "result": result });
                    ("200 OK", answer.to_string())
                }
            };
            write!(
                stream.get_mut(),
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\n\
                 content-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let mut app = App::new();
    app.connect_to(json!({
        "id": "remote",
        "transport": "http",
        "url": url,
        "headers": { "x-test": "1" },
    }))
    .unwrap();
    let took = millis(app.quit());
    assert!(took < 100, "{took} ms");
}

/// The number of a process is only good while the app holds the child.
#[cfg(unix)]
mod numbers {
    use super::super::*;
    use crate::process_tree::leader_ended_well;
    use std::sync::Mutex;

    /// Each group that was signalled, and whether its leader had ended and was still
    /// there to be collected.
    static SIGNALS: Mutex<Vec<(libc::pid_t, bool)>> = Mutex::new(Vec::new());

    fn record(group: libc::pid_t) {
        let held = matches!(leader_ended_well(group as u32), Ok(Some(_)));
        SIGNALS.lock().unwrap().push((group, held));
    }

    fn started(script: &str) -> (Server, u32) {
        let mut command = Command::from(crate::child_env::command("/bin/sh"));
        command.args(["-c", script]).stdin(Stdio::null());
        ProcessTree::configure(&mut command);
        let mut tree = ProcessTree::with_killpg(record);
        let child = command.spawn().unwrap();
        tree.attach(&child).unwrap();
        let pid = child.id().unwrap();
        (Server { tree, child }, pid)
    }

    fn signals_to(pid: u32) -> Vec<bool> {
        let signals = SIGNALS.lock().unwrap();
        let of_it = signals.iter().filter(|(group, _)| *group == pid as i32);
        of_it.map(|(_, held)| *held).collect()
    }

    #[tokio::test]
    async fn a_group_is_signalled_once_before_its_leader_is_collected() {
        let programs = Programs::default();
        let (server, pid) = started("exit 0");
        assert!(server.end(&programs.0.subscribe()).await.is_none());
        assert_eq!(signals_to(pid), [true]);
        assert!(leader_ended_well(pid).is_err(), "never collected");
    }

    #[tokio::test]
    async fn a_group_whose_leader_somebody_else_collected_is_never_signalled() {
        let programs = Programs::default();
        let (server, pid) = started("exit 0");
        // SAFETY: a child of this test.
        let collected = unsafe { libc::waitpid(pid as i32, std::ptr::null_mut(), 0) };
        assert_eq!(collected, pid as i32);
        server.end(&programs.0.subscribe()).await;
        assert_eq!(signals_to(pid), [] as [bool; 0]);
    }

    /// The recorder only records, so the program goes on after the kill.
    #[tokio::test]
    async fn a_group_that_goes_on_after_the_kill_is_not_signalled_again() {
        let programs = Programs::default();
        let place = programs.place("one").await.unwrap();
        let (server, pid) = started("trap '' TERM; sleep 5");
        let child = server.end(&programs.0.subscribe()).await.unwrap();
        assert_eq!(child.id(), Some(pid), "let go before its end");
        place.leave(child);
        let is_collected = || leader_ended_well(pid).is_err();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while !is_collected() && std::time::Instant::now() < deadline {
            tokio::time::sleep(LOOK).await;
        }
        assert!(is_collected());
        // Once, while it still ran.
        assert_eq!(signals_to(pid), [false]);
        assert!(programs.0.borrow().left.is_empty());
    }

    #[tokio::test]
    async fn a_group_with_no_leader_is_not_asked_to_end() {
        let (mut server, pid) = started("sleep 1");
        server.tree.leader_collected();
        server.tree.ask_to_end();
        let status = server.child.wait().await.unwrap();
        assert!(status.success(), "{pid}: {status}");
    }
}
