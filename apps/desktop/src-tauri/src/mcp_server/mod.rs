//! Read-only external MCP server. Separate from the embedded MCP client.
//! Only the running app owns authorization; the stdio process never reads
//! workspace contents and never starts Tauri.
//!
//! The app side also answers three live-state tools (open tabs, active
//! document, selection) by asking the `main` webview (see `state`), and keeps
//! the user's choice on masking secrets (see `settings`).
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::{RequestContext, RoleServer},
    ErrorData, ServerHandler, ServiceExt,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;

mod approval;
mod confined;
mod disk;
mod scrub;
mod settings;
mod state;
mod window;

pub use approval::mcp_approval_respond;
pub use settings::{mcp_server_get_settings, mcp_server_set_settings};
pub use state::mcp_state_respond;
pub(crate) use window::system_locale;
pub use window::{tauri_confirm, tauri_main, Confirm, MainEmitter};

/// Windows: open `parts` under the canonical `root` through a chain of
/// directory handles (`confined`): the volume and every component are opened
/// with `FILE_OPEN_REPARSE_POINT` (never followed) and refused when their
/// attributes say reparse point, so no I/O reaches a link's target before the
/// caller confirms the handle's final path. `root` must be a verbatim disk
/// path (`\\?\C:\...`); anything else is refused.
#[cfg(windows)]
pub(crate) fn open_confined(root: &Path, parts: &[&str]) -> io::Result<std::fs::File> {
    let root = confined::root(root)?;
    confined::open(&root, parts)
}

const MAX_FRAME: usize = 64 * 1024;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
pub const NOT_RUNNING: &str = "Markdraw is not running; open it and try again";

