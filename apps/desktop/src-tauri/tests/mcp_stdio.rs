//! Exercise the installed-command entry point with pipes, without Tauri/GTK.
//!
//! The app is a fake one, at the address where the command looks for the real
//! one: a socket on Unix, the named pipe of the user on Windows.
use rmcp::{model::CallToolRequestParams, ServiceExt};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const IDENTITY: &str = if cfg!(debug_assertions) {
    "app.markdraw-dev"
} else {
    "app.markdraw"
};

/// The `markdraw mcp` command, looking for the app under `base`.
fn mcp_command(base: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_markdraw"));
    command
        .arg("mcp")
        .env(
            if cfg!(windows) {
                "LOCALAPPDATA"
            } else {
                "XDG_RUNTIME_DIR"
            },
            base,
        )
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .kill_on_drop(true);
    command
}

#[cfg(unix)]
mod endpoint {
    use std::{
        fs::{self, Permissions},
        os::unix::fs::PermissionsExt,
        path::Path,
    };
    use tokio::net::{UnixListener, UnixStream};

    pub struct Listener(UnixListener);
    impl Listener {
        /// Publish `token` and a socket under `base`, with the modes the
        /// command asks for.
        pub async fn new(base: &Path, token: &str) -> Self {
            let directory = base.join("markdraw").join(super::IDENTITY);
            fs::create_dir_all(&directory).unwrap();
            for path in [base, directory.parent().unwrap(), &directory] {
                fs::set_permissions(path, Permissions::from_mode(0o700)).unwrap();
            }
            fs::write(directory.join("token"), token).unwrap();
            let listener = UnixListener::bind(directory.join("ipc.sock")).unwrap();
            for name in ["token", "ipc.sock"] {
                fs::set_permissions(directory.join(name), Permissions::from_mode(0o600)).unwrap();
            }
            Self(listener)
        }
        pub async fn accept(&mut self) -> UnixStream {
            self.0.accept().await.unwrap().0
        }
    }
}

#[cfg(windows)]
mod endpoint {
    use std::{ffi::c_void, fs::File, io, io::Write, os::windows::ffi::OsStrExt, path::Path, ptr};
    use std::{os::windows::io::FromRawHandle, time::Duration};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use tokio::sync::{Mutex, MutexGuard};
    use windows_sys::Win32::{
        Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{CreateDirectoryW, CreateFileW, CREATE_NEW},
    };

    pub struct Listener {
        name: String,
        next: NamedPipeServer,
        // The pipe is named after the user, so one test at a time has it.
        // Declared last: given back after the pipe is dropped.
        _turn: MutexGuard<'static, ()>,
    }
    impl Listener {
        /// Publish `token` under `base` and a pipe, both for this user alone,
        /// as the command asks.
        pub async fn new(base: &Path, token: &str) -> Self {
            static TURN: Mutex<()> = Mutex::const_new(());
            let turn = TURN.lock().await;
            let sid = user_sid();
            let parent = base.join("markdraw-mcp");
            std::fs::create_dir(&parent).unwrap();
            let directory = parent.join(super::IDENTITY);
            publish(&sid, &directory, token);
            let name = format!(r"\\.\pipe\markdraw-{sid}-{}", super::IDENTITY);
            // The connections of the test before may still be closing.
            for _ in 0..500 {
                match ServerOptions::new().first_pipe_instance(true).create(&name) {
                    Ok(next) => {
                        return Self {
                            name,
                            next,
                            _turn: turn,
                        }
                    }
                    Err(error) if error.raw_os_error() == Some(5) => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    Err(error) => panic!("cannot create {name}: {error}"),
                }
            }
            panic!("{name} is taken (is Markdraw running?)");
        }
        /// Safe to drop half way: the pipe that waits is only given out once
        /// the next one exists.
        pub async fn accept(&mut self) -> NamedPipeServer {
            self.next.connect().await.unwrap();
            let next = ServerOptions::new().create(&self.name).unwrap();
            std::mem::replace(&mut self.next, next)
        }
    }

    /// The SID of the user, from the tool Windows has for it:
    /// `"machine\user","S-1-5-..."`.
    fn user_sid() -> String {
        let output = std::process::Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        let sid = text.trim().rsplit('"').nth(1).unwrap_or_default();
        assert!(sid.starts_with("S-1-"), "whoami said {text:?}");
        sid.to_owned()
    }

