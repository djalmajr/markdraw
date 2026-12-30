//! Claude Code / Codex subscription chat via local CLI binaries (Rust spawn).
//!
//! The webview cannot spawn processes; MCP and streaming HTTP already live in
//! Rust for the same reason. These commands detect `claude`/`codex` on PATH,
//! probe that subscription auth works, and stream JSONL stdout lines to the
//! webview over an ipc [`Channel`] (same framing model as `ai_http.rs`).

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::watch;

use crate::process_tree::ProcessTree;
#[cfg(not(windows))]
use crate::process_tree::leader_ended_well;

/// How long a program has after SIGTERM (Unix) before the group is killed.
const ASKED: Duration = Duration::from_millis(500);
/// How long the kill itself is waited for, on a slow computer.
const MARGIN: Duration = Duration::from_millis(500);
/// How long a program that ended its output has to end by itself, before it
/// is asked: its leftovers may still be writing.
const ALONE: Duration = Duration::from_millis(500);
/// How long the output is still read once the program itself ended, when what
/// it started goes on writing there without a pause.
const LAST_LINES: Duration = Duration::from_secs(5);

#[derive(Default)]
struct ManagerState {
    /// The app has begun to leave: every program ends, and no other one starts.
    leaving: bool,
    /// The chats whose program did not end yet, or is about to start. The
    /// value says the program must end; the stream task ends it.
    calls: HashMap<String, watch::Sender<bool>>,
}

/// All the CLI chats of the app. A chat registers before its program starts,
/// so a "Stop", a reload or the exit that comes while it starts is not lost:
/// the stream task sees it after `spawn`, and ends what it started.
#[derive(Clone, Default)]
pub struct CliStreamManager {
    calls: Arc<watch::Sender<ManagerState>>,
    /// A reload ends the program of a chat and takes it off `calls`, and the
    /// same chat can arrive again after that: it must not start another one.
    seen: Arc<crate::invoke_once::Once>,
}

impl CliStreamManager {
    /// Registers a chat, and returns what says it must end. None when the
    /// app has begun to leave, or this chat already had its program: no other
    /// program starts.
    fn begin(&self, call_id: &str) -> Option<watch::Receiver<bool>> {
        if !self.seen.claim(call_id) {
            return None;
        }
        let (sender, receiver) = watch::channel(false);
        let mut inserted = false;
        self.calls.send_modify(|state| {
            if !state.leaving && !state.calls.contains_key(call_id) {
                state.calls.insert(call_id.to_string(), sender.clone());
                inserted = true;
            }
        });
        inserted.then_some(receiver)
    }

    fn finish(&self, call_id: &str) {
        self.calls
            .send_modify(|state| {
                state.calls.remove(call_id);
            });
    }

    /// The chat stays registered until its program is gone: an exit that comes
    /// right after the "Stop" waits for it too.
    fn cancel(&self, call_id: &str) {
        let sender = self.calls.borrow().calls.get(call_id).cloned();
        if let Some(sender) = sender {
            let _ = sender.send(true);
        }
    }

    /// The page loads again: every program the old page asked for ends, with
    /// what it started. The new page's programs are not registered yet, and
    /// are not touched. Does not wait: the stream tasks end theirs.
    pub fn page_reloading(&self) {
        let senders: Vec<_> = self
            .calls
            .borrow()
            .calls
            .values()
            .cloned()
            .collect();
        for sender in senders {
            let _ = sender.send(true);
        }
    }

    /// Ends every program, and returns once they are gone. No other one
    /// starts. Never call it in the async runtime, nor before the text of the
    /// person is safe.
    pub fn end_all(&self) {
        self.calls.send_modify(|state| {
            state.leaving = true;
            for sender in state.calls.values() {
                let _ = sender.send(true);
            }
        });
        if self.calls.borrow().calls.is_empty() {
            return;
        }
        crate::exit_wait::at_most(
            ASKED + MARGIN + Duration::from_secs(1),
            self.calls.subscribe().wait_for(|state| state.calls.is_empty()),
        );
    }

    pub fn on_run_event(&self, event: &tauri::RunEvent) {
        if matches!(event, tauri::RunEvent::Exit) {
            self.end_all();
        }
    }