fn build_identity(debug: bool) -> &'static str {
    if debug {
        "app.markdraw-dev"
    } else {
        "app.markdraw"
    }
}
fn identity() -> &'static str {
    build_identity(cfg!(debug_assertions))
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid MCP IPC frame")
}
fn random_id() -> io::Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("MCP session entropy unavailable"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RootInput {
    pub name: String,
    pub path: PathBuf,
}

struct Root {
    id: String,
    name: String,
    path: PathBuf,
}
#[derive(Default)]
pub struct Registry {
    roots: RwLock<Vec<Root>>,
    cursors: disk::Cursors,
    policy: settings::Policy,
    window: window::Window,
    bridge: state::Bridge,
    work: state::Work,
    approvals: approval::Gate,
    tab_ids: state::TabIds,
    confirm: window::Confirmer,
}
impl Registry {
    /// Load the user's settings; call before the endpoint starts accepting.
    pub fn configure(&self, config_dir: &Path) {
        self.policy.configure(config_dir.join(settings::FILE_NAME));
    }
    /// Connect the registry to the `main` webview (events go to it, only it
    /// may answer).
    pub fn attach_window(&self, emitter: Arc<dyn MainEmitter>) {
        self.window.attach(emitter);
    }
    /// Connect the native confirmation of the one change that lowers the
    /// server's protection (masking off). Without it that change is refused.
    pub fn attach_confirm(&self, confirm: Arc<dyn Confirm>) {
        self.confirm.attach(confirm);
    }
    /// The page is reloading: requests waiting for it fail now, and a
    /// confirmation still open from the old page grants nothing.
    pub fn page_reloading(&self) {
        self.policy.page_reloading();
        self.bridge.cancel_all();
        self.approvals.cancel_all(&self.window);
    }
    /// The app is closing.
    pub fn shutdown(&self) {
        self.bridge.close();
        self.approvals.close(&self.window);
    }
    pub fn replace(&self, inputs: Vec<RootInput>) -> io::Result<()> {
        if inputs.len() > 256
            || inputs.iter().any(|root| {
                !root.path.is_absolute()
                    || root.name.is_empty()
                    || root.name.len() > 512
                    || root.name.contains(['/', '\\', '\0'])
            })
        {
            return Err(invalid());
        }
        let mut roots = self
            .roots
            .write()
            .map_err(|_| io::Error::other("MCP registry unavailable"))?;
        let mut next = Vec::with_capacity(inputs.len());
        for input in inputs {
            if next.iter().any(|root: &Root| root.path == input.path) {
                return Err(invalid());
            }
            let id = match roots.iter().find(|root| root.path == input.path) {
                Some(root) => root.id.clone(),
                None => random_id()?,
            };
            next.push(Root {
                id,
                name: input.name,
                path: input.path,
            });
        }
        // Hold the write lock over both ID reconciliation and replacement;
        // a read after the command returns cannot see a closed root.
        // Use the largest request ID and the actual escaped JSON envelope.
        // IDs are fixed-length session identifiers; names may expand sixfold.
        let response = Response {
            id: u64::MAX,
            result: Some(Self::list_roots(&next, false)),
        };
        if serde_json::to_vec(&response).map_err(|_| invalid())?.len() > MAX_RESPONSE {
            return Err(invalid());
        }
        self.cursors
            .retain_roots(&next.iter().map(|r| r.id.clone()).collect::<Vec<_>>());
        *roots = next;
        Ok(())
    }
    /// Whether `is` holds for one of the open folders, by the path that the page
    /// registered. Nothing on the disk is looked at.
    pub fn any_open_folder(&self, is: impl Fn(&Path) -> bool) -> bool {
        let roots = self.roots.read();
        roots.is_ok_and(|roots| roots.iter().any(|root| is(&root.path)))
    }
    /// Run `f` with the canonical path of the open root whose registered path
    /// is EXACTLY `received` (string equality with what the frontend
    /// registered). `f` (which opens the file) runs holding the registry read
    /// guard: a `replace` that closes the root waits until `f` returns, so `f`
    /// never starts after a confirmed close.
    ///
    /// `received` is matched BEFORE any filesystem access: a string that is
    /// not registered (a UNC path, a link or `..` spelling of a registered
    /// root, an ancestor, a sibling prefix) returns `None` without touching
    /// the disk. Only the registered path is canonicalized (the user may have
    /// opened the folder through a link); a root that has vanished from disk
    /// gives `None`. Canonicalizing can be slow, so it runs with NO lock held
    /// (a workspace change is never held up by it); the root is then looked up
    /// again under the guard by the same registration (id and spelling), and a
    /// root closed in between, even one reopened with the same spelling, gives
    /// `None`. The
    /// guard is NOT held while the caller reads bytes, only until `f` returns.
    pub fn with_root<T>(&self, received: &str, f: impl FnOnce(&Path) -> T) -> Option<T> {
        self.with_root_resolved(received, |path| std::fs::canonicalize(path).ok(), f)
    }
    fn with_root_resolved<T>(
        &self,
        received: &str,
        resolve: impl FnOnce(&Path) -> Option<PathBuf>,
        f: impl FnOnce(&Path) -> T,
    ) -> Option<T> {
        let wanted = std::ffi::OsStr::new(received);
        // The registration (its id, minted when the folder was opened) and its
        // spelling: closing a folder and opening the same spelling again gives
        // a new id, so the second look below can tell them apart.
        let (id, registered) = {
            let roots = self.roots.read().ok()?;
            let root = roots.iter().find(|root| root.path.as_os_str() == wanted)?;
            (root.id.clone(), root.path.clone())
        };
        let canonical = resolve(&registered)?;
        let roots = self.roots.read().ok()?;
        roots
            .iter()
            .find(|root| root.id == id && root.path.as_os_str() == wanted)?;
        Some(f(&canonical))
    }
    fn list(&self) -> io::Result<Value> {
        let mask = self.policy.mask();
        let roots = self
            .roots
            .read()
            .map_err(|_| io::Error::other("MCP registry unavailable"))?;
        Ok(Self::list_roots(&roots, mask))
    }
    fn list_roots(roots: &[Root], mask: bool) -> Value {
        json!({"roots": roots.iter().map(|root| json!({"id":root.id,"name":scrub::text(mask, &root.name)})).collect::<Vec<_>>()})
    }
}

#[tauri::command]
pub async fn mcp_set_roots<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    roots: Vec<RootInput>,
    registry: tauri::State<'_, Arc<Registry>>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Could not update MCP workspaces".into());
    }
    let registry = registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || registry.replace(roots))
        .await
        .map_err(|_| "Could not update MCP workspaces".to_string())?
        .map_err(|_| "Could not update MCP workspaces".into())
}