    fn wide(value: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
        value.as_ref().encode_wide().chain(Some(0)).collect()
    }

    /// Make `directory` and its token file, owned by `sid` and open to nobody
    /// else. The descriptor is small and is not freed.
    fn publish(sid: &str, directory: &Path, token: &str) {
        let sddl = wide(format!("O:{sid}D:P(A;;GA;;;{sid})"));
        let mut descriptor: *mut c_void = ptr::null_mut();
        // SAFETY: every pointer is to a live local, and the handle is checked
        // before a `File` owns it.
        let mut file = unsafe {
            let made = ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            );
            assert_ne!(made, 0, "{}", io::Error::last_os_error());
            let attributes = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let made = CreateDirectoryW(wide(directory).as_ptr(), &attributes);
            assert_ne!(made, 0, "{}", io::Error::last_os_error());
            let handle = CreateFileW(
                wide(directory.join("token")).as_ptr(),
                GENERIC_WRITE,
                0,
                &attributes,
                CREATE_NEW,
                0,
                ptr::null_mut(),
            );
            assert_ne!(
                handle,
                INVALID_HANDLE_VALUE,
                "{}",
                io::Error::last_os_error()
            );
            File::from_raw_handle(handle.cast())
        };
        file.write_all(token.as_bytes()).unwrap();
    }
}

#[tokio::test]
async fn stdio_cli_closed_app_does_not_open_a_window() {
    let directory = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
    // The folder is a good one: what is missing is the app.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        mcp_command(directory.path()).stdin(Stdio::null()).output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(
        output.stdout.is_empty(),
        "stdout must contain only MCP protocol"
    );
    assert_eq!(
        String::from_utf8(output.stderr).unwrap().trim(),
        markdraw_lib::mcp_server::NOT_RUNNING
    );
    assert_eq!(
        std::fs::read_dir(directory.path()).unwrap().count(),
        0,
        "stdio discovery must not write endpoint artifacts"
    );
}