    /// The system ends the app, and the page wrote what it could. The exit
    /// after this finds no program.
    pub fn session_ends(&self) {
        self.end_all();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDetectRequest {
    pub binary: String,
    pub path_override: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDetectResult {
    pub found: bool,
    pub path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProbeRequest {
    /// `claude-cli` or `codex-cli` (matches provider `kind`).
    pub provider: String,
    pub path_override: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProbeResult {
    pub ok: bool,
    pub path: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct CliMessage {
    pub role: String,
    pub content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliChatRequest {
    /// `claude-cli` or `codex-cli`.
    pub provider: String,
    pub model: String,
    pub system: Option<String>,
    pub messages: Vec<CliMessage>,
    pub path_override: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CliStreamEvent {
    /// One complete JSONL line from the CLI stdout (without trailing `\n`).
    Line { line: String },
    /// Body finished cleanly.
    Done,
    /// Transport-level failure. Terminal.
    Error { message: String },
}

pub(crate) fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        // What the system says for this person: the mode can have the execute
        // bit of somebody else, and then the start fails.
        use std::os::unix::ffi::OsStrExt;
        std::ffi::CString::new(path.as_os_str().as_bytes())
            // SAFETY: the path ends in a zero, and is only read.
            .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Merge the process PATH, the login-shell PATH, and well-known install dirs
/// into one ordered, de-duplicated search list (process PATH wins ties). Pure so
/// it can be tested without touching the environment or spawning a shell.
fn build_search_dirs(
    env_path: Option<OsString>,
    login_path: Option<OsString>,
    common: Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let mut add = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs.push(p);
        }
    };
    for source in [env_path, login_path].into_iter().flatten() {
        for p in std::env::split_paths(&source) {
            add(p);
        }
    }
    for p in common {
        add(p);
    }
    dirs
}

/// Run `shell -lc <script>` and return the trimmed stdout, bounding the WHOLE
/// operation (read-to-EOF + exit) by `timeout`. The shell runs in its own process
/// group; on timeout the entire group is SIGKILLed, so a login profile that
/// hangs, blocks on a prompt, or backgrounds a child that inherits stdout can't
/// wedge detection or leak descendants — reading stdout alone would otherwise
/// block forever on EOF while a backgrounded child holds the pipe open. Returns
/// None on spawn error, non-zero exit, empty output, or timeout.
#[cfg(not(windows))]
fn run_path_query(
    shell: &std::ffi::OsStr,
    script: &str,
    timeout: std::time::Duration,
) -> Option<OsString> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::sync::mpsc;
    let mut child = crate::child_env::command(shell)
        .args(["-lc", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0) // own group so the timeout can kill the whole tree
        .spawn()
        .ok()?;
    let pid = child.id();
    let mut tree = ProcessTree::of_leader(pid).ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    // Bound BOTH stdout-to-EOF AND process exit by ONE deadline. A profile can
    // close/redirect stdout (instant EOF) yet keep running, or hold stdout open
    // while it hangs — neither the read nor the wait may block past the deadline.
    let deadline = std::time::Instant::now() + timeout;
    let mut output: Option<String> = None;
    // The shell is only collected below: until then its group is surely its own.
    let mut ended_well: Option<bool> = None;
    loop {
        if output.is_none() {
            if let Ok(buf) = rx.try_recv() {
                output = Some(buf);
            }
        }
        if ended_well.is_none() {
            match leader_ended_well(pid) {
                Ok(ended) => ended_well = ended,
                Err(_) => {
                    // Somebody else collected it: the number may be of another group.
                    tree.leader_collected();
                    break;
                }
            }
        }
        if output.is_some() && ended_well.is_some() {
            break;
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    match (output, ended_well) {
        (Some(buf), Some(true)) => {
            // What the profile left running stays.
            tree.leader_collected();
            let _ = child.wait();
            let path = buf.trim().to_string();
            (!path.is_empty()).then(|| OsString::from(path))
        }
        _ => {
            // Timeout, spawn/wait error, or non-zero exit: SIGKILL the whole
            // process group (shell + foreground/backgrounded descendants), which
            // also closes stdout so the reader thread unblocks. Then reap.
            tree.kill();
            let _ = child.wait();
            None
        }
    }
}

/// Sentinel prefixing the shell's PATH line, so a profile banner printed to
/// stdout before it can't corrupt the value we parse.
const PATH_MARKER: &str = "__MDPATH__";

/// Extract the PATH that follows the sentinel from a login shell's stdout,
/// ignoring anything printed before the marker (profile banners/warnings). Takes
/// the last marker occurrence and the rest of that line. Pure for testability.
fn parse_path_after_marker(output: &str) -> Option<String> {
    let after = output.rsplit_once(PATH_MARKER)?.1;
    let path = after.lines().next().unwrap_or("").trim();
    (!path.is_empty()).then(|| path.to_string())
}

/// The PATH a user's login shell exports — it sources their profile (`~/.zprofile`
/// / `~/.profile`, where `brew shellenv` lives). GUI apps launched from Finder/
/// Dock on macOS only get the minimal launchd PATH (`/etc/paths`), which on Apple
/// Silicon omits `/opt/homebrew/bin`, so a Homebrew-installed CLI is invisible
/// without this. Bounded to 3s, child killed on timeout (see `run_path_query`).
/// Uses `printenv PATH` (the OS-separated value even on non-POSIX shells like
/// fish, unlike `echo "$PATH"`) behind a sentinel that survives a noisy profile.
#[cfg(not(windows))]
fn login_shell_path() -> Option<OsString> {
    let shell = std::env::var_os("SHELL")?;
    let script = format!("printf %s '{PATH_MARKER}'; printenv PATH");
    let raw = run_path_query(&shell, &script, std::time::Duration::from_secs(3))?;
    parse_path_after_marker(raw.to_str()?).map(OsString::from)
}

#[cfg(windows)]
fn login_shell_path() -> Option<OsString> {
    None
}

/// Well-known directories CLIs install into, searched as a last resort even when
/// neither the process nor the login-shell PATH lists them.
#[cfg(not(windows))]
fn common_cli_dirs_in(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home {
        // Tool-manager shim dirs (stable, version-independent) first: asdf/mise
        // install CLIs like a Node-based `claude` under a shim here, and a
        // GUI-launched app's minimal PATH — and even a `-lc` login PATH, since
        // these are usually wired in the interactive rc — omits them. Then the
        // common per-user bins.
        for sub in [
            ".asdf/shims",
            ".local/share/mise/shims",
            ".bun/bin",
            ".cargo/bin",
            ".local/bin",
            ".deno/bin",
        ] {
            dirs.push(home.join(sub));
        }
    }
    dirs
}

#[cfg(not(windows))]
fn common_cli_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME");
    common_cli_dirs_in(home.as_deref().map(Path::new))
}

#[cfg(windows)]
fn common_cli_dirs() -> Vec<PathBuf> {
    Vec::new()
}

/// Directories to search for a CLI binary, computed once: the process PATH plus
/// the login-shell PATH and well-known dirs (so a Finder-launched app still finds
/// Homebrew/per-user installs — see `login_shell_path`).
fn cli_search_dirs() -> &'static [PathBuf] {
    static DIRS: OnceLock<Vec<PathBuf>> = OnceLock::new();
    DIRS.get_or_init(|| {
        build_search_dirs(
            crate::child_env::var_os("PATH"),
            login_shell_path(),
            common_cli_dirs(),
        )
    })
}

/// The PATH to hand a spawned CLI: the resolved binary's OWN directory FIRST,
/// then the merged search dirs (process + login-shell + common). A resolved CLI
/// can be a shebang script — e.g. `claude` ships as `#!/usr/bin/env node` — and
/// its interpreter is most often installed alongside it (nvm/asdf/mise/homebrew
/// layouts) in a directory that may be on none of the search lists, especially
/// for an explicit user override. Without it, a GUI-launched or overridden CLI
/// would resolve but its child would inherit a PATH lacking the interpreter and
/// fail to launch. Falls back to the inherited PATH if the dirs can't be joined.
pub(crate) fn cli_path_env_for(binary: &str) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = Path::new(binary).parent() {
        if !parent.as_os_str().is_empty() {
            dirs.push(parent.to_path_buf());
        }
    }
    dirs.extend(cli_search_dirs().iter().cloned());
    std::env::join_paths(dirs)
        .unwrap_or_else(|_| crate::child_env::var_os("PATH").unwrap_or_default())
}

/// Resolve a bare program name through the augmented search dirs (Windows: each
/// dir × PATHEXT). An absolute/relative path is checked as-is.
fn resolve_binary(program: &str) -> Option<String> {
    if program.contains('/') || program.contains('\\') {
        let p = Path::new(program);
        return is_executable(p).then(|| program.to_string());
    }

    #[cfg(windows)]
    {
        let exts: Vec<String> = std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .filter(|e| !e.is_empty())
            .map(str::to_string)
            .collect();
        for dir in cli_search_dirs() {
            for ext in &exts {
                let candidate = dir.join(format!("{program}{ext}"));
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        return None;
    }

    #[cfg(not(windows))]
    {
        for dir in cli_search_dirs() {
            let candidate = dir.join(program);
            if is_executable(&candidate) {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
        None
    }
}

/// Whether agy's plain-text stdout indicates an authenticated, successful reply.
/// `agy --print` exits 0 even when NOT signed in (it prints an OAuth URL / an
/// "authentication timed out" message instead of a reply), so success can't rely
/// on the exit code — only a non-empty reply lacking those markers counts.
fn antigravity_probe_ok(stdout: &str) -> bool {
    let s = stdout.trim();
    !s.is_empty()
        && !s.contains("Authentication required")
        && !s.contains("authentication timed out")
        && !s.contains("Please visit the URL")
}

pub(crate) fn binary_for_provider(provider: &str) -> Result<&'static str, String> {
    match provider {
        "claude-cli" => Ok("claude"),
        "codex-cli" => Ok("codex"),
        "grok-cli" => Ok("grok"),
        "antigravity-cli" => Ok("agy"),
        other => Err(format!("unknown CLI provider kind: {other}")),
    }
}

pub(crate) fn resolve_cli_path(
    provider: &str,
    path_override: Option<String>,
) -> Result<String, String> {
    if let Some(path) = path_override {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("path override is empty".to_string());
        }
        if !is_executable(Path::new(trimmed)) {
            return Err(format!("CLI not found at {trimmed}"));
        }
        return Ok(crate::child_env::from_here(trimmed.to_string()));
    }
    let name = binary_for_provider(provider)?;
    resolve_binary(name).ok_or_else(|| format!("{name} not found on PATH"))
}

fn format_prompt(messages: &[CliMessage], system: Option<&str>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(sys) = system {
        let trimmed = sys.trim();
        if !trimmed.is_empty() {
            parts.push(format!("System: {trimmed}"));
        }
    }
    for m in messages {
        if m.role == "system" {
            let trimmed = m.content.trim();
            if !trimmed.is_empty() {
                parts.push(format!("System: {trimmed}"));
            }
            continue;
        }
        let role = match m.role.as_str() {
            "assistant" => "Assistant",
            _ => "User",
        };
        parts.push(format!("{role}: {}", m.content));
    }
    parts.join("\n\n")
}

fn build_probe_command(provider: &str, binary: &str) -> Result<Command, String> {
    let mut cmd = Command::from(crate::child_env::command(binary));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // The child inherits the (minimal, on GUI launch) process PATH otherwise;
        // give it the augmented PATH so a shebang CLI's interpreter resolves.
        .env("PATH", cli_path_env_for(binary))
        .kill_on_drop(true); // reaped if the probe times out (see cli_probe_subscription)
    crate::child_env::start_at_home(cmd.as_std_mut());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    match provider {
        "claude-cli" => {
            cmd.args([
                "-p",
                "reply with exactly: ok",
                "--output-format",
                "json",
                "--max-turns",
                "1",
            ]);
        }
        "codex-cli" => {
            // `exec` refuses to run outside a trusted Git repo ("Not inside a
            // trusted directory and --skip-git-repo-check was not specified"),
            // and a GUI launch's cwd rarely is one — so the subscription probe
            // failed for every user not sitting in a trusted repo. We use Codex
            // purely as a chat backend (no repo edits), so opt out of the gate.
            cmd.args([
                "exec",
                "--skip-git-repo-check",
                "reply with exactly: ok",
                "--json",
            ]);
        }
        "grok-cli" => {
            cmd.args([
                "-p",
                "reply with exactly: ok",
                "--output-format",
                "json",
                "--max-turns",
                "1",
            ]);
        }
        "antigravity-cli" => {
            // agy --print emits plain text; --print-timeout bounds its own wait
            // (incl. the 30s auth wait when not logged in) so the probe resolves.
            cmd.args(["-p", "reply with exactly: ok", "--print-timeout", "20s"]);
        }
        other => return Err(format!("unknown CLI provider kind: {other}")),
    }
    Ok(cmd)
}

fn build_chat_command(request: &CliChatRequest, binary: &str) -> Result<Command, String> {
    let prompt = format_prompt(&request.messages, request.system.as_deref());
    let mut cmd = Command::from(crate::child_env::command(binary));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // See build_probe_command: a resolved shebang CLI's interpreter may only
        // be on the augmented PATH, not the child's inherited (minimal) one.
        .env("PATH", cli_path_env_for(binary));
    crate::child_env::start_at_home(cmd.as_std_mut());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    match request.provider.as_str() {
        "claude-cli" => {
            cmd.arg("-p").arg(&prompt);
            // `--print --output-format=stream-json` REQUIRES `--verbose` (Claude
            // CLI ≥ 2.x rejects the combo otherwise, exiting 1). The probe uses
            // plain `json`, which doesn't need it — so a Claude subscription
            // connects fine but every chat turn failed until this was added.
            cmd.args([
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--verbose",
            ]);
            cmd.arg("--model").arg(&request.model);
            if let Some(sys) = request.system.as_deref() {
                let trimmed = sys.trim();
                if !trimmed.is_empty() {
                    cmd.arg("--append-system-prompt").arg(trimmed);
                }
            }
        }
        "codex-cli" => {
            // See build_probe_command: opt out of the Git-repo trust gate so a
            // GUI launch (cwd not a trusted repo) doesn't abort every turn.
            cmd.arg("exec")
                .arg("--skip-git-repo-check")
                .arg(&prompt)
                .arg("--json");
            cmd.arg("-m").arg(&request.model);
        }
        "grok-cli" => {
            cmd.arg("-p").arg(&prompt);
            cmd.args(["--output-format", "streaming-json"]);
            cmd.arg("-m").arg(&request.model);
        }
        "antigravity-cli" => {
            // agy --print prints plain text. The model is the `agy models`
            // display string, passed verbatim via --model. No --print-timeout
            // here (unlike the probe): a chat turn is long-lived and bounded by
            // cancellation (cli_chat_cancel) / process exit, not a fixed deadline.
            cmd.arg("-p").arg(&prompt);
            if !request.model.trim().is_empty() {
                cmd.arg("--model").arg(&request.model);
            }
        }
        other => return Err(format!("unknown CLI provider kind: {other}")),
    }
    Ok(cmd)
}

/// Ends a program and what it started. Unix: SIGTERM to the group, `asked`
/// for it to end, then the group is killed. Windows: the job ends them all.
/// The leader is signalled only while it is uncollected (`ProcessTree`): when
/// its exit cannot be observed, nothing is signalled, and the kill waits a
/// `margin` for the child to be collected. The exit status is of the leader.
async fn end_tree(
    tree: &mut ProcessTree,
    child: &mut Child,
    asked: Duration,
    margin: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    {
        // Ask only while the leader is uncollected: if somebody else took
        // it, the group id may already be another program's.
        let collected = match child.id() {
            Some(pid) => leader_ended_well(pid).is_err(),
            None => true,
        };
        if collected {
            tree.leader_collected();
        } else {
            tree.ask_to_end();
            let known = match child.id() {
                Some(pid) => tokio::select! {
                    known = crate::process_tree::all_ended(tree, pid as libc::pid_t) => Some(known),
                    _ = tokio::time::sleep(asked) => None,
                },
                None => None,
            };
            if matches!(known, Some(false)) {
                tree.leader_collected();
            }
            tree.kill();
        }
    }
    #[cfg(windows)]
    tree.kill();
    tokio::time::timeout(margin, child.wait())
        .await
        .map_err(|_| std::io::Error::other("the program did not end"))?
}

/// Ends when the program itself ended, whatever it left behind. Unix: it stays
/// uncollected, so its group can still be signalled.
async fn leader_over(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        crate::process_tree::leader_exited(pid as libc::pid_t).await;
    }
    #[cfg(not(unix))]
    let _ = child.wait().await;
}

/// A program that ended its output: what it left behind still ends, and the
/// answer still ends as it did (`Done`, or `Error` with the code). Unix: the
/// leader gets `ALONE` to end by itself, with its group over; then it is
/// asked, and killed. Windows: the job ends the leftovers either way.
async fn end_natural(
    tree: &mut ProcessTree,
    child: &mut Child,
) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    {
        let alone = match child.id() {
            Some(pid) => tokio::select! {
                alone = crate::process_tree::all_ended(tree, pid as libc::pid_t) => Some(alone),
                _ = tokio::time::sleep(ALONE) => None,
            },
            None => None,
        };
        if alone == Some(true) {
            // All ended. Once the leader is collected, its number can be of
            // another program.
            tree.leader_collected();
            return tokio::time::timeout(MARGIN, child.wait())
                .await
                .map_err(|_| std::io::Error::other("the program did not end"))?;
        }
        if alone == Some(false) {
            // Collected by somebody else: the group id proves nothing.
            tree.leader_collected();
            return tokio::time::timeout(MARGIN, child.wait())
                .await
                .map_err(|_| std::io::Error::other("the program did not end"))?;
        }
        return end_tree(tree, child, ASKED, MARGIN).await;
    }
    #[cfg(windows)]
    {
        let mut waited = tokio::time::timeout(ALONE, child.wait()).await;
        if waited.is_err() {
            tree.kill();
            waited = tokio::time::timeout(MARGIN, child.wait()).await;
        }
        return waited.map_err(|_| std::io::Error::other("the program did not end"))?;
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (tree, child);
        child.wait().await
    }
}

fn send_line(line: &[u8], on_event: &Channel<CliStreamEvent>) -> Result<(), String> {
    let line = std::str::from_utf8(line.strip_suffix(b"\r").unwrap_or(line))
        .map_err(|_| "stream did not contain valid UTF-8".to_string())?;
    let _ = on_event.send(CliStreamEvent::Line { line: line.to_string() });
    Ok(())
}

/// Sends each line that ends in `bytes`; what is left waits in `line`.
fn send_lines(
    line: &mut Vec<u8>,
    mut bytes: &[u8],
    on_event: &Channel<CliStreamEvent>,
) -> Result<(), String> {
    while let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
        line.extend_from_slice(&bytes[..end]);
        send_line(line, on_event)?;
        line.clear();
        bytes = &bytes[end + 1..];
    }
    line.extend_from_slice(bytes);
    Ok(())
}

/// Runs one chat program to its end, and answers on the channel. The program
/// is a leader of its own process group (Unix) or in a job (Windows), so the
/// end takes what it started too. Its error output is read and thrown away
/// from the start: unread, a full pipe (64 KiB on Linux) stops the program
/// for ever. A "Stop", a reload or the exit that came while it started ends
/// it after `spawn`, in a task of its own, so the chat is answered at once.
async fn stream_program(
    manager: &CliStreamManager,
    call_id: &str,
    cmd: &mut Command,
    mut stop: watch::Receiver<bool>,
    on_event: &Channel<CliStreamEvent>,
) {
    let error = |on_event: &Channel<CliStreamEvent>, message: String| {
        let _ = on_event.send(CliStreamEvent::Error { message });
    };
    let mut tree = match ProcessTree::new() {
        Ok(tree) => tree,
        Err(e) => {
            manager.finish(call_id);
            error(on_event, e.to_string());
            return;
        }
    };
    // The stop came first: nothing starts.
    if *stop.borrow() {
        manager.finish(call_id);
        error(on_event, "cancelled".to_string());
        return;
    }
    ProcessTree::configure(cmd);
    cmd.kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            manager.finish(call_id);
            error(on_event, e.to_string());
            return;
        }
    };
    if let Err(e) = tree.attach(&child) {
        let _ = child.kill().await;
        let _ = child.wait().await;
        manager.finish(call_id);
        error(on_event, e.to_string());
        return;
    }
    let drain = child.stderr.take().map(|mut stderr| {
        tokio::spawn(async move {
            let mut buf = [0u8; 8192];
            loop {
                match stderr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        })
    });
    let mut stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            manager.finish(call_id);
            error(on_event, "CLI stdout not captured".to_string());
            return;
        }
    };
    let mut chunk = vec![0u8; 16 * 1024];
    // The line that did not end yet.
    let mut line: Vec<u8> = Vec::new();
    enum Outcome {
        Natural,
        Cancelled,
        Failed(String),
    }
    // What the program started can keep the output open after it: the end of
    // the program ends the answer, once what it wrote was read.
    let outcome = {
        let leader = leader_over(&mut child);
        tokio::pin!(leader);
        let mut is_over = false;
        let quiet = tokio::time::sleep(ALONE);
        tokio::pin!(quiet);
        let last = tokio::time::sleep(LAST_LINES);
        tokio::pin!(last);
        loop {
            tokio::select! {
                read = stdout.read(&mut chunk) => match read {
                    Ok(0) => break Outcome::Natural,
                    Ok(count) => {
                        // Any byte counts: a long line can take a while to end.
                        quiet.as_mut().reset(tokio::time::Instant::now() + ALONE);
                        if let Err(e) = send_lines(&mut line, &chunk[..count], on_event) {
                            break Outcome::Failed(e);
                        }
                    }
                    Err(e) => break Outcome::Failed(e.to_string()),
                },
                _ = &mut leader, if !is_over => {
                    is_over = true;
                    quiet.as_mut().reset(tokio::time::Instant::now() + ALONE);
                    last.as_mut().reset(tokio::time::Instant::now() + LAST_LINES);
                }
                _ = &mut quiet, if is_over => break Outcome::Natural,
                _ = &mut last, if is_over => break Outcome::Natural,
                changed = stop.changed() => {
                    if changed.is_err() || *stop.borrow() {
                        break Outcome::Cancelled;
                    }
                }
            }
        }
    };
    // The last line can come without its end.
    let outcome = match outcome {
        Outcome::Natural if !line.is_empty() => match send_line(&line, on_event) {
            Ok(()) => Outcome::Natural,
            Err(e) => Outcome::Failed(e),
        },
        outcome => outcome,
    };
    match outcome {
        Outcome::Cancelled => {
            // The chat is answered at once, as before: the ending runs on.
            error(on_event, "cancelled".to_string());
            let manager = manager.clone();
            let call_id = call_id.to_string();
            tokio::spawn(async move {
                let _ = end_tree(&mut tree, &mut child, ASKED, MARGIN).await;
                if let Some(drain) = drain {
                    drain.abort();
                }
                manager.finish(&call_id);
            });
        }
        Outcome::Natural => {
            let status = end_natural(&mut tree, &mut child).await;
            // Thrown away anyway, and what left the group can keep it open.
            if let Some(drain) = drain {
                drain.abort();
            }
            manager.finish(call_id);
            match status {
                Ok(status) if status.success() => {
                    let _ = on_event.send(CliStreamEvent::Done);
                }
                Ok(status) => error(on_event, format!("CLI exited with {status}")),
                Err(e) => error(on_event, e.to_string()),
            }
        }
        Outcome::Failed(message) => {
            let _ = end_tree(&mut tree, &mut child, ASKED, MARGIN).await;
            if let Some(drain) = drain {
                drain.abort();
            }
            manager.finish(call_id);
            error(on_event, message);
        }
    }
}

/// Locate a CLI binary (`claude` or `codex`) on PATH or at an optional override.
#[tauri::command]
pub async fn cli_detect_binary(request: CliDetectRequest) -> Result<CliDetectResult, String> {
    if let Some(path) = request.path_override {
        let trimmed = path.trim();
        let found = !trimmed.is_empty() && is_executable(Path::new(trimmed));
        return Ok(CliDetectResult {
            found,
            path: found.then(|| trimmed.to_string()),
        });
    }
    let path = resolve_binary(request.binary.trim());
    Ok(CliDetectResult {
        found: path.is_some(),
        path,
    })
}

/// Run a minimal prompt to verify subscription auth via the local CLI.
#[tauri::command]
pub async fn cli_probe_subscription(request: CliProbeRequest) -> Result<CliProbeResult, String> {
    let path = match resolve_cli_path(&request.provider, request.path_override) {
        Ok(p) => p,
        Err(e) => {
            return Ok(CliProbeResult {
                ok: false,
                path: None,
                error: Some(e),
            });
        }
    };

    let mut cmd = build_probe_command(&request.provider, &path)?;
    // Bound the probe: the CLI runs a real (tiny) model turn, and an
    // unauthenticated / hung binary must not leave the Settings "Continue"
    // button (and refreshConnectedProviders) stuck forever. kill_on_drop reaps
    // the child when this future is dropped on timeout.
    let output = match tokio::time::timeout(std::time::Duration::from_secs(25), cmd.output()).await
    {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => {
            return Ok(CliProbeResult {
                ok: false,
                path: Some(path),
                error: Some(e.to_string()),
            });
        }
        Err(_) => {
            return Ok(CliProbeResult {
                ok: false,
                path: Some(path),
                error: Some(
                    "CLI probe timed out — make sure the CLI is installed and signed in, then try again."
                        .to_string(),
                ),
            });
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = if stderr.trim().is_empty() {
            format!("CLI probe failed ({})", output.status)
        } else {
            stderr.trim().to_string()
        };
        return Ok(CliProbeResult {
            ok: false,
            path: Some(path),
            error: Some(msg),
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let ok = match request.provider.as_str() {
        "claude-cli" => stdout
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|v| {
                v.get("type").and_then(|t| t.as_str()) == Some("result")
                    && v.get("subtype").and_then(|s| s.as_str()) == Some("success")
                    && v.get("is_error").and_then(|b| b.as_bool()) == Some(false)
            }),
        "codex-cli" => stdout
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|v| {
                v.get("type").and_then(|t| t.as_str()) == Some("item.completed")
                    && v.pointer("/item/type").and_then(|t| t.as_str()) == Some("agent_message")
            }),
        // Grok `--output-format json` prints a single object: a success carries
        // `text`/`stopReason`; a failure is `{"type":"error",...}`. Parse the
        // whole stdout (json may be pretty-printed) and any NDJSON lines.
        "grok-cli" => {
            let mut values: Vec<serde_json::Value> = Vec::new();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(stdout.trim()) {
                values.push(v);
            }
            for line in stdout.lines() {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                    values.push(v);
                }
            }
            values.iter().any(|v| {
                v.get("type").and_then(|t| t.as_str()) != Some("error")
                    && (v.get("text").is_some() || v.get("stopReason").is_some())
            })
        }
        // agy --print emits plain text; see antigravity_probe_ok for why exit
        // code alone is unreliable.
        "antigravity-cli" => antigravity_probe_ok(&stdout),
        _ => false,
    };

    // Distinguish "no output at all" (crash / not installed) from "ran but the
    // subscription auth didn't take" so the Settings error is actionable.
    let error = if ok {
        None
    } else if stdout.trim().is_empty() {
        Some(
            "The CLI produced no output — make sure it's installed and signed in, then try again."
                .to_string(),
        )
    } else {
        Some("CLI ran but subscription auth did not succeed".to_string())
    };
    Ok(CliProbeResult {
        ok,
        path: Some(path),
        error,
    })
}

/// Stream a chat turn over the local CLI. Always resolves `Ok` — outcome on channel.
#[tauri::command]
pub async fn cli_chat_stream(
    state: State<'_, CliStreamManager>,
    request: CliChatRequest,
    call_id: String,
    on_event: Channel<CliStreamEvent>,
) -> Result<(), String> {
    let manager = state.inner().clone();
    // Before the program starts: a cancel, a reload or the exit that comes
    // while it starts is seen after `spawn`, and ends it too.
    let Some(stop) = manager.begin(&call_id) else {
        let _ = on_event.send(CliStreamEvent::Error {
            message: "the app is leaving".to_string(),
        });
        return Ok(());
    };
    let path = match resolve_cli_path(&request.provider, request.path_override.clone()) {
        Ok(path) => path,
        Err(e) => {
            manager.finish(&call_id);
            return Err(e);
        }
    };
    let mut cmd = match build_chat_command(&request, &path) {
        Ok(cmd) => cmd,
        Err(e) => {
            manager.finish(&call_id);
            return Err(e);
        }
    };
    stream_program(&manager, &call_id, &mut cmd, stop, &on_event).await;
    Ok(())
}

/// Cancel an in-flight [`cli_chat_stream`] by its `call_id`. Idempotent.
#[tauri::command]
pub async fn cli_chat_cancel(
    state: State<'_, CliStreamManager>,
    call_id: String,
) -> Result<(), String> {
    state.inner().clone().cancel(&call_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_prompt_merges_system_and_turns() {
        let messages = vec![
            CliMessage {
                role: "user".to_string(),
                content: "Hi".to_string(),
            },
            CliMessage {
                role: "assistant".to_string(),
                content: "Hello".to_string(),
            },
            CliMessage {
                role: "user".to_string(),
                content: "Bye".to_string(),
            },
        ];
        let out = format_prompt(&messages, Some("Be brief"));
        assert!(out.contains("System: Be brief"));
        assert!(out.contains("User: Hi"));
        assert!(out.contains("Assistant: Hello"));
        assert!(out.contains("User: Bye"));
    }

    /// Build a platform-correct PATH string (`:`-joined on Unix, `;` on Windows)
    /// so these tests pass on every desktop target, not just Unix.
    fn join(parts: &[&str]) -> OsString {
        std::env::join_paths(parts.iter().map(PathBuf::from)).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn is_executable_asks_the_system_for_this_person() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tool");
        std::fs::write(&file, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable(&file));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!is_executable(&file));
        // Only the execute bit of the others. Root runs anything with one.
        if unsafe { libc::getuid() } != 0 {
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o001)).unwrap();
            assert!(!is_executable(&file));
        }
        assert!(!is_executable(dir.path()));
        assert!(!is_executable(&dir.path().join("missing")));
    }