async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> io::Result<Vec<u8>> {
    read_frame_limit(reader, MAX_FRAME).await
}
async fn read_frame_limit<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    limit: usize,
) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "MCP IPC closed",
            ));
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.unwrap_or(available.len());
        if bytes.len() + count > limit {
            return Err(invalid());
        }
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(bytes);
        }
    }
}
async fn timed_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    duration: Duration,
) -> io::Result<Vec<u8>> {
    tokio::time::timeout(duration, read_frame(reader))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "MCP IPC request timed out"))?
}
async fn receive<R: AsyncBufRead + Unpin, T: serde::de::DeserializeOwned>(
    reader: &mut R,
) -> io::Result<T> {
    serde_json::from_slice(&timed_frame(reader, REQUEST_TIMEOUT).await?).map_err(|_| invalid())
}
async fn receive_response<R: AsyncBufRead + Unpin>(reader: &mut R) -> io::Result<Response> {
    let bytes = tokio::time::timeout(REQUEST_TIMEOUT, read_frame_limit(reader, MAX_RESPONSE))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "MCP IPC request timed out"))??;
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}
async fn send<W: AsyncWrite + Unpin, T: Serialize>(writer: &mut W, value: &T) -> io::Result<()> {
    send_limit(writer, value, MAX_FRAME).await
}
async fn send_response<W: AsyncWrite + Unpin>(writer: &mut W, value: &Response) -> io::Result<()> {
    send_limit(writer, value, MAX_RESPONSE).await
}
async fn send_limit<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
    limit: usize,
) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| invalid())?;
    if bytes.len() > limit {
        return Err(invalid());
    }
    bytes.push(b'\n');
    tokio::time::timeout(REQUEST_TIMEOUT, async {
        writer.write_all(&bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "MCP IPC request timed out"))?
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Auth {
    id: u64,
    token: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u64,
    method: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    arguments: Value,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Response {
    id: u64,
    result: Option<Value>,
}

fn valid_token(candidate: &str, expected: &str) -> bool {
    fn valid(value: &str) -> bool {
        value.len() == 64
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }
    valid(candidate)
        && valid(expected)
        && bool::from(candidate.as_bytes().ct_eq(expected.as_bytes()))
}

async fn handle_connection<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    registry: Arc<Registry>,
    token: &str,
) -> io::Result<()> {
    let mut stream = BufReader::new(stream);
    let auth: Auth = receive(&mut stream).await?;
    if auth.id != 0 || !valid_token(&auth.token, token) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "MCP authentication failed",
        ));
    }
    send_response(
        &mut stream,
        &Response {
            id: 0,
            result: Some(json!({})),
        },
    )
    .await?;
    let mut last_id = 0;
    loop {
        let request: Request = receive(&mut stream).await?;
        // Strictly increasing IDs bound replay memory for arbitrary sessions.
        if request.id <= last_id {
            return Err(invalid());
        }
        last_id = request.id;
        let result = if state::TOOLS.contains(&request.method.as_str()) {
            registry
                .state(&request.method, request.arguments)
                .await
                .unwrap_or_else(|message| json!({"mcp_error":message}))
        } else if request.method == "list_workspaces" {
            if !request.arguments.is_null() && request.arguments != json!({}) {
                json!({"mcp_error":"invalid arguments"})
            } else {
                registry.list()?
            }
        } else {
            let registry = registry.clone();
            tokio::task::spawn_blocking(move || registry.disk(&request.method, request.arguments))
                .await
                .map_err(|_| invalid())?
                .unwrap_or_else(|message| json!({"mcp_error":message}))
        };
        send_response(
            &mut stream,
            &Response {
                id: request.id,
                result: Some(result),
            },
        )
        .await?;
    }
}

#[cfg(unix)]
async fn accept_loop(listener: tokio::net::UnixListener, registry: Arc<Registry>, token: String) {
    let limit = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let mut tasks = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = match accepted { Ok(value) => value, Err(_) => break };
                let permit = match limit.clone().try_acquire_owned() { Ok(permit) => permit, Err(_) => continue };
                let registry = registry.clone();
                let token = token.clone();
                tasks.spawn(async move {
                    let _permit = permit;
                    // Bad/closed peers are deliberately disconnected, without
                    // logging their frames or session credentials.
                    let _ = handle_connection(stream, registry, &token).await;
                });
            },
            _ = tasks.join_next(), if !tasks.is_empty() => (),
        }
    }
}

pub struct AppEndpoint(platform::Endpoint);
impl AppEndpoint {
    pub fn start(registry: Arc<Registry>) -> io::Result<Self> {
        // Tauri calls setup on its main thread, outside a Tokio task.
        let runtime = tauri::async_runtime::handle();
        let _entered = runtime.inner().enter();
        let directory = platform::default_directory()?;
        platform::prepare_parent(&directory)?;
        platform::Endpoint::start(&directory, registry).map(Self)
    }
}
impl AppEndpoint {
    pub fn stop(self) {
        drop(self.0);
    }
}