#[tokio::test]
async fn stdio_cli_real_client_fake_app_eof_and_app_shutdown() {
    let fixture = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
    let mut listener = endpoint::Listener::new(fixture.path(), &"a".repeat(64)).await;
    let (stop, mut stopped) = tokio::sync::oneshot::channel();
    let fake_app = tokio::spawn(async move {
        let mut peers = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                _ = &mut stopped => break,
                stream = listener.accept() => {
                    peers.spawn(async move {
                        let mut stream = BufReader::new(stream);
                        let mut line = String::new();
                        stream.read_line(&mut line).await.unwrap();
                        let auth:serde_json::Value = serde_json::from_str(&line).unwrap();
                        assert_eq!(auth["token"],"a".repeat(64));
                        stream.write_all(b"{\"id\":0,\"result\":{}}\n").await.unwrap();
                        line.clear();
                        stream.read_line(&mut line).await.unwrap();
                        let request:serde_json::Value = serde_json::from_str(&line).unwrap();
                        let result = match request["method"].as_str().unwrap() {
                            "list_workspaces" => serde_json::json!({"roots":[{"id":"opaque","name":"notes"}]}),
                            "list_files" => {
                                assert_eq!(request["arguments"],serde_json::json!({"root_id":"opaque"}));
                                serde_json::json!({"entries":[{"name":"a.md","path":"a.md","kind":"file"}]})
                            },
                            "read_file" => {
                                assert_eq!(request["arguments"],serde_json::json!({"root_id":"opaque","path":"a.md","start_line":2,"end_line":3}));
                                serde_json::json!({"content":"hello [secret]","total_lines":3,"start_line":2,"end_line":3,"truncated":false})
                            },
                            "search_workspace" => {
                                assert_eq!(request["arguments"],serde_json::json!({"root_id":"opaque","query":"hello"}));
                                serde_json::json!({"matches":[{"path":"a.md","line":2,"text":"hello [secret]"}]})
                            },
                            "list_open_tabs" | "get_active_document" | "get_selection" => {
                                // The proxy forwards the name and never any argument.
                                assert!(request.get("arguments").is_none_or(|a| a.is_null() || a == &serde_json::json!({})));
                                serde_json::json!({"seen": request["method"]})
                            },
                            other => panic!("unexpected method {other}"),
                        };
                        let response = serde_json::json!({"id":1,"result":result}).to_string()+"\n";
                        stream.write_all(response.as_bytes()).await.unwrap();
                    });
                },
                _ = peers.join_next(), if !peers.is_empty() => (),
            }
        }
    });
    let spawn = || {
        mcp_command(fixture.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap()
    };
    // EOF before initialize is also a normal agent shutdown.
    let mut early_eof = spawn();
    drop(early_eof.stdin.take());
    let status = tokio::time::timeout(Duration::from_secs(3), early_eof.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(
        status.success(),
        "MCP must exit cleanly on EOF before initialize: {status}"
    );
    let mut child = spawn();
    let transport = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
    let client = ().serve(transport).await.unwrap();
    assert_eq!(
        client.list_all_tools().await.unwrap()[0].name,
        "list_workspaces"
    );
    let result = client
        .call_tool(CallToolRequestParams::new("list_workspaces"))
        .await
        .unwrap();
    assert_eq!(
        result.structured_content.unwrap(),
        serde_json::json!({"roots":[{"id":"opaque","name":"notes"}]})
    );
    for (name, arguments, expected) in [
        (
            "list_files",
            serde_json::json!({"root_id":"opaque"}),
            serde_json::json!({"entries":[{"name":"a.md","path":"a.md","kind":"file"}]}),
        ),
        (
            "read_file",
            serde_json::json!({"root_id":"opaque","path":"a.md","start_line":2,"end_line":3}),
            serde_json::json!({"content":"hello [secret]","total_lines":3,"start_line":2,"end_line":3,"truncated":false}),
        ),
        (
            "search_workspace",
            serde_json::json!({"root_id":"opaque","query":"hello"}),
            serde_json::json!({"matches":[{"path":"a.md","line":2,"text":"hello [secret]"}]}),
        ),
    ] {
        let result = client
            .call_tool(
                CallToolRequestParams::new(name)
                    .with_arguments(arguments.as_object().unwrap().clone()),
            )
            .await
            .unwrap();
        assert_eq!(result.structured_content.unwrap(), expected);
    }
    let tools = client.list_all_tools().await.unwrap();
    assert_eq!(tools.len(), 7);
    for name in ["list_open_tabs", "get_active_document", "get_selection"] {
        assert!(tools.iter().any(|tool| tool.name == name), "{name}");
        let result = client
            .call_tool(CallToolRequestParams::new(name))
            .await
            .unwrap();
        assert_eq!(
            result.structured_content.unwrap(),
            serde_json::json!({"seen": name})
        );
        let refused = client
            .call_tool(
                CallToolRequestParams::new(name).with_arguments(
                    serde_json::json!({"path":"/etc/passwd"})
                        .as_object()
                        .unwrap()
                        .clone(),
                ),
            )
            .await;
        assert!(refused.is_err(), "{name} must not take arguments");
    }
    client.cancel().await.unwrap();
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(
        status.success(),
        "MCP must exit cleanly on stdin EOF: {status}"
    );
    // A second client stays connected while the app closes; the command exits
    // on its own, without waiting for another request from the agent.
    let mut child = spawn();
    let transport = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
    let client = ().serve(transport).await.unwrap();
    stop.send(()).unwrap();
    fake_app.await.unwrap();
    tokio::time::timeout(Duration::from_secs(8), client.waiting())
        .await
        .unwrap()
        .unwrap();
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(
        status.success(),
        "MCP must exit cleanly when app closes: {status}"
    );
}

struct FakeApp {
    fixture: tempfile::TempDir,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for FakeApp {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl FakeApp {
    async fn new() -> Self {
        Self::with_slow_read(false).await
    }
    async fn with_slow_read(slow_read: bool) -> Self {
        let fixture = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
        let mut listener = endpoint::Listener::new(fixture.path(), &"a".repeat(64)).await;
        let task = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    stream = listener.accept() => {
                        peers.spawn(async move {
                            let mut stream = BufReader::new(stream);
                            let mut line = String::new();
                            if stream.read_line(&mut line).await.unwrap_or(0) == 0 {return;}
                            let auth: serde_json::Value = serde_json::from_str(&line).unwrap();
                            assert_eq!(auth["token"], "a".repeat(64));
                            if stream.write_all(b"{\"id\":0,\"result\":{}}\n").await.is_err() {return;}
                            line.clear();
                            if stream.read_line(&mut line).await.unwrap_or(0) == 0 {return;}
                            let request: serde_json::Value = serde_json::from_str(&line).unwrap();
                            if slow_read && request["method"] == "read_file" {
                                // Deliberate incomplete progress: timeout must discard
                                // these file bytes, never return a partial result.
                                stream.write_all(b"{\"id\":1,\"result\":{\"content\":\"ZQVX").await.unwrap();
                                std::future::pending::<()>().await;
                            }
                            let _ = stream.write_all(b"{\"id\":1,\"result\":{\"roots\":[]}}\n").await;
                        });
                    },
                    _ = peers.join_next(), if !peers.is_empty() => (),
                }
            }
        });
        Self { fixture, task }
    }
    fn spawn(&self) -> tokio::process::Child {
        mcp_command(self.fixture.path())
            .env("HOME", self.fixture.path())
            .env("USERPROFILE", self.fixture.path())
            .env("XDG_CONFIG_HOME", self.fixture.path())
            .env("TMPDIR", self.fixture.path())
            .env("PATH", self.fixture.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }
}