    #[test]
    fn build_search_dirs_dedups_keeping_first() {
        let dirs = build_search_dirs(
            Some(join(&["/usr/bin", "/bin"])),
            Some(join(&["/opt/homebrew/bin", "/usr/bin"])),
            vec![PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/custom")],
        );
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/custom"),
            ]
        );
    }

    #[test]
    fn build_search_dirs_recovers_install_dir_under_minimal_path() {
        // A Finder-launched GUI app: minimal PATH, login shell unavailable, the
        // CLI lives in Homebrew. The common-dirs fallback must still surface it.
        let dirs = build_search_dirs(
            Some(join(&["/usr/bin", "/bin"])),
            None,
            vec![PathBuf::from("/opt/homebrew/bin")],
        );
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
    }

    #[test]
    fn build_search_dirs_skips_empty_entries() {
        let dirs = build_search_dirs(Some(join(&["/usr/bin", "", "/bin"])), None, vec![]);
        assert_eq!(dirs, vec![PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
    }

    // Not on Windows: it has no list of common folders (`common_cli_dirs` is
    // empty there), so neither this test nor the next has code to check.
    #[cfg(not(windows))]
    #[test]
    fn common_dirs_cover_tool_manager_shims() {
        let dirs = common_cli_dirs_in(Some(std::path::Path::new("/home/u")));
        assert!(dirs.contains(&PathBuf::from("/home/u/.asdf/shims")));
        assert!(dirs.contains(&PathBuf::from("/home/u/.local/share/mise/shims")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
    }

    // Not on Windows: see the test above.
    #[cfg(not(windows))]
    #[test]
    fn build_search_dirs_finds_asdf_shim_under_minimal_path() {
        // GUI launch: minimal PATH, no login-shell PATH — an asdf-installed CLI
        // (e.g. `claude`) must still be reachable via the common-dir shim list.
        let dirs = build_search_dirs(
            Some(join(&["/usr/bin", "/bin"])),
            None,
            common_cli_dirs_in(Some(std::path::Path::new("/home/u"))),
        );
        assert!(dirs.contains(&PathBuf::from("/home/u/.asdf/shims")));
    }

    // Not on Windows, this test and the four below: `run_path_query` asks a login
    // shell for its PATH, and Windows has none.
    #[cfg(not(windows))]
    #[test]
    fn run_path_query_returns_trimmed_stdout() {
        let out = run_path_query(
            std::ffi::OsStr::new("/bin/sh"),
            "echo \"/a:/b\"",
            std::time::Duration::from_secs(3),
        );
        assert_eq!(out, Some(OsString::from("/a:/b")));
    }

    #[cfg(not(windows))]
    #[test]
    fn run_path_query_none_on_empty_output() {
        let out = run_path_query(
            std::ffi::OsStr::new("/bin/sh"),
            "true",
            std::time::Duration::from_secs(3),
        );
        assert_eq!(out, None);
    }

    #[cfg(not(windows))]
    #[test]
    fn run_path_query_times_out_on_foreground_child() {
        let start = std::time::Instant::now();
        // No `exec`: the shell forks `sleep` as a child. Killing only the shell
        // would orphan it — the process-group kill must take the whole tree down.
        let out = run_path_query(
            std::ffi::OsStr::new("/bin/sh"),
            "sleep 30",
            std::time::Duration::from_millis(300),
        );
        assert_eq!(out, None);
        // Returns on the timeout, not after the 30s sleep.
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(not(windows))]
    #[test]
    fn run_path_query_times_out_when_background_child_holds_stdout() {
        let start = std::time::Instant::now();
        // The shell prints and exits, but a backgrounded child inherits stdout
        // and holds the pipe open — read-to-EOF alone would block forever. The
        // op-wide timeout + process-group kill must still return promptly.
        let out = run_path_query(
            std::ffi::OsStr::new("/bin/sh"),
            "echo hi; sleep 30 &",
            std::time::Duration::from_millis(300),
        );
        assert_eq!(out, None);
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(not(windows))]
    #[test]
    fn run_path_query_times_out_when_stdout_closes_but_process_runs() {
        let start = std::time::Instant::now();
        // The profile redirects stdout away (instant EOF) then keeps running —
        // the WAIT must be bounded too, not just the stdout read.
        let out = run_path_query(
            std::ffi::OsStr::new("/bin/sh"),
            "exec >/dev/null; sleep 30",
            std::time::Duration::from_millis(300),
        );
        assert_eq!(out, None);
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    /// What a profile starts and leaves (an agent of keys) stays when the shell ended
    /// well, and is ended when it did not. Its output is not the one of the shell.
    #[cfg(not(windows))]
    #[test]
    fn run_path_query_ends_what_a_failed_shell_left_and_nothing_else() {
        let folder = tempfile::tempdir().unwrap();
        for (code, stays) in [(0, true), (3, false)] {
            let file = folder.path().join(code.to_string());
            // The helper tells by itself that it went on.
            let script = format!(
                "(sleep 1; echo > '{}') >/dev/null 2>&1 & echo hi; exit {code}",
                file.display()
            );
            let limit = std::time::Duration::from_secs(5);
            let out = run_path_query(std::ffi::OsStr::new("/bin/sh"), &script, limit);
            assert_eq!(out.is_some(), stays);
            std::thread::sleep(std::time::Duration::from_secs(2));
            assert_eq!(file.exists(), stays, "exit {code}");
        }
    }

    /// The number of a shell that somebody else collected can be of another group by
    /// then. Here it still is of what the shell left, which shows any signal.
    #[cfg(not(windows))]
    #[test]
    fn run_path_query_signals_nothing_when_somebody_else_collected_the_shell() {
        use std::time::{Duration, Instant};
        for _ in 0..20 {
            let folder = tempfile::tempdir().unwrap();
            let at = |name: &str| folder.path().join(name);
            let script = format!(
                "cd '{}'; (sleep 1; echo > alive) >/dev/null 2>&1 & \
                 echo $$ > new; mv new pid; until [ -e go ]; do sleep 0.01; done; echo hi",
                folder.path().display()
            );
            let limit = Duration::from_secs(10);
            let query = std::thread::spawn(move || {
                run_path_query(std::ffi::OsStr::new("/bin/sh"), &script, limit)
            });
            let deadline = Instant::now() + limit;
            while !at("pid").exists() {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            let pid = std::fs::read_to_string(at("pid")).unwrap();
            let pid: libc::pid_t = pid.trim().parse().unwrap();
            std::fs::write(at("go"), "").unwrap();
            // SAFETY: a child of this test, that `run_path_query` did not collect yet, or
            // no child any more.
            let collected = unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
            // Its own look can come first, and then it did nothing special.
            if query.join().unwrap().is_some() || collected != pid {
                continue;
            }
            std::thread::sleep(Duration::from_secs(2));
            assert!(at("alive").exists(), "what the shell left was signalled");
            return;
        }
        panic!("the shell was never collected here first");
    }

    #[test]
    fn spawned_cli_commands_carry_augmented_path() {
        let req = CliChatRequest {
            provider: "codex-cli".to_string(),
            model: "gpt-5.5".to_string(),
            system: None,
            messages: vec![CliMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            path_override: None,
        };
        let (folder, binary) = if cfg!(windows) {
            (r"C:\custom\bin", r"C:\custom\bin\codex.exe")
        } else {
            ("/custom/bin", "/custom/bin/codex")
        };
        for cmd in [
            build_probe_command("codex-cli", binary).unwrap(),
            build_chat_command(&req, binary).unwrap(),
        ] {
            let path = cmd
                .as_std()
                .get_envs()
                .find(|(k, _)| *k == std::ffi::OsStr::new("PATH"))
                .and_then(|(_, v)| v)
                .expect("the child gets a PATH of its own");
            assert_leads_and_keeps_the_search_dirs(path, folder);
        }
    }

    #[test]
    fn probe_and_chat_start_in_the_home_folder() {
        let req = CliChatRequest {
            provider: "codex-cli".to_string(),
            model: "gpt-5.5".to_string(),
            system: None,
            messages: vec![CliMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            path_override: None,
        };
        for cmd in [
            build_probe_command("codex-cli", "codex").unwrap(),
            build_chat_command(&req, "codex").unwrap(),
        ] {
            let home = crate::child_env::home_in_the_variables();
            assert_eq!(cmd.as_std().get_current_dir(), Some(&*home));
        }
    }

    /// It starts in another folder, and is still the program that was found.
    #[test]
    fn a_program_written_with_a_folder_is_of_the_folder_of_the_app() {
        // The tests run in the folder of the crate, which has this file.
        let written = "src/../build.rs";
        let found = std::env::current_dir().unwrap().join(written);
        #[cfg(unix)]
        assert_eq!(crate::child_env::from_here(written.into()), found.to_str().unwrap());
        #[cfg(windows)]
        assert!(Path::new(&crate::child_env::from_here(written.into())).is_absolute());
        assert_eq!(crate::child_env::from_here("codex".into()), "codex");
        assert!(found.is_file());
    }

    // Not on Windows: a `#!` line is a Unix way to start a script.
    #[cfg(not(windows))]
    #[test]
    fn augmented_path_lets_shebang_interpreter_resolve() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        // The real failure mode: a resolved CLI is a shebang script whose
        // interpreter is reachable ONLY via PATH (like `claude` = env node).
        let dir = std::env::temp_dir().join(format!("markdraw-clitest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let write_exec = |path: &std::path::Path, body: &str| {
            let mut f = std::fs::File::create(path).unwrap();
            f.write_all(body.as_bytes()).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let interp = dir.join("fakeinterp");
        write_exec(&interp, "#!/bin/sh\necho INTERP_OK\n");
        let cli = dir.join("fakecli");
        write_exec(&cli, "#!/usr/bin/env fakeinterp\n");
        // PATH points only at our dir: the shebang's `env fakeinterp` must resolve
        // through it for the CLI to launch at all.
        let out =
            output_when_not_busy(|| std::process::Command::new(&cli).env("PATH", &dir).output())
                .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            out.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "INTERP_OK");
    }

    /// Run a command, retrying for up to two seconds while exec fails with
    /// ETXTBSY ("Text file busy"). Linux refuses to exec a file that any
    /// process holds open for writing, and a test running in parallel that
    /// spawns a process holds the handles of a script written here for a
    /// moment: its child inherits them across the fork until its own exec.
    /// That comes from the test setup, not from the code under test. The
    /// interpreter's exec happens in the child (`env`), which reports it on
    /// stderr instead of returning the error.
    #[cfg(not(windows))]
    fn output_when_not_busy(
        mut run: impl FnMut() -> std::io::Result<std::process::Output>,
    ) -> std::io::Result<std::process::Output> {
        let mut attempts = 1;
        loop {
            let out = run();
            let busy = match &out {
                Err(e) => e.kind() == std::io::ErrorKind::ExecutableFileBusy,
                Ok(o) => {
                    !o.status.success()
                        && String::from_utf8_lossy(&o.stderr).contains("Text file busy")
                }
            };
            if !busy || attempts == 100 {
                return out;
            }
            attempts += 1;
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    // Linux only: it checks the retry above, against a refusal of Linux.
    #[cfg(target_os = "linux")]
    #[test]
    fn busy_script_runs_once_its_writer_lets_go() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("markdraw-busytest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("busy");
        let mut writer = std::fs::File::create(&script).unwrap();
        writer.write_all(b"#!/bin/sh\necho FREE\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        // While the script is open for writing, exec is refused.
        let busy = std::process::Command::new(&script).output().unwrap_err();
        assert_eq!(busy.kind(), std::io::ErrorKind::ExecutableFileBusy);

        // The writer lets go a moment later, as a forked child does at its exec.
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(writer);
        });
        let out = output_when_not_busy(|| std::process::Command::new(&script).output());
        release.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(String::from_utf8_lossy(&out.unwrap().stdout).trim(), "FREE");
    }

    #[test]
    fn parse_path_after_marker_ignores_profile_banner() {
        assert_eq!(
            parse_path_after_marker(
                "Welcome to your shell!\n__MDPATH__/opt/homebrew/bin:/usr/bin\n"
            ),
            Some("/opt/homebrew/bin:/usr/bin".to_string())
        );
        // Banner with no trailing newline before the marker.
        assert_eq!(
            parse_path_after_marker("noise__MDPATH__/a:/b"),
            Some("/a:/b".to_string())
        );
    }

    #[test]
    fn parse_path_after_marker_none_without_marker_or_value() {
        assert_eq!(parse_path_after_marker("just some output"), None);
        assert_eq!(parse_path_after_marker("__MDPATH__"), None);
        assert_eq!(parse_path_after_marker("__MDPATH__   "), None);
    }

    /// `path` starts with `folder` (so an interpreter next to the binary is
    /// found) and still has the PATH of this process and the common folders.
    fn assert_leads_and_keeps_the_search_dirs(path: &std::ffi::OsStr, folder: &str) {
        let dirs: Vec<PathBuf> = std::env::split_paths(path).collect();
        assert_eq!(dirs[0], Path::new(folder), "the binary's folder must lead");
        let own = std::env::var_os("PATH").expect("the test process has a PATH");
        for dir in std::env::split_paths(&own).filter(|dir| !dir.as_os_str().is_empty()) {
            assert!(dirs[1..].contains(&dir), "{dir:?} is missing: {dirs:?}");
        }
        // Windows has no common folders.
        #[cfg(not(windows))]
        assert!(
            dirs[1..].contains(&PathBuf::from("/opt/homebrew/bin")),
            "the common folders must follow: {dirs:?}"
        );
    }

    #[test]
    fn cli_path_env_for_prepends_binary_parent_dir() {
        let (folder, binary) = if cfg!(windows) {
            (r"C:\custom\nvm\bin", r"C:\custom\nvm\bin\claude.cmd")
        } else {
            ("/custom/nvm/bin", "/custom/nvm/bin/claude")
        };
        assert_leads_and_keeps_the_search_dirs(&cli_path_env_for(binary), folder);
    }

    #[test]
    fn cli_path_env_for_bare_name_has_no_empty_lead() {
        // A bare program name has no parent dir to prepend — must not inject an
        // empty (cwd) PATH entry.
        let path = cli_path_env_for("codex");
        let first = std::env::split_paths(&path).next().unwrap();
        assert!(!first.as_os_str().is_empty(), "empty lead entry: {path:?}");
    }

    #[test]
    fn binary_for_provider_maps_kinds() {
        assert_eq!(binary_for_provider("claude-cli").unwrap(), "claude");
        assert_eq!(binary_for_provider("codex-cli").unwrap(), "codex");
        assert_eq!(binary_for_provider("grok-cli").unwrap(), "grok");
        assert_eq!(binary_for_provider("antigravity-cli").unwrap(), "agy");
        assert!(binary_for_provider("anthropic").is_err());
    }

    #[test]
    fn build_commands_cover_grok() {
        // The probe/chat builders must accept the grok-cli kind without erroring.
        assert!(build_probe_command("grok-cli", "grok").is_ok());
        let req = CliChatRequest {
            provider: "grok-cli".to_string(),
            model: "grok-composer-2.5-fast".to_string(),
            system: None,
            messages: vec![CliMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            path_override: None,
        };
        assert!(build_chat_command(&req, "grok").is_ok());
    }

    #[test]
    fn antigravity_probe_detects_auth_state() {
        // A real reply (authenticated) → ok.
        assert!(antigravity_probe_ok("ok"));
        assert!(antigravity_probe_ok("  Here is your answer.\n"));
        // No output (crash / not installed) → not ok.
        assert!(!antigravity_probe_ok(""));
        assert!(!antigravity_probe_ok("   \n  "));
        // Auth-required / timed-out markers → not ok (agy still exits 0).
        assert!(!antigravity_probe_ok(
            "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/..."
        ));
        assert!(!antigravity_probe_ok("Error: authentication timed out."));
    }

    #[test]
    fn build_commands_cover_antigravity() {
        assert!(build_probe_command("antigravity-cli", "agy").is_ok());
        let req = CliChatRequest {
            provider: "antigravity-cli".to_string(),
            model: "Gemini 3.5 Flash (Medium)".to_string(),
            system: None,
            messages: vec![CliMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            path_override: None,
        };
        assert!(build_chat_command(&req, "agy").is_ok());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "runs as the app of the tests below"]
    async fn start_an_agent() {
        let agent = crate::child_env::testkit::fake_program();
        let request = CliChatRequest {
            provider: "claude-cli".to_string(),
            model: "m".to_string(),
            system: None,
            messages: Vec::new(),
            path_override: None,
        };
        if crate::child_env::in_appimage() {
            // A folder with a `:` cannot go in the list, which stays as it was.
            assert_eq!(cli_path_env_for("/a:b/claude"), "/usr/bin:/bin");
        }
        let mut command = match std::env::var("MD_TEST_START").unwrap().as_str() {
            "probe" => build_probe_command("claude-cli", &agent).unwrap(),
            "chat" => build_chat_command(&request, &agent).unwrap(),
            _ => {
                // The fake program is the login shell.
                assert_eq!(login_shell_path().unwrap(), "/from/the/shell");
                return;
            }
        };
        assert!(command.output().await.unwrap().status.success());
    }

    #[cfg(target_os = "linux")]
    fn an_agent_started_by(app: crate::child_env::testkit::FakeApp, start: &str) {
        let program = app.program("tool", &format!("echo '{PATH_MARKER}/from/the/shell'"));
        let packaged = app.is_packaged();
        let mut app = app.env("MD_TEST_START", start);
        if start == "shell" {
            app = app.env("SHELL", program.to_str().unwrap());
        }
        app.run("cli_agent::tests::start_an_agent", &program);
        if packaged {
            app.assert_person_environment(&program);
        } else {
            app.assert_same_environment(&program);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_login_shell_gets_the_environment_of_the_person() {
        use crate::child_env::testkit::FakeApp;
        an_agent_started_by(FakeApp::packaged(), "shell");
        an_agent_started_by(FakeApp::installed(), "shell");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_probe_of_an_agent_gets_the_environment_of_the_person() {
        use crate::child_env::testkit::FakeApp;
        an_agent_started_by(FakeApp::packaged(), "probe");
        an_agent_started_by(FakeApp::installed(), "probe");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_agent_in_a_chat_gets_the_environment_of_the_person() {
        use crate::child_env::testkit::FakeApp;
        an_agent_started_by(FakeApp::packaged(), "chat");
        an_agent_started_by(FakeApp::installed(), "chat");
    }

    // The hang (MRK-361, MRK-301): a fake assistant in place of `claude`,
    // which starts a second program that ignores SIGTERM. The tests drive
    // the commands the page uses, and look at the two by their numbers.

    /// On Windows the job object ends the program and what it started. What it
    /// started adds a line to a file every second, for at most 60: a file that
    /// stops growing is one that ended.
    #[cfg(windows)]
    mod job {
        use super::*;
        use std::sync::{Arc, Mutex};

        type Events = Arc<Mutex<Vec<CliStreamEvent>>>;

        fn batch(dir: &Path, name: &str, body: &str) -> PathBuf {
            let path = dir.join(format!("{name}.cmd"));
            std::fs::write(&path, format!("@echo off\n{body}\n").replace('\n', "\r\n")).unwrap();
            path
        }

        /// An assistant that starts another program, answers one line, and does `tail`.
        fn assistant(dir: &Path, tail: &str) -> (PathBuf, PathBuf) {
            let beat = dir.join("beat");
            let shown = beat.display();
            let started = batch(
                dir,
                "started",
                &format!("for /L %%i in (1,1,60) do (\necho x>>\"{shown}\"\nping -n 2 127.0.0.1 >nul\n)"),
            );
            let program = batch(
                dir,
                "assistant",
                &format!(
                    "start \"\" /b cmd /c \"{}\"\n:wait\nif not exist \"{shown}\" goto wait\necho first\n{tail}",
                    started.display()
                ),
            );
            (program, beat)
        }

        fn size(beat: &Path) -> u64 {
            std::fs::metadata(beat).map_or(0, |file| file.len())
        }

        /// Starts a chat, and waits until what it started writes for the second time.
        async fn start(manager: &CliStreamManager, program: PathBuf, beat: &Path) -> (tokio::task::JoinHandle<()>, Events) {
            let events = Events::default();
            let seen = events.clone();
            let channel = Channel::new(move |message| {
                if let tauri::ipc::InvokeResponseBody::Json(text) = message {
                    seen.lock().unwrap().extend(serde_json::from_str::<CliStreamEvent>(&text));
                }
                Ok(())
            });
            let stop = manager.begin("chat").unwrap();
            let manager = manager.clone();
            let chat = tokio::spawn(async move {
                let mut command = Command::new(program);
                command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
                stream_program(&manager, "chat", &mut command, stop, &channel).await;
            });
            for _ in 0..400 {
                if size(beat) > 3 {
                    return (chat, events);
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("what the assistant started never ran: {:?}", events.lock().unwrap());
        }

        async fn assert_ended(beat: &Path) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let before = size(beat);
            tokio::time::sleep(Duration::from_secs(4)).await;
            assert_eq!(size(beat), before, "what the assistant started is still going");
        }

        const STAYS: &str = "ping -n 60 127.0.0.1 >nul";

        #[tokio::test]
        async fn stop_and_a_reload_end_the_program_and_what_it_started() {
            for end in [CliStreamManager::page_reloading, |manager: &CliStreamManager| manager.cancel("chat")] {
                let dir = tempfile::tempdir().unwrap();
                let manager = CliStreamManager::default();
                let (program, beat) = assistant(dir.path(), STAYS);
                let (chat, events) = start(&manager, program, &beat).await;
                end(&manager);
                tokio::time::timeout(Duration::from_secs(10), chat).await.expect("no answer").unwrap();
                assert!(
                    matches!(events.lock().unwrap().last(), Some(CliStreamEvent::Error { message }) if message == "cancelled"),
                    "events: {:?}",
                    events.lock().unwrap()
                );
                assert_ended(&beat).await;
            }
        }

        #[tokio::test]
        async fn the_exit_ends_the_program_and_what_it_started() {
            let dir = tempfile::tempdir().unwrap();
            let manager = CliStreamManager::default();
            let (program, beat) = assistant(dir.path(), STAYS);
            let (chat, _) = start(&manager, program, &beat).await;
            let leaving = manager.clone();
            let took = std::time::Instant::now();
            std::thread::spawn(move || leaving.on_run_event(&tauri::RunEvent::Exit));
            tokio::time::timeout(Duration::from_secs(10), chat).await.expect("no answer").unwrap();
            assert!(took.elapsed() < Duration::from_secs(5), "{:?}", took.elapsed());
            assert_ended(&beat).await;
            assert!(manager.begin("later").is_none(), "a program can still start");
        }

        /// What it started keeps the output open.
        #[tokio::test]
        async fn a_program_that_ends_is_answered_and_leaves_nobody_behind() {
            for (code, is_done) in [(0, true), (3, false)] {
                let dir = tempfile::tempdir().unwrap();
                let manager = CliStreamManager::default();
                // It stays until the test saw what it started.
                let (program, beat) = assistant(dir.path(), &format!("ping -n 4 127.0.0.1 >nul\nexit {code}"));
                let (chat, events) = start(&manager, program, &beat).await;
                tokio::time::timeout(Duration::from_secs(20), chat).await.expect("no answer").unwrap();
                let events = events.lock().unwrap().clone();
                assert!(matches!(&events[0], CliStreamEvent::Line { line } if line == "first"), "events: {events:?}");
                let is_right = match events.last() {
                    Some(CliStreamEvent::Done) => is_done,
                    Some(CliStreamEvent::Error { message }) => !is_done && message == "CLI exited with exit code: 3",
                    _ => false,
                };
                assert!(is_right, "events: {events:?}");
                assert_ended(&beat).await;
            }
        }
    }

    #[cfg(unix)]
    mod hang {
        use super::*;
        use std::io::Write;
        use std::sync::{Arc, Mutex};
        use tauri::{async_runtime::block_on, test::mock_app, Manager};

        /// The fake assistant: one line, then it stays (or ends), and what it
        /// started stays too. `mode` is `stubborn`, `leaves`, `leaves-fail`,
        /// `leaves-asked` (what it started ends by SIGTERM), `leaves-open`
        /// (what it started keeps the outputs) or `flood`. The
        /// numbers go to `pids` in `place`.
        fn fake_assistant(mode: &str, place: &Path) -> PathBuf {
            std::fs::create_dir_all(place).unwrap();
            let script = place.join("assistant.sh");
            // `leaves-asked` is the only one whose helper ends by SIGTERM.
            let trap = if mode == "leaves-asked" {
                ""
            } else {
                "trap '' TERM INT HUP; "
            };
            let outputs = if mode == "leaves-open" { "" } else { " >/dev/null 2>&1" };
            let body = format!(
                "#!/bin/sh\nplace='{place}'\nmkdir -p \"$place\"\n\
                 ( {trap}echo $$ > \"$place/child.pid\"; \
                   while :; do echo x >> \"$place/child-beat\"; sleep 0.02; done ){outputs} &\n\
                 echo $$ > \"$place/leader.pid\"\n\
                 printf '%s %s' \"$$\" \"$!\" > \"$place/pids\"\n\
                 echo '{{\"type\":\"line\"}}'\n\
                 case {mode} in\n\
                   stubborn) trap '' TERM INT HUP; while :; do sleep 0.05; done ;;\n\
                   leaves | leaves-asked | leaves-open) exit 0 ;;\n\
                   leaves-fail) exit 3 ;;\n\
                   flood) head -c 200000 /dev/zero | tr '\\0' 'x' >&2; \
                     echo '{{\"type\":\"more\"}}'; exit 0 ;;\n\
                 esac\n",
                place = place.display(),
                mode = mode,
                outputs = outputs,
                trap = trap,
            );
            let mut file = std::fs::File::create(&script).unwrap();
            file.write_all(body.as_bytes()).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            script
        }

        fn start_chat(
            app: &tauri::AppHandle<tauri::test::MockRuntime>,
            script: &Path,
            call_id: &str,
        ) -> (
            std::sync::mpsc::Receiver<()>,
            Arc<Mutex<Vec<CliStreamEvent>>>,
        ) {
            let events: Arc<Mutex<Vec<CliStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
            let seen = events.clone();
            let channel = Channel::new(move |message| {
                if let tauri::ipc::InvokeResponseBody::Json(text) = message {
                    if let Ok(event) = serde_json::from_str::<CliStreamEvent>(&text) {
                        seen.lock().unwrap().push(event);
                    }
                }
                Ok(())
            });
            let request = CliChatRequest {
                provider: "claude-cli".to_string(),
                model: "fake".to_string(),
                system: None,
                messages: vec![CliMessage {
                    role: "user".to_string(),
                    content: "hi".to_string(),
                }],
                path_override: Some(script.to_str().unwrap().to_string()),
            };
            let handle = app.clone();
            let call_id = call_id.to_string();
            let (done, finished) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                block_on(cli_chat_stream(handle.state(), request, call_id, channel)).unwrap();
                let _ = done.send(());
            });
            (finished, events)
        }

        /// Waits for a chat to answer, or fails: a chat that never answers
        /// is the defect these tests look for.
        fn wait_stream(finished: &std::sync::mpsc::Receiver<()>) {
            finished
                .recv_timeout(std::time::Duration::from_secs(15))
                .expect("the chat never answered");
        }

        fn until_pids(place: &Path) -> (u32, u32) {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                if let Ok(text) = std::fs::read_to_string(place.join("pids")) {
                    let mut parts = text.split_whitespace();
                    if let (Some(leader), Some(child)) = (parts.next(), parts.next()) {
                        return (leader.parse().unwrap(), child.parse().unwrap());
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            let entries: Vec<_> = std::fs::read_dir(place)
                .map(|entries| entries.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
                .unwrap_or_default();
            panic!("the fake assistant never ran in {} ({entries:?})", place.display());
        }

        fn alive(pid: u32) -> bool {
            // SAFETY: signal 0 asks only; nothing is sent.
            unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
        }

        fn until_gone(pid: u32, what: &str) {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while alive(pid) {
                assert!(std::time::Instant::now() < deadline, "{what} is still alive");
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }

        /// Nothing of a chat is left: by its numbers when it wrote them, and
        /// by its beat when it did not get that far. The end may have come
        /// before the program wrote its numbers.
        fn assert_nothing_left(place: &Path) {
            std::thread::sleep(std::time::Duration::from_millis(1_500));
            if let Ok(text) = std::fs::read_to_string(place.join("pids")) {
                for pid in text.split_whitespace() {
                    until_gone(pid.parse().unwrap(), "a program of the chat");
                }
            }
            let beat = || {
                std::fs::metadata(place.join("child-beat")).map_or(0, |file| file.len())
            };
            let before = beat();
            std::thread::sleep(std::time::Duration::from_millis(300));
            assert_eq!(beat(), before, "what it started is still going");
        }

        fn app() -> tauri::AppHandle<tauri::test::MockRuntime> {
            let app = mock_app();
            app.manage(CliStreamManager::default());
            app.handle().clone()
        }

        fn manager(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> CliStreamManager {
            app.state::<CliStreamManager>().inner().clone()
        }

        fn cancel(app: &tauri::AppHandle<tauri::test::MockRuntime>, call_id: &str) {
            block_on(cli_chat_cancel(app.state(), call_id.to_string())).unwrap();
        }

        fn has_done(events: &Arc<Mutex<Vec<CliStreamEvent>>>) -> bool {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, CliStreamEvent::Done))
        }

        fn has_error(events: &Arc<Mutex<Vec<CliStreamEvent>>>, message: &str) -> bool {
            events.lock().unwrap().iter().any(|e| matches!(
                e,
                CliStreamEvent::Error { message: got } if got == message
            ))
        }

        /// [E3] Stop ends the program and what it started, and the chat is
        /// answered at once: the ending runs on after the answer.
        #[test]
        fn stop_ends_the_program_and_what_it_started_at_once() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("stubborn", &place);
            let (thread, events) = start_chat(&app, &script, "stop");
            let (leader, child) = until_pids(&place);
            assert!(alive(leader) && alive(child));
            let answered = std::time::Instant::now();
            cancel(&app, "stop");
            wait_stream(&thread);
            assert!(
                answered.elapsed() < std::time::Duration::from_millis(500),
                "the answer waited for the program to be gone: {:?}",
                answered.elapsed()
            );
            assert!(has_error(&events, "cancelled"), "events: {:?}", events.lock().unwrap());
            until_gone(leader, "the leader");
            until_gone(child, "what it started");
        }

        /// [E1] The exit comes right after a "Stop": it still waits for the
        /// program, which nobody else would end once the app is gone.
        #[test]
        fn the_exit_right_after_a_stop_leaves_nobody_behind() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("stubborn", &place);
            let (thread, _) = start_chat(&app, &script, "stop-exit");
            let (leader, child) = until_pids(&place);
            cancel(&app, "stop-exit");
            wait_stream(&thread);
            assert!(alive(child), "it ended before the exit: this proves nothing");
            manager(&app).on_run_event(&tauri::RunEvent::Exit);
            // What was killed does nothing more, although its number can still
            // be seen for a moment. Not waited for, it goes on for half a second.
            let beat = || std::fs::metadata(place.join("child-beat")).unwrap().len();
            let before = beat();
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert_eq!(beat(), before, "the exit did not wait");
            until_gone(leader, "the leader");
            until_gone(child, "what it started");
        }

        /// [E1] The person leaves the app during an answer: the program and
        /// what it started are gone a few seconds later, and no other one
        /// starts.
        #[test]
        fn the_exit_ends_the_program_and_what_it_started() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("stubborn", &place);
            let (thread, events) = start_chat(&app, &script, "exit");
            let (leader, child) = until_pids(&place);
            assert!(alive(leader) && alive(child));
            let start = std::time::Instant::now();
            manager(&app).on_run_event(&tauri::RunEvent::Exit);
            assert!(start.elapsed() < std::time::Duration::from_secs(4), "{:?}", start.elapsed());
            wait_stream(&thread);
            assert!(has_error(&events, "cancelled"));
            until_gone(leader, "the leader");
            until_gone(child, "what it started");
            // Nothing starts any more.
            let (thread, events) = start_chat(&app, &script, "after-exit");
            wait_stream(&thread);
            assert!(has_error(&events, "the app is leaving"));
        }

        /// [E2] The page loads again during an answer: the programs of the
        /// old page end, with what they started; the new page's do not.
        #[test]
        fn the_reload_ends_the_old_page_and_not_the_new_one() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let first_place = folder.path().join("first");
            let first = fake_assistant("stubborn", &first_place);
            let (thread, events) = start_chat(&app, &first, "reload-first");
            let (leader, child) = until_pids(&first_place);
            assert!(alive(leader) && alive(child));
            manager(&app).page_reloading();
            wait_stream(&thread);
            assert!(has_error(&events, "cancelled"));
            until_gone(leader, "the leader");
            until_gone(child, "what it started");
            // The same chat arrives again once its program is gone (MRK-177).
            let again_place = folder.path().join("again");
            let again = fake_assistant("leaves", &again_place);
            let (thread, events) = start_chat(&app, &again, "reload-first");
            wait_stream(&thread);
            assert!(has_error(&events, "the app is leaving"));
            assert!(!again_place.join("leader.pid").exists(), "the chat started another program");
            let second_place = folder.path().join("second");
            let second = fake_assistant("stubborn", &second_place);
            let (thread, _) = start_chat(&app, &second, "reload-second");
            let (leader, child) = until_pids(&second_place);
            std::thread::sleep(std::time::Duration::from_millis(600));
            assert!(alive(leader) && alive(child), "the new page's program ended");
            cancel(&app, "reload-second");
            wait_stream(&thread);
            until_gone(leader, "the leader");
            until_gone(child, "what it started");
        }

        /// [E4] A program that ends by itself leaves nobody behind, and the
        /// answer still ends as before.
        #[test]
        fn a_program_that_ends_leaves_nobody_behind() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves", &place);
            let (thread, events) = start_chat(&app, &script, "leaves");
            let (_, child) = until_pids(&place);
            wait_stream(&thread);
            assert!(has_done(&events), "events: {:?}", events.lock().unwrap());
            until_gone(child, "what it started");
        }

        /// [E4] What the program started keeps its outputs open: the answer
        /// ends with the program, and not with the last one that can write.
        #[test]
        fn a_program_that_ends_is_answered_although_its_output_stays_open() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves-open", &place);
            let (thread, events) = start_chat(&app, &script, "leaves-open");
            let (_, child) = until_pids(&place);
            wait_stream(&thread);
            assert!(has_done(&events), "events: {:?}", events.lock().unwrap());
            assert!(events.lock().unwrap().iter().any(|e| matches!(e, CliStreamEvent::Line { .. })));
            until_gone(child, "what it started");
        }

        /// [E4] The same, by one that left the group and keeps the error
        /// output: it is not ours to end, and the answer does not wait for it.
        #[cfg(target_os = "linux")]
        #[test]
        fn a_program_that_ends_is_answered_although_another_group_has_its_error_output() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let script = folder.path().join("assistant.sh");
            std::fs::write(&script, "#!/bin/sh\nsetsid sleep 20 >/dev/null &\necho '{}'\nsleep 0.2\nexit 0\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            let start = std::time::Instant::now();
            let (thread, events) = start_chat(&app, &script, "other-group");
            wait_stream(&thread);
            assert!(start.elapsed() < std::time::Duration::from_secs(10), "{:?}", start.elapsed());
            assert!(has_done(&events), "events: {:?}", events.lock().unwrap());
        }

        fn assistant_of(folder: &Path, body: &str) -> PathBuf {
            let script = folder.join("assistant.sh");
            std::fs::write(&script, format!("#!/bin/sh\n{body}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            script
        }

        fn lines_of(events: &Arc<Mutex<Vec<CliStreamEvent>>>) -> Vec<String> {
            let events = events.lock().unwrap();
            let line = |event: &CliStreamEvent| match event {
                CliStreamEvent::Line { line } => Some(line.clone()),
                _ => None,
            };
            events.iter().filter_map(line).collect()
        }

        /// [E4] A line of 1 MB that comes in pieces, more than half a second
        /// from its start to its end, after the program itself ended.
        #[test]
        fn a_long_line_that_comes_slowly_is_not_cut() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let script = assistant_of(
                folder.path(),
                "( i=0; while [ $i -lt 16 ]; do head -c 65536 /dev/zero | tr '\\0' 'x'; \
                 sleep 0.08; i=$((i+1)); done; echo ) &\necho first",
            );
            let (thread, events) = start_chat(&app, &script, "long-line");
            wait_stream(&thread);
            let lengths: Vec<usize> = lines_of(&events).iter().map(String::len).collect();
            assert!(lengths.iter().sum::<usize>() >= 16 * 65536, "lines of {lengths:?}");
            assert!(has_done(&events));
        }

        /// [E4] What the program started writes for ever: the answer still ends.
        #[test]
        fn a_program_that_ends_is_answered_although_its_output_goes_on() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let script = assistant_of(
                folder.path(),
                "( while :; do echo more; sleep 0.05; done ) &\necho first",
            );
            let (thread, events) = start_chat(&app, &script, "goes-on");
            wait_stream(&thread);
            assert!(has_done(&events));
        }

        /// [E4] Lines as the reader of before gave them: with a letter of two
        /// bytes cut in the middle, the end of Windows, and a last one without end.
        #[test]
        fn the_lines_come_whole() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let script = assistant_of(
                folder.path(),
                "printf 'a\\303'; sleep 0.1; printf '\\251\\n\\nb\\r\\nlast'",
            );
            let (thread, events) = start_chat(&app, &script, "whole");
            wait_stream(&thread);
            assert_eq!(lines_of(&events), ["aé", "", "b", "last"]);
            assert!(has_done(&events));
        }

        /// [E7] Once the program was collected its number can be of another one.
        #[test]
        fn nothing_is_signalled_after_a_program_that_ended_was_collected() {
            static KILLS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            fn count(_group: libc::pid_t) {
                KILLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            block_on(async {
                let mut command = Command::new("true");
                ProcessTree::configure(&mut command);
                let mut tree = ProcessTree::with_killpg(count);
                let mut child = command.spawn().unwrap();
                tree.attach(&child).unwrap();
                assert!(end_natural(&mut tree, &mut child).await.unwrap().success());
            });
            assert_eq!(KILLS.load(std::sync::atomic::Ordering::SeqCst), 0);
        }

        /// [E4] The same, with an error code.
        #[test]
        fn a_program_that_ends_with_an_error_leaves_nobody_behind() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves-fail", &place);
            let (thread, events) = start_chat(&app, &script, "leaves-fail");
            let (_, child) = until_pids(&place);
            wait_stream(&thread);
            assert!(
                events
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|e| matches!(e, CliStreamEvent::Error { message } if message.contains("exit status: 3"))),
                "events: {:?}",
                events.lock().unwrap()
            );
            until_gone(child, "what it started");
        }

        /// [E6] A program that writes a lot in its error output does not
        /// stop: the output is read from the start.
        #[test]
        fn a_lot_of_error_output_does_not_stop_the_program() {
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("flood", &place);
            let (thread, events) = start_chat(&app, &script, "flood");
            wait_stream(&thread);
            assert!(has_done(&events), "events: {:?}", events.lock().unwrap());
        }

        /// [E5] After a cancel nothing starts. There is no such program: an
        /// attempt to start it would answer with that.
        #[test]
        fn a_cancel_before_the_start_starts_nothing() {
            let app = app();
            let manager = manager(&app);
            let stop = manager.begin("nothing").unwrap();
            manager.cancel("nothing");
            let events: Arc<Mutex<Vec<CliStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
            let seen = events.clone();
            let channel = Channel::new(move |message| {
                if let tauri::ipc::InvokeResponseBody::Json(text) = message {
                    seen.lock().unwrap().extend(serde_json::from_str::<CliStreamEvent>(&text));
                }
                Ok(())
            });
            let mut cmd = Command::new("/no/such/program");
            block_on(stream_program(&manager, "nothing", &mut cmd, stop, &channel));
            let events = events.lock().unwrap();
            assert!(
                matches!(&events[..], [CliStreamEvent::Error { message }] if message == "cancelled"),
                "events: {events:?}"
            );
            assert!(manager.calls.borrow().calls.is_empty());
        }

        /// [E5] The cancel comes before the program starts (after the
        /// registration): nothing of it is left.
        #[test]
        fn a_cancel_before_the_start_ends_the_program() {
            let app = app();
            let manager = manager(&app);
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("stubborn", &place);
            let stop = manager.begin("before").unwrap();
            manager.cancel("before");
            let events: Arc<Mutex<Vec<CliStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
            let seen = events.clone();
            let channel = Channel::new(move |message| {
                if let tauri::ipc::InvokeResponseBody::Json(text) = message {
                    if let Ok(event) = serde_json::from_str::<CliStreamEvent>(&text) {
                        seen.lock().unwrap().push(event);
                    }
                }
                Ok(())
            });
            let request = CliChatRequest {
                provider: "claude-cli".to_string(),
                model: "fake".to_string(),
                system: None,
                messages: vec![CliMessage {
                    role: "user".to_string(),
                    content: "hi".to_string(),
                }],
                path_override: Some(script.to_str().unwrap().to_string()),
            };
            let mut cmd = build_chat_command(&request, &script.to_string_lossy()).unwrap();
            block_on(stream_program(&manager, "before", &mut cmd, stop, &channel));
            assert!(has_error(&events, "cancelled"));
            assert_nothing_left(&place);
            assert!(manager.calls.borrow().calls.is_empty());
        }

        /// [E5] The cancel comes while the program starts: registered, but
        /// the program is still starting. Whatever the order, the program
        /// is gone and the chat is answered.
        #[test]
        fn a_cancel_while_it_starts_ends_the_program() {
            for _ in 0..5 {
                let app = app();
                let folder = tempfile::tempdir().unwrap();
                let place = folder.path().join("run");
                let script = fake_assistant("stubborn", &place);
                let (thread, events) = start_chat(&app, &script, "during");
                // Cancel as soon as it is registered, before it reads.
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                while !manager(&app).calls.borrow().calls.contains_key("during") {
                    assert!(std::time::Instant::now() < deadline, "never registered");
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                cancel(&app, "during");
                wait_stream(&thread);
                assert!(has_error(&events, "cancelled"));
                assert_nothing_left(&place);
            }
        }

        /// [E7] A program the app did not start is never signalled: a
        /// stubborn program in its own group keeps going while a chat ends.
        #[cfg(target_os = "linux")]
        #[test]
        fn a_program_the_app_did_not_start_is_not_signalled() {
            use std::os::unix::process::CommandExt;
            let app = app();
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves", &place);
            let outside = folder.path().join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            let mut other = crate::child_env::command("/bin/sh")
                .args([
                    "-c",
                    &format!(
                        "trap '' TERM; while :; do echo x >> '{}'; sleep 0.02; done",
                        outside.join("beat").display()
                    ),
                ])
                .process_group(0)
                .spawn()
                .unwrap();
            let beats = |place: &Path| {
                std::fs::metadata(place.join("beat")).map_or(0, |file| file.len())
            };
            let before = beats(&outside);
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert!(beats(&outside) > before, "the outside program never ran");
            let (thread, events) = start_chat(&app, &script, "outside");
            wait_stream(&thread);
            assert!(has_done(&events));
            let before = beats(&outside);
            std::thread::sleep(std::time::Duration::from_millis(300));
            assert!(beats(&outside) > before, "the outside program was signalled");
            // Only this test's program: its own group.
            unsafe {
                libc::killpg(other.id() as libc::pid_t, libc::SIGKILL);
            }
            let _ = other.wait();
        }

        /// [E3] `end_tree` ends the program and what it started. The tree
        /// is still held here, so the drop cannot do it for the test.
        #[tokio::test]
        async fn end_tree_ends_the_program_and_what_it_started() {
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("stubborn", &place);
            let mut command = build_chat_command(
                &CliChatRequest {
                    provider: "claude-cli".to_string(),
                    model: "fake".to_string(),
                    system: None,
                    messages: vec![],
                    path_override: Some(script.to_str().unwrap().to_string()),
                },
                &script.to_string_lossy(),
            )
            .unwrap();
            ProcessTree::configure(&mut command);
            let mut tree = ProcessTree::new().unwrap();
            let mut child = command.spawn().unwrap();
            tree.attach(&child).unwrap();
            let (leader, child_pid) = until_pids(&place);
            assert!(end_tree(&mut tree, &mut child, ASKED, MARGIN).await.is_ok());
            until_gone(leader, "the leader");
            until_gone(child_pid, "what it started");
        }

        /// [E4] `end_natural` ends what a program that ended left behind,
        /// and keeps its exit status. The tree is still held here.
        #[tokio::test]
        async fn end_natural_ends_what_a_program_left_behind() {
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves", &place);
            let mut command = build_chat_command(
                &CliChatRequest {
                    provider: "claude-cli".to_string(),
                    model: "fake".to_string(),
                    system: None,
                    messages: vec![],
                    path_override: Some(script.to_str().unwrap().to_string()),
                },
                &script.to_string_lossy(),
            )
            .unwrap();
            ProcessTree::configure(&mut command);
            let mut tree = ProcessTree::new().unwrap();
            let mut child = command.spawn().unwrap();
            tree.attach(&child).unwrap();
            let (_, child_pid) = until_pids(&place);
            let status = end_natural(&mut tree, &mut child).await.unwrap();
            assert!(status.success());
            until_gone(child_pid, "what it started");
        }

        /// [E7] Once the leader was collected, its group is never signalled:
        /// the number may be another program's by then. What it left behind
        /// ends by SIGTERM, so a stray ask would take it too.
        #[tokio::test]
        async fn end_tree_signals_nothing_after_the_leader_was_collected() {
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("run");
            let script = fake_assistant("leaves-asked", &place);
            let mut command = build_chat_command(
                &CliChatRequest {
                    provider: "claude-cli".to_string(),
                    model: "fake".to_string(),
                    system: None,
                    messages: vec![],
                    path_override: Some(script.to_str().unwrap().to_string()),
                },
                &script.to_string_lossy(),
            )
            .unwrap();
            ProcessTree::configure(&mut command);
            let mut tree = ProcessTree::new().unwrap();
            let mut child = command.spawn().unwrap();
            tree.attach(&child).unwrap();
            let (leader, helper) = until_pids(&place);
            assert!(crate::process_tree::leader_exited_blocking(leader as _));
            // Somebody else collects it: the group id proves nothing any more.
            assert!(child.wait().await.unwrap().success());
            let _ = end_tree(&mut tree, &mut child, ASKED, MARGIN).await;
            // A shell answers a signal only when its `sleep` ends.
            std::thread::sleep(std::time::Duration::from_millis(300));
            let still_there = alive(helper);
            // Clean up whatever the end left, even when it is the defect.
            unsafe {
                libc::kill(helper as libc::pid_t, libc::SIGKILL);
            }
            assert!(still_there, "what it started was signalled after the leader was collected");
        }
    }
}