#[derive(Clone)]
struct Proxy {
    directory: PathBuf,
    limit: Arc<tokio::sync::Semaphore>,
}
impl Proxy {
    fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            limit: Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS)),
        }
    }
    async fn call(&self) -> io::Result<Value> {
        self.call_named("list_workspaces", Value::Null).await
    }
    async fn call_named(&self, method: &str, arguments: Value) -> io::Result<Value> {
        let _permit = self
            .limit
            .try_acquire()
            .map_err(|_| io::Error::new(io::ErrorKind::WouldBlock, "Too many MCP requests"))?;
        tokio::time::timeout(REQUEST_TIMEOUT, async {
            let (stream, token) = platform::connect(&self.directory).await?;
            let mut stream = BufReader::new(stream);
            send(&mut stream, &Auth { id: 0, token }).await?;
            let authenticated = receive_response(&mut stream).await?;
            if authenticated.id != 0 {
                return Err(invalid());
            }
            send(
                &mut stream,
                &Request {
                    id: 1,
                    method: method.into(),
                    arguments,
                },
            )
            .await?;
            let response = receive_response(&mut stream).await?;
            if response.id != 1 {
                return Err(invalid());
            }
            response.result.ok_or_else(invalid)
        })
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "MCP IPC request timed out"))?
    }
}
impl ServerHandler for Proxy {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_instructions("Read-only access to workspaces open in Markdraw, and to what is open in its window (tabs, the active document, the selection).")
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut tool = Tool::new(
            "list_workspaces",
            "List the workspaces currently open in Markdraw",
            json!({"type":"object","properties":{},"additionalProperties":false})
                .as_object()
                .unwrap()
                .clone(),
        );
        tool.annotations = Some(rmcp::model::ToolAnnotations::new().read_only(true));
        Ok(ListToolsResult {
            tools: {
                let mut tools = vec![tool];
                for (name, properties, required) in [
                    (
                        "list_files",
                        json!({"root_id":{"type":"string"},"path":{"type":"string","minLength":1},"cursor":{"type":"string"}}),
                        json!(["root_id"]),
                    ),
                    (
                        "read_file",
                        json!({"root_id":{"type":"string"},"path":{"type":"string","minLength":1},"start_line":{"type":"integer","minimum":1},"end_line":{"type":"integer","minimum":1}}),
                        json!(["root_id", "path"]),
                    ),
                    (
                        "search_workspace",
                        json!({"root_id":{"type":"string"},"query":{"type":"string","minLength":1},"cursor":{"type":"string"}}),
                        json!(["root_id", "query"]),
                    ),
                ] {
                    let mut tool = Tool::new(name, "Read disk contents of an open workspace; secrets are masked unless the user turned masking off in Markdraw's settings", json!({"type":"object","properties":properties,"required":required,"additionalProperties":false}).as_object().unwrap().clone());
                    tool.annotations = Some(rmcp::model::ToolAnnotations::new().read_only(true));
                    tools.push(tool);
                }
                for (name, description) in [
                    ("list_open_tabs", "List the tabs open in Markdraw, by pane; files outside the open workspaces are named without a location, and a draft (no file) has file null"),
                    ("get_active_document", "Get the document in Markdraw's active tab, including unsaved edits (up to 1 MiB); a file outside the open workspaces, or a draft with no file, is named (file.outsideRoots true) and its text is not returned"),
                    ("get_selection", "Get the text selected in Markdraw's active pane, editor or preview (up to 256 KiB), or null; the selection in a file outside the open workspaces, or in a draft with no file, is not returned (file.outsideRoots true), and neither is one in a document above 1 MiB (the call fails as unavailable)"),
                ] {
                    let mut tool = Tool::new(name, format!("{description}; secrets are masked unless the user turned masking off in Markdraw's settings"), json!({"type":"object","properties":{},"additionalProperties":false}).as_object().unwrap().clone());
                    tool.annotations = Some(rmcp::model::ToolAnnotations::new().read_only(true));
                    tools.push(tool);
                }
                tools
            },
            ..Default::default()
        })
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let name = request.name.as_ref();
        let live = state::TOOLS.contains(&name);
        let known = live
            || [
                "list_workspaces",
                "list_files",
                "read_file",
                "search_workspace",
            ]
            .contains(&name);
        if !known
            || ((name == "list_workspaces" || live)
                && request
                    .arguments
                    .as_ref()
                    .is_some_and(|args| !args.is_empty()))
            || request.input_responses.is_some()
            || request.request_state.is_some()
        {
            return Err(ErrorData::invalid_params(
                "Unknown tool or invalid arguments",
                None,
            ));
        }
        self.call_named(
            &request.name,
            request
                .arguments
                .map(Value::Object)
                .unwrap_or_else(|| json!({})),
        )
        .await
        .map(|result| {
            CallToolResponse::Complete(
                if let Some(message) = result.get("mcp_error").and_then(Value::as_str) {
                    CallToolResult::error(vec![rmcp::model::ContentBlock::text(message)])
                } else {
                    CallToolResult::structured(result)
                },
            )
        })
        .map_err(|error| {
            let message = match error.kind() {
                io::ErrorKind::TimedOut if request.name == "read_file" => "timed out",
                io::ErrorKind::TimedOut => "Markdraw request timed out; try again",
                io::ErrorKind::WouldBlock => "Too many Markdraw requests; try again",
                _ => NOT_RUNNING,
            };
            ErrorData::internal_error(message, None)
        })
    }
}