fn initialize_frame(size: usize) -> Vec<u8> {
    let frame = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"bounds","version":"1"}}}"#;
    assert!(size >= frame.len());
    let mut bytes = frame.to_vec();
    bytes.resize(size, b' ');
    bytes.push(b'\n');
    bytes
}

#[tokio::test]
async fn stdio_cli_exact_boundary_passes_and_larger_frames_exit_one() {
    let app = FakeApp::new().await;
    let mut child = app.spawn();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(&initialize_frame(65536))
        .await
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(3), stdout.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let response: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert!(
        response.get("result").is_some(),
        "exactly 64KiB is valid: {line}"
    );
    drop(child.stdin.take());
    assert!(tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
    for newline in [false, true] {
        let mut child = app.spawn();
        let mut frame = initialize_frame(65537);
        if !newline {
            frame.pop();
        }
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(&frame)
            .await
            .unwrap();
        let output = tokio::time::timeout(Duration::from_secs(3), child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert_eq!(
            String::from_utf8(output.stderr).unwrap().trim(),
            "markdraw mcp: message too large"
        );
    }
}

#[tokio::test]
async fn stdio_cli_partial_frame_times_out_but_idle_session_survives() {
    let app = FakeApp::new().await;
    let mut idle = app.spawn();
    let mut partial = app.spawn();
    partial
        .stdin
        .as_mut()
        .unwrap()
        .write_all(b"{")
        .await
        .unwrap();
    let _partial_stdin = partial.stdin.take().unwrap();
    let output = tokio::time::timeout(Duration::from_secs(8), partial.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap().trim(),
        "markdraw mcp: message timed out"
    );
    assert!(
        idle.try_wait().unwrap().is_none(),
        "idle session must have no frame deadline"
    );
    idle.stdin
        .as_mut()
        .unwrap()
        .write_all(&initialize_frame(200))
        .await
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(
        Duration::from_secs(3),
        BufReader::new(idle.stdout.take().unwrap()).read_line(&mut line),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(serde_json::from_str::<serde_json::Value>(&line)
        .unwrap()
        .get("result")
        .is_some());
    drop(idle.stdin.take());
    assert!(tokio::time::timeout(Duration::from_secs(3), idle.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
}

#[tokio::test]
async fn amendment_read_timeout_is_fixed_without_content_or_cursor() {
    let app = FakeApp::with_slow_read(true).await;
    let mut child = app.spawn();
    let transport = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
    let client = ().serve(transport).await.unwrap();
    let started = std::time::Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(8),
        client.call_tool(
            CallToolRequestParams::new("read_file").with_arguments(
                serde_json::json!({"root_id":"opaque","path":"a"})
                    .as_object()
                    .unwrap()
                    .clone(),
            ),
        ),
    )
    .await
    .unwrap();
    match result.unwrap_err() {
        rmcp::ServiceError::McpError(error) => {
            assert_eq!(error.message, "timed out");
            assert!(error.data.is_none());
        }
        other => panic!("unexpected timeout response: {other}"),
    }
    assert!(started.elapsed() >= Duration::from_secs(5));
    client.cancel().await.unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
}