// Idle stdin has no deadline. Once any byte arrives, bound the complete
// frame before exposing it to rmcp's JSON decoder.
async fn forward_stdio<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    mut reader: R,
    mut writer: W,
) -> Result<(), &'static str> {
    loop {
        if reader
            .fill_buf()
            .await
            .map_err(|_| "Markdraw MCP input failed")?
            .is_empty()
        {
            return Ok(());
        }
        let bytes = match timed_frame(&mut reader, REQUEST_TIMEOUT).await {
            Ok(bytes) => bytes,
            Err(error) => {
                return match error.kind() {
                    io::ErrorKind::InvalidData => Err("markdraw mcp: message too large"),
                    io::ErrorKind::TimedOut => Err("markdraw mcp: message timed out"),
                    io::ErrorKind::UnexpectedEof => Ok(()),
                    _ => Err("Markdraw MCP input failed"),
                }
            }
        };
        writer
            .write_all(&bytes)
            .await
            .map_err(|_| "Markdraw MCP input failed")?;
        writer
            .write_all(b"\n")
            .await
            .map_err(|_| "Markdraw MCP input failed")?;
    }
}

/// Called exclusively by the CLI branch before Tauri/GTK initialization.
pub fn run_stdio() -> Result<(), &'static str> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|_| "Could not start Markdraw MCP")?;
    // Tokio's stdin thread can remain blocked after app shutdown; shutdown_timeout
    // keeps the command finite, without touching the app or another process.
    let result = runtime.block_on(async {
        let directory = platform::default_directory().map_err(|_| NOT_RUNNING)?;
        let proxy = Proxy::new(directory);
        proxy.call().await.map_err(|_| NOT_RUNNING)?;
        // Monitoring has its own permit pool so agent concurrency cannot
        // masquerade as app shutdown, including during MCP initialization.
        let monitor = Proxy::new(proxy.directory.clone());
        let closed = async {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if monitor.call().await.is_err() { break; }
            }
        };
        tokio::pin!(closed);
        let (validated, writer) = tokio::io::duplex(MAX_FRAME);
        let input = async {
            forward_stdio(BufReader::new(tokio::io::stdin()), writer).await?;
            // EOF closes the writer; let rmcp drain already validated frames.
            std::future::pending::<Result<(), &'static str>>().await
        };
        tokio::pin!(input);
        let service = tokio::select! {
            result = &mut input => return result,
            result = proxy.serve((validated, tokio::io::stdout())) => match result {
                Ok(service) => service,
                Err(rmcp::service::ServerInitializeError::ConnectionClosed(_)) => return Ok(()),
                Err(_) => return Err("Markdraw MCP initialization failed"),
            },
            _ = &mut closed => return Ok(()),
        };
        let cancellation = service.cancellation_token();
        tokio::select! {
            result = &mut input => return result,
            result = service.waiting() => { result.map_err(|_| "Markdraw MCP stopped unexpectedly")?; },
            _ = &mut closed => { cancellation.cancel(); },
        }
        Ok(())
    });
    runtime.shutdown_timeout(Duration::from_millis(100));
    result
}

#[cfg(test)]
mod command_tests;
#[cfg(test)]
mod testkit;
#[cfg(test)]
mod tests;
