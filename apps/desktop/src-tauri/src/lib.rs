use serde::Serialize;
use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

// AI provider API keys (OS keychain) + ai.json config IO (DJA-11E).
// Imported by simple name so the IPC-contract check (scripts/check-ipc-contract.sh)
// sees them as registered commands.
mod ai_keychain;
use ai_keychain::{
    ai_delete_api_key, ai_get_api_key, ai_read_config, ai_set_api_key, ai_write_config,
};

// MCP client manager — connect to N MCP servers over stdio/HTTP; the AI
// tool-calling loop discovers their tools via ai_mcp_list_tools and invokes
// them via ai_mcp_call_tool. Imported by simple name so the IPC-contract check
// (scripts/check-ipc-contract.sh) sees the commands as registered.
mod ai_mcp;
mod ai_mcp_oauth;
use ai_mcp::{
    ai_mcp_authorize, ai_mcp_call_tool, ai_mcp_cancel_call, ai_mcp_connect, ai_mcp_disconnect,
    ai_mcp_list_servers, ai_mcp_list_tools, McpManager,
};

// Discovers MCP servers other agent tools (Claude Code, Codex, OpenCode) already
// configure, at global + per-project scope, normalized for Markdraw. Read-only;
// the JS host gates which tools to read and approves project servers.
pub mod mcp_server;
use mcp_server::{
    mcp_approval_respond, mcp_server_get_settings, mcp_server_set_settings, mcp_set_roots,
    mcp_state_respond,
};
mod mcp_discovery;
use mcp_discovery::mcp_discover;

// Discovers `SKILL.md` files that other agent tools expose automatically. Like
// MCP discovery, Rust only reads + normalizes; the JS host dedupes and decides
// when to inject skill instructions into chat context.
mod skill_discovery;
use skill_discovery::skills_discover;

// Streaming provider HTTP — Rust-side POST + SSE line framing over an ipc
// Channel (tauri-plugin-http buffers whole responses, so SSE never streamed).
mod ai_http;
use ai_http::{ai_http_stream, ai_http_stream_cancel, HttpStreamManager};
mod dialog_once;
mod invoke_once;

// The environment of the programs the app starts, cleaned in the AppImage.
mod child_env;

// Claude Code / Codex subscription via local CLI binaries (JSONL over Channel).
mod cli_agent;
use cli_agent::{
    cli_chat_cancel, cli_chat_stream, cli_detect_binary, cli_probe_subscription, CliStreamManager,
};

// Model-list sources the webview can't reach: bounded GET JSON, `grok|agy
// models`, and the Codex models cache (model_list.rs).
mod model_list;
use model_list::{ai_http_get_json, cli_list_models, codex_models_cache};

// Per-root workspace index (DJA-15): SQLite FTS5 keyword search + provider-
// supplied embedding vectors fused with RRF. Commands imported by simple name
// so the IPC-contract check (scripts/check-ipc-contract.sh) sees them.
mod ai_index;
use ai_index::{
    ai_index_delete, ai_index_search, ai_index_staleness, ai_index_status, ai_index_sync,
    cleanup_old_indexes, IndexManager,
};

// `markdraw-preview://` custom scheme — serves an HTML file's directory as an
// isolated web origin so multi-file pages / SPAs preview with full fidelity
// (root-absolute paths, ES modules, importmaps, hash routing). Commands
// imported by simple name so the IPC-contract check sees them registered.
mod html_preview;
use html_preview::{
    html_preview_clear_overlay, html_preview_register, html_preview_set_overlay, HtmlPreviewState,
};
// Which pages may give commands, and where the window may go.
mod local_files;
mod page_access;
// The window that prints an HTML page on a Mac.
mod print_page;
use print_page::{page_print_cancel, page_print_prepare, page_print_run};

#[cfg(test)]
mod http_body_reads;
#[cfg(test)]
mod test_links;

// Window actions the compositor performs (Linux: xdg wm_capabilities), so the
// custom caption buttons only offer what works.
#[cfg(any(target_os = "linux", test))]
mod hyprland;
// Turns audio and video off in WebKit when this Linux cannot play them.
#[cfg(target_os = "linux")]
mod media_guard;
mod media_read;
#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod memory_back;
// The rule of a page that ends, one for the three systems.
mod page_rule;
// Loads the page again when its process ends, on each system.
#[cfg(target_os = "linux")]
mod page_ends;
#[cfg(windows)]
mod win_page;
#[cfg(target_os = "macos")]
mod mac_page;
// Takes Refresh out of the menu of the right button.
#[cfg(any(windows, test))]
mod page_menu;
// The MCP servers that run as programs, and how each one ends.
mod mcp_programs;
mod process_tree;
// Where a link of a reply of the assistant leads, before it opens.
mod reply_link;
use reply_link::reply_link_destination;
// A file the app does not show, opened in the program of the system.
mod open_default;
use open_default::open_in_default_app;
mod crash_recovery;
mod chats;
use chats::{chats_delete, chats_list, chats_read, chats_set_aside, chats_write};
mod folder_watch;
mod tree_changes;
use tree_changes::read_dir_changes;
pub use folder_watch::{ALWAYS_IGNORED_DIRS, HIDDEN_TOOL_DIRS, ReadDirOptions};
pub(crate) use folder_watch::{
    FolderAction, FolderEntry, FsDebouncer, GitignoreStack, TreeWatchRequest, TreeWatcherSlot,
    gitignore_layers, is_closed_to_us, new_debouncer, new_tree_debouncer,
    read_folder_entries_with_limit, watch_paths_into,
};
#[cfg(test)]
pub(crate) use folder_watch::{
    ContentWatcher, GIT_IGNORES_CASE, HIDDEN_ENTRY_LIMIT, Watched, is_content_change,
    make_watcher, rewrite_asked,
};
mod safe_write;
// The waits of the main thread while the app ends.
mod exit_wait;
// One operation at a time on a file, in the order the frontend asked.
mod file_queue;
use crash_recovery::{find_crash_recoveries, recover_crashed_save};
use file_queue::Place;
mod files_to_open;
use files_to_open::{FilesToOpen, SentFile};
#[cfg(target_os = "linux")]
mod linux_quit;
#[cfg(target_os = "macos")]
mod mac_navigation;
#[cfg(target_os = "macos")]
mod mac_quit;
mod system_quit;
#[cfg(windows)]
mod win_quit;
use system_quit::{session_unsaved, system_quit_answer, system_quit_over, SystemQuit};
mod unsaved_text;
use unsaved_text::{Kept, Unsaved, UnsavedText};
#[cfg(target_os = "linux")]
mod tray_symbolic;
// What the app tells the terminal, which may be closed by then.
pub mod warning;
mod window_caps;

// Pure-Rust helpers split out of this file so the Miri sub-crate
// (`tools/miri-helpers-tests`) can exercise them without pulling in
// the full Tauri dep graph. The `ctor` macro inside
// `tauri-plugin-mcp-bridge` blocks Miri on the main crate; see
// `.cargo/config.toml` for the full status note.
pub mod pure_helpers;

#[derive(Serialize, Clone, Debug)]
pub struct DirEntry {
    pub name: String,
    pub kind: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<DirEntry>>,
    /// A folder whose contents were not read: `children` is `None` and the
    /// page must not take it for an empty folder. A folder that was read
    /// always carries `children`, also when it is empty.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unread: bool,
    /// A folder read only because it was in `opened`: its `children`
    /// came from the first level, not from a walk. Closing it is a
    /// page-only change (it goes back to `unread`, no disk read).
    #[serde(rename = "onDemand", skip_serializing_if = "is_false")]
    pub on_demand: bool,
    /// Only in a `read_dir_changes` answer: a folder the tree reads that
    /// no changed path asked about. It comes with no `children`: the page
    /// keeps what it has for the folder and its inside. A folder that was
    /// read always carries its entries instead of this mark.
    #[serde(skip_serializing_if = "is_false")]
    pub kept: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Serialize, Clone)]
pub struct WatchEvent {
    pub paths: Vec<String>,
}

fn unread_dir(name: String, path: String) -> DirEntry {
    DirEntry {
        name,
        kind: "directory".into(),
        path,
        children: None,
        unread: true,
        on_demand: false,
        kept: false,
    }
}

fn file_entry(name: String, path: String) -> DirEntry {
    DirEntry {
        name,
        kind: "file".into(),
        path,
        children: None,
        unread: false,
        on_demand: false,
        kept: false,
    }
}

fn on_demand_dir(name: String, path: String, children: Vec<DirEntry>) -> DirEntry {
    DirEntry {
        name,
        kind: "directory".into(),
        path,
        children: Some(children),
        unread: false,
        on_demand: true,
        kept: false,
    }
}

fn read_dir_entry(name: String, path: String, children: Vec<DirEntry>) -> DirEntry {
    DirEntry {
        name,
        kind: "directory".into(),
        path,
        children: Some(children),
        unread: false,
        on_demand: false,
        kept: false,
    }
}

/// A folder a `read_dir_changes` answer leaves to the page: read by the
/// tree, asked by no changed path, no `children` on the wire.
fn kept_dir(name: String, path: String) -> DirEntry {
    DirEntry {
        name,
        kind: "directory".into(),
        path,
        children: None,
        unread: false,
        on_demand: false,
        kept: true,
    }
}

/// The first level of an opened unread folder: its files, and every
/// subfolder as unread — inside an ignored folder no subfolder is read
/// either, unless it is opened too (any depth, each level read when it
/// is opened). No gitignore filtering: the person opened this folder.
/// Entries read here are `on_demand`: closing them is page-only.
fn read_one_level(
    dir: &Path,
    base: &Path,
    include_hidden_entries: bool,
    opened: &std::collections::HashSet<&str>,
) -> Result<Vec<DirEntry>, String> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if safe_write::is_temporary(&entry.file_name()) {
            crash_recovery::note(dir, &entry.file_name());
            continue;
        }
        if name.starts_with('.') && !include_hidden_entries {
            continue;
        }
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let entry_path = entry.path();
        let rel_path = entry_path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if file_type.is_dir() {
            if opened.contains(rel_path.as_str()) {
                let children = match read_one_level(
                    &entry_path,
                    base,
                    include_hidden_entries,
                    opened,
                ) {
                    Ok(children) => children,
                    // An opened folder the system refuses comes read and
                    // empty, as the others do — not unread for ever.
                    Err(_) if is_closed_to_us(&entry_path) => Vec::new(),
                    Err(error) => return Err(error),
                };
                entries.push(on_demand_dir(name, rel_path, children));
            } else {
                entries.push(unread_dir(name, rel_path));
            }
        } else if file_type.is_file() {
            entries.push(file_entry(name, rel_path));
        }
    }
    sort_entries(&mut entries);
    Ok(entries)
}

fn sort_entries(entries: &mut [DirEntry]) {
    entries.sort_by(|a, b| {
        if a.kind != b.kind {
            if a.kind == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });
}

pub fn read_dir_recursive(
    dir: &Path,
    base: &Path,
    options: &ReadDirOptions,
) -> Result<Vec<DirEntry>, String> {
    // The rules are read in both states of the option: it says only
    // whether an ignored entry is hidden or shown closed (unread).
    // The opened set is one HashSet for the whole read: after "Expand
    // all" it holds thousands of paths, and each entry looks in it.
    let opened: std::collections::HashSet<&str> =
        options.opened.iter().map(String::as_str).collect();
    let stack = gitignore_layers(dir, None);
    read_dir_walk(
        dir,
        base,
        options,
        &stack,
        &opened,
        WalkMode::All,
        folder_watch::HIDDEN_ENTRY_LIMIT,
    )
}

/// How `read_dir_walk` treats the folders below the folder whose list it
/// reads. The two reads of the tree (`read_dir` and `read_dir_changes`)
/// share the walk; only this says how deep it goes and what a folder that
/// went away under the event does.
pub(crate) enum WalkMode<'a> {
    /// The whole read of `read_dir`: every folder the tree reads is walked
    /// along with it, and a folder that cannot be read fails the read.
    All,
    /// The whole read inside a complete folder of a partial answer: walked
    /// as `All`, but a folder that went away mid-answer is absent instead
    /// of taking the request down.
    AllTolerant,
    /// A partial answer of `read_dir_changes`: a walked folder comes `kept`,
    /// without children, unless its path is in `full` — a folder that is
    /// itself in `changed`, or one that must be re-decided (a big dot
    /// folder, or a folder that holds one). Inside a full folder the read
    /// is the whole read, tolerant like `AllTolerant`.
    Changes {
        full: &'a std::collections::HashSet<&'a str>,
    },
}

impl WalkMode<'_> {
    /// Whether this folder of the list comes complete (`true`) or `kept`.
    fn complete(&self, rel_path: &str) -> bool {
        match self {
            WalkMode::All | WalkMode::AllTolerant => true,
            WalkMode::Changes { full } => full.contains(rel_path),
        }
    }

    /// Whether a folder that went away under the event is answered by
    /// absence (partial answer) instead of taking the request down.
    fn tolerates_gone(&self) -> bool {
        !matches!(self, WalkMode::All)
    }

    /// The mode for a folder below this one, once it is known to come
    /// complete: a partial answer stays tolerant all the way down.
    fn descend(&self) -> WalkMode<'static> {
        match self {
            WalkMode::All => WalkMode::All,
            WalkMode::AllTolerant | WalkMode::Changes { .. } => WalkMode::AllTolerant,
        }
    }
}

pub(crate) fn read_dir_walk(
    dir: &Path,
    base: &Path,
    options: &ReadDirOptions,
    stack: &GitignoreStack,
    opened: &std::collections::HashSet<&str>,
    mode: WalkMode,
    hidden_entry_limit: usize,
) -> Result<Vec<DirEntry>, String> {
    let mut entries = Vec::new();
    let mut failed: Option<String> = None;
    let result = read_folder_entries_with_limit(
        dir,
        base,
        options,
        stack,
        opened,
        hidden_entry_limit,
        &mut |entry| {
            if failed.is_some() {
                return;
            }
            match entry {
                FolderEntry::Folder {
                    name,
                    rel_path,
                    entry_path,
                    action,
                    stack: child_stack,
                } => match action {
                    FolderAction::Hidden => {}
                    FolderAction::Closed => entries.push(unread_dir(name.to_string(), rel_path)),
                    FolderAction::OneLevel if !mode.complete(&rel_path) => {
                        entries.push(kept_dir(name.to_string(), rel_path))
                    }
                    FolderAction::OneLevel => {
                        // An opened folder the system refuses comes read and
                        // empty, as the others do — not unread for ever.
                        let children = match read_one_level(
                            entry_path,
                            base,
                            options.include_hidden_entries,
                            opened,
                        ) {
                            Ok(children) => children,
                            // The folder went away under the event: it is
                            // simply absent from the answer.
                            Err(_) if mode.tolerates_gone() && !entry_path.is_dir() => {
                                return;
                            }
                            Err(_) if is_closed_to_us(entry_path) => Vec::new(),
                            Err(error) => {
                                failed = Some(error);
                                return;
                            }
                        };
                        entries.push(on_demand_dir(name.to_string(), rel_path, children));
                    }
                    FolderAction::Walk if !mode.complete(&rel_path) => {
                        entries.push(kept_dir(name.to_string(), rel_path))
                    }
                    FolderAction::Walk => {
                        let children = match read_dir_walk(
                            entry_path,
                            base,
                            options,
                            &child_stack,
                            opened,
                            mode.descend(),
                            hidden_entry_limit,
                        ) {
                            Ok(children) => children,
                            // The folder went away under the event: it is
                            // simply absent from the answer.
                            Err(_) if mode.tolerates_gone() && !entry_path.is_dir() => {
                                return;
                            }
                            // One folder that the system does not let the person read
                            // comes with nothing in it; it does not take the others along.
                            Err(_) if is_closed_to_us(entry_path) => Vec::new(),
                            Err(error) => {
                                failed = Some(error);
                                return;
                            }
                        };
                        entries.push(read_dir_entry(name.to_string(), rel_path, children));
                    }
                },
                FolderEntry::File {
                    name, rel_path, ..
                } => entries.push(file_entry(name.to_string(), rel_path)),
                FolderEntry::Temporary { dir, name } => crash_recovery::note(dir, name),
            }
        },
    );
    if let Some(error) = failed {
        return Err(error);
    }
    result?;
    sort_entries(&mut entries);
    Ok(entries)
}

/// The dialogs already asked for: one that is sent again opens no second window.
#[derive(Default)]
struct DialogCalls(invoke_once::Once);

/// The calls that act outside the app and do nothing a second time — print,
/// opening a file in its default program — already sent once. A re-sent call
/// (same `call_id`, after a page reload) answers as if nothing happened, and
/// the first call goes on untouched. Commands that only read do not claim
/// here, so the ones the page calls hundreds of times a second never pass
/// through this lock.
#[derive(Default)]
struct OnceCalls(invoke_once::Once);

#[tauri::command]
async fn open_directory_dialog<R: Runtime>(
    app: AppHandle<R>,
    calls: tauri::State<'_, DialogCalls>,
    call_id: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if !calls.0.claim(&call_id) {
        return Ok(None);
    }
    let path = app.dialog().file().blocking_pick_folder();
    Ok(path.map(|p| p.to_string()))
}

fn is_pdf_name(name: &str) -> bool {
    Path::new(name)
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

/// The folders that nobody had and a dialog needed, to open there. They leave with it,
/// when they are empty: the person can cancel, or choose another place. The save that
/// comes after makes the ones that it needs.
#[derive(Default)]
struct MadeFolders(Vec<PathBuf>);

impl MadeFolders {
    fn make(dir: &Path) -> Self {
        let missing = dir.ancestors().take_while(|folder| !folder.exists());
        let missing = missing.map(Path::to_path_buf).collect();
        let _ = std::fs::create_dir_all(dir);
        Self(missing)
    }
}

impl Drop for MadeFolders {
    fn drop(&mut self) {
        for folder in &self.0 {
            let _ = std::fs::remove_dir(folder);
        }
    }
}

/// How the save dialog opens: what it filters, and where.
struct SaveDialog {
    filter: (&'static str, &'static [&'static str]),
    folder: Option<PathBuf>,
    made: MadeFolders,
}

impl SaveDialog {
    fn new(default_dir: Option<&str>, default_name: &str) -> Self {
        let is_pdf = is_pdf_name(default_name);
        // Through the components: Windows wants its own separator.
        let folder: Option<PathBuf> = default_dir.map(|dir| Path::new(dir).components().collect());
        // The dialog opens only in a folder that is there (`.markdraw/chats` may not be).
        // The one of an open PDF was there; when it is gone, it must not come back empty.
        let made = match &folder {
            Some(folder) if !is_pdf => MadeFolders::make(folder),
            _ => MadeFolders::default(),
        };
        let filter: (_, &[_]) = if is_pdf {
            ("PDF", &["pdf"])
        } else {
            ("Markdown", &["md", "markdown"])
        };
        Self {
            filter,
            folder,
            made,
        }
    }
}

#[tauri::command]
async fn save_file_dialog<R: Runtime>(
    app: AppHandle<R>,
    calls: tauri::State<'_, DialogCalls>,
    call_id: String,
    default_dir: Option<String>,
    default_name: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if !calls.0.claim(&call_id) {
        return Ok(None);
    }
    // `_made` stays until the person answered.
    let SaveDialog {
        filter,
        folder,
        made: _made,
    } = SaveDialog::new(default_dir.as_deref(), &default_name);
    let mut builder = app.dialog().file().set_file_name(&default_name);
    if let Some(folder) = folder {
        builder = builder.set_directory(folder);
    }
    let path = builder.add_filter(filter.0, filter.1).blocking_save_file();
    Ok(path.map(|p| p.to_string()))
}

#[tauri::command]
async fn read_dir(
    path: String,
    include_hidden_entries: Option<bool>,
    respect_gitignore: Option<bool>,
    opened: Option<Vec<String>>,
) -> Result<Vec<DirEntry>, String> {
    let path = PathBuf::from(&path);
    let opened = opened.unwrap_or_default();
    let options = ReadDirOptions {
        include_hidden_entries: include_hidden_entries.unwrap_or(false),
        respect_gitignore: respect_gitignore.unwrap_or(false),
        opened: &opened,
    };
    read_dir_recursive(&path, &path, &options)
}

#[tauri::command]
async fn find_in_files(
    root: String,
    query: String,
    case_sensitive: Option<bool>,
    include_hidden_entries: Option<bool>,
) -> Result<Vec<FileMatch>, String> {
    let root = PathBuf::from(&root);
    find_in_files_impl(
        &root,
        &query,
        case_sensitive.unwrap_or(false),
        include_hidden_entries.unwrap_or(false),
    )
}

#[tauri::command]
async fn read_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// Do the two paths the page names point at one file, whatever their capitals?
/// `false` when one of them is not a file that is there.
#[tauri::command]
async fn are_one_file(a: String, b: String) -> bool {
    safe_write::is_same_file(Path::new(&a), Path::new(&b))
}

/// Bytes of a media file (image/PDF) under an OPEN root, for paths the asset
/// protocol refuses (dot components). The webview-supplied `root` is only
/// honoured if it is, string for string, a root `mcp_set_roots` holds
/// (`Registry::with_root`, matched before any filesystem access); reads are
/// limited to 2 at a time and 200 MiB in flight (`busy` at once otherwise,
/// before any blocking thread is requested); see `media_read`. Errors are
/// `{ code, message }` with fixed text, never the path.
#[tauri::command]
async fn read_file_bytes_confined<R: Runtime>(
    webview: tauri::Webview<R>,
    root: String,
    relative_path: String,
    registry: tauri::State<'_, std::sync::Arc<mcp_server::Registry>>,
) -> Result<tauri::ipc::Response, media_read::ReadError> {
    if webview.label() != "main" {
        return Err(media_read::NOT_ALLOWED);
    }
    let registry = registry.inner().clone();
    // The slot is taken here, before a blocking thread is requested, and is
    // held until the IPC response has been built from the bytes.
    media_read::serve(
        media_read::shared_admission(),
        &root,
        &relative_path,
        move |ticket| ticket.read(&media_read::registry_authority(&registry)),
        |job| async move {
            tauri::async_runtime::spawn_blocking(job)
                .await
                .map_err(|_| ())
        },
        tauri::ipc::Response::new,
    )
    .await
}

/// Read one environment variable from the host process, for `{env:VAR}`
/// references in AI / MCP config (resolved at connect time, never persisted).
/// Returns `None` when unset. Note: a macOS app launched from Finder inherits a
/// limited environment, so `{env:}` is mainly a dev convenience — prefer
/// `{keychain:id}` for real secrets.
#[tauri::command]
fn ai_read_env(name: String) -> Option<String> {
    std::env::var(name).ok()
}

#[tauri::command]
async fn read_file_relative(root: String, relative_path: String) -> Result<String, String> {
    read_file_relative_impl(&PathBuf::from(&root), &relative_path)
}

#[tauri::command]
async fn read_files_relative(
    root: String,
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    Ok(read_files_relative_impl(&PathBuf::from(&root), &paths))
}

#[tauri::command]
async fn write_file(place: Place, path: String, content: String) -> Result<(), String> {
    place
        .run(move |turn| {
            // The text belongs to a document that has another name now, or none.
            if turn.gone {
                return Err(file_queue::GONE.into());
            }
            // Create parent dirs first so callers can write into not-yet-existing
            // folders (e.g. `.markdraw/plans/`) without a separate mkdir round-trip.
            if let Some(parent) = std::path::Path::new(&path).parent() {
                if file_queue::leads_to_nothing(Path::new(&path)) {
                    return Err(file_queue::GONE.into());
                }
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            safe_write::write_beside_copies(Path::new(&path), content.as_bytes(), || {
                turn.wait_for_copies()
            })
            .map_err(|e| e.to_string())
        })
        .await
}

#[tauri::command]
async fn rename_file(
    place: Place,
    root: String,
    old_relative: String,
    new_relative: String,
) -> Result<(), String> {
    place
        .run(move |turn| {
            if turn.gone {
                return Err(file_queue::GONE.into());
            }
            rename_file_impl(&PathBuf::from(&root), &old_relative, &new_relative)
        })
        .await
}

#[tauri::command]
async fn trash_path(place: Place, root: String, relative: String) -> Result<(), String> {
    place
        .run(move |turn| {
            if turn.gone {
                return Err(file_queue::GONE.into());
            }
            let target_canon = resolve_within_root(&PathBuf::from(&root), &relative)?;
            trash::delete(&target_canon).map_err(|e| e.to_string())
        })
        .await
}

#[tauri::command]
async fn create_file(place: Place, root: String, relative: String) -> Result<(), String> {
    place
        .run(move |_| create_file_impl(&PathBuf::from(&root), &relative))
        .await
}

#[tauri::command]
async fn create_dir(place: Place, root: String, relative: String) -> Result<(), String> {
    place
        .run(move |_| create_dir_impl(&PathBuf::from(&root), &relative))
        .await
}

#[tauri::command]
async fn copy_path(
    place: Place,
    src_root: String,
    from_relative: String,
    dst_root: String,
    to_relative: String,
) -> Result<(), String> {
    place
        .run(move |_| {
            copy_path_impl(
                &PathBuf::from(&src_root),
                &from_relative,
                &PathBuf::from(&dst_root),
                &to_relative,
            )
        })
        .await
}

/// Why there is no copy: the file could not be read, or the copy not written.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "step", content = "message", rename_all = "lowercase")]
enum CopyError {
    Read(String),
    Write(String),
}

/// Copies a file of an OPEN folder to the place the person picked in the save
/// dialog, byte for byte. As in `read_file_bytes_confined`, `root` counts only
/// when it is, string for string, one that `mcp_set_roots` holds.
#[tauri::command]
async fn save_file_copy<R: Runtime>(
    place: Place,
    webview: tauri::Webview<R>,
    root: String,
    relative_path: String,
    target: String,
    registry: tauri::State<'_, std::sync::Arc<mcp_server::Registry>>,
) -> Result<(), CopyError> {
    if webview.label() != "main" {
        return Err(CopyError::Read(media_read::NOT_ALLOWED.message.into()));
    }
    let registry = registry.inner().clone();
    place
        .run(move |_| {
            let source = registry
                .with_root(&root, |canonical| {
                    resolve_within_root(canonical, &relative_path)
                })
                .unwrap_or_else(|| Err(media_read::NOT_ALLOWED.message.into()));
            Ok(source
                .map_err(CopyError::Read)
                .and_then(|source| save_file_copy_impl(&source, Path::new(&target))))
        })
        .await
        .map_err(CopyError::Write)?
}

fn save_file_copy_impl(source: &Path, target: &Path) -> Result<(), CopyError> {
    let read = |error: std::io::Error| CopyError::Read(error.to_string());
    // Before opening: opening a pipe waits for its other end.
    if !std::fs::metadata(source).map_err(read)?.is_file() {
        return Err(CopyError::Read(media_read::NOT_REGULAR.message.into()));
    }
    let content = std::fs::read(source).map_err(read)?;
    // The file itself, by any of its names: it already has this content.
    if safe_write::is_same_file(source, target) {
        return Ok(());
    }
    // No copy reads the target now: one that started waits for this operation,
    // and this one waited for the others.
    safe_write::write_beside_copies(target, &content, || {})
        .map_err(|error| CopyError::Write(error.to_string()))
}

#[cfg(test)]
mod save_file_copy_tests;

#[tauri::command]
async fn move_path(
    place: Place,
    src_root: String,
    src_relative: String,
    dst_root: String,
    dst_relative: String,
) -> Result<(), String> {
    place
        .run(move |turn| {
            if turn.gone {
                return Err(file_queue::GONE.into());
            }
            move_path_impl(
                &PathBuf::from(&src_root),
                &src_relative,
                &PathBuf::from(&dst_root),
                &dst_relative,
            )
        })
        .await
}

/// Where `relative` is in `root`, by the path as it is written: `..` goes back one
/// written step, and a path that leaves `root` is refused. What is returned has no
/// `..`: after a link of the disk to a folder, the system would go back from the
/// target of the link. A link that leads out of `root` is followed: the person put
/// it there. `resolve_within_root` refuses those, and is for what changes files.
/// The page has the same rule for its messages (packages/core/src/include-path.ts).
fn written_path_within_root(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let outside = || "path escapes workspace root".to_string();
    let path = Path::new(relative);
    let mut names = Vec::new();
    // The assistant can give the whole path of a file of the folder.
    for part in path.strip_prefix(root).unwrap_or(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                names.pop().ok_or_else(outside)?;
            }
            Component::Normal(name) if is_plain_name(name) && !is_only_dots(name) => {
                names.push(name);
            }
            _ => return Err(outside()),
        }
    }
    let mut full = root.to_path_buf();
    full.extend(names);
    Ok(full)
}

/// Windows drops dots and spaces at the end of a name, so nothing is left of
/// `...` or `.. ` as a name. Elsewhere they are names.
fn is_only_dots(name: &std::ffi::OsStr) -> bool {
    cfg!(windows) && name.to_string_lossy().trim_matches(['.', ' ']).is_empty()
}

/// Read a file of `root`. Public for testing.
pub fn read_file_relative_impl(root: &Path, relative: &str) -> Result<String, String> {
    let full = written_path_within_root(root, relative)?;
    // A pipe or a device has the name of a file, and its read may never end.
    if !std::fs::metadata(&full).map_err(|e| e.to_string())?.is_file() {
        return Err("not a file".to_string());
    }
    std::fs::read_to_string(&full).map_err(|e| e.to_string())
}

/// Read multiple files of `root`, silently skipping unreadable and refused ones.
pub fn read_files_relative_impl(
    root: &Path,
    paths: &[String],
) -> std::collections::HashMap<String, String> {
    let mut result = std::collections::HashMap::new();
    for rel_path in paths {
        if let Ok(content) = read_file_relative_impl(root, rel_path) {
            result.insert(rel_path.clone(), content);
        }
    }
    result
}

/// One line that matches a Find-in-Files query. `path` is workspace-relative
/// with forward slashes (matches `DirEntry::path`). `line_number` is
/// 0-indexed so the frontend can feed it directly to the editor's
/// scrollToLine prop. `column_start`/`column_end` are UTF-16 code-unit offsets
/// inside `line_text` — matching JS `String.slice`, which the frontend uses to
/// highlight — so the mark lines up on accented / multi-byte lines.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct FileMatch {
    pub path: String,
    pub line_number: usize,
    pub line_text: String,
    pub column_start: usize,
    pub column_end: usize,
}

/// Cap on results per query. Exists to bound the IPC response size and to
/// keep the UI list rendering tractable. The frontend shows a
/// "+N more matches" hint when this fires.
pub const FIND_IN_FILES_RESULT_LIMIT: usize = 500;
/// Files larger than this are skipped — Find in Files is for prose, not
/// for grep-ing through node bundles or generated assets that escaped the
/// IGNORED_DIRS list.
pub const FIND_IN_FILES_FILE_SIZE_LIMIT: u64 = 1_000_000;
/// Heuristic: NUL byte in the first 8KB → treat as binary, skip.
const FIND_IN_FILES_BINARY_PROBE: usize = 8 * 1024;

/// Walk `root` recursively and collect every line that contains `query`.
/// Honors `case_sensitive`; an empty query short-circuits to an empty
/// result. Hidden / always-ignored directories are skipped on the same
/// terms as `read_dir_recursive`. Stops as soon as `FIND_IN_FILES_RESULT_LIMIT`
/// matches have been accumulated. Public for testability.
pub fn find_in_files_impl(
    root: &Path,
    query: &str,
    case_sensitive: bool,
    include_hidden_entries: bool,
) -> Result<Vec<FileMatch>, String> {
    let mut results = Vec::new();
    if query.is_empty() {
        return Ok(results);
    }

    let needle: String = if case_sensitive {
        query.to_string()
    } else {
        query.to_lowercase()
    };

    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if results.len() >= FIND_IN_FILES_RESULT_LIMIT {
            break;
        }
        let read = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue, // skip unreadable subtree, don't fail the whole search
        };
        for entry in read.flatten() {
            if results.len() >= FIND_IN_FILES_RESULT_LIMIT {
                break;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if safe_write::is_temporary(&entry.file_name()) {
                continue;
            }
            if name.starts_with('.') && !include_hidden_entries {
                continue;
            }
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                if ALWAYS_IGNORED_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if !include_hidden_entries && HIDDEN_TOOL_DIRS.contains(&name.as_str()) {
                    continue;
                }
                stack.push(entry.path());
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let path = entry.path();
            let metadata = match path.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if metadata.len() > FIND_IN_FILES_FILE_SIZE_LIMIT {
                continue;
            }
            let bytes = match std::fs::read(&path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            // Binary heuristic: NUL byte in the prefix.
            let probe_end = bytes.len().min(FIND_IN_FILES_BINARY_PROBE);
            if bytes[..probe_end].contains(&0u8) {
                continue;
            }
            let content = match String::from_utf8(bytes) {
                Ok(s) => s,
                Err(_) => continue, // non-UTF-8: skip silently
            };

            let rel_path = match path.strip_prefix(root) {
                Ok(p) => p.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };

            for (line_number, line) in content.lines().enumerate() {
                if results.len() >= FIND_IN_FILES_RESULT_LIMIT {
                    break;
                }
                let haystack: String = if case_sensitive {
                    line.to_string()
                } else {
                    line.to_lowercase()
                };
                let byte_col = match haystack.find(&needle) {
                    Some(c) => c,
                    None => continue,
                };
                // Emit UTF-16 code-unit offsets (what JS `String.slice` indexes),
                // NOT byte offsets — otherwise the frontend highlight drifts
                // right on lines with accents / em-dashes before the match.
                // `byte_col` is a char boundary (it came from `find`), so the
                // prefix slice is always valid.
                let column_start = haystack[..byte_col].encode_utf16().count();
                let column_end = column_start + needle.encode_utf16().count();
                results.push(FileMatch {
                    path: rel_path.clone(),
                    line_number,
                    line_text: line.to_string(),
                    column_start,
                    column_end,
                });
            }
        }
    }

    Ok(results)
}

/// Resolve `relative` against `root` and confirm the result still lives
/// inside the canonicalized root. Returns the canonicalized target on
/// success; rejects symlink escapes, `..` traversal, and absolute paths
/// pointing outside the workspace.
///
/// The implementation lives in `pure_helpers::resolve_within_root` so
/// the Miri sub-crate can exercise the path-traversal logic without
/// dragging in the Tauri/objc2 dep graph. This re-export keeps the
/// public API stable for the rest of the crate.
pub use pure_helpers::resolve_within_root;

/// Move a file inside a workspace root, validating that both endpoints stay
/// inside `root` and refusing to clobber an existing destination.
pub fn rename_file_impl(root: &Path, old_relative: &str, new_relative: &str) -> Result<(), String> {
    let from = root.join(old_relative);
    let to = root.join(new_relative);

    let root_canon = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let from_canon = std::fs::canonicalize(&from).map_err(|e| e.to_string())?;
    if !from_canon.starts_with(&root_canon) {
        return Err("rename source escapes workspace root".into());
    }

    let to_parent = to
        .parent()
        .ok_or_else(|| "invalid destination".to_string())?;
    let to_parent_canon = std::fs::canonicalize(to_parent).map_err(|e| e.to_string())?;
    if !to_parent_canon.starts_with(&root_canon) {
        return Err("rename destination escapes workspace root".into());
    }

    // A link counts, also one to nothing: the rename would replace it.
    let exists = std::fs::symlink_metadata(&to).is_ok();
    if exists && !renames_onto_itself(&from, &to, &to_parent_canon) {
        return Err("destination already exists".into());
    }
    if exists {
        // The destination is the entry itself, under other capitals or accents: an
        // exclusive rename would refuse it as taken, and the plain one has nothing
        // to replace. Only where it changes nothing is a name in between needed.
        std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
        if has_entry(&to_parent_canon, to.file_name()) == Some(false) {
            rename_in_two_steps(&from, &to, || {})?;
        }
        return Ok(());
    }
    // Exclusive: a file another program makes under `to` between the
    // look above and here is refused, not replaced.
    safe_write::rename_new(&from, &to).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => "destination already exists".to_string(),
        _ => e.to_string(),
    })?;
    Ok(())
}

/// Does the folder list exactly this name? `None` when it cannot be read.
fn has_entry(folder: &Path, name: Option<&std::ffi::OsStr>) -> Option<bool> {
    let mut entries = std::fs::read_dir(folder).ok()?.filter_map(Result::ok);
    Some(entries.any(|entry| Some(entry.file_name().as_os_str()) == name))
}

/// Linux says yes to a rename between two names of one entry, and does nothing: on a
/// disk that does not tell capitals apart, the old capitals stay. The name in between
/// is one that the person can see: after a crash, the file is there.
fn rename_in_two_steps(from: &Path, to: &Path, meanwhile: impl FnOnce()) -> Result<(), String> {
    let is_free = |path: &Path| std::fs::symlink_metadata(path).is_err();
    let mut between = to.as_os_str().to_owned();
    between.push(".renaming");
    let between = PathBuf::from(between);
    if !is_free(&between) {
        return Err("destination already exists".into());
    }
    safe_write::rename_new(from, &between).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => "destination already exists".to_string(),
        _ => e.to_string(),
    })?;
    meanwhile();
    // Exclusive: a name another program made in between is refused,
    // not replaced; the file goes back under `from`.
    let renamed = safe_write::rename_new(&between, to).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => "destination already exists".to_string(),
        _ => e.to_string(),
    });
    if renamed.is_err() && is_free(from) {
        let _ = safe_write::rename_new(&between, from);
    }
    renamed
}

/// Is the destination the entry that is being renamed? The disk says which names are
/// one to it, by their capitals or their accents. Not when the folder lists the file
/// twice: the destination is then a second name of it, which the rename would take away.
fn renames_onto_itself(from: &Path, to: &Path, to_folder: &Path) -> bool {
    let which = safe_write::entry_identity;
    let folder = from.parent().and_then(|folder| folder.canonicalize().ok());
    let entry = which(from);
    entry.is_some()
        && which(to) == entry
        && folder.and_then(|folder| which(&folder)) == which(to_folder)
        && std::fs::read_dir(to_folder).is_ok_and(|listed| {
            listed.filter_map(Result::ok).filter(|listed| which(&listed.path()) == entry).count() == 1
        })
}

/// The place of a new entry, checked by `check_parent_within_root`. Its folder may
/// not exist yet: `create` makes it.
#[derive(Debug)]
pub struct CheckedParent {
    root: PathBuf,
    /// The part of the path that exists, without links, inside `root`.
    folder: PathBuf,
    /// The folders to create in `folder`, each one in the one before.
    missing: Vec<OsString>,
    name: OsString,
}

/// Windows sees the drive of `C:new` only at the start of a path: inside
/// `docs/C:new` it is a name like any other, but joining that part to a folder
/// leaves the folder for the drive.
fn is_plain_name(part: &std::ffi::OsStr) -> bool {
    Path::new(part).components().eq([Component::Normal(part)])
}

/// Reject traversal/absolute paths, and a parent folder that is not one or that
/// is outside `root` once its links are followed. Creates nothing.
pub fn check_parent_within_root(root: &Path, relative: &str) -> Result<CheckedParent, String> {
    let rel = Path::new(relative);
    let name = rel.file_name();
    let only_names = rel.components().all(|c| match c {
        Component::CurDir => true,
        Component::Normal(part) => is_plain_name(part),
        _ => false,
    });
    let (Some(name), true) = (name, only_names) else {
        return Err("invalid path".into());
    };
    let root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut parts: Vec<_> = rel
        .components()
        .filter(|c| *c != Component::CurDir)
        .map(|c| c.as_os_str().to_owned())
        .collect();
    parts.pop(); // `name`

    let mut folder = root.clone();
    let mut missing = Vec::new();
    for (i, part) in parts.iter().enumerate() {
        let next = folder.join(part);
        match std::fs::symlink_metadata(&next) {
            Ok(_) => match std::fs::metadata(&next) {
                Ok(target) if target.is_dir() => {
                    folder = std::fs::canonicalize(&next).map_err(|e| e.to_string())?;
                }
                Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(e.to_string()),
                // Where the path needs a folder there is a file, or a link to nothing.
                target => {
                    let last = i + 1 == parts.len();
                    return Err(not_a_folder(last || target.is_err()).to_string());
                }
            },
            Err(e) if e.kind() == ErrorKind::NotFound => {
                missing = parts[i..].to_vec();
                break;
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    if !folder.starts_with(&root) {
        return Err("destination escapes workspace root".into());
    }
    let parent = CheckedParent {
        root,
        folder,
        missing,
        name: name.to_owned(),
    };
    // A name, or a whole path, that the system does not take is refused before the
    // folders above it are made. The system looks at a name only in a folder that
    // exists.
    let names = parent.missing.iter().chain([&parent.name]);
    for path in names
        .map(|name| parent.folder.join(name))
        .chain([parent.target()])
    {
        match std::fs::symlink_metadata(path) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(parent)
}

/// What the system answers when asked to create the folder: the page reads its
/// number (`nameRefusalOf` in packages/core/src/entry-name.ts). `in_the_way`: the
/// entry has the name of the folder; otherwise it is above it.
fn not_a_folder(in_the_way: bool) -> std::io::Error {
    std::io::Error::from_raw_os_error(match in_the_way {
        _ if cfg!(windows) => 183, // ERROR_ALREADY_EXISTS
        true => 17,                // EEXIST
        false => 20,               // ENOTDIR
    })
}

impl CheckedParent {
    /// Where the new entry goes.
    fn target(&self) -> PathBuf {
        self.folder
            .join(self.missing.iter().collect::<PathBuf>())
            .join(&self.name)
    }

    /// Is there an entry with this name? A link counts, also one to nothing:
    /// writing to it would create what it points to.
    fn is_taken(&self) -> bool {
        std::fs::symlink_metadata(self.target()).is_ok()
    }

    /// Create the missing folders and return where the new entry goes. Another
    /// program can put a link in the place of a folder after the check, so each
    /// folder is looked at again just before something is created in it. The time
    /// between that look and the creation remains: the standard library cannot
    /// create an entry relative to an open folder.
    fn create(self) -> Result<PathBuf, String> {
        let mut folder = self.folder.clone();
        for part in &self.missing {
            let next = self.still_inside(&folder)?.join(part);
            match std::fs::create_dir(&next) {
                // Another program made it meanwhile.
                Err(e) if e.kind() == ErrorKind::AlreadyExists && next.is_dir() => {}
                made => made.map_err(|e| e.to_string())?,
            }
            folder = next;
        }
        Ok(self.still_inside(&folder)?.join(&self.name))
    }

    fn still_inside(&self, folder: &Path) -> Result<PathBuf, String> {
        let real = std::fs::canonicalize(folder).map_err(|e| e.to_string())?;
        if !real.starts_with(&self.root) {
            return Err("destination escapes workspace root".into());
        }
        Ok(real)
    }
}

/// Create an empty file at `relative` inside `root`, creating parent dirs as
/// needed. Validates traversal and refuses to overwrite an existing file.
pub fn create_file_impl(root: &Path, relative: &str) -> Result<(), String> {
    let parent = check_parent_within_root(root, relative)?;
    if parent.is_taken() {
        return Err("file already exists".into());
    }
    let target = parent.create()?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Create a directory at `relative` inside `root`, creating parent dirs as
/// needed. Validates traversal and refuses to overwrite an existing entry.
pub fn create_dir_impl(root: &Path, relative: &str) -> Result<(), String> {
    let parent = check_parent_within_root(root, relative)?;
    if parent.is_taken() {
        return Err("directory already exists".into());
    }
    let target = parent.create()?;
    std::fs::create_dir(&target).map_err(|e| e.to_string())
}

/// A name another program took between the check and the copy is the same
/// refusal the check gave: the words the person sees do not change.
fn refuse_taken(error: std::io::Error, refusal: &str) -> String {
    if error.kind() == ErrorKind::AlreadyExists {
        refusal.to_string()
    } else {
        error.to_string()
    }
}

/// Copy the file or directory at `from_rel` (inside `src_root`) to `to_rel`
/// (inside `dst_root`). Works within a single root and across two different
/// workspace roots. Directories are copied recursively. Validates both
/// endpoints and refuses to overwrite an existing destination (the caller
/// chooses a free `to_rel`, e.g. `name (1).md`).
pub fn copy_path_impl(
    src_root: &Path,
    from_rel: &str,
    dst_root: &Path,
    to_rel: &str,
) -> Result<(), String> {
    copy_path_with(src_root, from_rel, dst_root, to_rel, &|_| ())
}

/// `copy_path_impl` with one seam for the tests: `before_copy` runs after
/// the checks and the parent folders, when the destination's name was still
/// free. A test that puts an entry in the name there is the other program
/// acting in the moment of the copy.
fn copy_path_with(
    src_root: &Path,
    from_rel: &str,
    dst_root: &Path,
    to_rel: &str,
    before_copy: &dyn Fn(&Path),
) -> Result<(), String> {
    let from = src_root.join(from_rel);
    let src_root_canon = std::fs::canonicalize(src_root).map_err(|e| e.to_string())?;
    let from_canon = std::fs::canonicalize(&from).map_err(|e| e.to_string())?;
    if !from_canon.starts_with(&src_root_canon) {
        return Err("copy source escapes workspace root".into());
    }

    let parent = check_parent_within_root(dst_root, to_rel)?;
    if parent.is_taken() {
        return Err("destination already exists".into());
    }

    // Refuse to copy a directory into its own subtree (would recurse forever).
    if from_canon.is_dir() && parent.target().starts_with(&from_canon) {
        return Err("cannot copy a folder into itself".into());
    }
    let to = parent.create()?;
    before_copy(&to);

    if from_canon.is_dir() {
        copy_dir_beside_saves(&from_canon, &to)
    } else {
        safe_write::copy_file(&from_canon, &to)
            .map_err(|e| refuse_taken(e, "destination already exists"))
    }
}

/// Copy a folder while files in it are saved: the saves do not wait for a copy,
/// which can take long. A save replaces its file in one step, so each file is
/// copied whole, with the old text or the new one. Each folder is made with
/// `create_dir`, so a folder or a link another program put under the name is
/// an error, and not a folder to copy into.
fn copy_dir_beside_saves(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir(to).map_err(|e| refuse_taken(e, "destination already exists"))?;
    let mut entries = std::collections::BTreeMap::new();
    for listed in safe_write::undisturbed(|| {
        std::fs::read_dir(from)?
            .map(|entry| entry.and_then(|e| Ok((e.file_name(), e.file_type()?))))
            .collect::<std::io::Result<Vec<_>>>()
    }) {
        entries.extend(listed.map_err(|e| e.to_string())?);
    }
    for (name, file_type) in entries {
        // Gone before it could be copied, or the leftover of a crash.
        if safe_write::is_temporary(&name) {
            continue;
        }
        let (source, dest) = (from.join(&name), to.join(&name));
        if file_type.is_dir() {
            copy_dir_beside_saves(&source, &dest)?;
        } else {
            copy_saved_file(&source, &dest)
                .map_err(|e| refuse_taken(e, "destination already exists"))?;
        }
    }
    Ok(())
}

/// The file of a folder being copied, made only if its name is free. On
/// Windows the name of a file is free, or refused, for a moment while a save
/// replaces it, so a failure is tried again for a moment. `AlreadyExists` is
/// not that moment: the name belongs to another program, and the answer
/// comes at once, with no new try. A try that failed in the middle took its
/// own partial copy away, inside the copy, so the next try finds the name
/// free again.
fn copy_saved_file(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempts = if cfg!(windows) { 20 } else { 1 };
    loop {
        attempts -= 1;
        match safe_write::copy_file(from, to) {
            Err(error) if error.kind() == ErrorKind::AlreadyExists => return Err(error),
            Err(_) if attempts > 0 => std::thread::sleep(Duration::from_millis(5)),
            copied => return copied,
        }
    }
}

/// Move the file or directory at `src_rel` (inside `src_root`) to `dst_rel`
/// (inside `dst_root`). Works within a single root and across two different
/// workspace roots. Validates both endpoints, refuses to overwrite, and falls
/// back to copy+remove when a plain rename fails (e.g. cross-filesystem).
pub fn move_path_impl(
    src_root: &Path,
    src_rel: &str,
    dst_root: &Path,
    dst_rel: &str,
) -> Result<(), String> {
    move_path_with(src_root, src_rel, dst_root, dst_rel, &|_| ())
}

/// `move_path_impl` with one seam for the tests: `between` runs after the
/// checks and the parent folders, when the destination's name was still
/// free. A test that puts an entry in the name there is the other program
/// acting in the moment of the rename.
fn move_path_with(
    src_root: &Path,
    src_rel: &str,
    dst_root: &Path,
    dst_rel: &str,
    between: &dyn Fn(&Path),
) -> Result<(), String> {
    let from = src_root.join(src_rel);
    let src_root_canon = std::fs::canonicalize(src_root).map_err(|e| e.to_string())?;
    let from_canon = std::fs::canonicalize(&from).map_err(|e| e.to_string())?;
    if !from_canon.starts_with(&src_root_canon) {
        return Err("move source escapes workspace root".into());
    }

    let parent = check_parent_within_root(dst_root, dst_rel)?;
    if parent.is_taken() {
        return Err("destination already exists".into());
    }

    // Refuse to move a directory into its own subtree.
    if from_canon.is_dir() && parent.target().starts_with(&from_canon) {
        return Err("cannot move a folder into itself".into());
    }
    let to = parent.create()?;
    between(&to);

    // Fast path: an exclusive rename. Falls back to copy+remove across
    // filesystems, but a taken name does not fall back: the copy would
    // refuse it too, and the source must stay whole. Other answers keep
    // the fallback of today (on Windows a file open for an instant).
    match safe_write::rename_new(&from_canon, &to) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err("destination already exists".into());
        }
        Err(_) => {}
    }
    // The source goes only after every copy is on the disk: a copy that
    // fails takes away what this move had copied and leaves the source whole.
    if from_canon.is_dir() {
        copy_dir_recursive(&from_canon, &to)?;
        std::fs::remove_dir_all(&from_canon).map_err(|e| e.to_string())
    } else {
        safe_write::copy_file_flushed(&from_canon, &to)
            .map_err(|e| refuse_taken(e, "destination already exists"))?;
        std::fs::remove_file(&from_canon).map_err(|e| e.to_string())
    }
}

/// Recursively copy `from` (a directory) to `to`, creating `to` and mirroring
/// the subtree. Assumes `to` does not yet exist. Each file is flushed to the
/// disk before the next, each folder after its children (unix), and a failure
/// takes away only what this copy made, so the caller can keep the source.
fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), String> {
    let mut made = Vec::new();
    let copied = copy_tree(from, to, &mut made);
    if copied.is_err() {
        take_away(made);
    }
    copied
}

/// A file or folder that a copy made, and its identity at that moment.
type Made = (PathBuf, Option<(u64, u64)>);

/// Takes away what a copy made, the last one first. What another program put under one of
/// the names or in one of the folders stays, with the folders on the way to it.
fn take_away(made: Vec<Made>) {
    for (path, identity) in made.into_iter().rev() {
        if identity.is_some() && safe_write::entry_identity(&path) == identity {
            let _ = std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path));
        }
    }
}

fn copy_tree(
    from: &Path,
    to: &Path,
    made: &mut Vec<Made>,
) -> Result<(), String> {
    std::fs::create_dir(to).map_err(|e| refuse_taken(e, "destination already exists"))?;
    made.push((to.to_path_buf(), safe_write::entry_identity(to)));
    for entry in std::fs::read_dir(from).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let dest = to.join(entry.file_name());
        if file_type.is_dir() {
            copy_tree(&entry.path(), &dest, made)?;
        } else if file_type.is_file() || file_type.is_symlink() {
            // A link is copied through: the copy follows it, and a link
            // to a folder or to nothing is an error, not a skip.
            safe_write::copy_file_flushed(&entry.path(), &dest)
                .map_err(|e| refuse_taken(e, "destination already exists"))?;
            let identity = safe_write::entry_identity(&dest);
            made.push((dest, identity));
        } else {
            return Err(format!(
                "cannot move {}",
                entry.file_name().to_string_lossy()
            ));
        }
    }
    safe_write::flush_directory(to).map_err(|e| e.to_string())?;
    Ok(())
}

struct SlotState<T> {
    applied: u64,
    current: Option<T>,
}

/// One live debouncing watcher plus the paths it was asked for.
/// `watched` holds the paths whose `watch` returned `Ok`; a path is
/// added only then, so a failed change leaves the set honest and the
/// next `update` retries it. `asked` also holds refused paths: a
/// partial watch may still watch part of them, so leaving the list
/// must still `unwatch` them.
struct LiveWatcher {
    debouncer: FsDebouncer,
    watched: std::collections::HashSet<PathBuf>,
    asked: std::collections::HashSet<PathBuf>,
    /// What each watched path was on the disk, to tell a watch that died
    /// with a deleted and remade path from one that is still alive.
    /// macOS follows the name, and needs none.
    #[cfg(not(target_os = "macos"))]
    meta: std::collections::HashMap<PathBuf, (u64, u64)>,
}

/// Which file or folder the system watches for `path`, or `None` when it
/// is gone. For a file, Windows watches its folder: a save that replaces
/// the file changes nothing there.
#[cfg(not(target_os = "macos"))]
fn path_fingerprint(path: &Path) -> Option<(u64, u64)> {
    #[cfg(windows)]
    let path = if path.is_dir() { path } else { path.parent()? };
    safe_write::place_on_disk(path)
}

/// Slot for the watcher. Each command takes a ticket as it arrives: the
/// last arrival wins, a stale ticket is a no-op, and `stop` drops the
/// watcher. `update` changes the live watcher in place, so events the
/// debouncer has seen but not yet told survive a list change. Locks: the slot `state` lock is held while
/// `watch` / `unwatch` run; those take `Watched` briefly inside
/// `ContentWatcher`. The debouncer callback thread takes only `Watched`
/// (via `filter`) and never the slot lock, so the two never wait on
/// each other.
struct WatcherSlot {
    next_ticket: std::sync::atomic::AtomicU64,
    state: Mutex<SlotState<LiveWatcher>>,
}

impl WatcherSlot {
    fn new() -> Self {
        Self {
            next_ticket: std::sync::atomic::AtomicU64::new(0),
            state: Mutex::new(SlotState {
                applied: 0,
                current: None,
            }),
        }
    }

    /// Arrival order. Call as the first thing a command does.
    fn ticket(&self) -> u64 {
        self.next_ticket
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    #[cfg(test)]
    fn is_active(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.current.is_some())
            .unwrap_or(false)
    }

    /// Drop the live watcher unless a newer ticket was already applied.
    fn stop(&self, ticket: u64) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        if ticket <= state.applied {
            return Ok(());
        }
        state.applied = ticket;
        state.current = None;
        Ok(())
    }

    /// Change the live watcher to watch `paths`, in place. Creates the
    /// debouncer only when there is none. Returns the paths that exist
    /// but the system refused to watch; a path that is gone is not
    /// reported. A stale ticket is a no-op and reports nothing.
    fn update<F>(
        &self,
        ticket: u64,
        recursive: bool,
        paths: &[String],
        create: F,
    ) -> Result<Vec<PathBuf>, String>
    where
        F: FnOnce() -> Result<FsDebouncer, String>,
    {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        if ticket <= state.applied {
            return Ok(Vec::new());
        }
        state.applied = ticket;
        let mut desired: Vec<PathBuf> = Vec::new();
        for p in paths {
            let p = PathBuf::from(p);
            if !desired.contains(&p) {
                desired.push(p);
            }
        }
        let desired_set: std::collections::HashSet<PathBuf> =
            desired.iter().cloned().collect();
        let mode = if recursive {
            notify::RecursiveMode::Recursive
        } else {
            notify::RecursiveMode::NonRecursive
        };
        if state.current.is_none() {
            let mut debouncer = create()?;
            let (watched, refused) =
                watch_paths_into(debouncer.watcher(), &desired, recursive);
            #[cfg(not(target_os = "macos"))]
            let meta = watched
                .iter()
                .filter_map(|p| path_fingerprint(p).map(|fp| (p.clone(), fp)))
                .collect();
            state.current = Some(LiveWatcher {
                debouncer,
                watched,
                asked: desired_set.clone(),
                #[cfg(not(target_os = "macos"))]
                meta,
            });
            return Ok(refused);
        }
        // Take the live watcher out while the slot lock is held; no
        // other call can see the slot as empty in between.
        let mut live = state.current.take().unwrap();
        let removals: Vec<PathBuf> = live
            .asked
            .difference(&desired_set)
            .cloned()
            .collect();
        {
            let watcher = live.debouncer.watcher();
            for path in &removals {
                let _ = watcher.unwatch(path);
            }
        }
        for path in &removals {
            live.asked.remove(path);
            live.watched.remove(path);
            #[cfg(not(target_os = "macos"))]
            live.meta.remove(path);
        }
        // On Linux, ask for every path of the list, also the ones
        // that stay: a watch dies with a folder or file deleted and
        // remade, and `notify` merges a watch that exists
        // (MASK_ADD), losing no event. This also puts back the
        // descendant watches a recursive removal took, and restores
        // helper folders. A staying path whose inode changed is
        // unwatched first: a deletion event still queued for the
        // old descriptor could otherwise be drained after the
        // re-watch and remove the new one. An unchanged inode
        // means the watch is alive, so it is only merged, and
        // pending events survive. Windows is asked again only for a
        // path that is another one now: a second watch there does not
        // merge. On macOS a staying path is not touched.
        let rewatch_staying = cfg!(target_os = "linux");
        let mut added_ok: Vec<PathBuf> = Vec::new();
        let mut refused: Vec<PathBuf> = Vec::new();
        {
            let watcher = live.debouncer.watcher();
            for path in &desired {
                let stays = live.watched.contains(path);
                #[cfg(not(target_os = "macos"))]
                let fp = path_fingerprint(path);
                #[cfg(not(target_os = "macos"))]
                let is_another = stays && live.meta.get(path).copied() != fp;
                #[cfg(target_os = "macos")]
                let is_another = false;
                if stays && !is_another && !rewatch_staying {
                    continue;
                }
                if is_another {
                    let _ = watcher.unwatch(path);
                }
                match watcher.watch(path, mode) {
                    Ok(()) => added_ok.push(path.clone()),
                    Err(_) => {
                        live.watched.remove(path);
                        if std::fs::metadata(path).is_ok() {
                            refused.push(path.clone());
                        }
                    }
                }
                #[cfg(not(target_os = "macos"))]
                if let Some(fp) = fp {
                    live.meta.insert(path.clone(), fp);
                }
                live.asked.insert(path.clone());
            }
        }
        for path in added_ok {
            live.watched.insert(path);
        }
        state.current = Some(live);
        Ok(refused)
    }
}

struct WatcherHolder(WatcherSlot);

/// The tree watcher is behind an Arc so `watch_dirs` can do its walk and
/// watch installation on a blocking thread: another command answers while a
/// workspace with many repositories is being watched.
struct DirWatcherHolder(std::sync::Arc<TreeWatcherSlot>);

#[tauri::command]
async fn watch_paths<R: Runtime>(app: AppHandle<R>, paths: Vec<String>) -> Result<(), String> {
    let Some(state) = app.try_state::<WatcherHolder>() else {
        return Ok(());
    };
    let ticket = state.0.ticket();
    let app_clone = app.clone();
    // Stays silent on refusals: the folder is watched too.
    state
        .0
        .update(
            ticket,
            false,
            &paths,
            move || {
                new_debouncer(Duration::from_millis(500), move |changed| {
                    let _ = app_clone.emit("fs-change", WatchEvent { paths: changed });
                })
            },
        )
        .map(|_| ())
}

#[tauri::command]
async fn stop_watching<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if let Some(state) = app.try_state::<WatcherHolder>() {
        let ticket = state.0.ticket();
        state.0.stop(ticket)?;
    }
    Ok(())
}

/// Returns the folders that exist but the system refused to watch, so
/// the frontend can tell the person once per folder.
///
/// Old form: `watch_dirs({ paths })` — watched every root recursively.
/// New form: `watch_dirs({ paths, includeHiddenEntries, respectGitignore,
/// opened, documents })`, where `opened` are the absolute paths of the
/// closed folders the tree has open and `documents` are the absolute paths
/// of the documents open in tabs (also parked ones). A path in `opened` or
/// `documents` outside an open root is refused with an error.
#[tauri::command]
async fn watch_dirs<R: Runtime>(
    app: AppHandle<R>,
    paths: Vec<String>,
    include_hidden_entries: Option<bool>,
    respect_gitignore: Option<bool>,
    opened: Option<Vec<String>>,
    documents: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let Some(state) = app.try_state::<DirWatcherHolder>() else {
        return Ok(Vec::new());
    };
    let slot = state.0.clone();
    let ticket = slot.ticket();
    let req = TreeWatchRequest {
        roots: paths,
        include_hidden_entries: include_hidden_entries.unwrap_or(false),
        respect_gitignore: respect_gitignore.unwrap_or(false),
        opened: opened.unwrap_or_default(),
        documents: documents.unwrap_or_default(),
    };
    let app_tree = app.clone();
    let app_docs = app.clone();
    tokio::task::spawn_blocking(move || {
        slot.update(ticket, &req, move |watched| {
            new_tree_debouncer(
                watched,
                move |changed| {
                    let _ = app_tree.emit("fs-tree-change", WatchEvent { paths: changed });
                },
                move |changed| {
                    let _ = app_docs.emit("fs-closed-doc-change", WatchEvent { paths: changed });
                },
            )
        })
        .map(|refused| {
            refused
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn stop_watching_dirs<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if let Some(state) = app.try_state::<DirWatcherHolder>() {
        let ticket = state.0.ticket();
        state.0.stop(ticket)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos_maximize {
    use objc2::encode::{Encode, Encoding, RefEncode};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    // The geometry types and the arithmetic helpers live in
    // `crate::pure_helpers` so the Miri sub-crate can exercise them
    // without the objc2 dependency. The `unsafe impl Encode` blocks
    // below stay here because (a) only the macOS build needs the
    // FFI encoding metadata, and (b) the orphan rule requires the
    // impl to live in the same crate as the type (which pure_helpers
    // provides — `Encode`/`RefEncode` are from objc2 but the structs
    // are local to this crate).
    pub use crate::pure_helpers::{
        ease_out_cubic, interpolate_frame, Point as CGPoint, Rect as CGRect, Size as CGSize,
    };

    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }

    unsafe impl RefEncode for CGPoint {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }

    unsafe impl Encode for CGSize {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }

    unsafe impl RefEncode for CGSize {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }

    unsafe impl Encode for CGRect {
        const ENCODING: Encoding =
            Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
    }

    unsafe impl RefEncode for CGRect {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }

    pub static SAVED_FRAME: Mutex<Option<CGRect>> = Mutex::new(None);
    pub static IS_ANIMATING: AtomicBool = AtomicBool::new(false);

    pub const STEPS: u64 = 12;
    pub const DURATION_MS: u64 = 200;

    extern "C" {
        pub static _dispatch_main_q: u8;
        pub fn dispatch_async_f(
            queue: *const u8,
            context: *mut std::ffi::c_void,
            work: extern "C" fn(*mut std::ffi::c_void),
        );
    }

    pub struct AnimStep {
        pub ns_window: *mut objc2::runtime::AnyObject,
        pub frame: CGRect,
        pub is_last: bool,
    }

    unsafe impl Send for AnimStep {}

    pub extern "C" fn apply_frame(context: *mut std::ffi::c_void) {
        unsafe {
            let step = Box::from_raw(context as *mut AnimStep);
            let _: () = objc2::msg_send![
                step.ns_window,
                setFrame: step.frame,
                display: true,
                animate: false
            ];
            if step.is_last {
                let _: () = objc2::msg_send![step.ns_window, release];
                IS_ANIMATING.store(false, Ordering::SeqCst);
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn toggle_maximize_instant(webview: tauri::Webview) -> Result<(), String> {
    use macos_maximize::*;
    use std::sync::atomic::Ordering;

    if IS_ANIMATING.load(Ordering::SeqCst) {
        return Ok(());
    }
    IS_ANIMATING.store(true, Ordering::SeqCst);

    webview
        .with_webview(|wv| unsafe {
            let ns_window: *mut objc2::runtime::AnyObject = wv.ns_window().cast();
            let current_frame: CGRect = objc2::msg_send![ns_window, frame];

            let target_frame = {
                let mut saved = SAVED_FRAME.lock().unwrap();
                if let Some(prev_frame) = saved.take() {
                    prev_frame
                } else {
                    *saved = Some(current_frame);
                    let screen: *mut objc2::runtime::AnyObject =
                        objc2::msg_send![ns_window, screen];
                    objc2::msg_send![screen, visibleFrame]
                }
            };

            let _: *mut objc2::runtime::AnyObject = objc2::msg_send![ns_window, retain];
            let ns_window_addr = ns_window as usize;

            std::thread::spawn(move || {
                let ns_window = ns_window_addr as *mut objc2::runtime::AnyObject;
                let sleep_ms = std::time::Duration::from_millis(DURATION_MS / STEPS);

                for i in 0..STEPS {
                    let is_last = i == STEPS - 1;
                    let frame = if is_last {
                        target_frame
                    } else {
                        let t = (i + 1) as f64 / STEPS as f64;
                        interpolate_frame(current_frame, target_frame, ease_out_cubic(t))
                    };

                    let step = Box::new(AnimStep {
                        ns_window,
                        frame,
                        is_last,
                    });
                    dispatch_async_f(
                        std::ptr::addr_of!(_dispatch_main_q),
                        Box::into_raw(step) as *mut std::ffi::c_void,
                        apply_frame,
                    );

                    if !is_last {
                        std::thread::sleep(sleep_ms);
                    }
                }
            });
        })
        .map_err(|e| e.to_string())
}

#[derive(Default)]
struct WindowMemory {
    #[cfg(target_os = "linux")]
    inner: Mutex<hyprland::Memory>,
}

#[tauri::command]
async fn hide_main_window(window: tauri::Window, app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if let Some(path) = hyprland::active_socket() {
        // The geometry has to be read while the window is still mapped, so
        // this hide awaits the compositor first. A show that starts in the
        // meantime (tray click, second launch) wins: the ticket tells this
        // hide it was overtaken, and it leaves the window shown. The check and
        // the hide run under one lock, which the show takes too.
        let ticket = hyprland::lock(&app.state::<WindowMemory>().inner).begin_hide();
        let geometry = tauri::async_runtime::spawn_blocking(move || {
            hyprland::read_geometry(&path, std::process::id())
        })
        .await
        .ok()
        .and_then(Result::ok);
        return hyprland::hide_if_current(
            &app.state::<WindowMemory>().inner,
            ticket,
            geometry.as_ref(),
            || window.hide(),
        )
        .unwrap_or(Ok(()))
        .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "linux"))]
    let _ = app;
    window.hide().map_err(|e| e.to_string())
}

/// Takes the main window off the screen for the end of the app, before the wait for
/// the servers. Only on the main thread, with the call of the system: the one of Tauri
/// is a message to this thread, which it would read after that wait.
pub(crate) fn hide_for_the_end<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(target_os = "linux")]
    if let Ok(window) = window.gtk_window() {
        use gtk::prelude::WidgetExt;
        window.hide();
        // The request waits in a buffer that is only sent when GTK runs again.
        if let Some(display) = gtk::gdk::Display::default() {
            display.flush();
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(window) = window.ns_window() {
        let window = window as *mut objc2::runtime::AnyObject;
        let nobody: Option<&objc2::runtime::AnyObject> = None;
        // SAFETY: the main thread, and the window lives until the app ends.
        let _: () = unsafe { objc2::msg_send![window, orderOut: nobody] };
        // The system does it at the end of this turn of the loop, after that wait.
        // SAFETY: a method of the class that takes and gives nothing.
        let _: () = unsafe { objc2::msg_send![objc2::class!(CATransaction), flush] };
    }
    #[cfg(windows)]
    if let Ok(window) = window.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
        // SAFETY: the thread of the window, which lives until the app ends.
        unsafe { ShowWindow(window.0, SW_HIDE) };
    }
}

async fn show_window(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;
    #[cfg(target_os = "linux")]
    {
        // Same lock as hide_main_window, so a hide still finishing can't
        // land between taking the saved geometry and showing.
        let (saved, shown) =
            hyprland::show_with(&app.state::<WindowMemory>().inner, || window.show());
        shown.map_err(|e| e.to_string())?;
        if let (Some(saved), Some(path)) = (saved, hyprland::active_socket()) {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                hyprland::restore(&path, std::process::id(), saved)
            })
            .await;
        }
    }
    #[cfg(not(target_os = "linux"))]
    window.show().map_err(|e| e.to_string())?;
    // Showing and focusing leave a minimized window minimized.
    if window.is_minimized().unwrap_or(false) {
        window.unminimize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn show_main_window(app: AppHandle) -> Result<(), String> {
    show_window(app).await
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn toggle_maximize_instant(window: tauri::Window, app: AppHandle) -> Result<(), String> {
    #[cfg(not(target_os = "linux"))]
    let _ = app;
    #[cfg(target_os = "linux")]
    if let Some(path) = hyprland::active_socket() {
        let state_path = path.clone();
        if let Ok(Ok(g)) = tauri::async_runtime::spawn_blocking(move || {
            hyprland::read_geometry(&state_path, std::process::id())
        })
        .await
        {
            if g.floating && g.fullscreen == 0 {
                if let Ok(mut memory) = app.state::<WindowMemory>().inner.lock() {
                    memory.last_rect = Some(g.rect);
                }
            }
        }
        if matches!(
            tauri::async_runtime::spawn_blocking(move || hyprland::toggle(
                &path,
                std::process::id()
            ))
            .await,
            Ok(Ok(()))
        ) {
            return Ok(());
        }
    }
    if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    if let Some(path) = hyprland::active_socket() {
        if let Ok(Ok((_, maximized))) =
            tauri::async_runtime::spawn_blocking(move || hyprland::state(&path, std::process::id()))
                .await
        {
            return Ok(maximized);
        }
    }
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
async fn hyprland_window_control() -> bool {
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(|| hyprland::active_socket().is_some())
            .await
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Show the tray icon `id` as a symbolic one, which the Omarchy bar paints with
/// its own text color (see tray_symbolic.rs). `false` means that the icon was
/// left as it was: another desktop, no such tray, or a step that failed.
#[tauri::command]
async fn set_symbolic_tray_icon(app: tauri::AppHandle, id: String) -> bool {
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(move || tray_symbolic::show(&app, &id))
            .await
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, id);
        false
    }
}

/// "dark" or "light" from GTK's dark-theme setting, which tao sets from the
/// freedesktop portal when the window is created and on every switch.
#[cfg(target_os = "linux")]
fn gtk_theme(settings: &gtk::Settings) -> &'static str {
    use gtk::prelude::*;
    if settings.is_gtk_application_prefer_dark_theme() {
        "dark"
    } else {
        "light"
    }
}

/// The desktop's current light/dark scheme (Linux; `None` elsewhere). Read
/// from the same GTK setting the `system-theme-changed` event follows, so the
/// two never disagree. A sync command, so it runs on the main thread like GTK
/// needs.
#[cfg(target_os = "linux")]
#[tauri::command]
fn system_theme() -> Option<&'static str> {
    gtk::Settings::default().map(|settings| gtk_theme(&settings))
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn system_theme() -> Option<&'static str> {
    None
}

/// Make the hidden menu bar in `vbox` answer its accelerators, all but Ctrl+Z
/// and Ctrl+Y. A menu set later brings a new bar and registers every key again,
/// so this has to run after each one.
#[cfg(target_os = "linux")]
fn keep_menu_shortcuts(window: &gtk::Window, vbox: &gtk::Box) {
    use gtk::gdk::{keys::constants, ModifierType};
    use gtk::prelude::*;
    for child in vbox.children() {
        if let Ok(bar) = child.downcast::<gtk::MenuBar>() {
            bar.connect_can_activate_accel(|_, _| true);
            // Showing a hidden window again (tray, second launch, updater)
            // runs show_all on its widgets, which would bring this bar back;
            // show_all skips it with this set.
            bar.set_no_show_all(true);
        }
    }
    // The menu's Undo and Redo would take these keys before the page sees them
    // and run WebKit's own undo, but the editor keeps its own history.
    for group in gtk::accel_groups_from_object(window) {
        for key in [constants::z, constants::y] {
            group.disconnect_key(*key, ModifierType::CONTROL_MASK);
        }
    }
}

/// Hide the window's menu bar but keep its accelerators (Ctrl+O has no JS
/// handler). Linux uses this once the app menu is set: the toolbar is the menu
/// there, as on Windows. No-op on macOS, where the menu lives in the system
/// menu bar.
#[tauri::command]
fn hide_window_menu(window: tauri::Window) -> Result<(), String> {
    window.hide_menu().map_err(|e| e.to_string())?;
    // GTK 3 only activates a menu bar's accelerators while the bar is mapped,
    // so a hidden bar would silently drop every shortcut. Queued after
    // hide_menu's own main-thread work, so the bar exists by then.
    #[cfg(target_os = "linux")]
    {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                use gtk::prelude::Cast;
                if let (Ok(gtk_window), Ok(vbox)) = (win.gtk_window(), win.default_vbox()) {
                    keep_menu_shortcuts(gtk_window.upcast_ref(), &vbox);
                }
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Which caption buttons can do something here. The Linux probe talks to the
/// compositor, so it runs off the main thread.
#[tauri::command]
async fn window_capabilities() -> window_caps::WindowCapabilities {
    tauri::async_runtime::spawn_blocking(window_caps::current)
        .await
        .unwrap_or(window_caps::WindowCapabilities::ALL)
}

/// Return command-line args passed to the process (for file-open on cold start),
/// until their file is open: a page that comes back must not open it again.
/// On Windows/Linux, double-clicking an associated file passes the path as argv[1].
#[tauri::command]
fn get_startup_args(files: tauri::State<'_, FilesToOpen>) -> Vec<String> {
    files.startup()
}

/// The files of a second start that no page opened yet.
#[tauri::command]
fn files_sent_to_open(files: tauri::State<'_, FilesToOpen>) -> Vec<SentFile> {
    files.take_sent()
}

#[tauri::command]
fn file_opened(files: tauri::State<'_, FilesToOpen>, path: String) {
    files.opened(&path);
}

/// The unsaved text of the page before this one. Every system brings a page
/// back (`page_rule.rs`), so the page sends its list on every one.
#[tauri::command]
fn unsaved_text_read<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
) -> Kept {
    let came_back = app
        .state::<page_rule::PageEnds>()
        .page_back(webview.url().ok());
    app.state::<UnsavedText>().read(came_back)
}

#[tauri::command]
fn unsaved_text_replace(
    kept: tauri::State<'_, UnsavedText>,
    page: u64,
    tabs: Vec<Unsaved>,
) -> bool {
    kept.replace(page, tabs)
}

/// An e2e run keeps its window out of the way. `scripts/run-e2e.sh` always
/// exports this port; `bun run dev:app` does not. `MARKDRAW_BACKGROUND=0`
/// opens the window in front, to watch a run or walk through the app by hand.
#[cfg(all(debug_assertions, target_os = "macos"))]
fn in_background() -> bool {
    std::env::var_os("TAURI_MCP_BRIDGE_PORT").is_some()
        && std::env::var_os("MARKDRAW_BACKGROUND").is_none_or(|value| value != "0")
}

/// Leaves a thin line of the window in the bottom right corner of the
/// rightmost monitor and lets the pointer through it. The line is on purpose:
/// macOS stops drawing a page that is hidden or fully covered, so animations
/// would never end.
#[cfg(all(debug_assertions, target_os = "macos"))]
fn put_aside(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    // In points: monitors can have different scale factors.
    let corner = |m: &tauri::Monitor| {
        let scale = m.scale_factor();
        let position = m.position().to_logical::<f64>(scale);
        let size = m.size().to_logical::<f64>(scale);
        (position.x + size.width, position.y + size.height)
    };
    let monitors = window.available_monitors()?;
    let rightmost = monitors
        .iter()
        .map(corner)
        .max_by(|a, b| a.0.total_cmp(&b.0));
    if let Some((right, bottom)) = rightmost {
        window.set_position(tauri::LogicalPosition::new(right - 1.0, bottom - 2.0))?;
    }
    window.set_ignore_cursor_events(true)?;
    window.set_visible_on_all_workspaces(true)?;
    window.set_always_on_top(true)
}

/// Show or hide the dock icon on macOS by changing the activation policy.
/// `Accessory` removes the app from the dock; `Regular` brings it back.
#[cfg(target_os = "macos")]
#[tauri::command]
fn set_dock_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    // An e2e run stays `Prohibited` (see `run`): `Regular` would let it take
    // the focus.
    #[cfg(all(debug_assertions, target_os = "macos"))]
    if in_background() {
        return Ok(());
    }
    // Dev keeps the dock icon (never the hidden "tray"/accessory mode) so the
    // dev instance stays visible and distinct from a running prod build.
    let visible = if cfg!(debug_assertions) {
        true
    } else {
        visible
    };
    let policy = if visible {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    };
    app.set_activation_policy(policy).map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn set_dock_visible() -> Result<(), String> {
    Ok(())
}

/// Dev-only: stamp a "DEV" badge on the macOS dock icon so the dev instance is
/// visually distinct from a running prod build (Tauri exposes no badge API).
#[cfg(all(debug_assertions, target_os = "macos"))]
fn set_dev_dock_badge() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;
    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        let label = NSString::from_str("DEV");
        app.dockTile().setBadgeLabel(Some(&label));
    }
}

/// Whether this print may go on: the first call with its id, or any call
/// with no id (an older page). A re-sent call is answered as if nothing
/// happened, and the first print is never cancelled or shortened.
fn print_may_go(calls: &OnceCalls, call_id: Option<&str>) -> bool {
    match call_id {
        None | Some("") => true,
        Some(id) => calls.0.claim(id),
    }
}

#[tauri::command]
fn print_webview(
    webview: tauri::Webview,
    calls: tauri::State<'_, OnceCalls>,
    call_id: Option<String>,
) -> Result<(), String> {
    if !print_may_go(&calls, call_id.as_deref()) {
        return Ok(());
    }
    webview.print().map_err(|e| e.to_string())
}

/// The configuration that every window is made from.
///
/// The browser keys are off: on Windows F5 and Ctrl+R load the whole app again,
/// and the text that was not saved is lost. WebView2 keeps the keys of moving and
/// of editing text, and gives the others to the page. Only Windows has the
/// setting. Here and not in `tauri.conf.json`, because the files of the dev and
/// e2e apps replace its whole list of windows.
pub(crate) fn tauri_context<R: tauri::Runtime>() -> tauri::Context<R> {
    let mut context: tauri::Context<R> = tauri::generate_context!();
    for window in &mut context.config_mut().app.windows {
        window.browser_accelerator_keys = false;
    }
    context
}

/// The settings that the app starts with.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut context = tauri_context();
    #[cfg(target_os = "linux")]
    {
        disable_main_window_native_drag_drop(context.config_mut());
        // Before GTK starts: the windows take it as their class.
        gtk::glib::set_prgname(Some(program_name(&context.config().identifier)));
    }
    context
}

/// The opener plugin. In the AppImage, links go through `child_env`, so that
/// the browser does not get the variables of the package: the plugin starts it
/// with the whole environment of the app and has no option for that. Folders
/// need nothing: the app asks the file manager over D-Bus and does not start it.
///
/// Everywhere, a numbered `open_url` or `reveal_item_in_dir` is claimed once:
/// a call sent again after a page reload answers as if nothing happened, and
/// the first one goes on to the plugin (and its scope check) untouched.
fn link_opener<R: Runtime>() -> Box<dyn tauri::plugin::Plugin<R>> {
    let plugin = tauri_plugin_opener::init();
    #[cfg(target_os = "linux")]
    let appimage = child_env::in_appimage();
    #[cfg(not(target_os = "linux"))]
    let appimage = false;
    Box::new(link_opener::clean_links(plugin, appimage))
}

mod link_opener {
    use std::sync::{Arc, Mutex};
    use tauri::ipc::{CommandScope, Invoke, InvokeBody, ScopeValue};
    use tauri::plugin::{Builder, Plugin, TauriPlugin};
    use tauri::{Manager, Runtime, State};

    /// Takes `open_url` and leaves everything else to `opener`, the real plugin.
    /// With `appimage`, plain links go through `child_env`; without it, only
    /// the once-guard applies, and the plugin keeps its own scope check.
    pub fn clean_links<R: Runtime>(
        opener: impl Plugin<R> + 'static,
        appimage: bool,
    ) -> TauriPlugin<R, serde_json::Value> {
        let script = opener.initialization_script_2().map(|script| script.script);
        let opener = Arc::new(Mutex::new(opener));
        let to_start = opener.clone();
        let once = Arc::new(crate::invoke_once::Once::default());
        let mut builder = Builder::<R, serde_json::Value>::new("opener")
            .setup(move |app, api| {
                if appimage {
                    // Read here: the `GlobalScope` of a command of this crate is
                    // that of the app, not that of the plugin.
                    app.manage(api.scope::<ScopeEntry>()?);
                }
                let mut opener = to_start.lock().map_err(|e| e.to_string())?;
                opener.initialize(app, api.config().clone())
            })
            .invoke_handler(move |invoke| {
                // A re-sent call with the same id does nothing: the plugin
                // is not touched at all, so no browser or file manager opens
                // a second time. The first call is claimed and forwarded, so
                // its scope check and its work go on as today.
                if is_numbered_opener_call(&invoke)
                    && crate::invoke_once::claim_numbered(&once, invoke.message.payload())
                        == Some(false)
                {
                    invoke.resolver.respond(Ok::<(), tauri::ipc::InvokeError>(()));
                    return true;
                }
                if appimage && is_plain_link(&invoke) {
                    let open: fn(Invoke<R>) -> bool = tauri::generate_handler![open_url];
                    return open(invoke);
                }
                opener
                    .lock()
                    .is_ok_and(|mut opener| opener.extend_api(invoke))
            });
        if let Some(script) = script {
            builder = builder.js_init_script(script);
        }
        builder.build()
    }

    /// An `open_url` or `reveal_item_in_dir` the page numbered, so a re-send
    /// can be told from a new request with the same content.
    fn is_numbered_opener_call<R: Runtime>(invoke: &Invoke<R>) -> bool {
        matches!(invoke.message.command(), "open_url" | "reveal_item_in_dir")
    }

    /// A link for the default program, not for one that the page names.
    fn is_plain_link<R: Runtime>(invoke: &Invoke<R>) -> bool {
        let names_a_program = matches!(
            invoke.message.payload(),
            InvokeBody::Json(body) if body.get("with").is_some_and(|with| !with.is_null())
        );
        invoke.message.command() == "open_url" && !names_a_program
    }

    /// An entry of the plugin's scope in the capabilities. The plugin keeps its
    /// own type private.
    #[derive(Debug, serde::Deserialize)]
    pub struct ScopeEntry {
        url: Option<String>,
        app: Option<serde_json::Value>,
    }

    /// Whether the scope lets `url` open with the default program. It reads the
    /// form the capabilities use, `<start>*`. Any other pattern allows nothing,
    /// and any refusal refuses all, so a scope it cannot read never opens more.
    pub fn allowed(url: &str, allow: &[Arc<ScopeEntry>], deny: &[Arc<ScopeEntry>]) -> bool {
        deny.is_empty()
            && allow
                .iter()
                .filter(|entry| entry.app.is_none())
                .filter_map(|entry| entry.url.as_deref()?.strip_suffix('*'))
                .any(|start| !start.contains(['*', '?', '[']) && url.starts_with(start))
    }

    #[tauri::command]
    async fn open_url(
        command_scope: CommandScope<ScopeEntry>,
        plugin_scope: State<'_, ScopeValue<ScopeEntry>>,
        url: String,
    ) -> Result<(), tauri_plugin_opener::Error> {
        let all = |command: &[Arc<ScopeEntry>], plugin: &[Arc<ScopeEntry>]| {
            command.iter().chain(plugin).cloned().collect::<Vec<_>>()
        };
        let allow = all(command_scope.allows(), plugin_scope.allows());
        let deny = all(command_scope.denies(), plugin_scope.denies());
        if !allowed(&url, &allow, &deny) {
            return Err(tauri_plugin_opener::Error::ForbiddenUrl { url, with: None });
        }
        // Always there: only the AppImage has this command.
        crate::child_env::open_link(&url)
            .ok_or(tauri_plugin_opener::Error::UnsupportedPlatform)??;
        Ok(())
    }
}

/// Disable WebKitGTK's DMA-BUF renderer when an NVIDIA driver is loaded,
/// unless the user already chose a value for the variable.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn should_disable_dmabuf_renderer(user_set: bool, nvidia_driver_loaded: bool) -> bool {
    !user_set && nvidia_driver_loaded
}

/// Turn the native window drag-and-drop off for the main window on Linux.
///
/// WebKitGTK's GTK-level drag signals (the ones `dragDropEnabled` feeds)
/// deliver no external file drops on native Wayland sessions, so the page
/// handles HTML5 `dragenter`/`dragover`/`drop` instead (src/lib/dnd.ts);
/// that needs the native drop off. macOS and Windows keep it.
///
/// Set on the context before the app is built rather than in
/// `tauri.linux.conf.json`: Tauri merges the platform config over
/// `tauri.conf.json` and then the `--config` files over everything
/// (tauri-utils `config::parse::read_from`, then the `TAURI_CONFIG` merge in
/// tauri-build; tauri-cli does the same in `helpers/config.rs`), and
/// `tauri.dev.conf.json`/`tauri.e2e.conf.json` declare the `windows` array,
/// which JSON merge patch replaces wholesale — a platform file would lose in
/// dev and e2e. `Context::config_mut` is the documented hook for changing the
/// config before the app is built (tauri `Context::config_mut`).
#[cfg(target_os = "linux")]
fn disable_main_window_native_drag_drop(config: &mut tauri::utils::config::Config) {
    for window in &mut config.app.windows {
        if window.label == "main" {
            window.drag_drop_enabled = false;
        }
    }
}

/// The name that the desktop knows the windows by: the one of the program for the app
/// that people install, and another one for the builds of development and of the tests,
/// which are another app in the dock.
#[cfg(target_os = "linux")]
fn program_name(identifier: &str) -> &str {
    identifier.strip_prefix("app.").unwrap_or(identifier)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    let asked_first = win_quit::be_asked_first();

    // WebKitGTK's DMA-BUF renderer alternates between old and new frames on
    // NVIDIA drivers (tabs, tree and outline flickered between two states).
    // Must be set before the first WebView exists; a value the user set wins.
    #[cfg(target_os = "linux")]
    if should_disable_dmabuf_renderer(
        std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some(),
        std::path::Path::new("/proc/driver/nvidia/version").exists(),
    ) {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // Before GTK starts and before any other thread exists. `wayland,x11`
    // falls back to X11 if the Wayland connection fails.
    #[cfg(target_os = "linux")]
    if hyprland::prefers_wayland(|name| std::env::var(name).ok()) {
        std::env::set_var("GDK_BACKEND", "wayland,x11");
    }

    // After the variables, for they make threads.
    #[cfg(target_os = "linux")]
    linux_quit::prepare();
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    memory_back::watch();

    #[allow(unused_mut)]
    let mut builder = page_access::guard(tauri::Builder::default());

    // Dev-only: bind on 127.0.0.1 so the MCP bridge isn't exposed on the LAN.
    // Uses the plugin's default port (9223) so `@hypothesi/tauri-mcp-server`
    // connects with no extra configuration. `TAURI_MCP_BRIDGE_PORT` overrides
    // the base port so an isolated e2e instance (scripts/run-e2e.sh) can bind
    // its own port instead of colliding with — or being discovered instead
    // of — a manually run dev app already bound on 9223. Unset/invalid keeps
    // the default, so `bun run dev:app` is unchanged.
    #[cfg(debug_assertions)]
    {
        let bridge_port = std::env::var("TAURI_MCP_BRIDGE_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .unwrap_or(9223);
        builder = builder.plugin(
            tauri_plugin_mcp_bridge::Builder::new()
                .bind_address("127.0.0.1")
                .base_port(bridge_port)
                .build(),
        );
    }

    // Single-instance ONLY in release. In dev the plugin is skipped so a dev
    // build coexists with a running prod build (same identifier) without the
    // lock collision that forwards args + steals focus + reloads the other
    // instance. Dev keeps the prod identifier, so its AI config (ai.json) is
    // shared/preserved — no fallback to the Mock provider.
    #[cfg(not(debug_assertions))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // When a second instance opens with file args, emit an event
            // so the frontend can navigate to the file.
            let arguments = argv.into_iter().skip(1);
            for path in files_to_open::named_files(arguments, std::path::Path::new(&cwd)) {
                // Kept too: no page hears the event while it is dead.
                app.state::<FilesToOpen>().send(path.clone());
                let _ = app.emit("open-file", path.clone());
            }
            // Focus the existing window and restore dock icon
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = show_window(app).await;
                    let _ = window.set_focus();
                });
            }
        }));
    }

    #[cfg(target_os = "linux")]
    {
        builder = builder.plugin(media_guard::plugin());
    }

    #[cfg(windows)]
    {
        builder = builder.plugin(page_menu::plugin());
    }

    // macOS activates every app it opens, whatever the window's `focus` says.
    // An e2e run must not take the keyboard from whoever uses the computer.
    #[cfg(all(debug_assertions, target_os = "macos"))]
    {
        builder = builder.activate_ignoring_other_apps(!in_background());
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder.on_web_content_process_terminate(mac_page::on_terminate);
    }
    {
        builder = builder.on_window_event(page_rule::on_window_event);
    }

    #[allow(unused_mut)]
    let mut app = builder
        // A page that starts loading (a reload) can no longer answer what the
        // MCP server asked of the old one: fail those requests now instead of
        // letting them wait out their deadline.
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                webview
                    .state::<std::sync::Arc<mcp_server::Registry>>()
                    .page_reloading();
                // The programs of the old page end with what they started;
                // the new page's are not registered yet.
                webview.state::<CliStreamManager>().page_reloading();
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Ok(data) = handle.path().app_data_dir() {
                    let now = std::time::SystemTime::now();
                    cleanup_old_indexes(&data.join("ai-index"), &handle.state::<IndexManager>(), now);
                }
            });
            let registry = app
                .state::<std::sync::Arc<mcp_server::Registry>>()
                .inner()
                .clone();
            // The user's masking choice is loaded, and the `main` window wired
            // for live-state and approval events, before the endpoint can
            // accept a single call.
            match app.path().app_config_dir() {
                Ok(directory) => {
                    registry.configure(&directory);
                    app.state::<HtmlPreviewState>().keep_key_in(&directory);
                }
                Err(_) => {
                    warning::warn("Markdraw MCP settings directory unavailable; masking stays on")
                }
            }
            registry.attach_window(mcp_server::tauri_main(app.handle().clone()));
            registry.attach_confirm(mcp_server::tauri_confirm(app.handle().clone()));
            match mcp_server::AppEndpoint::start(registry) {
                Ok(endpoint) => {
                    *app.state::<Mutex<Option<mcp_server::AppEndpoint>>>()
                        .lock()
                        .unwrap() = Some(endpoint);
                }
                Err(error) => warning::warn(format!(
                    "Markdraw MCP endpoint unavailable ({:?})",
                    error.kind()
                )),
            }
            // Dev: mark the dock icon with a "DEV" badge (runs on the main thread).
            #[cfg(all(debug_assertions, target_os = "macos"))]
            set_dev_dock_badge();
            // macOS-only: make the green traffic-light button do ZOOM
            // (= classic "maximize") instead of entering native
            // fullscreen. The default behaviour hides the entire
            // title bar — including the close/min/max buttons — and
            // since Markdraw already has its own reader/zen mode
            // (Cmd+. / F11), losing system fullscreen is a fair
            // trade for keeping the traffic lights always visible
            // after a maximize gesture.
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use objc2::runtime::AnyObject;
                if let Ok(handle) = window.ns_window() {
                    let ns_window = handle as *mut AnyObject;
                    // NSWindowCollectionBehaviorFullScreenNone =
                    //   1 << 9. Bitwise-OR with the existing flags
                    //   so other Tauri-managed collection behaviour
                    //   (like ignoring exposé) survives the patch.
                    const FULL_SCREEN_NONE: usize = 1 << 9;
                    unsafe {
                        let current: usize = objc2::msg_send![ns_window, collectionBehavior];
                        let next = current | FULL_SCREEN_NONE;
                        let _: () = objc2::msg_send![ns_window, setCollectionBehavior: next];
                    }
                }
            }
            #[cfg(all(debug_assertions, target_os = "macos"))]
            if in_background() {
                if let Some(window) = app.get_webview_window("main") {
                    put_aside(&window)?;
                }
            }
            // Windows and Linux: drop the native window frame. `titleBarStyle:
            // "Overlay"` in the config is a macOS-only setting, so both keep
            // native decorations (on Linux, the GTK header bar) — and the app
            // draws its own caption buttons there (`<WindowControls />` in
            // app.tsx), which showed BOTH sets of min/max/close. Disabling
            // decorations at runtime avoids duplicating the whole
            // `app.windows` array into per-platform configs (platform configs
            // replace arrays whole).
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_decorations(false);
            }
            #[cfg(windows)]
            win_quit::watch(app.handle(), asked_first);
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = page_ends::watch(&window) {
                    warning::warn(format!(
                        "The page is not watched, and stays dead if it ends: {error}"
                    ));
                }
            }
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = win_page::watch(&window) {
                    warning::warn(format!(
                        "The page is not watched, and stays dead if it ends: {error}"
                    ));
                }
            }
            // Tell the front-end when the desktop switches between light and
            // dark (the Linux tray icon follows it). tao watches the
            // freedesktop portal and sets this GTK setting to match, here on
            // the main thread, so watch the setting.
            #[cfg(target_os = "linux")]
            if let Some(settings) = gtk::Settings::default() {
                use gtk::prelude::*;
                let handle = app.handle().clone();
                settings.connect_gtk_application_prefer_dark_theme_notify(move |settings| {
                    let _ = handle.emit("system-theme-changed", gtk_theme(settings));
                });
            }
            let _ = app;
            Ok(())
        })
        .plugin_boxed(dialog_once::dialog_plugin())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin_boxed(link_opener())
        .plugin(tauri_plugin_http::init())
        .manage(std::sync::Arc::new(mcp_server::Registry::default()))
        .manage(Mutex::new(None::<mcp_server::AppEndpoint>))
        .manage(WindowMemory::default())
        .manage(FilesToOpen::new(files_to_open::named_files(
            std::env::args().skip(1),
            &std::env::current_dir().unwrap_or_default(),
        )))
        .manage(page_rule::PageEnds::default())
        .manage(UnsavedText::default())
        .manage(SystemQuit::default())
        .manage(WatcherHolder(WatcherSlot::new()))
        .manage(DirWatcherHolder(std::sync::Arc::new(TreeWatcherSlot::new())))
        .manage(McpManager::default())
        .manage(HttpStreamManager::default())
        .manage(CliStreamManager::default())
        .manage(IndexManager::default())
        .manage(DialogCalls::default())
        .manage(OnceCalls::default())
        .invoke_handler(file_queue::in_order(tauri::generate_handler![
            mcp_set_roots,
            mcp_state_respond,
            mcp_approval_respond,
            mcp_server_get_settings,
            mcp_server_set_settings,
            open_directory_dialog,
            save_file_dialog,
            save_file_copy,
            read_dir,
            read_dir_changes,
            read_file,
            are_one_file,
            read_file_relative,
            read_files_relative,
            read_file_bytes_confined,
            reply_link_destination,
            open_in_default_app,
            find_in_files,
            get_startup_args,
            files_sent_to_open,
            file_opened,
            unsaved_text_read,
            unsaved_text_replace,
            system_quit_answer,
            system_quit_over,
            session_unsaved,
            set_dock_visible,
            toggle_maximize_instant,
            window_is_maximized,
            hide_main_window,
            show_main_window,
            hyprland_window_control,
            hide_window_menu,
            system_theme,
            set_symbolic_tray_icon,
            window_capabilities,
            print_webview,
            write_file,
            rename_file,
            trash_path,
            create_file,
            create_dir,
            copy_path,
            move_path,
            watch_paths,
            stop_watching,
            watch_dirs,
            stop_watching_dirs,
            ai_set_api_key,
            ai_get_api_key,
            ai_delete_api_key,
            ai_read_env,
            ai_read_config,
            ai_write_config,
            ai_mcp_connect,
            ai_mcp_authorize,
            ai_mcp_disconnect,
            ai_mcp_list_servers,
            mcp_discover,
            skills_discover,
            ai_mcp_list_tools,
            ai_mcp_call_tool,
            ai_mcp_cancel_call,
            ai_http_stream,
            ai_http_stream_cancel,
            cli_detect_binary,
            cli_probe_subscription,
            cli_chat_stream,
            cli_chat_cancel,
            ai_http_get_json,
            cli_list_models,
            codex_models_cache,
            ai_index_status,
            ai_index_staleness,
            ai_index_sync,
            ai_index_search,
            ai_index_delete,
            html_preview_register,
            html_preview_set_overlay,
            html_preview_clear_overlay,
            page_print_prepare,
            page_print_run,
            page_print_cancel,
            find_crash_recoveries,
            recover_crashed_save,
            chats_list,
            chats_read,
            chats_write,
            chats_delete,
            chats_set_aside,
        ]))
        .build(app_context())
        .expect("error while building tauri application");

    #[cfg(all(debug_assertions, target_os = "macos"))]
    if in_background() {
        app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
    }

    #[cfg(target_os = "macos")]
    mac_quit::watch(app.handle());
    #[cfg(target_os = "linux")]
    linux_quit::watch(app.handle());

    app.run(|_app, _event| {
        // `ExitRequested` with `code: None` is not needed for a dead page: the
        // `CloseRequested` handler of `page_rule::on_window_event` ends the
        // app itself, since Tauri prevents the close while the dead page
        // still has a listener.
        _app.state::<page_rule::PageEnds>().on_run_event(&_event);
        if matches!(_event, tauri::RunEvent::Exit) {
            // The text is saved and the questions were answered: every way out that
            // calls `exit` meets here.
            hide_for_the_end(_app);
            _app.state::<std::sync::Arc<mcp_server::Registry>>()
                .shutdown();
            if let Some(endpoint) = _app
                .state::<Mutex<Option<mcp_server::AppEndpoint>>>()
                .lock()
                .unwrap()
                .take()
            {
                endpoint.stop();
            }
        }
        if matches!(_event, tauri::RunEvent::Exit) {
            // The two endings run at the same time: the exit takes no longer
            // than the longer one.
            let handle = _app.clone();
            let cli = std::thread::spawn(move || {
                handle.state::<CliStreamManager>().on_run_event(&tauri::RunEvent::Exit);
            });
            _app.state::<McpManager>().on_run_event(&_event);
            let _ = cli.join();
        } else {
            _app.state::<McpManager>().on_run_event(&_event);
        }
        // macOS: when the OS asks the app to open a file (double-click on
        // an associated .md/.adoc), Tauri delivers it as RunEvent::Opened.
        // We forward the path to the frontend via an event.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { ref urls } = _event {
            // Kept too: no page hears the event while it is dead, and the
            // next page replays what is kept until it is open.
            let paths = files_to_open::keep_opened(&_app.state::<FilesToOpen>(), urls);
            for path in &paths {
                let _ = _app.emit("open-file", path.clone());
            }
        }
        // macOS Dock click after a close that hid the window while no
        // tray icon exists (the tray is disabled or failed to start).
        // Same restore path as the tray action and a second instance:
        // show through the Linux-aware helper, then focus.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            if let Some(window) = _app.get_webview_window("main") {
                let app = _app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = show_window(app).await;
                    let _ = window.set_focus();
                });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ctrl+Z and Ctrl+Y belong to the editor, every other menu shortcut to the
    /// menu, also after the menu is set again (a page reload does that), be it a
    /// new menu or the same one. The window is never shown.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires a display"]
    fn hidden_menu_leaves_undo_and_redo_to_the_page() {
        use gtk::gdk::{keys::constants, ModifierType};
        use gtk::prelude::*;
        use muda::{accelerator::Accelerator, Menu, MenuItem, PredefinedMenuItem, Submenu};

        gtk::init().expect("a display");
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        let vbox = gtk::Box::new(gtk::Orientation::Vertical, 0);
        window.add(&vbox);
        let new_menu = || {
            let open: Accelerator = "CmdOrCtrl+O".parse().unwrap();
            let edit = Submenu::with_items(
                "Edit",
                true,
                &[
                    &MenuItem::new("Open Folder...", true, Some(open)),
                    &PredefinedMenuItem::undo(None),
                    &PredefinedMenuItem::redo(None),
                ],
            )
            .unwrap();
            Menu::with_items(&[&edit]).unwrap()
        };
        let menu_takes =
            |key: u32| gtk::accel_groups_activate(&window, key, ModifierType::CONTROL_MASK);

        let first = new_menu();
        let second = new_menu();
        for (step, menu) in [
            ("first menu", &first),
            ("new menu", &second),
            ("same menu again", &second),
        ] {
            menu.init_for_gtk_window(&window, Some(&vbox)).unwrap();
            menu.hide_for_gtk_window(&window).unwrap();
            keep_menu_shortcuts(&window, &vbox);

            assert!(menu_takes(*constants::o), "{step}: Ctrl+O is lost");
            assert!(!menu_takes(*constants::z), "{step}: the menu takes Ctrl+Z");
            assert!(!menu_takes(*constants::y), "{step}: the menu takes Ctrl+Y");

            menu.remove_for_gtk_window(&window).unwrap();
        }
    }

    /// The Linux native drag-and-drop switch touches only the main window:
    /// the drop handler and the drag-over highlight are wired to `main`, and
    /// any future window must keep the native behaviour it was configured
    /// with. The window labels come from `WindowConfig::label`, whose default
    /// is "main" (tauri-utils config).
    #[cfg(target_os = "linux")]
    #[test]
    fn only_the_installed_app_has_the_name_of_the_program() {
        let name_in = |settings: &str| {
            let settings: serde_json::Value = serde_json::from_str(settings).unwrap();
            super::program_name(settings["identifier"].as_str().unwrap()).to_owned()
        };
        assert_eq!(name_in(include_str!("../tauri.conf.json")), env!("CARGO_PKG_NAME"));
        assert_eq!(name_in(include_str!("../tauri.dev.conf.json")), "markdraw-dev");
        assert_eq!(name_in(include_str!("../tauri.e2e.conf.json")), "markdraw-e2e");

        let context: tauri::Context<tauri::test::MockRuntime> = super::app_context();
        let given = gtk::glib::prgname().unwrap();
        assert_eq!(given, super::program_name(&context.config().identifier));
    }

    // Linux only: so is the switch (`disable_main_window_native_drag_drop`).
    #[cfg(target_os = "linux")]
    #[test]
    fn native_drag_drop_goes_off_only_for_the_main_window() {
        use tauri::utils::config::{Config, WindowConfig};

        let mut config = Config::default();
        config.app.windows = vec![
            WindowConfig {
                label: "main".to_string(),
                ..WindowConfig::default()
            },
            WindowConfig {
                label: "editor".to_string(),
                ..WindowConfig::default()
            },
        ];
        assert!(config.app.windows[0].drag_drop_enabled);
        assert!(config.app.windows[1].drag_drop_enabled);

        disable_main_window_native_drag_drop(&mut config);

        assert!(!config.app.windows[0].drag_drop_enabled);
        assert!(config.app.windows[1].drag_drop_enabled);
    }

    #[test]
    fn no_window_of_the_app_has_the_keys_of_a_browser() {
        let context = tauri_context::<tauri::test::MockRuntime>();
        let windows = &context.config().app.windows;
        let labels: Vec<_> = windows.iter().map(|window| &window.label[..]).collect();
        assert_eq!(labels, ["main"]);
        assert!(windows
            .iter()
            .all(|window| !window.browser_accelerator_keys));
    }

    /// A window that code makes with a builder does not come from there, and
    /// F5 in it would load the app again.
    #[test]
    fn no_code_makes_another_window() {
        fn makers(folder: &std::path::Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                if path.is_dir() {
                    makers(&path, found);
                } else if name.ends_with(".rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    // The tests of a file are its end.
                    let app = text.split("mod tests {").next().unwrap();
                    // In two parts, so that this line is not one of them.
                    if app.contains(concat!("WindowBuilder", "::")) {
                        found.push(name);
                    }
                }
            }
        }
        let mut found = Vec::new();
        makers(
            std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src")),
            &mut found,
        );
        found.sort();
        // Files that are only tests, but for one.
        let known = [
            "command_tests.rs",
            "http_body_reads.rs",
            // Not a test: the hidden window that prints a page on a Mac.
            "print_page.rs",
            "save_file_copy_tests.rs",
            // Of `mcp_programs` and of `mcp_server`.
            "tests.rs",
            "tests.rs",
        ];
        assert_eq!(found, known);
    }

    #[test]
    fn dmabuf_renderer_is_disabled_only_for_nvidia_without_a_user_choice() {
        assert!(should_disable_dmabuf_renderer(false, true));
        assert!(!should_disable_dmabuf_renderer(false, false));
        assert!(!should_disable_dmabuf_renderer(true, true));
        assert!(!should_disable_dmabuf_renderer(true, false));
    }
    use std::fs;
    use tempfile::tempdir;

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"").unwrap();
    }

    fn names(entries: &[DirEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.name.as_str()).collect()
    }

    fn opts(hidden: bool, respect: bool) -> ReadDirOptions<'static> {
        ReadDirOptions {
            include_hidden_entries: hidden,
            respect_gitignore: respect,
            opened: &[],
        }
    }

    fn opts_opened<'a>(hidden: bool, respect: bool, opened: &'a [String]) -> ReadDirOptions<'a> {
        ReadDirOptions {
            include_hidden_entries: hidden,
            respect_gitignore: respect,
            opened,
        }
    }

    /// The dialogs app: no dialog plugin, so touching a dialog panics — which
    /// is how these tests see whether a call reached one.
    fn dialog_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(DialogCalls::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
    }

    fn mtime(path: &Path) -> std::time::SystemTime {
        fs::metadata(path).unwrap().modified().unwrap()
    }

    #[test]
    fn a_re_sent_print_is_answered_without_printing() {
        let calls = OnceCalls::default();
        assert!(print_may_go(&calls, Some("call-1")), "the first print goes on");
        assert!(!print_may_go(&calls, Some("call-1")), "the re-send does not");
        assert!(print_may_go(&calls, None), "a call with no id still runs");
        assert!(print_may_go(&calls, Some("")), "an empty id counts as no id");
        assert!(print_may_go(&calls, Some("call-2")), "another print is another call");
    }

    #[test]
    fn a_re_sent_open_directory_dialog_answers_cancelled_and_opens_nothing() {
        let app = dialog_app();
        let calls = app.state::<DialogCalls>();
        assert!(calls.0.claim("call-1"), "the first call took the id");
        let answer = tauri::async_runtime::block_on(open_directory_dialog(
            app.handle().clone(),
            calls,
            "call-1".into(),
        ));
        assert_eq!(answer, Ok(None), "a re-send is answered like a cancel");
    }

    #[test]
    fn a_re_sent_save_file_dialog_answers_cancelled_and_makes_no_folder() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join(".markdraw/chats");
        let before = mtime(dir.path());
        let app = dialog_app();
        let calls = app.state::<DialogCalls>();
        assert!(calls.0.claim("call-1"), "the first call took the id");
        let answer = tauri::async_runtime::block_on(save_file_dialog(
            app.handle().clone(),
            calls,
            "call-1".into(),
            Some(missing.display().to_string()),
            "chat.md".into(),
        ));
        assert_eq!(answer, Ok(None), "a re-send is answered like a cancel");
        assert!(!missing.exists(), "the re-send leaves no folder behind");
        // `MadeFolders` rolls its folders back on the way out, so the parent's
        // clock is what shows a folder was made and un-made at all.
        assert_eq!(mtime(dir.path()), before, "the re-send touches no folder");
    }

    #[test]
    fn the_first_call_of_each_dialog_is_not_answered_by_the_guard() {
        // Without the dialog plugin, reaching a dialog panics: the panic is the
        // proof that the guard let the first call through.
        let app = dialog_app();
        let calls = app.state::<DialogCalls>();
        let reached = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            tauri::async_runtime::block_on(open_directory_dialog(
                app.handle().clone(),
                calls.clone(),
                "call-1".into(),
            ))
        }));
        assert!(reached.is_err(), "the first open call never reached a dialog");
        let dir = tempdir().unwrap();
        let reached = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            tauri::async_runtime::block_on(save_file_dialog(
                app.handle().clone(),
                calls,
                "call-2".into(),
                Some(dir.path().join("chats").display().to_string()),
                "chat.md".into(),
            ))
        }));
        assert!(reached.is_err(), "the first save call never reached a dialog");
    }

    #[test]
    fn two_sends_of_one_save_at_the_same_time_open_one_dialog() {
        // The app is leaked so the two tasks own only `Send` pieces, as the
        // spawn of `ai_http.rs` does: what reaches the dialog panics there,
        // and the panic travels back as the failure of its join.
        let dir = tempdir().unwrap();
        let missing = dir.path().join(".markdraw/chats");
        let app: &'static tauri::App<tauri::test::MockRuntime> =
            Box::leak(Box::new(dialog_app()));
        let sends = [0, 1].map(|_| {
            tauri::async_runtime::spawn(save_file_dialog(
                app.handle().clone(),
                app.state::<DialogCalls>(),
                "call-1".into(),
                Some(missing.display().to_string()),
                "chat.md".into(),
            ))
        });
        let answers: Vec<_> = tauri::async_runtime::block_on(async move {
            let [first, second] = sends;
            vec![first.await, second.await]
        });
        let reached = answers.iter().filter(|answer| answer.is_err()).count();
        let cancelled = answers
            .iter()
            .filter(|answer| matches!(answer, Ok(Ok(None))))
            .count();
        assert_eq!(reached, 1, "exactly one call opened a dialog");
        assert_eq!(cancelled, 1, "the call at the same time was answered the cancel");
        assert!(!missing.exists(), "the folder of the canceled window is gone");
    }

    #[test]
    fn create_file_makes_an_empty_file() {
        let dir = tempdir().unwrap();
        create_file_impl(dir.path(), "notes.md").unwrap();
        let p = dir.path().join("notes.md");
        assert!(p.exists());
        assert_eq!(fs::read_to_string(&p).unwrap(), "");
    }

    #[test]
    fn create_file_makes_parent_dirs() {
        let dir = tempdir().unwrap();
        create_file_impl(dir.path(), "a/b/c.md").unwrap();
        assert!(dir.path().join("a/b/c.md").exists());
    }

    #[test]
    fn create_file_refuses_to_overwrite() {
        let dir = tempdir().unwrap();
        touch(&dir.path().join("x.md"));
        fs::write(dir.path().join("x.md"), b"keep").unwrap();
        let err = create_file_impl(dir.path(), "x.md").unwrap_err();
        assert!(err.contains("already exists"), "got: {err}");
        assert_eq!(fs::read_to_string(dir.path().join("x.md")).unwrap(), "keep");
    }

    #[test]
    fn create_file_rejects_parent_traversal() {
        let dir = tempdir().unwrap();
        let err = create_file_impl(dir.path(), "../escape.md").unwrap_err();
        assert_eq!(err, "invalid path");
        assert!(!dir.path().parent().unwrap().join("escape.md").exists());
    }

    #[test]
    fn create_file_rejects_absolute_path() {
        let dir = tempdir().unwrap();
        let err = create_file_impl(dir.path(), "/tmp/escape.md").unwrap_err();
        assert_eq!(err, "invalid path");
    }

    #[test]
    fn create_dir_makes_nested_dirs() {
        let dir = tempdir().unwrap();
        create_dir_impl(dir.path(), "a/b/c").unwrap();
        assert!(dir.path().join("a/b/c").is_dir());
    }

    #[test]
    fn create_dir_refuses_to_overwrite() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("d")).unwrap();
        let err = create_dir_impl(dir.path(), "d").unwrap_err();
        assert!(err.contains("already exists"), "got: {err}");
    }

    #[test]
    fn create_dir_rejects_traversal() {
        let dir = tempdir().unwrap();
        let err = create_dir_impl(dir.path(), "../evil").unwrap_err();
        assert_eq!(err, "invalid path");
    }

    /// Every entry below `dir`, with where a link points. Links are not followed.
    fn everything_in(dir: &Path) -> Vec<String> {
        let mut found = Vec::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let kind = fs::symlink_metadata(&path).unwrap();
            if kind.is_symlink() {
                found.push(format!("{path:?} -> {:?}", fs::read_link(&path).unwrap()));
            } else if kind.is_dir() {
                found.push(format!("{path:?}/"));
                found.extend(everything_in(&path));
            } else {
                found.push(format!("{path:?} {:?}", fs::read(&path).unwrap()));
            }
        }
        found.sort();
        found
    }

    /// A workspace `ws` with `note.md` and the folder `docs`, beside the folder
    /// `outside`, which no command may change.
    struct LinkedWorkspace {
        dir: tempfile::TempDir,
        ws: PathBuf,
        outside: PathBuf,
    }

    impl LinkedWorkspace {
        fn new() -> Self {
            let dir = tempdir().unwrap();
            let (ws, outside) = (dir.path().join("ws"), dir.path().join("outside"));
            fs::create_dir_all(ws.join("docs")).unwrap();
            fs::create_dir_all(outside.join("deep")).unwrap();
            fs::write(ws.join("note.md"), b"note").unwrap();
            fs::write(outside.join("secret.md"), b"secret").unwrap();
            Self { dir, ws, outside }
        }

        /// Asks for `relative` with the four commands that can make its folders.
        /// Each one must refuse it and leave the disk as it was.
        fn refuses(&self, relative: &str) -> [String; 4] {
            let before = everything_in(self.dir.path());
            let ws = self.ws.as_path();
            let shown: String = relative.chars().take(80).collect();
            let checked = |command: &str, result: Result<(), String>| {
                let after = everything_in(self.dir.path());
                assert!(after == before, "{command} {shown:?} changed the disk");
                result.expect_err(&format!("{command} accepted {shown:?}"))
            };
            [
                checked("create_file", create_file_impl(ws, relative)),
                checked("create_dir", create_dir_impl(ws, relative)),
                checked("copy", copy_path_impl(ws, "note.md", ws, relative)),
                checked("move", move_path_impl(ws, "note.md", ws, relative)),
            ]
        }

        fn refuses_as_outside(&self, relative: &str) {
            // By the check, before `create` looks at the folders again.
            assert_eq!(
                check_parent_within_root(&self.ws, relative).unwrap_err(),
                "destination escapes workspace root",
                "{relative}"
            );
            for error in self.refuses(relative) {
                assert_eq!(error, "destination escapes workspace root", "{relative}");
            }
        }

        /// The error of the system that the page reads, by its number, as "a file
        /// is where the path needs a folder" (`nameRefusalOf`).
        fn refuses_as_file_in_path(&self, relative: &str, unix_number: u32) {
            let number = if cfg!(windows) { 183 } else { unix_number };
            for error in self.refuses(relative) {
                assert!(
                    error.ends_with(&format!("(os error {number})")),
                    "{relative}: {error}"
                );
            }
        }
    }

    #[test]
    fn a_link_to_the_outside_as_first_folder_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("shared"));
        on.refuses_as_outside("shared/new/x.md");
        on.refuses_as_outside("shared/deep/new/er/x.md");
    }

    #[test]
    fn a_link_to_the_outside_as_middle_folder_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("docs/shared"));
        on.refuses_as_outside("docs/shared/new/x.md");
        on.refuses_as_outside("docs/shared/deep/new/x.md");
    }

    #[test]
    fn a_link_to_the_outside_as_last_folder_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("docs/shared"));
        on.refuses_as_outside("docs/shared/x.md");
        // The answer does not tell which names exist out there.
        on.refuses_as_outside("docs/shared/secret.md");
    }

    #[test]
    fn a_link_to_a_link_to_the_outside_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("docs/second"));
        crate::test_links::link_dir(on.ws.join("docs/second"), on.ws.join("first"));
        on.refuses_as_outside("first/new/x.md");
    }

    /// The name of the folder outside starts with the name of the workspace.
    #[test]
    fn a_link_to_a_sibling_with_a_longer_name_creates_nothing() {
        let on = LinkedWorkspace::new();
        fs::create_dir(on.dir.path().join("ws-old")).unwrap();
        crate::test_links::link_dir(on.dir.path().join("ws-old"), on.ws.join("old"));
        on.refuses_as_outside("old/new/x.md");
    }

    #[test]
    fn dot_and_empty_components_do_not_hide_a_link() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("shared"));
        on.refuses_as_outside("./shared/new/x.md");
        on.refuses_as_outside(".//shared/.//new//./x.md");
        create_file_impl(&on.ws, "./docs//./new/x.md").unwrap();
        assert!(on.ws.join("docs/new/x.md").is_file());
    }

    /// Where the disk ignores capitals the link is found under the other name.
    /// Where it does not, that name is free, and the folder is made inside.
    #[test]
    fn a_link_asked_for_with_other_capitals_creates_nothing_outside() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("shared"));
        if on.ws.join("SHARED").exists() {
            on.refuses_as_outside("SHARED/new/x.md");
        } else {
            let before = everything_in(&on.outside);
            create_file_impl(&on.ws, "SHARED/new/x.md").unwrap();
            assert!(on.ws.join("SHARED/new/x.md").is_file());
            assert_eq!(everything_in(&on.outside), before);
        }
    }

    #[test]
    fn a_broken_link_in_the_path_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(on.outside.join("gone"), on.ws.join("broken"));
        crate::test_links::link_dir(on.ws.join("missing"), on.ws.join("docs/broken"));
        for folder in ["broken", "broken/new", "docs/broken", "docs/broken/new"] {
            on.refuses_as_file_in_path(&format!("{folder}/x.md"), 17);
        }
    }

    #[test]
    fn a_link_that_leads_to_itself_creates_nothing() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(on.ws.join("loop"), on.ws.join("loop"));
        on.refuses_as_file_in_path("loop/x.md", 17);
        on.refuses_as_file_in_path("loop/new/x.md", 17);
    }

    #[test]
    fn a_file_or_a_link_to_a_file_in_the_path_creates_nothing() {
        let on = LinkedWorkspace::new();
        fs::write(on.ws.join("docs/plain"), b"plain").unwrap();
        crate::test_links::link_file(on.outside.join("secret.md"), on.ws.join("far"));
        crate::test_links::link_file(on.ws.join("docs/plain"), on.ws.join("near"));
        for file in ["docs/plain", "far", "near"] {
            on.refuses_as_file_in_path(&format!("{file}/x.md"), 17);
            on.refuses_as_file_in_path(&format!("{file}/new/x.md"), 20);
        }
    }

    /// Writing through the broken link would make its target.
    #[test]
    fn a_broken_link_with_the_name_of_the_new_entry_is_an_existing_entry() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_file(on.outside.join("made.md"), on.ws.join("docs/x.md"));
        assert_eq!(
            on.refuses("docs/x.md"),
            [
                "file already exists",
                "directory already exists",
                "destination already exists",
                "destination already exists",
            ]
        );
    }

    #[test]
    fn a_rename_does_not_replace_a_broken_link() {
        let on = LinkedWorkspace::new();
        let link = on.ws.join("docs/x.md");
        crate::test_links::link_file(on.outside.join("made.md"), &link);
        assert_eq!(
            rename_file_impl(&on.ws, "note.md", "docs/x.md"),
            Err("destination already exists".into())
        );
        assert_eq!(fs::read(on.ws.join("note.md")).unwrap(), b"note");
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    }

    #[test]
    fn a_link_inside_the_workspace_still_takes_new_entries() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(on.ws.join("docs"), on.ws.join("same"));
        create_file_impl(&on.ws, "same/a/b/file.md").unwrap();
        create_dir_impl(&on.ws, "same/c/d/folder").unwrap();
        copy_path_impl(&on.ws, "note.md", &on.ws, "same/e/f/copy.md").unwrap();
        move_path_impl(&on.ws, "note.md", &on.ws, "same/g/h/moved.md").unwrap();
        assert!(on.ws.join("docs/a/b/file.md").is_file());
        assert!(on.ws.join("docs/c/d/folder").is_dir());
        assert_eq!(fs::read(on.ws.join("docs/e/f/copy.md")).unwrap(), b"note");
        assert_eq!(fs::read(on.ws.join("docs/g/h/moved.md")).unwrap(), b"note");
        assert!(!on.ws.join("note.md").exists());
    }

    #[test]
    fn a_workspace_opened_through_a_link_takes_new_entries_and_refuses_the_outside() {
        let mut on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("shared"));
        let real = on.ws.clone();
        on.ws = on.dir.path().join("opened");
        crate::test_links::link_dir(&real, &on.ws);
        on.refuses_as_outside("shared/new/x.md");
        create_file_impl(&on.ws, "a/b/x.md").unwrap();
        assert!(real.join("a/b/x.md").is_file());
    }

    #[test]
    fn a_folder_name_too_long_for_the_system_creates_nothing() {
        let on = LinkedWorkspace::new();
        let name = "n".repeat(300);
        for relative in [format!("{name}/x.md"), format!("fresh/{name}/x.md")] {
            refused_as_too_long(on.refuses(&relative));
        }
    }

    #[test]
    fn an_entry_name_too_long_for_the_system_creates_no_folder() {
        let on = LinkedWorkspace::new();
        refused_as_too_long(on.refuses(&format!("fresh/{}", "n".repeat(300))));
    }

    /// Each name is short enough, and the folder still fits: the whole does not.
    #[cfg(unix)]
    #[test]
    fn a_path_too_long_for_the_system_creates_nothing() {
        let on = LinkedWorkspace::new();
        let limit = if cfg!(target_os = "linux") {
            4096
        } else {
            1024
        };
        let room = limit - fs::canonicalize(&on.ws).unwrap().as_os_str().len();
        let mut folder = String::from("fresh");
        while folder.len() < room - 100 {
            folder.push_str("/forty-letters-for-the-name-of-one-folder");
        }
        refused_as_too_long(on.refuses(&format!("{folder}/{}", "f".repeat(200))));
    }

    fn refused_as_too_long(errors: [String; 4]) {
        let numbers: &[u32] = match std::env::consts::OS {
            "windows" => &[123, 206],
            "linux" => &[36],
            _ => &[63],
        };
        for error in errors {
            assert!(
                numbers
                    .iter()
                    .any(|number| error.ends_with(&format!("(os error {number})"))),
                "{error}"
            );
        }
    }

    #[cfg(unix)]
    struct Locked(PathBuf);
    #[cfg(unix)]
    impl Locked {
        fn mode(&self, mode: u32) {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.0, fs::Permissions::from_mode(mode)).unwrap();
        }
    }
    // Also when an assertion fails: the test folder must go away.
    #[cfg(unix)]
    impl Drop for Locked {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_folder_out_of_reach_is_refused_for_the_permission() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(on.outside.join("deep"), on.ws.join("far"));
        let outside = Locked(on.outside.clone());
        outside.mode(0o000);
        let errors = ["far/x.md", "far/new/x.md"].map(|to| create_file_impl(&on.ws, to));
        outside.mode(0o755);
        for error in errors {
            let error = error.unwrap_err();
            assert!(error.ends_with("(os error 13)"), "{error}");
        }
        assert!(everything_in(&on.outside.join("deep")).is_empty());
    }

    /// Joined to a folder, `C:new` is a place on the drive C, not a name in it.
    #[cfg(windows)]
    #[test]
    fn a_drive_letter_in_any_part_creates_nothing() {
        let on = LinkedWorkspace::new();
        for relative in [
            "C:new/x.md",
            "docs/C:new/x.md",
            "docs/C:x.md",
            "docs/C:/x.md",
        ] {
            for error in on.refuses(relative) {
                assert_eq!(error, "invalid path", "{relative}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_without_permission_gets_nothing() {
        let on = LinkedWorkspace::new();
        let docs = Locked(on.ws.join("docs"));
        docs.mode(0o555);
        for relative in ["docs/x.md", "docs/new/x.md"] {
            for error in on.refuses(relative) {
                assert!(error.ends_with("(os error 13)"), "{relative}: {error}");
            }
        }
        docs.mode(0o000);
        let error = create_file_impl(&on.ws, "docs/new/x.md").unwrap_err();
        docs.mode(0o755);
        assert!(error.ends_with("(os error 13)"), "{error}");
        assert_eq!(everything_in(&docs.0), Vec::<String>::new());
    }

    #[test]
    fn a_refused_copy_or_move_creates_no_folder() {
        let on = LinkedWorkspace::new();
        crate::test_links::link_dir(&on.outside, on.ws.join("shared"));
        crate::test_links::link_dir(on.ws.join("docs"), on.ws.join("same"));
        fs::write(on.ws.join("docs/taken.md"), b"taken").unwrap();
        let before = everything_in(on.dir.path());
        for (from, to, reason) in [
            (
                "shared/secret.md",
                "fresh/a/x.md",
                "source escapes workspace root",
            ),
            ("note.md", "docs/taken.md", "destination already exists"),
            ("docs", "docs/fresh/a/docs", "a folder into itself"),
            ("docs", "same/fresh/a/docs", "a folder into itself"),
            ("gone.md", "fresh/x.md", "(os error 2)"),
        ] {
            for refused in [
                copy_path_impl(&on.ws, from, &on.ws, to),
                move_path_impl(&on.ws, from, &on.ws, to),
            ] {
                let error = refused.unwrap_err();
                assert!(error.ends_with(reason), "{from} to {to}: {error}");
                assert_eq!(everything_in(on.dir.path()), before, "{from} to {to}");
            }
        }
    }

    /// Another program puts a link in the place of a folder that was checked.
    #[test]
    fn a_folder_replaced_by_a_link_after_the_check_creates_nothing_outside() {
        for relative in ["docs/new/x.md", "docs/x.md"] {
            let on = LinkedWorkspace::new();
            let before = everything_in(&on.outside);
            let checked = check_parent_within_root(&on.ws, relative).unwrap();
            fs::remove_dir(on.ws.join("docs")).unwrap();
            crate::test_links::link_dir(&on.outside, on.ws.join("docs"));
            assert_eq!(
                checked.create().unwrap_err(),
                "destination escapes workspace root",
                "{relative}"
            );
            assert_eq!(everything_in(&on.outside), before, "{relative}");
        }
    }

    /// Another program makes the same folder, or a link with its name.
    #[test]
    fn a_folder_that_appears_after_the_check_is_used_only_inside_the_workspace() {
        let on = LinkedWorkspace::new();
        let checked = check_parent_within_root(&on.ws, "docs/a/b/x.md").unwrap();
        fs::create_dir(on.ws.join("docs/a")).unwrap();
        checked.create().unwrap();
        assert!(on.ws.join("docs/a/b").is_dir());

        let before = everything_in(&on.outside);
        let checked = check_parent_within_root(&on.ws, "docs/c/d/x.md").unwrap();
        crate::test_links::link_dir(&on.outside, on.ws.join("docs/c"));
        assert_eq!(
            checked.create().unwrap_err(),
            "destination escapes workspace root"
        );
        assert_eq!(everything_in(&on.outside), before);
    }

    #[test]
    fn copy_file_duplicates_content() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), b"hello").unwrap();
        copy_path_impl(dir.path(), "a.md", dir.path(), "a (1).md").unwrap();
        assert_eq!(fs::read(dir.path().join("a (1).md")).unwrap(), b"hello");
        // original is untouched.
        assert_eq!(fs::read(dir.path().join("a.md")).unwrap(), b"hello");
    }

    #[test]
    fn copy_file_into_subdir_creates_parents() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), b"x").unwrap();
        copy_path_impl(dir.path(), "a.md", dir.path(), "sub/deep/a.md").unwrap();
        assert!(dir.path().join("sub/deep/a.md").exists());
    }

    #[test]
    fn copy_dir_recursively_mirrors_subtree() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/inner")).unwrap();
        fs::write(dir.path().join("src/top.md"), b"1").unwrap();
        fs::write(dir.path().join("src/inner/leaf.md"), b"2").unwrap();
        copy_path_impl(dir.path(), "src", dir.path(), "src-copy").unwrap();
        assert_eq!(fs::read(dir.path().join("src-copy/top.md")).unwrap(), b"1");
        assert_eq!(
            fs::read(dir.path().join("src-copy/inner/leaf.md")).unwrap(),
            b"2"
        );
    }

    #[test]
    fn copy_refuses_to_overwrite_existing_destination() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), b"x").unwrap();
        fs::write(dir.path().join("b.md"), b"y").unwrap();
        let err = copy_path_impl(dir.path(), "a.md", dir.path(), "b.md").unwrap_err();
        assert_eq!(err, "destination already exists");
    }

    /// The other program took the name in the moment between the check and
    /// the copy: the same refusal, and its entry — a file, a link, a folder
    /// — stays as it made it, with no copy written into it or through it.
    #[test]
    fn a_copy_refuses_a_name_taken_in_the_moment_of_the_copy() {
        for kind in ["file", "link", "folder"] {
            let dir = tempdir().unwrap();
            fs::write(dir.path().join("note.md"), b"the copy").unwrap();
            fs::write(dir.path().join("outside.md"), b"made elsewhere").unwrap();
            let dest = dir.path().join("out.md");
            let take = |path: &Path| match kind {
                "file" => fs::write(path, b"made elsewhere").unwrap(),
                "link" => crate::test_links::link_file(dir.path().join("outside.md"), path),
                "folder" => fs::create_dir(path).unwrap(),
                other => unreachable!("{other}"),
            };
            let err =
                copy_path_with(dir.path(), "note.md", dir.path(), "out.md", &take).unwrap_err();
            assert_eq!(err, "destination already exists", "{kind}");
            match kind {
                "file" | "link" => {
                    assert_eq!(fs::read(&dest).unwrap(), b"made elsewhere", "{kind}")
                }
                "folder" => assert!(dest.is_dir()),
                _ => {}
            }
        }
    }

    /// The same moment, with a folder being copied: the copy refuses the
    /// folder another program made and does not write into it.
    #[test]
    fn a_folder_copy_refuses_a_name_taken_in_the_moment_of_the_copy() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("docs/note.md"), b"note").unwrap();
        let take = |path: &Path| {
            fs::create_dir(path).unwrap();
            fs::write(path.join("made.md"), b"made").unwrap();
        };
        let err = copy_path_with(dir.path(), "docs", dir.path(), "copy", &take).unwrap_err();
        assert_eq!(err, "destination already exists");
        assert_eq!(fs::read(dir.path().join("copy/made.md")).unwrap(), b"made");
        assert!(!dir.path().join("copy/note.md").exists());
    }

    #[test]
    fn a_failed_folder_copy_takes_away_only_what_it_made() {
        let dir = tempdir().unwrap();
        let (from, to) = (dir.path().join("docs"), dir.path().join("copy"));
        fs::create_dir_all(from.join("inner")).unwrap();
        fs::create_dir(from.join("other")).unwrap();
        for name in ["a.md", "inner/b.md", "inner/c.md", "other/d.md"] {
            fs::write(from.join(name), b"ours").unwrap();
        }
        let mut made = Vec::new();
        copy_tree(&from, &to, &mut made).unwrap();
        // Another program takes a name, and puts a file of its own in the folder.
        fs::write(dir.path().join("theirs.md"), b"theirs").unwrap();
        fs::rename(dir.path().join("theirs.md"), to.join("inner/b.md")).unwrap();
        fs::write(to.join("inner/new.md"), b"theirs").unwrap();
        take_away(made);
        assert_eq!(fs::read(to.join("inner/b.md")).unwrap(), b"theirs");
        assert_eq!(fs::read(to.join("inner/new.md")).unwrap(), b"theirs");
        for gone in ["a.md", "inner/c.md", "other"] {
            assert!(!to.join(gone).exists(), "{gone}");
        }
    }

    /// The place of the copy already holds a folder, or a link to one: the
    /// copy refuses it, where the folder of before was taken as the place
    /// to copy into.
    #[test]
    fn a_folder_copy_does_not_write_into_a_folder_that_is_there() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/note.md"), b"note").unwrap();
        fs::create_dir(dir.path().join("dest")).unwrap();
        fs::write(dir.path().join("dest/theirs.md"), b"theirs").unwrap();
        let err =
            copy_dir_beside_saves(&dir.path().join("src"), &dir.path().join("dest")).unwrap_err();
        assert_eq!(err, "destination already exists");
        assert_eq!(
            fs::read(dir.path().join("dest/theirs.md")).unwrap(),
            b"theirs"
        );
        assert_eq!(fs::read_dir(dir.path().join("dest")).unwrap().count(), 1);
        crate::test_links::link_dir(dir.path().join("dest"), dir.path().join("alias"));
        let err =
            copy_dir_beside_saves(&dir.path().join("src"), &dir.path().join("alias")).unwrap_err();
        assert_eq!(err, "destination already exists");
        assert!(fs::symlink_metadata(dir.path().join("alias"))
            .unwrap()
            .is_symlink());
    }

    #[test]
    fn copy_refuses_directory_into_itself() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("docs")).unwrap();
        let err = copy_path_impl(dir.path(), "docs", dir.path(), "docs/copy").unwrap_err();
        assert_eq!(err, "cannot copy a folder into itself");
    }

    #[test]
    fn copy_across_roots_duplicates_into_other_workspace() {
        let a = tempdir().unwrap();
        let b = tempdir().unwrap();
        fs::write(a.path().join("note.md"), b"hi").unwrap();
        copy_path_impl(a.path(), "note.md", b.path(), "note.md").unwrap();
        // original stays in A, copy lands in B.
        assert_eq!(fs::read(a.path().join("note.md")).unwrap(), b"hi");
        assert_eq!(fs::read(b.path().join("note.md")).unwrap(), b"hi");
    }

    #[test]
    fn move_within_root_relocates_file() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("a.md"), b"x").unwrap();
        move_path_impl(dir.path(), "a.md", dir.path(), "sub/a.md").unwrap();
        assert!(!dir.path().join("a.md").exists());
        assert_eq!(fs::read(dir.path().join("sub/a.md")).unwrap(), b"x");
    }

    #[test]
    fn move_across_roots_relocates_and_removes_source() {
        let a = tempdir().unwrap();
        let b = tempdir().unwrap();
        fs::write(a.path().join("note.md"), b"hi").unwrap();
        move_path_impl(a.path(), "note.md", b.path(), "note.md").unwrap();
        assert!(!a.path().join("note.md").exists());
        assert_eq!(fs::read(b.path().join("note.md")).unwrap(), b"hi");
    }

    #[test]
    fn move_across_roots_relocates_a_directory_tree() {
        let a = tempdir().unwrap();
        let b = tempdir().unwrap();
        fs::create_dir_all(a.path().join("docs/inner")).unwrap();
        fs::write(a.path().join("docs/inner/leaf.md"), b"1").unwrap();
        move_path_impl(a.path(), "docs", b.path(), "docs").unwrap();
        assert!(!a.path().join("docs").exists());
        assert_eq!(fs::read(b.path().join("docs/inner/leaf.md")).unwrap(), b"1");
    }

    #[cfg(target_os = "linux")]
    mod move_fallback {
        use super::*;
        use std::io;

        /// Runs `work` in a thread where the kernel answers `errno` to each
        /// listed syscall: a real failure in the real move, for this thread
        /// alone. Refusing the rename forces the copy fallback.
        fn refusing<T: Send>(pairs: &[(libc::c_long, libc::c_int)], work: impl FnOnce() -> T + Send) -> T {
            fn step(code: u32, k: u32, jf: u8) -> libc::sock_filter {
                libc::sock_filter { code: code as u16, jt: 0, jf, k }
            }
            const LOAD: u32 = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
            const EQUAL: u32 = libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K;
            const RETURN: u32 = libc::BPF_RET | libc::BPF_K;
            let mut program = vec![step(LOAD, 0, 0)];
            for &(syscall, errno) in pairs {
                program.push(step(EQUAL, syscall as u32, 1));
                program.push(step(RETURN, libc::SECCOMP_RET_ERRNO | errno as u32, 0));
                program.push(step(LOAD, 0, 0));
            }
            program.push(step(RETURN, libc::SECCOMP_RET_ALLOW, 0));
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let filter = libc::sock_fprog { len: program.len() as u16, filter: program.as_mut_ptr() };
                        // SAFETY: `filter` points at a complete program.
                        unsafe {
                            assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
                            assert_eq!(
                                libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &filter),
                                0,
                                "{}",
                                io::Error::last_os_error()
                            );
                        }
                        work()
                    })
                    .join()
                    .unwrap()
            })
        }

        const RENAMES: [libc::c_long; 2] = [libc::SYS_rename, libc::SYS_renameat2];

        #[test]
        fn a_move_between_disks_copies_then_deletes_the_source() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir_all(a.path().join("docs/inner")).unwrap();
            fs::write(a.path().join("docs/top.md"), b"1").unwrap();
            fs::write(a.path().join("docs/inner/leaf.md"), b"2").unwrap();
            fs::write(a.path().join("note.md"), b"hi").unwrap();
            refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "docs", b.path(), "docs").unwrap();
                move_path_impl(a.path(), "note.md", b.path(), "note.md").unwrap();
            });
            assert!(!a.path().join("docs").exists());
            assert!(!a.path().join("note.md").exists());
            assert_eq!(fs::read(b.path().join("docs/top.md")).unwrap(), b"1");
            assert_eq!(fs::read(b.path().join("docs/inner/leaf.md")).unwrap(), b"2");
            assert_eq!(fs::read(b.path().join("note.md")).unwrap(), b"hi");
        }

        #[test]
        fn a_copy_whose_flush_fails_keeps_the_source_whole() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir_all(a.path().join("docs/inner")).unwrap();
            fs::write(a.path().join("docs/top.md"), b"1").unwrap();
            fs::write(a.path().join("docs/inner/leaf.md"), b"2").unwrap();
            fs::write(a.path().join("note.md"), b"hi").unwrap();
            let result = refusing(
                &[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV), (libc::SYS_fsync, libc::EIO)],
                || {
                    (
                        move_path_impl(a.path(), "docs", b.path(), "docs"),
                        move_path_impl(a.path(), "note.md", b.path(), "note.md"),
                    )
                },
            );
            assert!(result.0.is_err() && result.1.is_err(), "{result:?}");
            // The source is whole and what the move had copied is gone.
            assert_eq!(fs::read(a.path().join("docs/top.md")).unwrap(), b"1");
            assert_eq!(fs::read(a.path().join("docs/inner/leaf.md")).unwrap(), b"2");
            assert_eq!(fs::read(a.path().join("note.md")).unwrap(), b"hi");
            assert!(!b.path().join("docs").exists());
            assert!(!b.path().join("note.md").exists());
        }

        #[test]
        fn a_move_between_disks_copies_a_link_through_its_content() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir(a.path().join("docs")).unwrap();
            fs::write(a.path().join("docs/real.md"), b"through").unwrap();
            std::os::unix::fs::symlink("real.md", a.path().join("docs/link.md")).unwrap();
            refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "docs", b.path(), "docs").unwrap();
            });
            assert!(!a.path().join("docs").exists());
            assert_eq!(fs::read(b.path().join("docs/link.md")).unwrap(), b"through");
            assert_eq!(fs::read(b.path().join("docs/real.md")).unwrap(), b"through");
        }

        #[test]
        fn a_move_between_disks_refuses_a_link_to_a_folder_and_keeps_the_source() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir_all(a.path().join("docs/inner")).unwrap();
            fs::write(a.path().join("docs/inner/leaf.md"), b"1").unwrap();
            std::os::unix::fs::symlink("inner", a.path().join("docs/folder-link")).unwrap();
            let result = refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "docs", b.path(), "docs")
            });
            assert!(result.is_err(), "{result:?}");
            assert!(a.path().join("docs/inner/leaf.md").exists());
            assert!(fs::symlink_metadata(a.path().join("docs/folder-link")).unwrap().is_symlink());
            assert!(!b.path().join("docs").exists());
        }

        #[test]
        fn a_move_between_disks_refuses_a_broken_link_and_keeps_the_source() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir(a.path().join("docs")).unwrap();
            fs::write(a.path().join("docs/real.md"), b"1").unwrap();
            std::os::unix::fs::symlink("gone.md", a.path().join("docs/broken.md")).unwrap();
            let result = refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "docs", b.path(), "docs")
            });
            assert!(result.is_err(), "{result:?}");
            assert_eq!(fs::read(a.path().join("docs/real.md")).unwrap(), b"1");
            assert!(fs::symlink_metadata(a.path().join("docs/broken.md")).unwrap().is_symlink());
            assert!(!b.path().join("docs").exists());
        }

        #[test]
        fn a_move_between_disks_refuses_a_pipe_and_keeps_the_source() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            fs::create_dir(a.path().join("docs")).unwrap();
            fs::write(a.path().join("docs/real.md"), b"1").unwrap();
            let pipe = a.path().join("docs/pipe");
            let made = std::process::Command::new("mkfifo").arg(&pipe).status().unwrap();
            assert!(made.success());
            let result = refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "docs", b.path(), "docs")
            });
            assert!(result.is_err(), "{result:?}");
            assert_eq!(fs::read(a.path().join("docs/real.md")).unwrap(), b"1");
            use std::os::unix::fs::FileTypeExt;
            assert!(fs::symlink_metadata(&pipe).unwrap().file_type().is_fifo());
            assert!(!b.path().join("docs").exists());
        }

        #[test]
        fn a_read_only_file_still_moves_between_disks_and_stays_read_only() {
            let a = tempdir().unwrap();
            let b = tempdir().unwrap();
            let source = a.path().join("note.md");
            fs::write(&source, b"hi").unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&source, fs::Permissions::from_mode(0o444)).unwrap();
            refusing(&[(RENAMES[0], libc::EXDEV), (RENAMES[1], libc::EXDEV)], || {
                move_path_impl(a.path(), "note.md", b.path(), "note.md").unwrap();
            });
            assert!(!source.exists());
            assert_eq!(fs::read(b.path().join("note.md")).unwrap(), b"hi");
            assert_eq!(
                fs::metadata(b.path().join("note.md")).unwrap().permissions().mode() & 0o7777,
                0o444
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn copy_path_copies_a_link_through_its_content() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/real.md"), b"through").unwrap();
        std::os::unix::fs::symlink("real.md", dir.path().join("src/link.md")).unwrap();
        copy_path_impl(dir.path(), "src", dir.path(), "src-copy").unwrap();
        assert_eq!(fs::read(dir.path().join("src-copy/link.md")).unwrap(), b"through");
    }

    #[test]
    fn move_refuses_to_overwrite_existing_destination() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), b"x").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/a.md"), b"y").unwrap();
        let err = move_path_impl(dir.path(), "a.md", dir.path(), "sub/a.md").unwrap_err();
        assert_eq!(err, "destination already exists");
    }

    /// A name another program took between the check and the rename is
    /// refused, not replaced, and does not fall to the copy: the source
    /// and what the program made both stay as they were.
    #[test]
    fn move_refuses_a_name_taken_between_the_check_and_the_rename() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), b"mine").unwrap();
        let result = move_path_with(dir.path(), "a.md", dir.path(), "b.md", &|to| {
            fs::write(to, b"theirs").unwrap();
        });
        assert_eq!(result.unwrap_err(), "destination already exists");
        assert_eq!(fs::read(dir.path().join("a.md")).unwrap(), b"mine");
        assert_eq!(fs::read(dir.path().join("b.md")).unwrap(), b"theirs");
        // Control: nothing made in between, the move happens.
        move_path_with(dir.path(), "a.md", dir.path(), "b.md", &|_| ()).unwrap_err();
        let again = tempdir().unwrap();
        fs::write(again.path().join("a.md"), b"mine").unwrap();
        move_path_with(again.path(), "a.md", again.path(), "b.md", &|_| ()).unwrap();
        assert!(!again.path().join("a.md").exists());
        assert_eq!(fs::read(again.path().join("b.md")).unwrap(), b"mine");
    }

    #[test]
    fn read_dir_returns_directories_before_files_alphabetically() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("zebra.md"));
        touch(&root.join("apple.md"));
        fs::create_dir(root.join("zfolder")).unwrap();
        fs::create_dir(root.join("alpha-folder")).unwrap();

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        assert_eq!(
            names(&entries),
            vec!["alpha-folder", "zfolder", "apple.md", "zebra.md"]
        );
        assert!(
            entries[0].children.is_some(),
            "directories should carry a children vec"
        );
        assert!(
            entries[2].children.is_none(),
            "files must not carry children"
        );
    }

    #[test]
    fn read_dir_skips_dotfiles_when_hidden_flag_is_off() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join(".secret"));
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        assert_eq!(names(&entries), vec!["README.md"]);

        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        assert_eq!(names(&entries), vec![".secret", "README.md"]);
    }

    #[test]
    fn read_dir_bulky_dirs_come_unread_when_respect_is_off() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for ignored in ALWAYS_IGNORED_DIRS {
            fs::create_dir(root.join(ignored)).unwrap();
            touch(&root.join(ignored).join("inside.md"));
        }
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        // Shown closed (unread), never walked: each carries no children.
        assert_eq!(entries.len(), ALWAYS_IGNORED_DIRS.len() + 1);
        for entry in entries.iter().filter(|e| e.kind == "directory") {
            assert!(
                entry.unread && entry.children.is_none(),
                "bulky dir {0} should be unread: {entry:?}",
                entry.name
            );
        }
        assert!(names(&entries).contains(&"README.md"));
        // With gitignore respected they stay hidden, as before.
        let entries = read_dir_recursive(root, root, &opts(true, true)).unwrap();
        assert_eq!(names(&entries), vec!["README.md"]);
    }

    #[test]
    fn read_dir_hidden_tool_dirs_appear_only_when_hidden_flag_is_on() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join(".git")).unwrap();
        fs::create_dir(root.join(".vscode")).unwrap();
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        assert_eq!(names(&entries), vec!["README.md"]);

        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        let entry_names = names(&entries);
        assert!(entry_names.contains(&".git"));
        assert!(entry_names.contains(&".vscode"));
        assert!(entry_names.contains(&"README.md"));
        let git = entries.iter().find(|e| e.name == ".git").unwrap();
        assert!(
            git.unread && git.children.is_none(),
            ".git always comes unread: {git:?}"
        );
        let vscode = entries.iter().find(|e| e.name == ".vscode").unwrap();
        assert!(
            !vscode.unread && vscode.children.is_some(),
            ".vscode is read when hidden is on: {vscode:?}"
        );
    }

    #[test]
    fn read_dir_returns_relative_paths_with_forward_slashes() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("docs")).unwrap();
        touch(&root.join("docs").join("guide.adoc"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let docs = entries.iter().find(|e| e.name == "docs").unwrap();
        let children = docs.children.as_ref().unwrap();
        assert_eq!(children.len(), 1);
        let guide = &children[0];
        assert_eq!(guide.path, "docs/guide.adoc");
        assert!(!guide.path.contains('\\'));
    }

    #[test]
    fn read_dir_recurses_into_nested_directories() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let deep = root.join("a").join("b").join("c");
        fs::create_dir_all(&deep).unwrap();
        touch(&deep.join("leaf.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let a = entries.iter().find(|e| e.name == "a").unwrap();
        let b = a
            .children
            .as_ref()
            .unwrap()
            .iter()
            .find(|e| e.name == "b")
            .unwrap();
        let c = b
            .children
            .as_ref()
            .unwrap()
            .iter()
            .find(|e| e.name == "c")
            .unwrap();
        let leaf = &c.children.as_ref().unwrap()[0];
        assert_eq!(leaf.kind, "file");
        assert_eq!(leaf.path, "a/b/c/leaf.md");
    }

    #[test]
    fn read_dir_respects_gitignore_when_matcher_is_supplied() {
        // Mutation captured: dropping either the file-level or
        // directory-level `matcher.matched(...).is_ignore()` check in
        // `read_dir_recursive` makes the corresponding assertion below
        // fail. Two separate checks → two separate assertions.
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"ignored/\n*.log\n").unwrap();
        fs::create_dir(root.join("ignored")).unwrap();
        touch(&root.join("ignored").join("inside.md"));
        touch(&root.join("debug.log"));
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        let entry_names = names(&entries);
        assert!(
            entry_names.contains(&"README.md"),
            "kept entries: {:?}",
            entry_names
        );
        assert!(
            !entry_names.contains(&"ignored"),
            "directory rule must hide the dir entry when respect is on"
        );
        assert!(
            !entry_names.contains(&"debug.log"),
            "file rule must skip matching files"
        );
    }

    #[test]
    fn read_dir_opened_ignored_folder_stays_hidden_when_respect_is_on() {
        // Hide means hide, also when the folder is in `opened`: the
        // person opened it, then turned the option on — it never shows.
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"ignored/\n").unwrap();
        touch(&root.join("ignored").join("inside.md"));
        touch(&root.join("node_modules").join("pkg.json"));
        touch(&root.join("plain.md"));
        let opened = vec!["ignored".to_string(), "node_modules".to_string()];
        let entries = read_dir_recursive(root, root, &opts_opened(false, true, &opened)).unwrap();
        assert_eq!(names(&entries), vec!["plain.md"]);
        // With the option off, the same opened list reads their first level.
        let entries = read_dir_recursive(root, root, &opts_opened(false, false, &opened)).unwrap();
        assert_eq!(names(&entries), vec!["ignored", "node_modules", "plain.md"]);
        assert!(find_entry(&entries, "ignored").on_demand);
        assert!(find_entry(&entries, "node_modules").on_demand);
    }

    #[test]
    fn read_dir_ignored_folder_unread_when_respect_is_off() {
        // The rules are read in both states: off, an ignored folder is
        // shown closed (unread) and an ignored file shows as today.
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"ignored/\n*.log\n").unwrap();
        fs::create_dir(root.join("ignored")).unwrap();
        touch(&root.join("ignored").join("inside.md"));
        touch(&root.join("debug.log"));
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let ignored = find_entry(&entries, "ignored");
        assert!(
            ignored.unread && ignored.children.is_none(),
            "an ignored folder comes unread with respect off: {ignored:?}"
        );
        assert!(names(&entries).contains(&"debug.log"));
        assert!(names(&entries).contains(&"README.md"));
    }

    fn find_entry<'a>(entries: &'a [DirEntry], path: &str) -> &'a DirEntry {
        entries
            .iter()
            .find(|e| e.path == path)
            .unwrap_or_else(|| panic!("no entry {path} in {entries:?}"))
    }

    #[test]
    fn read_dir_unread_has_no_children_and_read_folders_always_have_children() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("empty")).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        let empty = find_entry(&entries, "empty");
        assert!(!empty.unread, "a read folder is not unread: {empty:?}");
        assert!(
            empty.children.as_ref().map(Vec::len) == Some(0),
            "an empty read folder carries children: {empty:?}"
        );
        let git = find_entry(&entries, ".git");
        assert!(git.unread && git.children.is_none(), ".git is unread: {git:?}");
    }

    /// The names that the page reads (`FSEntry` in `packages/core/src/types.ts`).
    #[test]
    fn an_entry_says_what_was_read_with_the_names_of_the_page() {
        let read = on_demand_dir("a".into(), "a".into(), Vec::new());
        assert_eq!(
            serde_json::to_value(read).unwrap(),
            serde_json::json!({"name": "a", "kind": "directory", "path": "a", "children": [], "onDemand": true}),
        );
        let closed = DirEntry { unread: true, children: None, on_demand: false, ..on_demand_dir("a".into(), "a".into(), Vec::new()) };
        assert_eq!(
            serde_json::to_value(closed).unwrap(),
            serde_json::json!({"name": "a", "kind": "directory", "path": "a", "unread": true}),
        );
    }

    #[test]
    fn read_dir_opened_unread_folder_gets_first_level_only() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("node_modules").join("pkg.json"));
        touch(&root.join("node_modules").join("sub").join("deep.md"));
        let closed = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        assert!(find_entry(&closed, "node_modules").unread);
        let opened = vec!["node_modules".to_string()];
        let entries = read_dir_recursive(root, root, &opts_opened(true, false, &opened)).unwrap();
        let nm = find_entry(&entries, "node_modules");
        assert!(!nm.unread, "an opened folder is read: {nm:?}");
        assert!(nm.on_demand, "an opened folder is marked on_demand: {nm:?}");
        let children = nm.children.as_ref().unwrap();
        assert_eq!(names(children), vec!["sub", "pkg.json"]);
        let sub = find_entry(children, "node_modules/sub");
        assert!(
            sub.unread && sub.children.is_none(),
            "inside an opened unread folder every subfolder stays unread: {sub:?}"
        );
        // Without the opened list the folder is unread again.
        let again = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        assert!(find_entry(&again, "node_modules").unread);
    }

    #[test]
    fn read_dir_hidden_folder_over_limit_comes_unread() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for i in 0..(HIDDEN_ENTRY_LIMIT + 1) {
            touch(&root.join(".big").join(format!("f{i:04}.md")));
        }
        touch(&root.join(".small").join("one.md"));
        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        let big = find_entry(&entries, ".big");
        assert!(big.unread && big.children.is_none(), ".big is unread: {big:?}");
        let small = find_entry(&entries, ".small");
        assert!(!small.unread && small.children.is_some(), ".small is read: {small:?}");
    }

    #[test]
    fn read_dir_four_option_states() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"ignored/\n").unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        fs::create_dir(root.join(".vscode")).unwrap();
        fs::create_dir(root.join("node_modules")).unwrap();
        fs::create_dir(root.join("ignored")).unwrap();
        touch(&root.join("ignored").join("inside.md"));
        touch(&root.join("plain.md"));
        // Show Hidden off, Respect on: the tree of today (ignored is hidden).
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        assert_eq!(names(&entries), vec!["plain.md"]);
        // Show Hidden on, Respect on: .git unread, node_modules hidden, ignored hidden.
        let entries = read_dir_recursive(root, root, &opts(true, true)).unwrap();
        assert!(find_entry(&entries, ".git").unread);
        assert!(!names(&entries).contains(&"node_modules"));
        assert!(!names(&entries).contains(&"ignored"));
        // Show Hidden off, Respect off: node_modules and ignored unread.
        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        assert!(find_entry(&entries, "node_modules").unread);
        assert!(find_entry(&entries, "ignored").unread);
        // Show Hidden on, Respect off: .git, node_modules and ignored unread.
        let entries = read_dir_recursive(root, root, &opts(true, false)).unwrap();
        assert!(find_entry(&entries, ".git").unread);
        assert!(find_entry(&entries, "node_modules").unread);
        assert!(find_entry(&entries, "ignored").unread);
    }

    #[test]
    fn read_dir_opened_folders_open_at_any_depth() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("node_modules/a/b/leaf.md"));
        touch(&root.join("node_modules/a/mid.md"));
        touch(&root.join("node_modules/top.md"));
        // Only the top opened: `a` stays unread.
        let opened = vec!["node_modules".to_string()];
        let entries = read_dir_recursive(root, root, &opts_opened(true, false, &opened)).unwrap();
        let nm = find_entry(&entries, "node_modules");
        assert!(!nm.unread && nm.children.is_some());
        assert!(find_entry(nm.children.as_ref().unwrap(), "node_modules/a").unread);
        // Two levels opened: `b` stays unread, `mid.md` is read.
        let opened = vec!["node_modules".to_string(), "node_modules/a".to_string()];
        let entries = read_dir_recursive(root, root, &opts_opened(true, false, &opened)).unwrap();
        let a = find_entry(
            find_entry(&entries, "node_modules").children.as_ref().unwrap(),
            "node_modules/a",
        );
        assert!(!a.unread, "a is opened: {a:?}");
        assert_eq!(names(a.children.as_ref().unwrap()), vec!["b", "mid.md"]);
        assert!(find_entry(a.children.as_ref().unwrap(), "node_modules/a/b").unread);
        // All three opened: the leaf is read.
        let opened = vec![
            "node_modules".to_string(),
            "node_modules/a".to_string(),
            "node_modules/a/b".to_string(),
        ];
        let entries = read_dir_recursive(root, root, &opts_opened(true, false, &opened)).unwrap();
        let b = find_entry(
            find_entry(
                find_entry(&entries, "node_modules").children.as_ref().unwrap(),
                "node_modules/a",
            )
            .children
            .as_ref()
            .unwrap(),
            "node_modules/a/b",
        );
        assert!(!b.unread, "b is opened: {b:?}");
        assert_eq!(names(b.children.as_ref().unwrap()), vec!["leaf.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn read_dir_opened_unreadable_folder_comes_read_and_empty() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path();
        let closed = root.join("node_modules");
        fs::create_dir(&closed).unwrap();
        touch(&closed.join("inside.md"));
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();
        let opened = vec!["node_modules".to_string()];
        let entries = read_dir_recursive(root, root, &opts_opened(true, false, &opened));
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o755)).unwrap();
        let entries = entries.unwrap();
        let nm = find_entry(&entries, "node_modules");
        assert!(
            !nm.unread && nm.children.as_ref().map(Vec::len) == Some(0),
            "an opened unreadable folder comes read and empty: {nm:?}"
        );
    }

    #[test]
    fn read_dir_nested_gitignore_negation_and_nested_repo_reset() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"*.log\nsecret.md\n").unwrap();
        fs::create_dir_all(root.join("inner/.git")).unwrap();
        fs::write(root.join("inner/.gitignore"), b"other.md\n").unwrap();
        touch(&root.join("debug.log"));
        touch(&root.join("secret.md"));
        touch(&root.join("inner/keep.log"));
        touch(&root.join("inner/other.log"));
        touch(&root.join("inner/other.md"));
        touch(&root.join("inner/secret.md"));
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        assert!(!names(&entries).contains(&"debug.log"));
        assert!(!names(&entries).contains(&"secret.md"));
        let inner = find_entry(&entries, "inner");
        let inner_names = names(inner.children.as_ref().unwrap());
        // Nested repo: root's *.log and secret.md rules do not enter it.
        assert!(inner_names.contains(&"keep.log"), "inner: {inner_names:?}");
        assert!(inner_names.contains(&"other.log"), "inner: {inner_names:?}");
        assert!(inner_names.contains(&"secret.md"), "inner: {inner_names:?}");
        assert!(!inner_names.contains(&"other.md"), "inner: {inner_names:?}");
        // Without a nested repo, a deeper .gitignore takes back an outer rule.
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"*.log\n").unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/.gitignore"), b"!keep.log\n").unwrap();
        touch(&root.join("sub/keep.log"));
        touch(&root.join("sub/other.log"));
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        let sub = find_entry(&entries, "sub");
        assert_eq!(names(sub.children.as_ref().unwrap()), vec!["keep.log"]);
    }

    #[test]
    fn read_dir_info_exclude_and_worktree_common_dir() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), b"excluded.md\n").unwrap();
        touch(&root.join("excluded.md"));
        touch(&root.join("kept.md"));
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        assert_eq!(names(&entries), vec!["kept.md"]);
        // A worktree: .git is a file, info/exclude lives in the common dir.
        let dir = tempdir().unwrap();
        let root = dir.path();
        let real = dir.path().join("real-git");
        fs::create_dir_all(real.join("info")).unwrap();
        fs::write(real.join("info/exclude"), b"worktree-only.md\n").unwrap();
        let wt = root.join("wt");
        fs::create_dir_all(&wt).unwrap();
        fs::write(wt.join(".git"), format!("gitdir: {}\n", real.display())).unwrap();
        touch(&wt.join("worktree-only.md"));
        touch(&wt.join("kept.md"));
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        let wt_entry = find_entry(&entries, "wt");
        assert_eq!(names(wt_entry.children.as_ref().unwrap()), vec!["kept.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn read_dir_does_not_follow_a_gitignore_that_is_a_link() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("rules"), b"*.log\n").unwrap();
        std::os::unix::fs::symlink("rules", root.join(".gitignore")).unwrap();
        touch(&root.join("a.log"));
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        assert_eq!(names(&entries), vec!["a.log", "rules"]);
    }

    /// `git` in `root` and nowhere else. In a hook of git the environment names the
    /// repository of the commit, and `git init` would change that one.
    fn git_in(root: &Path) -> std::process::Command {
        let mut git = std::process::Command::new("git");
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("GIT_") {
                git.env_remove(name);
            }
        }
        // The rules of the person who runs the test do not count.
        git.args(["-c", "core.excludesFile="]).current_dir(root);
        git
    }

    #[test]
    fn read_dir_matches_git_check_ignore() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            eprintln!("git not available, skipping check-ignore comparison");
            return;
        }
        let dir = tempdir().unwrap();
        let root = dir.path();
        let init = git_in(root).args(["init", "-q"]).status().unwrap();
        assert!(init.success());
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), b"local.md\n").unwrap();
        let cases: &[(&str, bool)] = &[
            ("debug.log", true),
            ("keep.log", false),
            ("notes.md", false),
            ("docs/draft.md", true),
            ("docs/keep.md", false),
            ("docs/inner/draft.md", false),
            ("docs/inner/note.md", false),
            ("local.md", true),
            ("build/out.md", true),
            ("src/main.md", false),
            ("src/debug.log", true),
            ("data.bin", false),
            ("docs/.gitignore", false),
            ("docs/inner/.gitignore", false),
            ("build.md", false),
            ("docs/build.md", false),
            ("docs/PLAN.txt", GIT_IGNORES_CASE),
        ];
        // The cases include the .gitignore files themselves; touch them
        // first so the rules below are not wiped by the empty write.
        for (path, _) in cases {
            touch(&root.join(path));
        }
        fs::write(root.join(".gitignore"), b"*.log\nbuild/\n!keep.log\n").unwrap();
        fs::write(root.join("docs/.gitignore"), b"draft.md\nplan.txt\n").unwrap();
        fs::write(root.join("docs/inner/.gitignore"), b"!draft.md\n").unwrap();
        // Directories in the fixture: build/ and docs/inner are ignored by
        // pattern or not; git check-ignore answers for the file paths above.
        for (path, expected) in cases {
            let status = git_in(root)
                .args(["check-ignore", "-q", "--", path])
                .status()
                .unwrap();
            assert_eq!(
                status.success(),
                *expected,
                "git check-ignore disagrees with fixture for {path}"
            );
        }
        let entries = read_dir_recursive(root, root, &opts(true, true)).unwrap();
        for (path, expected) in cases {
            // A file in the tree means git did not ignore it; absence means it did.
            let present = find_in_entries(&entries, path).is_some();
            assert_eq!(
                present,
                !*expected,
                "read_dir disagrees with git check-ignore for {path}: present={present}"
            );
        }
        // `build/` is also an ALWAYS_IGNORED_DIRS name, and with gitignore
        // respected those stay hidden (the git-ignored-unread case is the
        // `ignored` folder of read_dir_respects_gitignore_when_matcher_is_supplied).
        assert!(
            !names(&entries).contains(&"build"),
            "build/ stays hidden when respect is on: {:?}",
            names(&entries)
        );
    }

    /// L7 measure: a synthetic folder of 60 repositories, 359
    /// `.gitignore` files, a `.git` with 18,000 files, a hidden folder
    /// with 45,000 files, another hidden folder with 200,000 files in
    /// 60,000 folders, and 7,300 documents. No real folder or client
    /// names. Ignored: building the fixture writes ~280k files.
    /// Run with `cargo test --lib read_dir_large_folders -- --ignored
    /// --nocapture`. The "before" column is a naive walk that reads
    /// everything (what the page used to get); the four option states
    /// are the new `read_dir`. The answer with Show Hidden on must
    /// stay under 3 MB and under 500 ms.
    #[test]
    #[ignore]
    fn read_dir_large_folders_stays_under_budget() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut gitignores = 0usize;
        for repo in 0..60 {
            let repo_dir = root.join(format!("repo-{repo:02}"));
            fs::create_dir_all(repo_dir.join(".git/objects")).unwrap();
            for i in 0..3 {
                touch(&repo_dir.join(".git/objects").join(format!("obj-{i}.bin")));
            }
            fs::write(repo_dir.join(".gitignore"), b"*.log\n").unwrap();
            gitignores += 1;
            for sub in 0..4 {
                fs::create_dir_all(repo_dir.join(format!("sub-{sub}"))).unwrap();
                fs::write(repo_dir.join(format!("sub-{sub}/.gitignore")), b"*.tmp\n").unwrap();
                gitignores += 1;
            }
            if repo < 59 {
                fs::create_dir_all(repo_dir.join("deep/nest")).unwrap();
                fs::write(repo_dir.join("deep/nest/.gitignore"), b"*.tmp\n").unwrap();
                gitignores += 1;
            }
            touch(&repo_dir.join("doc.md"));
        }
        assert_eq!(gitignores, 359);
        // A visible ignored folder of 50,000 files: unread with respect
        // off, hidden with it on (P2). Ignored by the root .gitignore.
        fs::write(root.join(".gitignore"), b"ignored-big/\n").unwrap();
        for i in 0..50_000 {
            touch(&root.join("ignored-big").join(format!("i-{i:05}.md")));
        }
        for i in 0..18_000 {
            touch(&root.join(".git").join(format!("obj-{i:05}.bin")));
        }
        for i in 0..45_000 {
            touch(&root.join(".cache-big").join(format!("c-{i:05}.md")));
        }
        for folder in 0..60_000 {
            let sub = root.join(".vault-big").join(format!("f-{folder:05}"));
            fs::create_dir_all(&sub).unwrap();
            for file in 0..(if folder % 3 == 0 { 4 } else { 3 }) {
                touch(&sub.join(format!("n-{file}.md")));
            }
        }
        for i in 0..7_300 {
            touch(&root.join(format!("doc-{i:04}.md")));
        }
        let count_entries = |entries: &[DirEntry]| count_dir_entries(entries);
        // Before: walk everything with no unread rule, build the whole
        // answer, serialize it, measure. This is what the page used to get.
        fn naive_entries(dir: &Path, base: &Path) -> Vec<DirEntry> {
            let mut entries = Vec::new();
            let Ok(read) = std::fs::read_dir(dir) else {
                return entries;
            };
            for entry in read.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let path = entry
                    .path()
                    .strip_prefix(base)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    entries.push(read_dir_entry(
                        name,
                        path,
                        naive_entries(&entry.path(), base),
                    ));
                } else if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    entries.push(file_entry(name, path));
                }
            }
            entries
        }
        let start = std::time::Instant::now();
        let naive = naive_entries(root, root);
        let naive_bytes = serde_json::to_string(&naive).unwrap().len();
        let naive_elapsed = start.elapsed();
        eprintln!(
            "L7 before (naive walk): entries={} bytes={naive_bytes} elapsed={naive_elapsed:?}",
            count_dir_entries(&naive)
        );
        for (hidden, respect) in [(false, false), (false, true), (true, false), (true, true)] {
            let start = std::time::Instant::now();
            let entries = read_dir_recursive(root, root, &opts(hidden, respect)).unwrap();
            let elapsed = start.elapsed();
            let bytes = serde_json::to_string(&entries).unwrap().len();
            eprintln!(
                "L7 hidden={hidden} respect={respect}: entries={} bytes={bytes} elapsed={elapsed:?}",
                count_entries(&entries)
            );
            if hidden {
                assert!(
                    bytes < 3_000_000,
                    "hidden-on answer is {bytes} bytes, over 3 MB"
                );
                assert!(
                    elapsed < std::time::Duration::from_millis(500),
                    "hidden-on read took {elapsed:?}, over 500 ms"
                );
            }
        }
        // After "Expand all": 5,000 paths in `opened` (real subfolders
        // and probe paths). The HashSet lookup keeps this fast.
        let mut opened: Vec<String> = (0..60)
            .flat_map(|repo| (0..4).map(move |sub| format!("repo-{repo:02}/sub-{sub}")))
            .collect();
        for i in 0..4_760 {
            opened.push(format!("probe/f-{i:05}"));
        }
        assert_eq!(opened.len(), 5_000);
        let start = std::time::Instant::now();
        let entries = read_dir_recursive(root, root, &opts_opened(true, true, &opened)).unwrap();
        let elapsed = start.elapsed();
        let bytes = serde_json::to_string(&entries).unwrap().len();
        eprintln!(
            "L7 hidden=true respect=true opened=5000: entries={} bytes={bytes} elapsed={elapsed:?}",
            count_dir_entries(&entries)
        );
        assert!(
            bytes < 3_000_000 && elapsed < std::time::Duration::from_millis(500),
            "opened=5000 answer: bytes={bytes} elapsed={elapsed:?}"
        );
    }

    /// P9 scale: 60 repositories, each with 200 chains 10 folders deep,
    /// every folder carrying its own `.gitignore` (120,000 folders). The
    /// stack of rules is shared by reference, so entering a folder does
    /// not copy its ancestors' matchers. Ignored: building the fixture
    /// writes ~240k files. Run with `cargo test --lib
    /// read_dir_stack_sharing_scales -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn read_dir_stack_sharing_scales() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for repo in 0..60 {
            let repo_dir = root.join(format!("repo-{repo:02}"));
            fs::create_dir_all(repo_dir.join(".git")).unwrap();
            fs::write(repo_dir.join(".gitignore"), b"*.log\n").unwrap();
            for chain in 0..200 {
                let mut path = repo_dir.join(format!("chain-{chain:03}"));
                for depth in 0..10 {
                    fs::create_dir_all(&path).unwrap();
                    fs::write(path.join(".gitignore"), b"*.tmp\n").unwrap();
                    touch(&path.join(format!("f{depth}.md")));
                    path = path.join(format!("d{depth}"));
                }
            }
        }
        let start = std::time::Instant::now();
        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        let elapsed = start.elapsed();
        eprintln!(
            "P9 stack-sharing: repos=60 chains=12000 folders=120000 entries={} elapsed={elapsed:?}",
            count_dir_entries(&entries)
        );
        assert_eq!(entries.len(), 60);
        assert!(
            elapsed < std::time::Duration::from_secs(10),
            "stack-sharing read took {elapsed:?}"
        );
    }

    fn count_dir_entries(entries: &[DirEntry]) -> usize {
        entries
            .iter()
            .map(|e| 1 + e.children.as_deref().map(count_dir_entries).unwrap_or(0))
            .sum()
    }

    fn find_in_entries<'a>(entries: &'a [DirEntry], path: &str) -> Option<&'a DirEntry> {
        entries.iter().find(|e| e.path == path).or_else(|| {
            entries.iter().find_map(|e| e.children.as_ref().and_then(|c| find_in_entries(c, path)))
        })
    }

    #[test]
    fn read_dir_ignores_gitignore_when_respect_is_off() {
        // Mutation captured: a "gitignore is always applied" bug would
        // filter even with the user-facing toggle off. Probing with
        // respect off confirms the gitignore path is opt-in.
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), b"debug.log\n").unwrap();
        touch(&root.join("debug.log"));
        touch(&root.join("README.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let entry_names = names(&entries);
        assert!(entry_names.contains(&"debug.log"));
        assert!(entry_names.contains(&"README.md"));
    }

    #[test]
    fn read_dir_gitignore_with_no_file_filters_nothing() {
        // Workspaces without a `.gitignore` have no layer to match.
        // The toggle being ON for such a workspace must be a no-op,
        // not surprise the user by hiding random entries.
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("notes.md"));
        touch(&root.join("debug.log"));

        let entries = read_dir_recursive(root, root, &opts(false, true)).unwrap();
        assert_eq!(names(&entries), vec!["debug.log", "notes.md"]);
    }

    #[test]
    fn read_dir_returns_error_on_missing_directory() {
        let dir = tempdir().unwrap();
        let bogus = dir.path().join("does-not-exist");
        let result = read_dir_recursive(&bogus, &bogus, &opts(false, false));
        assert!(result.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn read_dir_shows_a_closed_subfolder_empty_and_the_rest_whole() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path();
        let closed = root.join("open/closed");
        fs::create_dir_all(&closed).unwrap();
        fs::write(closed.join("inside.md"), b"# inside\n").unwrap();
        fs::write(root.join("open/beside.md"), b"# beside\n").unwrap();
        fs::write(root.join("first.md"), b"# first\n").unwrap();
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();
        let listed = read_dir_recursive(root, root, &opts(false, false));
        let itself = read_dir_recursive(&closed, &closed, &opts(false, false));
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o755)).unwrap();

        let entries = listed.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["open", "first.md"]);
        let open = entries[0].children.as_ref().unwrap();
        let names: Vec<&str> = open.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["closed", "beside.md"]);
        assert_eq!(open[0].children.as_ref().unwrap().len(), 0);
        assert!(itself.is_err(), "the folder that was asked for still says that it failed");
    }

    /// Performance gate: a flat directory of 5,000 files MUST complete in
    /// under 1 second on any reasonable machine. The bench at
    /// `benches/read_dir.rs` gives finer-grained timings; this test only
    /// guards against accidental O(n²) regressions and stack overflows.
    /// Marked `#[ignore]` so cold runs of `cargo test` stay fast — opt in
    /// with `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn read_dir_handles_5000_files_under_1s() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for i in 0..5_000 {
            fs::write(root.join(format!("note-{i:05}.md")), b"# x\n").unwrap();
        }

        let start = std::time::Instant::now();
        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let elapsed = start.elapsed();

        assert_eq!(entries.len(), 5_000, "all files should be visible");
        assert!(
            elapsed < std::time::Duration::from_secs(1),
            "5k flat files took {elapsed:?} — possible regression",
        );
    }

    /// Validates the IGNORED_DIRS filter is the early-exit path the bench
    /// assumes: 10k files inside `node_modules` must NOT contribute to the
    /// walked file count, otherwise the function would degrade to O(N) on
    /// the dependency directory rather than skip it in O(1).
    #[test]
    #[ignore]
    fn read_dir_skips_node_modules_in_o1() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("README.md"), b"# top\n").unwrap();

        let nm = root.join("node_modules");
        fs::create_dir(&nm).unwrap();
        for i in 0..10_000 {
            fs::write(nm.join(format!("pkg-{i:05}.json")), b"{}\n").unwrap();
        }

        let start = std::time::Instant::now();
        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        let elapsed = start.elapsed();

        assert_eq!(entries.len(), 2, "README.md plus unread node_modules");
        let nm = entries.iter().find(|e| e.name == "node_modules").unwrap();
        assert!(
            nm.unread && nm.children.is_none(),
            "node_modules is unread, not walked: {nm:?}"
        );
        assert!(
            elapsed < std::time::Duration::from_millis(50),
            "skipping node_modules took {elapsed:?} — filter regressed",
        );
    }

    // ── Watcher tests (no AppHandle needed) ──────────────────────────────
    //
    // The make_watcher function is the testable core: it accepts a callback
    // and a mode flag. We exercise it directly with a Vec<Vec<String>>
    // collector so we don't need a Tauri runtime to validate that file events
    // really do propagate through the debouncer.

    use std::sync::{Arc, Mutex as StdMutex};

    type ChangeBuffer = Arc<StdMutex<Vec<Vec<String>>>>;

    fn collect_changes() -> (ChangeBuffer, impl Fn(Vec<String>) + Send + 'static + Clone) {
        let buf: Arc<StdMutex<Vec<Vec<String>>>> = Arc::new(StdMutex::new(Vec::new()));
        let buf_clone = buf.clone();
        let cb = move |changed: Vec<String>| {
            buf_clone.lock().unwrap().push(changed);
        };
        (buf, cb)
    }

    fn wait_for_event(buf: &Arc<StdMutex<Vec<Vec<String>>>>, timeout: Duration) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            if !buf.lock().unwrap().is_empty() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[test]
    #[ignore]
    fn make_watcher_dispatches_changes_with_short_debounce() {
        let dir = tempdir().unwrap();
        let watched = dir.path().to_path_buf();

        let (buf, cb) = collect_changes();
        let _debouncer = make_watcher(
            &[watched.to_string_lossy().into()],
            Duration::from_millis(100),
            false,
            cb,
        )
        .unwrap();

        // Give the OS-level watcher a moment to attach before mutating.
        std::thread::sleep(Duration::from_millis(150));
        fs::write(watched.join("hello.md"), b"# new\n").unwrap();

        assert!(
            wait_for_event(&buf, Duration::from_secs(3)),
            "expected at least one change event within 3s",
        );
        let batches = buf.lock().unwrap();
        let any_path = batches.iter().flatten().any(|p| p.contains("hello.md"));
        assert!(
            any_path,
            "change event must include the modified path; got {batches:?}"
        );
    }

    #[test]
    #[ignore]
    fn make_watcher_recursive_picks_up_nested_changes() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();

        let (buf, cb) = collect_changes();
        let _debouncer = make_watcher(
            &[root.to_string_lossy().into()],
            Duration::from_millis(100),
            true,
            cb,
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(150));
        fs::write(sub.join("nested.md"), b"# nested\n").unwrap();

        assert!(
            wait_for_event(&buf, Duration::from_secs(3)),
            "recursive mode must surface descendant changes",
        );
    }

    #[test]
    #[ignore]
    fn make_watcher_non_recursive_ignores_grandchild_changes() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();

        let (buf, cb) = collect_changes();
        let _debouncer = make_watcher(
            &[root.to_string_lossy().into()],
            Duration::from_millis(100),
            false,
            cb,
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(150));
        // Write inside the subdir. Non-recursive mode watches only `root`
        // itself; modifying a grandchild should NOT raise an event.
        fs::write(sub.join("nested.md"), b"# nested\n").unwrap();

        // Wait long enough that any deferred event would have fired.
        std::thread::sleep(Duration::from_millis(400));
        let batches = buf.lock().unwrap();
        let any_nested = batches.iter().flatten().any(|p| p.contains("nested.md"));
        assert!(
            !any_nested,
            "non-recursive watcher leaked a descendant event: {batches:?}",
        );
    }

    // Regression: on Linux, notify 8 reports read-only opens (IN_OPEN /
    // IN_CLOSE_NOWRITE). The file watcher reloads the open file on every
    // event, and that reload reads the file — so each reload queued the next
    // one, every ~500 ms, and each reload put the disk text back into the
    // editor state. Autosave then wrote the old text: edits never persisted.
    #[test]
    fn is_content_change_ignores_read_only_access() {
        use notify::event::{AccessKind, AccessMode, EventKind};
        assert!(!is_content_change(&EventKind::Access(AccessKind::Open(
            AccessMode::Any
        ))));
        assert!(!is_content_change(&EventKind::Access(AccessKind::Close(
            AccessMode::Read
        ))));
    }

    #[test]
    fn is_content_change_keeps_writes_and_tree_changes() {
        use notify::event::{
            AccessKind, AccessMode, CreateKind, DataChange, EventKind, ModifyKind, RemoveKind,
            RenameMode,
        };
        for kind in [
            EventKind::Create(CreateKind::File),
            EventKind::Remove(RemoveKind::File),
            EventKind::Modify(ModifyKind::Data(DataChange::Any)),
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            EventKind::Access(AccessKind::Close(AccessMode::Write)),
            EventKind::Any,
        ] {
            assert!(is_content_change(&kind), "{kind:?} must reach the app");
        }
    }

    #[test]
    #[ignore]
    fn make_watcher_ignores_reads_of_the_watched_file() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("doc.md");
        fs::write(&file, b"# doc\n").unwrap();

        let (buf, cb) = collect_changes();
        let _debouncer = make_watcher(
            &[file.to_string_lossy().into()],
            Duration::from_millis(100),
            false,
            cb,
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(150));
        // What the reload does: read the file it is watching.
        for _ in 0..3 {
            let _ = fs::read_to_string(&file).unwrap();
        }
        std::thread::sleep(Duration::from_millis(400));
        assert!(
            buf.lock().unwrap().is_empty(),
            "reading the watched file must not count as a change: {:?}",
            buf.lock().unwrap(),
        );

        // A real write still gets through.
        fs::write(&file, b"# doc\n\nedited\n").unwrap();
        assert!(
            wait_for_event(&buf, Duration::from_secs(3)),
            "a write to the watched file must still dispatch",
        );
    }

    // ── Property-based tests (proptest) ──────────────────────────────────
    //
    // Mirrors what fast-check does for the JS code in
    // `packages/core/src/__properties__/`. proptest generates random
    // inputs and shrinks failures to a minimal counterexample.
    //
    // Targets pure helpers — anything that touches a tempdir would slow
    // down each iteration to syscall speed, defeating the point.

    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: 200,
            failure_persistence: None, // we don't need .proptest-regressions
            ..ProptestConfig::default()
        })]

        /// `resolve_within_root` must NEVER return a path outside the root
        /// for ANY relative input that produces a successful resolution.
        /// We model this with a tempdir + a randomly-shaped relative
        /// (with optional `..` segments). The contract: success implies
        /// in-root; rejection or canonicalize error is always allowed.
        #[test]
        fn prop_resolve_within_root_never_escapes(
            segments in prop::collection::vec(
                prop::string::string_regex("[a-z][a-z0-9]{0,5}").unwrap(),
                0..6,
            ),
            dotdots in 0u8..6,
        ) {
            let dir = tempdir().unwrap();
            let root = dir.path().join("workspace");
            fs::create_dir(&root).unwrap();
            // Plant a file that DEFINITELY exists so canonicalize succeeds.
            fs::write(root.join("anchor.md"), b"x").unwrap();

            let mut parts: Vec<String> = (0..dotdots).map(|_| "..".to_string()).collect();
            parts.extend(segments.into_iter());
            let relative = if parts.is_empty() { "anchor.md".to_string() } else { parts.join("/") };

            match resolve_within_root(&root, &relative) {
                Ok(canon) => {
                    let root_canon = std::fs::canonicalize(&root).unwrap();
                    prop_assert!(
                        canon.starts_with(&root_canon),
                        "resolve_within_root accepted {relative:?} but {canon:?} is outside {root_canon:?}",
                    );
                }
                Err(_) => {
                    // Rejection is always acceptable.
                }
            }
        }

        /// `read_dir_recursive` returns entries sorted with directories
        /// before files, both groups case-insensitive ascending. This
        /// must hold for any randomly-generated tree.
        #[test]
        fn prop_read_dir_sort_invariant(
            files in prop::collection::vec(
                prop::string::string_regex("[a-zA-Z]{1,8}\\.md").unwrap(),
                0..10,
            ),
            dirs in prop::collection::vec(
                prop::string::string_regex("[a-zA-Z]{1,8}").unwrap(),
                0..6,
            ),
        ) {
            let dir = tempdir().unwrap();
            let root = dir.path();
            for f in &files {
                let _ = fs::write(root.join(f), b"x");
            }
            for d in &dirs {
                let _ = fs::create_dir(root.join(d));
            }

            let entries = match read_dir_recursive(root, root, &opts(false, false)) {
                Ok(e) => e,
                Err(_) => return Ok(()), // tempdir collisions in the random set are fine
            };

            // Directories must come before files.
            let first_file_idx = entries.iter().position(|e| e.kind == "file");
            let last_dir_idx = entries.iter().rposition(|e| e.kind == "directory");
            if let (Some(first_file), Some(last_dir)) = (first_file_idx, last_dir_idx) {
                prop_assert!(
                    last_dir < first_file,
                    "directories must precede files: entries = {:?}",
                    entries.iter().map(|e| (&e.kind, &e.name)).collect::<Vec<_>>(),
                );
            }

            // Within each group, names ascend case-insensitively.
            let mut last_dir_name: Option<String> = None;
            let mut last_file_name: Option<String> = None;
            for e in &entries {
                let prev = if e.kind == "directory" { &mut last_dir_name } else { &mut last_file_name };
                let lower = e.name.to_lowercase();
                if let Some(p) = prev {
                    prop_assert!(
                        p.as_str() <= lower.as_str(),
                        "{} kind not sorted: {:?} > {:?}",
                        e.kind, p, lower,
                    );
                }
                *prev = Some(lower);
            }
        }

        /// `rename_file_impl` either moves the file (and the source no
        /// longer exists) or fails (and the source is unchanged). Never
        /// both, never neither.
        #[test]
        fn prop_rename_file_atomicity(
            src in prop::string::string_regex("[a-z]{1,8}").unwrap(),
            dst in prop::string::string_regex("[a-z]{1,8}").unwrap(),
        ) {
            let dir = tempdir().unwrap();
            let root = dir.path();
            let src_name = format!("{src}.md");
            let dst_name = format!("{dst}.md");
            fs::write(root.join(&src_name), b"content").unwrap();

            let result = rename_file_impl(root, &src_name, &dst_name);
            let src_exists = root.join(&src_name).exists();
            let dst_exists = root.join(&dst_name).exists();

            match result {
                Ok(()) => {
                    if src_name != dst_name {
                        prop_assert!(!src_exists, "successful rename must remove source");
                    }
                    prop_assert!(dst_exists, "successful rename must create destination");
                }
                Err(_) => {
                    prop_assert!(src_exists, "failed rename must leave source intact");
                }
            }
        }

        /// `find_in_files_impl` invariants under random workspace shape:
        ///   - the result list size is always ≤ FIND_IN_FILES_RESULT_LIMIT.
        ///   - every match's path stays inside the root (no escapes).
        ///   - every match's column slice equals the (case-folded) query.
        ///   - line_number / column_start / column_end are consistent with
        ///     the recorded `line_text`.
        #[test]
        fn prop_find_in_files_invariants(
            file_count in 0usize..6,
            line_count in 0usize..40,
            query in prop::string::string_regex("[a-z]{1,5}").unwrap(),
            case_sensitive in any::<bool>(),
        ) {
            let dir = tempdir().unwrap();
            let root = dir.path();
            for i in 0..file_count {
                let lines: Vec<String> = (0..line_count)
                    .map(|j| {
                        if (i + j) % 3 == 0 {
                            format!("prefix {query} suffix line {j}")
                        } else {
                            format!("noise content line {j}")
                        }
                    })
                    .collect();
                fs::write(root.join(format!("f{i}.md")), lines.join("\n")).unwrap();
            }

            let matches = find_in_files_impl(root, &query, case_sensitive, false).unwrap();
            prop_assert!(matches.len() <= FIND_IN_FILES_RESULT_LIMIT);

            let needle = if case_sensitive { query.clone() } else { query.to_lowercase() };

            for m in &matches {
                // Path is workspace-relative — must not contain `..` or
                // start with `/`.
                prop_assert!(!m.path.contains(".."));
                prop_assert!(!m.path.starts_with('/'));

                // Column offsets are consistent with line_text.
                prop_assert!(m.column_start <= m.line_text.len());
                prop_assert!(m.column_end <= m.line_text.len());
                prop_assert!(m.column_end > m.column_start);

                // The slice at the recorded columns matches the (case-folded) query.
                let slice = &m.line_text[m.column_start..m.column_end];
                let folded = if case_sensitive { slice.to_string() } else { slice.to_lowercase() };
                prop_assert_eq!(folded, needle.clone());
            }
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: 24,
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        /// A watcher changed in place through generated sequences of
        /// list changes tells the same files as a fresh watcher over
        /// the final list, and none of the files that left. Removed
        /// files are written first, so when the final files' events
        /// arrive the debounce cycle that could have carried a removed
        /// event has passed: absence is proved by the later event,
        /// not by waiting for quiet.
        #[test]
        fn prop_watcher_slot_matches_a_fresh_watcher_over_the_same_list(
            steps in prop::collection::vec(prop::collection::vec(0usize..3, 0..4), 1..4),
            final_set in prop::collection::vec(0usize..3, 1..4),
        ) {
            let dir = tempdir().unwrap();
            let mut files: Vec<PathBuf> = Vec::new();
            for name in ["a.md", "b.md", "c.md"] {
                let folder = dir.path().join(name.split('.').next().unwrap());
                fs::create_dir(&folder).unwrap();
                let file = folder.join(name);
                fs::write(&file, b"seed\n").unwrap();
                files.push(file);
            }
            let to_strings = |idx: &[usize]| -> Vec<String> {
                idx.iter()
                    .map(|i| files[*i].to_string_lossy().into_owned())
                    .collect()
            };
            let (buf1, cb1) = collect_changes();
            let slot1 = WatcherSlot::new();
            for step in &steps {
                watch_slot_update(&slot1, &cb1, Duration::from_millis(100), false, &to_strings(step));
            }
            watch_slot_update(&slot1, &cb1, Duration::from_millis(100), false, &to_strings(&final_set));
            let (buf2, cb2) = collect_changes();
            let slot2 = WatcherSlot::new();
            watch_slot_update(&slot2, &cb2, Duration::from_millis(100), false, &to_strings(&final_set));

            let final_idx: std::collections::HashSet<usize> = final_set.iter().cloned().collect();
            // Warm-up: prove both watchers are attached before probing,
            // then drain so the probe measures only what follows.
            for i in &final_idx {
                fs::write(&files[*i], b"warm-up\n").unwrap();
            }
            let warm_names: Vec<&str> = final_idx
                .iter()
                .map(|i| files[*i].file_name().unwrap().to_str().unwrap())
                .collect();
            prop_assert!(
                wait_for_all(&buf1, &warm_names, Duration::from_secs(10)),
                "changed watcher not attached to final files {warm_names:?}: {:?}",
                seen_paths(&buf1),
            );
            prop_assert!(
                wait_for_all(&buf2, &warm_names, Duration::from_secs(10)),
                "fresh watcher not attached to final files {warm_names:?}: {:?}",
                seen_paths(&buf2),
            );
            buf1.lock().unwrap().clear();
            buf2.lock().unwrap().clear();
            let removed: Vec<usize> = (0..3).filter(|i| !final_idx.contains(i)).collect();
            for i in &removed {
                fs::write(&files[*i], b"removed probe\n").unwrap();
            }
            for i in &final_idx {
                fs::write(&files[*i], b"final probe\n").unwrap();
            }
            let final_names: Vec<&str> = final_idx
                .iter()
                .map(|i| files[*i].file_name().unwrap().to_str().unwrap())
                .collect();
            prop_assert!(
                wait_for_all(&buf1, &final_names, Duration::from_secs(10)),
                "changed watcher missed final files {final_names:?}: {:?}",
                seen_paths(&buf1),
            );
            prop_assert!(
                wait_for_all(&buf2, &final_names, Duration::from_secs(10)),
                "fresh watcher missed final files {final_names:?}: {:?}",
                seen_paths(&buf2),
            );
            for i in &removed {
                let name = files[*i].file_name().unwrap().to_str().unwrap();
                prop_assert!(
                    !seen_paths(&buf1).iter().any(|p| p.contains(name)),
                    "changed watcher told removed file {name}: {:?}",
                    seen_paths(&buf1),
                );
                prop_assert!(
                    !seen_paths(&buf2).iter().any(|p| p.contains(name)),
                    "fresh watcher told removed file {name}: {:?}",
                    seen_paths(&buf2),
                );
            }
            // A save that replaces a watched file by rename still told.
            let first = *final_idx.iter().next().unwrap();
            let tmp = files[first].with_extension("tmp");
            fs::write(&tmp, b"replaced\n").unwrap();
            fs::rename(&tmp, &files[first]).unwrap();
            let name = files[first].file_name().unwrap().to_str().unwrap();
            prop_assert!(
                wait_for_path(&buf1, name, Duration::from_secs(10)),
                "changed watcher missed rename replacement of {name}: {:?}",
                seen_paths(&buf1),
            );
            prop_assert!(
                wait_for_path(&buf2, name, Duration::from_secs(10)),
                "fresh watcher missed rename replacement of {name}: {:?}",
                seen_paths(&buf2),
            );
            slot1.stop(slot1.ticket()).unwrap();
            slot2.stop(slot2.ticket()).unwrap();
        }
    }

    #[test]
    fn make_watcher_dropping_debouncer_stops_callbacks() {
        let dir = tempdir().unwrap();
        let watched = dir.path().to_path_buf();
        let (buf, cb) = collect_changes();

        {
            let _debouncer = make_watcher(
                &[watched.to_string_lossy().into()],
                Duration::from_millis(100),
                false,
                cb,
            )
            .unwrap();
            // Drop happens here.
        }

        std::thread::sleep(Duration::from_millis(150));
        fs::write(watched.join("after-drop.md"), b"# after\n").unwrap();
        std::thread::sleep(Duration::from_millis(400));

        let batches = buf.lock().unwrap();
        let any_after = batches
            .iter()
            .flatten()
            .any(|p| p.contains("after-drop.md"));
        assert!(
            !any_after,
            "watcher must be inert after debouncer is dropped: {batches:?}",
        );
    }

    // ── Mock-runtime tests (state lifecycle through Tauri's IPC) ─────────
    //
    // We exercise the holder pattern via a real (mocked) app: invoking the
    // commands through Tauri's IPC layer is what production does, so the
    // state-lifecycle bugs that hide in `app.try_state::<...>()` only show
    // up when called from a managed AppHandle.

    use tauri::test::{mock_app, MockRuntime};
    use tauri::{Listener, Manager};

    fn build_test_app() -> tauri::App<MockRuntime> {
        let app = mock_app();
        app.manage(WatcherHolder(WatcherSlot::new()));
        app.manage(DirWatcherHolder(std::sync::Arc::new(TreeWatcherSlot::new())));
        app
    }

    /// `update` over no path; `made` tells whether it made a watcher.
    fn update_empty(slot: &WatcherSlot, ticket: u64) -> (Result<Vec<PathBuf>, String>, bool) {
        let mut made = false;
        let result = slot.update(ticket, false, &[], || {
            made = true;
            new_debouncer(Duration::from_millis(100), |_| {})
        });
        (result, made)
    }

    #[test]
    fn watcher_slot_late_stop_cannot_shut_down_a_newer_watch() {
        // Arrival order: stop, then watch. The watch is applied first (the
        // stop was delayed): the stale stop must be a no-op.
        let slot = WatcherSlot::new();
        let stop_ticket = slot.ticket();
        let watch_ticket = slot.ticket();
        assert!(update_empty(&slot, watch_ticket).1);
        slot.stop(stop_ticket).unwrap();
        assert!(slot.is_active(), "late stop killed the newer watch");
    }

    #[test]
    fn watcher_slot_in_order_stop_after_watch_still_stops() {
        let slot = WatcherSlot::new();
        let watch_ticket = slot.ticket();
        let stop_ticket = slot.ticket();
        assert!(update_empty(&slot, watch_ticket).1);
        slot.stop(stop_ticket).unwrap();
        assert!(!slot.is_active());
    }

    #[test]
    fn watcher_slot_late_watch_after_a_newer_stop_is_never_made() {
        let slot = WatcherSlot::new();
        let watch_ticket = slot.ticket();
        let stop_ticket = slot.ticket();
        slot.stop(stop_ticket).unwrap();
        let (result, made) = update_empty(&slot, watch_ticket);
        assert_eq!(result.unwrap(), Vec::<PathBuf>::new());
        assert!(!made, "a superseded watch must not even be made");
        assert!(!slot.is_active());
    }

    #[test]
    fn watcher_slot_overlapping_calls_are_serialized_and_newest_wins() {
        // The oldest watch is held while it makes its watcher (it has the
        // slot); a stop and a newer watch arrive from other threads. Both
        // wait for it, and in any order the newest, a watch, survives.
        let slot = Arc::new(WatcherSlot::new());
        let ended = Arc::new(StdMutex::new(Vec::<&'static str>::new()));
        let (t_old, t_stop, t_new) = (slot.ticket(), slot.ticket(), slot.ticket());
        let (making_tx, making_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let old = {
            let (slot, ended) = (slot.clone(), ended.clone());
            std::thread::spawn(move || {
                slot.update(t_old, false, &[], || {
                    making_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    ended.lock().unwrap().push("old");
                    new_debouncer(Duration::from_millis(100), |_| {})
                })
                .unwrap();
            })
        };
        making_rx.recv().unwrap();
        let new = {
            let (slot, ended) = (slot.clone(), ended.clone());
            std::thread::spawn(move || {
                update_empty(&slot, t_new).0.unwrap();
                ended.lock().unwrap().push("new");
            })
        };
        let stop = {
            let (slot, ended) = (slot.clone(), ended.clone());
            std::thread::spawn(move || {
                slot.stop(t_stop).unwrap();
                ended.lock().unwrap().push("stop");
            })
        };
        // Neither can run while the oldest call has the slot.
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(*ended.lock().unwrap(), Vec::<&str>::new());
        release_tx.send(()).unwrap();
        old.join().unwrap();
        new.join().unwrap();
        stop.join().unwrap();
        assert_eq!(ended.lock().unwrap()[0], "old");
        assert!(slot.is_active(), "newest watch must survive");
    }

    #[test]
    fn watcher_slot_failed_make_leaves_it_empty_and_the_next_call_makes_one() {
        let slot = WatcherSlot::new();
        let failed = slot.update(slot.ticket(), false, &[], || {
            Err("boom".into())
        });
        assert_eq!(failed.unwrap_err(), "boom");
        assert!(!slot.is_active());
        assert!(update_empty(&slot, slot.ticket()).1);
        assert!(slot.is_active());
    }

    #[test]
    fn watch_paths_command_accepts_empty_and_missing_paths_and_stays_stoppable() {
        let app = build_test_app();
        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = tempdir().unwrap();
        let missing = dir.path().join("missing").to_string_lossy().to_string();
        runtime.block_on(async {
            watch_paths(handle.clone(), vec![]).await.unwrap();
            watch_paths(handle.clone(), vec![missing]).await.unwrap();
            assert!(app.state::<WatcherHolder>().0.is_active());
            stop_watching(handle.clone()).await.unwrap();
            stop_watching(handle.clone()).await.unwrap();
        });
        assert!(!app.state::<WatcherHolder>().0.is_active());
    }

    #[test]
    fn watch_commands_overlapped_from_threads_keep_state_consistent() {
        // Real commands, many overlapping calls on a multi-thread runtime:
        // the final state must equal the effect of the highest ticket.
        let app = build_test_app();
        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap();
        let dir = tempdir().unwrap();
        let path = dir.path().to_string_lossy().to_string();
        runtime.block_on(async {
            let mut tasks = Vec::new();
            for i in 0..16 {
                let (h, p) = (handle.clone(), path.clone());
                tasks.push(tokio::spawn(async move {
                    if i % 2 == 0 {
                        watch_paths(h, vec![p]).await.unwrap();
                    } else {
                        stop_watching(h).await.unwrap();
                    }
                }));
            }
            for t in tasks {
                t.await.unwrap();
            }
        });
        let holder = app.state::<WatcherHolder>();
        let state = holder.0.state.lock().unwrap();
        assert_eq!(
            state.applied, 16,
            "the newest ticket must have been applied last"
        );
        // `state.current` mirrors the last-applied ticket's kind only when it
        // is the newest; whichever it is, it must be coherent (no panic, no poison).
        drop(state);
        runtime.block_on(async { stop_watching(handle.clone()).await.unwrap() });
        assert!(!holder.0.is_active());
    }

    #[test]
    fn watch_paths_command_stores_debouncer_and_stop_clears_it() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let path = dir.path().to_string_lossy().to_string();

        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        runtime.block_on(async {
            watch_paths(handle.clone(), vec![path.clone()])
                .await
                .unwrap();
        });
        {
            let holder = app.state::<WatcherHolder>();
            assert!(holder.0.is_active(), "debouncer must be stored");
        }

        runtime.block_on(async {
            stop_watching(handle.clone()).await.unwrap();
        });
        {
            let holder = app.state::<WatcherHolder>();
            assert!(!holder.0.is_active(), "stop must clear state");
        }
    }

    #[test]
    fn watch_dirs_command_uses_separate_state_holder() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let path = dir.path().to_string_lossy().to_string();

        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        runtime.block_on(async {
            watch_dirs(handle.clone(), vec![path.clone()], None, None, None, None)
                .await
                .unwrap();
        });
        // Both holders coexist, but only DirWatcherHolder should be populated.
        let dir_holder = app.state::<DirWatcherHolder>();
        let path_holder = app.state::<WatcherHolder>();
        assert!(dir_holder.0.is_active());
        assert!(
            !path_holder.0.is_active(),
            "watch_dirs must NOT touch the path-watcher slot",
        );

        runtime.block_on(async {
            stop_watching_dirs(handle.clone()).await.unwrap();
        });
        assert!(!dir_holder.0.is_active());
    }

    // ── In-place watcher updates (MRK-353, MRK-389) ────────────────────────

    /// Apply one list change to a slot through the production path,
    /// reusing the collector callback the debouncer was created with.
    fn watch_slot_update(
        slot: &WatcherSlot,
        cb: &(impl Fn(Vec<String>) + Send + 'static + Clone),
        debounce: Duration,
        recursive: bool,
        paths: &[String],
    ) -> Vec<PathBuf> {
        let cb = cb.clone();
        slot.update(slot.ticket(), recursive, paths, move || {
            new_debouncer(debounce, cb)
        })
        .unwrap()
    }

    fn wait_for_path(
        buf: &Arc<StdMutex<Vec<Vec<String>>>>,
        needle: &str,
        timeout: Duration,
    ) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            if buf
                .lock()
                .unwrap()
                .iter()
                .flatten()
                .any(|p| p.contains(needle))
            {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }

    fn wait_for_all(
        buf: &Arc<StdMutex<Vec<Vec<String>>>>,
        needles: &[&str],
        timeout: Duration,
    ) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            // The lock ends before the sleep: the thread that tells the
            // events needs it, and would wait for seconds to get in.
            let told = {
                let batches = buf.lock().unwrap();
                needles
                    .iter()
                    .all(|n| batches.iter().flatten().any(|p| p.contains(n)))
            };
            if told {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }

    fn seen_paths(buf: &Arc<StdMutex<Vec<Vec<String>>>>) -> Vec<String> {
        buf.lock().unwrap().iter().flatten().cloned().collect()
    }

    // Not on macOS: there `watch` stops the stream and starts another, and what
    // the system did not hand over yet at that moment does not come.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn watcher_slot_keeps_events_of_a_staying_folder_across_list_changes() {
        let dir = tempdir().unwrap();
        let stay = dir.path().join("stay");
        fs::create_dir(&stay).unwrap();
        let stay_s = stay.to_string_lossy().into_owned();
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, std::slice::from_ref(&stay_s));
        // 20 list changes around the staying folder. Each probe is
        // written before the change, inside the debounce window: a
        // watcher made again would drop the pending event.
        for i in 0..20 {
            let churn = dir.path().join(format!("churn-{i}"));
            fs::create_dir(&churn).unwrap();
            let churn_s = churn.to_string_lossy().into_owned();
            let probe = format!("stay-{i}.md");
            fs::write(stay.join(&probe), b"# probe\n").unwrap();
            if i % 2 == 0 {
                watch_slot_update(
                    &slot,
                    &cb,
                    Duration::from_millis(100),
                    true,
                    &[stay_s.clone(), churn_s],
                );
            } else {
                watch_slot_update(&slot, &cb, Duration::from_millis(100), true, std::slice::from_ref(&stay_s));
            }
            assert!(
                wait_for_path(&buf, &probe, Duration::from_secs(10)),
                "probe {probe} lost after list change {i}; batches: {:?}",
                seen_paths(&buf),
            );
        }
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn rewrite_asked_rewrites_accent_case_and_symlink_forms() {
        // Accent in the two Unicode forms: NFD asked, NFC on disk.
        let roots = vec![(
            PathBuf::from("/disk/caf\u{e9}"),
            PathBuf::from("/ws/cafe\u{301}"),
        )];
        assert_eq!(
            rewrite_asked(Path::new("/disk/caf\u{e9}/sub/a.md"), &roots),
            Some(PathBuf::from("/ws/cafe\u{301}/sub/a.md")),
        );
        // Capitals on disk, lower case asked; the rest keeps the disk form.
        let roots = vec![(PathBuf::from("/WS/Docs"), PathBuf::from("/ws/docs"))];
        assert_eq!(
            rewrite_asked(Path::new("/WS/Docs/FILE.md"), &roots),
            Some(PathBuf::from("/ws/docs/FILE.md")),
        );
        // A link: asked through the link, events from the target.
        let roots = vec![(PathBuf::from("/private/tmp"), PathBuf::from("/tmp"))];
        assert_eq!(
            rewrite_asked(Path::new("/private/tmp/x.md"), &roots),
            Some(PathBuf::from("/tmp/x.md")),
        );
        // Nested: the longest disk root wins.
        let roots = vec![
            (PathBuf::from("/a"), PathBuf::from("/asked-a")),
            (PathBuf::from("/a/b"), PathBuf::from("/asked-b")),
        ];
        assert_eq!(
            rewrite_asked(Path::new("/a/b/c.md"), &roots),
            Some(PathBuf::from("/asked-b/c.md")),
        );
        assert_eq!(
            rewrite_asked(Path::new("/a/d.md"), &roots),
            Some(PathBuf::from("/asked-a/d.md")),
        );
        // A name that only begins the same is not under the root.
        let roots = vec![(PathBuf::from("/foo"), PathBuf::from("/asked"))];
        assert_eq!(rewrite_asked(Path::new("/foobar/x.md"), &roots), None);
        // The disk root itself, and the folder itself.
        let roots = vec![(PathBuf::from("/"), PathBuf::from("/asked-root"))];
        assert_eq!(
            rewrite_asked(Path::new("/a/b"), &roots),
            Some(PathBuf::from("/asked-root/a/b")),
        );
        let roots = vec![(PathBuf::from("/disk"), PathBuf::from("/asked"))];
        // As text: two paths are equal also when one ends with a separator.
        assert_eq!(
            rewrite_asked(Path::new("/disk"), &roots).unwrap().to_str(),
            Some("/asked"),
        );
        // Two asked names lead to the same disk root: one name is enough.
        let roots = vec![
            (PathBuf::from("/real"), PathBuf::from("/first")),
            (PathBuf::from("/real"), PathBuf::from("/second")),
        ];
        assert_eq!(
            rewrite_asked(Path::new("/real/x.md"), &roots),
            Some(PathBuf::from("/first/x.md")),
        );
        assert_eq!(rewrite_asked(Path::new("/elsewhere/x.md"), &roots), None);
    }

    #[test]
    fn seen_as_uses_asked_name_when_event_has_disk_form() {
        let mut watched = Watched::default();
        watched.asked.insert(PathBuf::from("/tmp"));
        watched
            .disk_roots
            .push((PathBuf::from("/private/tmp"), PathBuf::from("/tmp")));
        assert_eq!(
            watched.seen_as(PathBuf::from("/private/tmp/a.md")),
            Some(PathBuf::from("/tmp/a.md")),
        );
        assert_eq!(watched.seen_as(PathBuf::from("/private/other/a.md")), None);
    }

    #[test]
    fn seen_as_drops_an_event_for_a_path_that_left() {
        let mut watched = Watched::default();
        watched.asked.insert(PathBuf::from("/ws"));
        assert_eq!(
            watched.seen_as(PathBuf::from("/ws/a.md")),
            Some(PathBuf::from("/ws/a.md")),
        );
        watched.asked.remove(Path::new("/ws"));
        assert_eq!(watched.seen_as(PathBuf::from("/ws/a.md")), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn make_watcher_reports_asked_form_on_macos() {
        let dir = tempdir().unwrap();
        let real = dir.path().join("caf\u{e9}");
        fs::create_dir(&real).unwrap();
        // Asked in the other Unicode form than the one on disk.
        let asked = dir.path().join("cafe\u{301}");
        let (buf, cb) = collect_changes();
        let _debouncer = make_watcher(
            &[asked.to_string_lossy().into()],
            Duration::from_millis(100),
            true,
            cb,
        )
        .unwrap();
        fs::write(real.join("a.md"), b"# a\n").unwrap();
        assert!(
            wait_for_path(&buf, &asked.to_string_lossy(), Duration::from_secs(5)),
            "event must use the asked form; batches: {:?}",
            seen_paths(&buf),
        );
    }

    #[test]
    fn watcher_slot_stale_update_changes_nothing() {
        let slot = WatcherSlot::new();
        let dir = tempdir().unwrap();
        let file = dir.path().join("a.md");
        fs::write(&file, b"seed\n").unwrap();
        let (_buf, cb) = collect_changes();
        // Ticket 1 watches the file; ticket 2 (newer) empties the list.
        watch_slot_update_with_ticket(&slot, &cb, 1, &[file.to_string_lossy().into_owned()]);
        watch_slot_update_with_ticket(&slot, &cb, 2, &[]);
        // The older ticket 1 arrives again and must change nothing.
        let cb = cb.clone();
        let refused = slot
            .update(
                1,
                false,
                &[file.to_string_lossy().into_owned()],
                move || new_debouncer(Duration::from_millis(100), cb),
            )
            .unwrap();
        assert!(refused.is_empty());
        assert!(slot.is_active());
        let guard = slot.state.lock().unwrap();
        let current = guard.current.as_ref().unwrap();
        assert!(
            current.watched.is_empty(),
            "stale ticket re-watched a path the newer ticket removed: {:?}",
            current.watched,
        );
        drop(guard);
    }

    #[test]
    fn watcher_slot_keeps_inner_folder_when_outer_leaves() {
        let dir = tempdir().unwrap();
        let outer = dir.path().join("outer");
        let inner = outer.join("sub");
        fs::create_dir_all(&inner).unwrap();
        let outer_s = outer.to_string_lossy().into_owned();
        let inner_s = inner.to_string_lossy().into_owned();
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, &[outer_s.clone(), inner_s.clone()]);
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, std::slice::from_ref(&inner_s));
        fs::write(inner.join("inner.md"), b"# inner\n").unwrap();
        assert!(
            wait_for_path(&buf, "inner.md", Duration::from_secs(10)),
            "inner folder lost its watch when the outer one left: {:?}",
            seen_paths(&buf),
        );
        // A change in the outer folder only is not told; the later
        // inner event proves the debounce cycle that could have
        // carried it has passed.
        fs::write(outer.join("top.md"), b"# top\n").unwrap();
        fs::write(inner.join("inner2.md"), b"# inner2\n").unwrap();
        assert!(
            wait_for_path(&buf, "inner2.md", Duration::from_secs(10)),
            "inner folder went quiet: {:?}",
            seen_paths(&buf),
        );
        assert!(
            !seen_paths(&buf).iter().any(|p| p.contains("top.md")),
            "outer folder still told after it left: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn unwatching_a_file_drops_its_helper_folder() {
        use notify::Watcher as _;
        let dir = tempdir().unwrap();
        let file = dir.path().join("doc.md");
        fs::write(&file, b"# doc\n").unwrap();
        let mut watcher = ContentWatcher::new(
            |_: notify::Result<notify::Event>| {},
            notify::Config::default(),
        )
        .unwrap();
        watcher.watch(&file, notify::RecursiveMode::NonRecursive).unwrap();
        {
            let w = watcher.watched();
            assert!(w.asked.contains(&file), "asked: {:?}", w.asked);
            assert_eq!(w.files.len(), 1, "files: {:?}", w.files);
            assert_eq!(w.folders.len(), 1, "folders: {:?}", w.folders);
        }
        watcher.unwatch(&file).unwrap();
        {
            let w = watcher.watched();
            assert!(w.asked.is_empty(), "asked: {:?}", w.asked);
            assert!(w.files.is_empty(), "files: {:?}", w.files);
            assert!(w.folders.is_empty(), "folders: {:?}", w.folders);
        }
    }

    fn watch_slot_update_with_ticket(
        slot: &WatcherSlot,
        cb: &(impl Fn(Vec<String>) + Send + 'static + Clone),
        ticket: u64,
        paths: &[String],
    ) {
        let cb = cb.clone();
        slot.update(ticket, false, paths, move || {
            new_debouncer(Duration::from_millis(100), cb)
        })
        .unwrap();
    }

    #[test]
    fn watcher_slot_rewatch_after_empty_keeps_all_files() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let to_strings = |idx: &[usize]| -> Vec<String> {
            idx.iter()
                .map(|i| files[*i].to_string_lossy().into_owned())
                .collect()
        };
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[1, 2]));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &[]);
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[0, 1, 2]));
        for file in &files {
            fs::write(file, b"probe\n").unwrap();
        }
        assert!(
            wait_for_all(&buf, &["a.md", "b.md", "c.md"], Duration::from_secs(10)),
            "rewatched files missed: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_adding_files_keeps_the_first() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let to_strings = |idx: &[usize]| -> Vec<String> {
            idx.iter()
                .map(|i| files[*i].to_string_lossy().into_owned())
                .collect()
        };
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[0]));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[0, 1, 2]));
        for file in &files {
            fs::write(file, b"probe\n").unwrap();
        }
        assert!(
            wait_for_all(&buf, &["a.md", "b.md", "c.md"], Duration::from_secs(10)),
            "adding files lost events: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn content_watcher_watches_several_files_added_in_sequence() {
        use notify::Watcher as _;
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Vec<String>>();
        let mut watcher = ContentWatcher::new(
            move |res: notify::Result<notify::Event>| {
                if let Ok(event) = res {
                    let _ = tx.send(event.paths.iter().map(|p| p.to_string_lossy().into_owned()).collect());
                }
            },
            notify::Config::default(),
        )
        .unwrap();
        watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[2], notify::RecursiveMode::NonRecursive).unwrap();
        for file in &files {
            fs::write(file, b"probe\n").unwrap();
        }
        let start = std::time::Instant::now();
        let mut seen: Vec<String> = Vec::new();
        while start.elapsed() < Duration::from_secs(10)
            && !["a.md", "b.md", "c.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n)))
        {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(paths) => seen.extend(paths),
                Err(_) => break,
            }
        }
        assert!(
            ["a.md", "b.md", "c.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n))),
            "content watcher lost files: {seen:?}",
        );
    }

    #[test]
    fn watcher_slot_watch_after_empty_steps_keeps_files() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let to_strings = |idx: &[usize]| -> Vec<String> {
            idx.iter()
                .map(|i| files[*i].to_string_lossy().into_owned())
                .collect()
        };
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &[]);
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[1, 0]));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &[]);
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[2]));
        fs::write(&files[2], b"probe\n").unwrap();
        assert!(
            wait_for_path(&buf, "c.md", Duration::from_secs(10)),
            "c.md missed after empty steps: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_shrink_to_one_file_keeps_it() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let to_strings = |idx: &[usize]| -> Vec<String> {
            idx.iter()
                .map(|i| files[*i].to_string_lossy().into_owned())
                .collect()
        };
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[0, 2, 1]));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[2]));
        fs::write(&files[2], b"warm-up\n").unwrap();
        assert!(
            wait_for_path(&buf, "c.md", Duration::from_secs(10)),
            "c.md missed after shrinking to it: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_readd_after_empty_keeps_all_files() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let to_strings = |idx: &[usize]| -> Vec<String> {
            idx.iter()
                .map(|i| files[*i].to_string_lossy().into_owned())
                .collect()
        };
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[1]));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &[]);
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &to_strings(&[2, 0, 1]));
        for file in &files {
            fs::write(file, b"warm-up\n").unwrap();
        }
        let told = wait_for_all(&buf, &["a.md", "b.md", "c.md"], Duration::from_secs(10));
        assert!(
            told,
            "re-added files missed: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn content_watcher_readd_after_unwatch_keeps_all_files() {
        use notify::Watcher as _;
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Vec<String>>();
        let mut watcher = ContentWatcher::new(
            move |res: notify::Result<notify::Event>| {
                if let Ok(event) = res {
                    let _ = tx.send(event.paths.iter().map(|p| p.to_string_lossy().into_owned()).collect());
                }
            },
            notify::Config::default(),
        )
        .unwrap();
        watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.unwatch(&files[1]).unwrap();
        watcher.watch(&files[2], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
        for file in &files {
            fs::write(file, b"probe\n").unwrap();
        }
        let start = std::time::Instant::now();
        let mut seen: Vec<String> = Vec::new();
        while start.elapsed() < Duration::from_secs(10)
            && !["a.md", "b.md", "c.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n)))
        {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(paths) => seen.extend(paths),
                Err(_) => break,
            }
        }
        assert!(
            ["a.md", "b.md", "c.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n))),
            "content watcher lost files after unwatch + re-add: {seen:?}",
        );
    }

    #[test]
    fn debouncer_readd_after_unwatch_keeps_all_files() {
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let (buf, cb) = collect_changes();
        let mut debouncer =
            new_debouncer(Duration::from_millis(100), cb).unwrap();
        {
            let watcher = debouncer.watcher();
            watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
            watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        }
        {
            let watcher = debouncer.watcher();
            watcher.unwatch(&files[1]).unwrap();
            watcher.unwatch(&files[0]).unwrap();
        }
        {
            let watcher = debouncer.watcher();
            watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
            watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        }
        for file in &files[..2] {
            fs::write(file, b"probe\n").unwrap();
        }
        assert!(
            wait_for_all(&buf, &["a.md", "b.md"], Duration::from_secs(10)),
            "debouncer lost files after unwatch all + re-add: {:?}",
            seen_paths(&buf),
        );
    }

    #[test]
    fn content_watcher_unwatch_all_readd_keeps_files() {
        use notify::Watcher as _;
        let dir = tempdir().unwrap();
        let mut files: Vec<PathBuf> = Vec::new();
        for name in ["a.md", "b.md", "c.md"] {
            let folder = dir.path().join(name.split('.').next().unwrap());
            fs::create_dir(&folder).unwrap();
            let file = folder.join(name);
            fs::write(&file, b"seed\n").unwrap();
            files.push(file);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Vec<String>>();
        let mut watcher = ContentWatcher::new(
            move |res: notify::Result<notify::Event>| {
                if let Ok(event) = res {
                    let _ = tx.send(event.paths.iter().map(|p| p.to_string_lossy().into_owned()).collect());
                }
            },
            notify::Config::default(),
        )
        .unwrap();
        watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.unwatch(&files[1]).unwrap();
        watcher.unwatch(&files[0]).unwrap();
        watcher.watch(&files[1], notify::RecursiveMode::NonRecursive).unwrap();
        watcher.watch(&files[0], notify::RecursiveMode::NonRecursive).unwrap();
        for file in &files[..2] {
            fs::write(file, b"probe\n").unwrap();
        }
        let start = std::time::Instant::now();
        let mut seen: Vec<String> = Vec::new();
        while start.elapsed() < Duration::from_secs(10)
            && !["a.md", "b.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n)))
        {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(paths) => seen.extend(paths),
                Err(_) => break,
            }
        }
        assert!(
            ["a.md", "b.md"].iter().all(|n| seen.iter().any(|p| p.ends_with(n))),
            "content watcher lost files after unwatch all + re-add: {seen:?}",
        );
    }

    // macOS and Windows watch a folder whole, and refuse nothing for a closed one.
    #[test]
    #[cfg(target_os = "linux")]
    fn watch_dirs_keeps_partial_watch_when_a_subfolder_is_closed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let a = root.join("a");
        let b = root.join("b");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        fs::write(root.join("root.md"), b"seed\n").unwrap();
        fs::set_permissions(&a, fs::Permissions::from_mode(0o000)).unwrap();
        fs::set_permissions(&b, fs::Permissions::from_mode(0o000)).unwrap();
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        let root_s = root.to_string_lossy().into_owned();
        let refused = watch_slot_update(
            &slot,
            &cb,
            Duration::from_millis(100),
            true,
            std::slice::from_ref(&root_s),
        );
        fs::write(root.join("root.md"), b"changed\n").unwrap();
        let told = wait_for_path(&buf, "root.md", Duration::from_secs(10));
        fs::set_permissions(&a, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&b, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            refused.contains(&root),
            "a folder the system refused part of must be reported: {refused:?}",
        );
        assert!(
            told,
            "the part that stayed watched must still be told: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn watcher_slot_leaves_nothing_told_after_a_refused_path_leaves() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let closed = root.join("closed");
        let ok = dir.path().join("ok");
        fs::create_dir(&closed).unwrap();
        fs::create_dir(&ok).unwrap();
        fs::write(root.join("root.md"), b"seed\n").unwrap();
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        let root_s = root.to_string_lossy().into_owned();
        let ok_s = ok.to_string_lossy().into_owned();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, std::slice::from_ref(&root_s));
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, std::slice::from_ref(&ok_s));
        fs::write(root.join("root.md"), b"changed\n").unwrap();
        fs::write(ok.join("ok.md"), b"# ok\n").unwrap();
        let told_ok = wait_for_path(&buf, "ok.md", Duration::from_secs(10));
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(told_ok, "the staying folder must be told: {:?}", seen_paths(&buf));
        assert!(
            !seen_paths(&buf).iter().any(|p| p.contains("root.md")),
            "nothing of the refused path may be told after it left: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_rewatches_a_folder_deleted_and_remade() {
        let dir = tempdir().unwrap();
        let gone = dir.path().join("gone");
        let other = dir.path().join("other");
        let extra = dir.path().join("extra");
        fs::create_dir_all(&gone).unwrap();
        fs::create_dir(&other).unwrap();
        fs::create_dir(&extra).unwrap();
        let (gone_s, other_s, extra_s) = (
            gone.to_string_lossy().into_owned(),
            other.to_string_lossy().into_owned(),
            extra.to_string_lossy().into_owned(),
        );
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), true, &[gone_s.clone(), other_s.clone()]);
        fs::remove_dir(&gone).unwrap();
        fs::create_dir(&gone).unwrap();
        watch_slot_update(
            &slot,
            &cb,
            Duration::from_millis(100),
            true,
            &[gone_s.clone(), other_s.clone(), extra_s.clone()],
        );
        fs::write(gone.join("new.md"), b"# new\n").unwrap();
        assert!(
            wait_for_path(&buf, "new.md", Duration::from_secs(10)),
            "a folder deleted and remade must be watched again: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_rewatches_a_folder_moved_away_and_back() {
        // The same folder comes back, so who it is on the disk tells nothing:
        // what counts is that its watch failed while it was away.
        let dir = tempdir().unwrap();
        let docs = dir.path().join("docs");
        let away = dir.path().join("away");
        let other = dir.path().join("other");
        let extra = dir.path().join("extra");
        for folder in [&docs, &other, &extra] {
            fs::create_dir(folder).unwrap();
        }
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let (docs_s, other_s, extra_s) = (text(&docs), text(&other), text(&extra));
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        let wait = Duration::from_millis(100);
        watch_slot_update(&slot, &cb, wait, true, std::slice::from_ref(&docs_s));
        fs::rename(&docs, &away).unwrap();
        watch_slot_update(&slot, &cb, wait, true, &[docs_s.clone(), other_s.clone()]);
        fs::rename(&away, &docs).unwrap();
        watch_slot_update(&slot, &cb, wait, true, &[docs_s, other_s, extra_s]);
        fs::write(docs.join("back.md"), b"# back\n").unwrap();
        assert!(
            wait_for_path(&buf, "back.md", Duration::from_secs(10)),
            "a folder that came back must be watched again: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    fn watcher_slot_rewatches_a_file_deleted_and_remade() {
        // The folder goes too: deleting only the file leaves the
        // helper folder watch alive, and it would cover the file.
        let dir = tempdir().unwrap();
        let docs = dir.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let doc = docs.join("doc.md");
        let other = dir.path().join("other.md");
        fs::write(&doc, b"seed\n").unwrap();
        fs::write(&other, b"seed\n").unwrap();
        let (doc_s, other_s) = (
            doc.to_string_lossy().into_owned(),
            other.to_string_lossy().into_owned(),
        );
        let (buf, cb) = collect_changes();
        let slot = WatcherSlot::new();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, std::slice::from_ref(&doc_s));
        fs::remove_dir_all(&docs).unwrap();
        fs::create_dir(&docs).unwrap();
        fs::write(&doc, b"remade\n").unwrap();
        watch_slot_update(&slot, &cb, Duration::from_millis(100), false, &[doc_s.clone(), other_s.clone()]);
        // Let any event from the remade write flush, then measure only
        // the write that follows the list change.
        std::thread::sleep(Duration::from_millis(250));
        buf.lock().unwrap().clear();
        fs::write(&doc, b"changed\n").unwrap();
        assert!(
            wait_for_path(&buf, "doc.md", Duration::from_secs(10)),
            "a file deleted and remade must be watched again: {:?}",
            seen_paths(&buf),
        );
        slot.stop(slot.ticket()).unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn watch_dirs_returns_refused_existing_folders_but_not_gone_ones() {
        use std::os::unix::fs::PermissionsExt;
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        let ok = dir.path().join("ok");
        fs::create_dir(&ok).unwrap();
        let missing = dir.path().join("gone");
        let (locked_s, ok_s, missing_s) = (
            locked.to_string_lossy().into_owned(),
            ok.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        );
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(async {
            watch_dirs(
                handle.clone(),
                vec![locked_s.clone(), missing_s.clone(), ok_s.clone()],
                None,
                None,
                None,
                None,
            )
            .await
        });
        // Still locked: a later list reports the refusal again.
        let again = runtime
            .block_on(async {
                watch_dirs(handle.clone(), vec![locked_s.clone()], None, None, None, None).await
            })
            .unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        let refused = result.unwrap();
        assert!(
            refused.contains(&locked_s),
            "existing folder the system refused must be reported: {refused:?}",
        );
        assert!(!refused.contains(&missing_s), "gone folder must stay silent: {refused:?}");
        assert!(!refused.contains(&ok_s), "watched folder must not be reported: {refused:?}");
        assert!(again.contains(&locked_s), "refusal must be retried: {again:?}");
        runtime.block_on(async { stop_watching_dirs(handle.clone()).await.unwrap() });
    }

    #[test]
    #[ignore]
    fn watch_paths_command_emits_fs_change_event_on_modification() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let watched = dir.path().to_path_buf();
        let received: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let received_clone = received.clone();

        app.listen("fs-change", move |event| {
            let payload = event.payload().to_string();
            received_clone.lock().unwrap().push(payload);
        });

        let handle = app.handle().clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        runtime.block_on(async {
            watch_paths(handle.clone(), vec![watched.to_string_lossy().into()])
                .await
                .unwrap();
        });

        // The default debounce is 500 ms. Wait a beat for the OS watcher to
        // attach, then mutate.
        std::thread::sleep(Duration::from_millis(200));
        fs::write(watched.join("a.md"), b"# new\n").unwrap();

        // 500 ms debounce + slack. Macos fsevent occasionally takes longer
        // on the first event after attach.
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(3) {
            if !received.lock().unwrap().is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let events = received.lock().unwrap();
        assert!(
            events.iter().any(|p| p.contains("a.md")),
            "expected a fs-change event payload mentioning a.md; got {events:?}",
        );
    }

    // ── A save and the watchers ──────────────────────────────────────────

    /// The payloads of one event of the app, with the text `doc` had when each
    /// arrived: what the frontend compares to know its own save.
    fn collect_payloads(
        app: &tauri::App<MockRuntime>,
        event: &str,
        doc: &Path,
    ) -> std::sync::mpsc::Receiver<(Vec<String>, String)> {
        let (sender, payloads) = std::sync::mpsc::channel();
        let sender = StdMutex::new(sender);
        let doc = doc.to_path_buf();
        app.listen(event, move |event| {
            let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            let paths = payload["paths"].as_array().unwrap().iter();
            let paths = paths.map(|p| p.as_str().unwrap().to_string()).collect();
            let text = fs::read_to_string(&doc).unwrap_or_default();
            let _ = sender.lock().unwrap().send((paths, text));
        });
        payloads
    }

    /// Every path the app reports until it stays quiet, and the last text read.
    /// The quiet time is longer than the delay of both watchers (500 and 800 ms).
    fn reported(
        payloads: &std::sync::mpsc::Receiver<(Vec<String>, String)>,
    ) -> (usize, Vec<String>, String) {
        let mut batches = 0;
        let mut all = std::collections::BTreeSet::new();
        let mut last = String::new();
        let mut wait = Duration::from_secs(10);
        while let Ok((paths, text)) = payloads.recv_timeout(wait) {
            batches += 1;
            all.extend(paths);
            last = text;
            wait = Duration::from_millis(1200);
        }
        (batches, all.into_iter().collect(), last)
    }

    fn shown(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    /// macOS reports the real path, and its temporary folder is behind a link.
    fn real_folder(dir: &tempfile::TempDir) -> PathBuf {
        if cfg!(target_os = "macos") {
            fs::canonicalize(dir.path()).unwrap()
        } else {
            dir.path().to_path_buf()
        }
    }

    /// Saves twice through `through`, as autosave does, and then changes the
    /// file as another program: each time the app reports `doc` and nothing else.
    fn reports_only(
        payloads: &std::sync::mpsc::Receiver<(Vec<String>, String)>,
        doc: &Path,
        through: &Path,
    ) {
        let only = vec![shown(doc)];
        for text in ["first save", "second save"] {
            tauri::async_runtime::block_on(async {
                let place = Place::last(&[through]);
                let save = super::write_file(place, shown(through), text.into());
                tokio::time::timeout(Duration::from_secs(60), save).await
            })
            .expect("the save ends")
            .unwrap();
            let (batches, paths, seen) = reported(payloads);
            assert_eq!((&paths, seen.as_str()), (&only, text));
            // The debouncer sometimes delivers one change twice, when its events
            // are some microseconds apart. Never more than that.
            assert!((1..=2).contains(&batches), "{text}: {batches}");
        }
        fs::write(through, "from another program").unwrap();
        let (_, paths, seen) = reported(payloads);
        assert_eq!((paths, seen.as_str()), (only, "from another program"));
    }

    fn start_watching(app: &tauri::App<MockRuntime>, dirs: bool, path: &Path) {
        let (handle, paths) = (app.handle().clone(), vec![shown(path)]);
        tauri::async_runtime::block_on(async {
            if dirs {
                watch_dirs(handle, paths, None, None, None, None).await.unwrap();
            } else {
                watch_paths(handle, paths).await.unwrap();
            }
        });
        // macOS takes a moment to start the stream.
        std::thread::sleep(Duration::from_millis(300));
    }

    #[test]
    fn a_save_reports_only_the_watched_file_and_keeps_following_it() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let doc = real_folder(&dir).join("doc.md");
        fs::write(&doc, "old").unwrap();
        // A neighbour in the same folder is not reported.
        fs::write(real_folder(&dir).join("other.md"), "old").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let payloads = collect_payloads(&app, "fs-change", &doc);
        start_watching(&app, false, &doc);
        fs::write(real_folder(&dir).join("other.md"), "new").unwrap();
        reports_only(&payloads, &doc, &doc);
    }

    #[test]
    fn a_save_reports_only_the_file_in_a_watched_folder() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = real_folder(&dir);
        // In a subfolder: Windows reports a change of the subfolder too.
        let doc = root.join("sub").join("doc.md");
        fs::create_dir(root.join("sub")).unwrap();
        fs::write(&doc, "old").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let payloads = collect_payloads(&app, "fs-tree-change", &doc);
        start_watching(&app, true, &root);
        reports_only(&payloads, &doc, &doc);
    }

    /// The system drops events when too many come at once: thousands of files in
    /// the folder of the document. It says so, and the document is reported.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_document_is_reported_when_the_system_loses_events() {
        use notify::{event::Flag, Event, EventKind};
        // What `notify` sends for it (`Q_OVERFLOW`).
        let lost = || Event::new(EventKind::Other).set_flag(Flag::Rescan);
        let mut watched = Watched::default();
        watched.asked.insert(PathBuf::from("/folder/doc.md"));
        watched.asked.insert(PathBuf::from("/folder/chapter.md"));
        watched.folders.insert(PathBuf::from("/folder"));
        let mut seen = watched.filter(lost()).unwrap().paths;
        seen.sort();
        assert_eq!(
            seen,
            ["/folder/chapter.md", "/folder/doc.md"].map(PathBuf::from)
        );

        let app = build_test_app();
        let dir = tempdir().unwrap();
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let payloads = collect_payloads(&app, "fs-change", &doc);
        start_watching(&app, false, &doc);
        // More events than the queue of the system holds (16384 by default),
        // and the change of the document after it is full.
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let (dir, doc) = (dir.path(), &doc);
                scope.spawn(move || {
                    for i in 0..10_000 {
                        fs::write(dir.join(format!("{writer}-{i}")), "x").unwrap();
                        if (writer, i) == (0, 9_000) {
                            fs::write(doc, "in the burst").unwrap();
                        }
                    }
                });
            }
        });
        let (_, paths, seen) = reported(&payloads);
        assert_eq!((paths, seen.as_str()), (vec![shown(&doc)], "in the burst"));
    }

    // Linux only: macOS names the target of the link, and Windows watches the
    // folder of the link, where nothing happens. Both as before.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_save_through_a_watched_link_reports_the_link() {
        let app = build_test_app();
        let (dir, elsewhere) = (tempdir().unwrap(), tempdir().unwrap());
        let doc = elsewhere.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let link = dir.path().join("link.md");
        crate::test_links::link_file(&doc, &link);
        let payloads = collect_payloads(&app, "fs-change", &link);
        start_watching(&app, false, &link);
        reports_only(&payloads, &link, &link);
    }

    /// The watch on the file itself, which the one on its folder does not replace.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_change_through_another_hard_link_reports_the_watched_name() {
        let app = build_test_app();
        let (dir, elsewhere) = (tempdir().unwrap(), tempdir().unwrap());
        let doc = dir.path().join("doc.md");
        fs::write(&doc, "old").unwrap();
        let other = elsewhere.path().join("other.md");
        fs::hard_link(&doc, &other).unwrap();
        let payloads = collect_payloads(&app, "fs-change", &doc);
        start_watching(&app, false, &doc);
        reports_only(&payloads, &doc, &other);
    }

    /// Deep recursion must not stack-overflow. Use 100 levels with very short
    /// names to stay under macOS PATH_MAX (~1 KiB) while still proving the
    /// recursion isn't unbounded.
    #[test]
    #[ignore]
    fn read_dir_survives_100_levels_deep() {
        let dir = tempdir().unwrap();
        let mut path = dir.path().to_path_buf();
        for _ in 0..100 {
            path = path.join("d");
            fs::create_dir(&path).unwrap();
        }
        fs::write(path.join("leaf.md"), b"# leaf\n").unwrap();

        let result = read_dir_recursive(dir.path(), dir.path(), &opts(false, false));
        assert!(result.is_ok());
    }

    #[test]
    fn read_dir_sort_is_case_insensitive() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("Banana.md"));
        touch(&root.join("apple.md"));
        touch(&root.join("Cherry.md"));

        let entries = read_dir_recursive(root, root, &opts(false, false)).unwrap();
        assert_eq!(names(&entries), vec!["apple.md", "Banana.md", "Cherry.md"]);
    }

    // `macos_maximize` exists only on macOS.
    #[cfg(target_os = "macos")]
    #[test]
    fn ease_out_cubic_clamped_to_endpoints() {
        use macos_maximize::ease_out_cubic;
        assert!((ease_out_cubic(0.0) - 0.0).abs() < 1e-9);
        assert!((ease_out_cubic(1.0) - 1.0).abs() < 1e-9);
        // monotonic increasing
        let mut prev = 0.0;
        for i in 1..=10 {
            let v = ease_out_cubic(i as f64 / 10.0);
            assert!(v > prev);
            prev = v;
        }
    }

    #[test]
    fn read_file_relative_returns_content() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("note.md"), "hello").unwrap();
        let content = read_file_relative_impl(root, "note.md").unwrap();
        assert_eq!(content, "hello");
    }

    #[test]
    fn read_file_relative_returns_err_for_missing_file() {
        let dir = tempdir().unwrap();
        let result = read_file_relative_impl(dir.path(), "missing.md");
        assert!(result.is_err());
    }

    #[test]
    fn read_files_relative_silently_skips_missing_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), "A").unwrap();
        fs::write(root.join("b.md"), "B").unwrap();
        let map =
            read_files_relative_impl(root, &["a.md".into(), "missing.md".into(), "b.md".into()]);
        assert_eq!(map.len(), 2);
        assert_eq!(map.get("a.md"), Some(&"A".to_string()));
        assert_eq!(map.get("b.md"), Some(&"B".to_string()));
        assert!(!map.contains_key("missing.md"));
    }

    // ── A path that leaves the folder it is read from ────────────────────

    /// `ws` with `docs/deep/part.adoc`, and `outside.adoc` beside it.
    fn folder_with_a_file_beside_it() -> (tempfile::TempDir, PathBuf) {
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs/deep")).unwrap();
        fs::write(root.join("docs/deep/part.adoc"), "inside").unwrap();
        fs::write(root.join("top.adoc"), "top").unwrap();
        fs::write(dir.path().join("outside.adoc"), "outside").unwrap();
        (dir, root)
    }

    /// What each of the two commands answers for `path`. They must agree.
    async fn read_by_both(root: &Path, path: &str) -> Option<String> {
        let root = root.to_str().unwrap().to_owned();
        let one = super::read_file_relative(root.clone(), path.into()).await;
        let mut many = super::read_files_relative(root, vec![path.into(), "top.adoc".into()])
            .await
            .unwrap();
        // The good file after it is still read.
        assert_eq!(many.get("top.adoc").map(String::as_str), Some("top"));
        let one = one.ok();
        assert_eq!(one, many.remove(path), "{path:?}");
        one
    }

    #[tokio::test]
    async fn a_path_that_leaves_the_folder_is_not_read() {
        let (dir, root) = folder_with_a_file_beside_it();
        let whole = dir.path().join("outside.adoc");
        let whole = whole.to_str().unwrap();
        for path in [
            whole,
            &format!("/{whole}"),
            &format!("{}/../outside.adoc", root.display()),
            "../outside.adoc",
            "./../outside.adoc",
            "docs/../../outside.adoc",
            "docs//..//..//outside.adoc",
            "docs/deep/../../../outside.adoc",
            // Out, and in again by the name of the folder.
            "../ws/top.adoc",
            // The page takes away the `/` that is the open folder.
            "/top.adoc",
        ] {
            assert_eq!(read_by_both(&root, path).await, None, "{path:?}");
        }
        assert_eq!(
            super::read_file_relative(root.to_str().unwrap().into(), "../outside.adoc".into())
                .await,
            Err("path escapes workspace root".to_string())
        );
    }

    #[tokio::test]
    async fn a_path_that_stays_in_the_folder_is_read() {
        let (_dir, root) = folder_with_a_file_beside_it();
        fs::write(root.join("docs/um título ção.adoc"), "accent").unwrap();
        fs::write(root.join("docs/..part"), "dots").unwrap();
        let whole = root.join("docs/deep/part.adoc");
        for (path, text) in [
            ("docs/deep/part.adoc", "inside"),
            ("./docs/deep/part.adoc", "inside"),
            ("docs/deep/../../docs/./deep/part.adoc", "inside"),
            ("docs//deep/part.adoc", "inside"),
            ("docs/um título ção.adoc", "accent"),
            ("docs/..part", "dots"),
            // The whole path of a file of the folder, as the assistant can write it.
            (whole.to_str().unwrap(), "inside"),
        ] {
            assert_eq!(
                read_by_both(&root, path).await.as_deref(),
                Some(text),
                "{path:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_link_of_the_disk_is_followed_and_the_steps_count_as_written() {
        let (dir, root) = folder_with_a_file_beside_it();
        fs::create_dir_all(dir.path().join("shared/more")).unwrap();
        fs::write(dir.path().join("shared/more/a.adoc"), "shared").unwrap();
        fs::write(dir.path().join("shared/top.adoc"), "of shared").unwrap();
        crate::test_links::link_dir(dir.path().join("shared/more"), root.join("more"));
        crate::test_links::link_file(dir.path().join("outside.adoc"), root.join("link.adoc"));
        assert_eq!(
            read_by_both(&root, "more/a.adoc").await.as_deref(),
            Some("shared")
        );
        assert_eq!(
            read_by_both(&root, "link.adoc").await.as_deref(),
            Some("outside")
        );
        // As written it is the file of the folder, not the one beside the target.
        assert_eq!(
            read_by_both(&root, "more/../top.adoc").await.as_deref(),
            Some("top")
        );

        // The open folder can be a link too.
        let opened = dir.path().join("opened");
        crate::test_links::link_dir(&root, &opened);
        assert_eq!(
            read_by_both(&opened, "docs/deep/part.adoc")
                .await
                .as_deref(),
            Some("inside")
        );
        assert_eq!(read_by_both(&opened, "../outside.adoc").await, None);
    }

    #[tokio::test]
    async fn of_two_open_folders_only_the_one_of_the_document_counts() {
        let (_dir, root) = folder_with_a_file_beside_it();
        let inner = root.join("docs");
        fs::write(inner.join("top.adoc"), "top").unwrap();
        assert_eq!(
            read_by_both(&inner, "deep/part.adoc").await.as_deref(),
            Some("inside")
        );
        assert_eq!(read_by_both(&inner, "../top.adoc").await, None);
        assert_eq!(
            read_by_both(&root, "docs/../top.adoc").await.as_deref(),
            Some("top")
        );
    }

    #[tokio::test]
    async fn a_path_to_no_file_gives_no_text() {
        let (_dir, root) = folder_with_a_file_beside_it();
        let long = "a/".repeat(40_000) + "x.adoc";
        for path in [
            "",
            ".",
            "docs",
            "docs/",
            "none.adoc",
            "top.adoc\0",
            "\0",
            &long,
        ] {
            assert_eq!(
                read_by_both(&root, path).await,
                None,
                "{:?}",
                &path[..path.len().min(20)]
            );
        }
    }

    /// This device ends at once, so a read of it is seen; others never end.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_device_in_the_folder_is_not_read() {
        let (_dir, root) = folder_with_a_file_beside_it();
        crate::test_links::link_file("/dev/null", root.join("device.adoc"));
        assert_eq!(read_by_both(&root, "device.adoc").await, None);
    }

    /// Only Windows reads a drive, a server or `\` in a path; elsewhere they are
    /// letters of a name, and the file would be one of the folder.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_windows_path_that_leaves_the_folder_is_not_read() {
        let (dir, root) = folder_with_a_file_beside_it();
        let whole = dir.path().join("outside.adoc").to_str().unwrap().to_owned();
        let (drive, after) = whole.split_at(2);
        let share = format!(r"\\localhost\{}${after}", &drive[..1]);
        for path in [
            whole.clone(),
            whole.replace('\\', "/"),
            format!(r"\\?\{whole}"),
            format!("docs/{whole}"),
            after.to_owned(),
            after.replace('\\', "/"),
            share.replace('\\', "/"),
            share,
            format!("{drive}outside.adoc"),
            format!("docs/{drive}outside.adoc"),
            r"..\outside.adoc".into(),
            r"docs\..\..\outside.adoc".into(),
            r"docs/..\../outside.adoc".into(),
            r".. \outside.adoc".into(),
            r"...\outside.adoc".into(),
        ] {
            assert_eq!(read_by_both(&root, &path).await, None, "{path:?}");
        }
        for path in [r"docs\deep\part.adoc", r"docs\..\docs/deep\part.adoc"] {
            assert_eq!(
                read_by_both(&root, path).await.as_deref(),
                Some("inside"),
                "{path:?}"
            );
        }
    }

    #[test]
    fn resolve_within_root_accepts_in_root_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("file.md"), "x").unwrap();
        let resolved = resolve_within_root(root, "file.md").unwrap();
        assert!(resolved.ends_with("file.md"));
    }

    #[test]
    fn resolve_within_root_rejects_dotdot_escape() {
        let dir = tempdir().unwrap();
        let parent = dir.path();
        let root = parent.join("workspace");
        fs::create_dir(&root).unwrap();
        // Place a sibling file OUTSIDE the workspace; canonicalize would resolve
        // `../sibling.md` to it. The contract is: must reject.
        fs::write(parent.join("sibling.md"), "secret").unwrap();
        let result = resolve_within_root(&root, "../sibling.md");
        assert!(matches!(result, Err(ref msg) if msg.contains("escapes workspace root")));
    }

    #[test]
    fn resolve_within_root_rejects_absolute_paths_pointing_elsewhere() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        // /etc on macOS canonicalizes to a real path that does not start with the
        // tmp root. PathBuf::join with an absolute path replaces the base, which
        // is exactly the attack we must defeat.
        let result = resolve_within_root(root, "/etc/hosts");
        // Either the path resolves outside (rejected with our message) or
        // canonicalize fails. Both are acceptable — the invariant is "never
        // returns a path that bypasses the root".
        match result {
            Err(msg) => assert!(msg.contains("escapes workspace root") || !msg.is_empty()),
            Ok(canon) => panic!("expected rejection, got {canon:?}"),
        }
    }

    #[test]
    fn resolve_within_root_rejects_symlink_escapes() {
        let dir = tempdir().unwrap();
        let parent = dir.path();
        let root = parent.join("workspace");
        fs::create_dir(&root).unwrap();
        let outside = parent.join("outside.md");
        fs::write(&outside, "secret").unwrap();

        crate::test_links::link_file(&outside, root.join("link.md"));
        let result = resolve_within_root(&root, "link.md");
        assert!(matches!(result, Err(ref msg) if msg.contains("escapes workspace root")));
    }

    #[test]
    fn rename_file_impl_renames_inside_root() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), "content").unwrap();
        rename_file_impl(root, "a.md", "b.md").unwrap();
        assert!(!root.join("a.md").exists());
        assert!(root.join("b.md").exists());
        assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "content");
    }

    #[test]
    fn rename_file_impl_rejects_source_outside_root() {
        let dir = tempdir().unwrap();
        let parent = dir.path();
        let root = parent.join("workspace");
        fs::create_dir(&root).unwrap();
        fs::write(parent.join("outside.md"), "x").unwrap();
        let result = rename_file_impl(&root, "../outside.md", "stolen.md");
        assert!(matches!(result, Err(ref msg) if msg.contains("escapes workspace root")));
        // Source must still exist — the call must NOT have moved anything.
        assert!(parent.join("outside.md").exists());
    }

    #[test]
    fn rename_file_impl_rejects_destination_outside_root() {
        let dir = tempdir().unwrap();
        let parent = dir.path();
        let root = parent.join("workspace");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a.md"), "x").unwrap();
        let result = rename_file_impl(&root, "a.md", "../escaped.md");
        assert!(result.is_err());
        // Source unchanged.
        assert!(root.join("a.md").exists());
        assert!(!parent.join("escaped.md").exists());
    }

    #[test]
    fn rename_file_impl_refuses_to_clobber_existing_destination() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), "A").unwrap();
        fs::write(root.join("b.md"), "B").unwrap();
        let result = rename_file_impl(root, "a.md", "b.md");
        assert!(matches!(result, Err(ref msg) if msg.contains("destination already exists")));
        // Both files unchanged.
        assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "A");
        assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "B");
    }

    #[test]
    fn rename_file_impl_returns_err_for_missing_source() {
        let dir = tempdir().unwrap();
        let result = rename_file_impl(dir.path(), "missing.md", "renamed.md");
        assert!(result.is_err());
    }

    // ── rename_file_impl over a name that only changes its capitals ──────
    //
    // The disk says which disk it is: `disk_tells_capitals_apart` creates one
    // name and asks for another. The expectations follow that answer, so each
    // test passes on a case-folded folder of Linux, on the case-insensitive
    // folders of the Windows and macOS runners, and on a plain Linux folder.

    /// In a folder of its own inside `root`: create one name and ask for it
    /// under another capitalization. Does this disk tell them apart?
    fn disk_tells_capitals_apart(root: &Path) -> bool {
        let probe = root.join("capitals-probe");
        fs::create_dir(&probe).unwrap();
        fs::write(probe.join("probe.md"), "x").unwrap();
        probe.join("PROBE.md").symlink_metadata().is_err()
    }

    /// A folder of a disk that does not tell capitals apart, for the run that
    /// gave one: on Linux, a case-folded folder mounted without root. The disk
    /// proves itself here: a folder that turns out to tell capitals apart fails
    /// the run instead of silently skipping the proof it is there to give.
    fn case_folded_folder(name: &str) -> Option<PathBuf> {
        let base = std::env::var_os("MARKDRAW_TEST_CASEFOLD_FOLDER")?;
        let folder = PathBuf::from(base).join(name);
        fs::create_dir(&folder).unwrap();
        assert!(
            !disk_tells_capitals_apart(&folder),
            "MARKDRAW_TEST_CASEFOLD_FOLDER must name a folder of a disk that does not tell capitals apart"
        );
        Some(folder)
    }

    /// The names of the entries of `folder`, as the disk wrote them.
    fn entry_names(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// Q1: a file renamed only in its capitals keeps one entry and its content,
    /// on either kind of disk. Q3 on a disk that tells capitals apart: with the
    /// name asked for already held by another file, the rename is refused and
    /// the two files stay as they were.
    fn case_only_rename_of_a_file_keeps_one_entry(root: &Path, told: bool) {
        let root = root.join("file");
        fs::create_dir(&root).unwrap();
        write_file(&root.join("a.md"), "content");
        if told {
            write_file(&root.join("A.md"), "other");
            let result = rename_file_impl(&root, "a.md", "A.md");
            assert!(matches!(result, Err(ref msg) if msg.contains("destination already exists")));
            assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "content");
            assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "other");
            fs::remove_file(root.join("A.md")).unwrap();
        }
        rename_file_impl(&root, "a.md", "A.md").unwrap();
        assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "content");
        let names = entry_names(&root);
        assert_eq!(names, ["A.md"]);
    }

    #[test]
    fn rename_file_impl_case_only_rename_renames_the_file_itself() {
        let dir = tempdir().unwrap();
        let told = disk_tells_capitals_apart(dir.path());
        case_only_rename_of_a_file_keeps_one_entry(dir.path(), told);
        if let Some(folder) = case_folded_folder("file") {
            case_only_rename_of_a_file_keeps_one_entry(&folder, false);
        }
    }

    /// Q1 for a folder: it takes the new capitals, its file stays inside it,
    /// and the folder is held once, on either kind of disk.
    fn case_only_rename_of_a_folder_keeps_one_entry(root: &Path) {
        let root = root.join("folder");
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("sub")).unwrap();
        write_file(&root.join("sub/inner.md"), "inside");
        rename_file_impl(&root, "sub", "SUB").unwrap();
        assert_eq!(fs::read_to_string(root.join("SUB/inner.md")).unwrap(), "inside");
        let names = entry_names(&root);
        assert_eq!(names, ["SUB"]);
    }

    #[test]
    fn rename_file_impl_case_only_rename_renames_the_folder_itself() {
        let dir = tempdir().unwrap();
        case_only_rename_of_a_folder_keeps_one_entry(dir.path());
        if let Some(folder) = case_folded_folder("folder") {
            case_only_rename_of_a_folder_keeps_one_entry(&folder);
        }
    }

    /// Q2 on a disk that does not tell capitals apart: asking `b.md` for the name
    /// `a.md`, where `A.md` is another file, is refused and nothing changes. On a
    /// disk that tells them apart, `a.md` is free: the rename is the ordinary one
    /// and `A.md` stays.
    fn rename_onto_the_capital_name_of_another_file(root: &Path, told: bool) {
        let root = root.join("another");
        fs::create_dir(&root).unwrap();
        write_file(&root.join("b.md"), "B");
        write_file(&root.join("A.md"), "A");
        let result = rename_file_impl(&root, "b.md", "a.md");
        if told {
            assert!(result.is_ok(), "a disk that tells capitals apart sees `a.md` free: {result:?}");
            assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "B");
            assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "A");
        } else {
            assert!(matches!(result, Err(ref msg) if msg.contains("destination already exists")));
            assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "B");
            assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "A");
        }
    }

    #[test]
    fn rename_file_impl_refuses_another_file_under_the_capitals_of_one_name() {
        let dir = tempdir().unwrap();
        let told = disk_tells_capitals_apart(dir.path());
        rename_onto_the_capital_name_of_another_file(dir.path(), told);
        if let Some(folder) = case_folded_folder("another") {
            rename_onto_the_capital_name_of_another_file(&folder, false);
        }
    }

    /// A name with its accent apart, as older disks of macOS wrote it.
    fn rename_of_a_name_with_its_accent_apart(root: &Path) {
        let root = root.join("accent");
        fs::create_dir(&root).unwrap();
        write_file(&root.join("e\u{301}.md"), "content");
        rename_file_impl(&root, "e\u{301}.md", "\u{c9}.md").unwrap();
        assert_eq!(entry_names(&root), ["\u{c9}.md"]);
        assert_eq!(fs::read_to_string(root.join("\u{c9}.md")).unwrap(), "content");
    }

    #[test]
    fn rename_file_impl_changes_the_capitals_of_a_name_with_its_accent_apart() {
        rename_of_a_name_with_its_accent_apart(tempdir().unwrap().path());
        if let Some(folder) = case_folded_folder("accent") {
            rename_of_a_name_with_its_accent_apart(&folder);
        }
    }

    /// `x.md` and `A.md` are two names of one file. Where `a.md` is `A.md`, it is taken.
    fn rename_onto_the_capitals_of_a_second_name(root: &Path, told: bool) {
        let root = root.join("second");
        fs::create_dir(&root).unwrap();
        write_file(&root.join("x.md"), "content");
        fs::hard_link(root.join("x.md"), root.join("A.md")).unwrap();
        let result = rename_file_impl(&root, "x.md", "a.md");
        if told {
            result.unwrap();
            assert_eq!(entry_names(&root), ["A.md", "a.md"]);
        } else {
            assert!(result.unwrap_err().contains("destination already exists"));
            assert_eq!(entry_names(&root), ["A.md", "x.md"]);
        }
    }

    #[test]
    fn rename_file_impl_takes_no_second_name_of_the_file_away() {
        let dir = tempdir().unwrap();
        rename_onto_the_capitals_of_a_second_name(dir.path(), disk_tells_capitals_apart(dir.path()));
        if let Some(folder) = case_folded_folder("second") {
            rename_onto_the_capitals_of_a_second_name(&folder, false);
        }
    }

    #[test]
    fn rename_in_two_steps_leaves_the_file_that_another_program_makes_in_between() {
        let dir = tempdir().unwrap();
        let (from, to) = (dir.path().join("a.md"), dir.path().join("A.md"));
        write_file(&from, "mine");
        let result = rename_in_two_steps(&from, &to, || write_file(&to, "theirs"));
        assert!(result.unwrap_err().contains("destination already exists"));
        assert_eq!(fs::read_to_string(&to).unwrap(), "theirs");
        let all: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| fs::read_to_string(entry.unwrap().path()).unwrap())
            .collect();
        assert!(all.contains(&"mine".to_string()), "{all:?}");
    }

    /// Every kind the other program can have made in between is refused
    /// and stays as it was, and the file goes back under `from`.
    #[test]
    fn rename_in_two_steps_refuses_every_kind_made_in_between() {
        for kind in ["file", "link", "broken", "folder"] {
            let dir = tempdir().unwrap();
            // Not only other capitals: on macOS and Windows that is the same name.
            let (from, to) = (dir.path().join("a.md"), dir.path().join("b.md"));
            write_file(&from, "mine");
            let outside = dir.path().join("outside.md");
            let result = match kind {
                "file" => rename_in_two_steps(&from, &to, || write_file(&to, "theirs")),
                "folder" => rename_in_two_steps(&from, &to, || fs::create_dir(&to).unwrap()),
                "link" => {
                    fs::write(&outside, "theirs").unwrap();
                    rename_in_two_steps(&from, &to, || crate::test_links::link_file(&outside, &to))
                }
                "broken" => rename_in_two_steps(&from, &to, || {
                    crate::test_links::link_file(dir.path().join("gone.md"), &to)
                }),
                other => unreachable!("{other}"),
            };
            assert!(result.unwrap_err().contains("destination already exists"), "{kind}");
            assert_eq!(fs::read_to_string(&from).unwrap(), "mine", "{kind}");
            match kind {
                "file" => assert_eq!(fs::read_to_string(&to).unwrap(), "theirs", "{kind}"),
                "folder" => assert!(to.is_dir(), "{kind}"),
                "link" => {
                    assert!(fs::symlink_metadata(&to).unwrap().is_symlink(), "{kind}");
                    assert_eq!(fs::read_to_string(&outside).unwrap(), "theirs", "{kind}");
                }
                "broken" => {
                    assert!(fs::symlink_metadata(&to).unwrap().is_symlink(), "{kind}");
                    assert!(!dir.path().join("gone.md").exists(), "{kind}");
                }
                _ => {}
            }
        }
    }

    /// Q3 on a disk that tells capitals apart, with the two names of one file:
    /// the destination is the same file, but an entry holds the name asked for
    /// exactly, so the rename would change nothing and is refused. Where the
    /// disk will not hold the second name, it does not tell capitals apart and
    /// this case cannot exist there.
    fn rename_onto_the_other_name_of_one_file(root: &Path) {
        let root = root.join("link");
        fs::create_dir(&root).unwrap();
        write_file(&root.join("a.md"), "content");
        if let Err(error) = fs::hard_link(root.join("a.md"), root.join("A.md")) {
            assert_eq!(error.kind(), ErrorKind::AlreadyExists);
            return;
        }
        let result = rename_file_impl(&root, "a.md", "A.md");
        assert!(matches!(result, Err(ref msg) if msg.contains("destination already exists")));
        assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "content");
        assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "content");
    }

    #[test]
    fn rename_file_impl_refuses_a_rename_onto_the_hard_link_of_itself() {
        let dir = tempdir().unwrap();
        rename_onto_the_other_name_of_one_file(dir.path());
    }

    // `macos_maximize` exists only on macOS.
    #[cfg(target_os = "macos")]
    #[test]
    fn interpolate_frame_endpoints() {
        use macos_maximize::{interpolate_frame, CGPoint, CGRect, CGSize};
        let a = CGRect {
            origin: CGPoint { x: 0.0, y: 0.0 },
            size: CGSize {
                width: 100.0,
                height: 100.0,
            },
        };
        let b = CGRect {
            origin: CGPoint { x: 100.0, y: 100.0 },
            size: CGSize {
                width: 300.0,
                height: 300.0,
            },
        };
        let mid = interpolate_frame(a, b, 0.5);
        assert!((mid.origin.x - 50.0).abs() < 1e-9);
        assert!((mid.size.width - 200.0).abs() < 1e-9);

        let end = interpolate_frame(a, b, 1.0);
        assert!((end.origin.x - 100.0).abs() < 1e-9);
        assert!((end.size.height - 300.0).abs() < 1e-9);
    }

    // ── find_in_files_impl ──────────────────────────────────────────────

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn find_in_files_returns_one_match_per_line_containing_query() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "alpha\nbeta\ngamma\nbeta again\n");
        write_file(&root.join("b.md"), "no match here");

        let matches = find_in_files_impl(root, "beta", true, false).unwrap();
        assert_eq!(matches.len(), 2);
        assert_eq!(matches[0].line_number, 1);
        assert_eq!(matches[0].line_text, "beta");
        assert_eq!(matches[0].column_start, 0);
        assert_eq!(matches[0].column_end, 4);
        assert_eq!(matches[1].line_number, 3);
        assert_eq!(matches[1].line_text, "beta again");
    }

    #[test]
    fn find_in_files_empty_query_returns_no_results() {
        // Mutation captured: removing the early return would walk the
        // entire tree and produce a Match per line. The result MUST be
        // empty for the empty query — UI relies on this to avoid
        // spamming the panel while the user is still typing.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "anything\nat all\n");

        assert_eq!(find_in_files_impl(root, "", true, false).unwrap(), vec![]);
    }

    #[test]
    fn find_in_files_case_sensitivity_toggle_changes_results() {
        // Mutation captured: ignoring the `case_sensitive` flag (always
        // case-insensitive or always case-sensitive) breaks one of the
        // two assertions below.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "Apple\napple\nAPPLE\n");

        let sensitive = find_in_files_impl(root, "Apple", true, false).unwrap();
        assert_eq!(sensitive.len(), 1);
        assert_eq!(sensitive[0].line_number, 0);

        let insensitive = find_in_files_impl(root, "Apple", false, false).unwrap();
        assert_eq!(insensitive.len(), 3);
    }

    #[test]
    fn find_in_files_skips_always_ignored_dirs() {
        // node_modules / target etc. must never be searched even with
        // include_hidden_entries=true — they would freeze the IPC.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(
            &root.join("node_modules").join("dep.md"),
            "needle inside dep\n",
        );
        write_file(&root.join("real.md"), "needle inside real\n");

        let matches = find_in_files_impl(root, "needle", true, true).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "real.md");
    }

    #[test]
    fn find_in_files_respects_include_hidden_for_dotdirs() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join(".git").join("HEAD"), "needle\n");
        write_file(&root.join("real.md"), "needle\n");

        let off = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(off.len(), 1);
        assert_eq!(off[0].path, "real.md");

        let on = find_in_files_impl(root, "needle", true, true).unwrap();
        assert_eq!(on.len(), 2);
    }

    #[test]
    fn find_in_files_skips_files_larger_than_size_limit() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let big = "needle\n".repeat((FIND_IN_FILES_FILE_SIZE_LIMIT as usize / 7) + 100);
        write_file(&root.join("big.md"), &big);
        write_file(&root.join("small.md"), "needle\n");

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        // Only small.md was scanned.
        assert!(matches.iter().all(|m| m.path == "small.md"));
        assert_eq!(matches.len(), 1);
    }

    #[test]
    fn find_in_files_skips_binary_files() {
        // Mutation captured: dropping the NUL-byte probe would attempt to
        // UTF-8 decode the binary blob, fail, and skip — but it would
        // first DO the decode work. We assert no result, which holds
        // either way. So this test is really documenting the
        // intent: skip without full decode.
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut bin = b"head\x00needle\x00tail\n".to_vec();
        bin.extend_from_slice(&[0u8; 200]);
        fs::write(root.join("blob.bin"), bin).unwrap();
        write_file(&root.join("text.md"), "needle\n");

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "text.md");
    }

    #[test]
    fn find_in_files_emits_paths_with_forward_slashes() {
        // Windows uses backslashes; the contract with the frontend is
        // forward slashes everywhere (matches `read_dir_recursive`).
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a").join("b").join("c.md"), "needle\n");

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(matches.len(), 1);
        assert!(!matches[0].path.contains('\\'));
        assert_eq!(matches[0].path, "a/b/c.md");
    }

    #[test]
    fn find_in_files_caps_at_result_limit() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        // 600 lines that all match — well above the 500 cap.
        let content = "needle\n".repeat(600);
        write_file(&root.join("big.md"), &content);

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(matches.len(), FIND_IN_FILES_RESULT_LIMIT);
    }

    #[test]
    fn find_in_files_column_offsets_point_at_the_match() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "prefix needle suffix\n");

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(matches.len(), 1);
        let m = &matches[0];
        // Offsets are UTF-16 code units (what the frontend's String.slice uses).
        let units: Vec<u16> = m.line_text.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&units[m.column_start..m.column_end]).unwrap(),
            "needle"
        );
    }

    #[test]
    fn find_in_files_column_offsets_are_utf16_on_accented_lines() {
        // Regression: byte offsets made the highlight drift right on lines with
        // accents / em-dashes before the match (a global "GVC" search
        // highlighting "Pip" in "GVC/Pipeline").
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "US — Visualização — GVC/Pipeline\n");
        let matches = find_in_files_impl(root, "GVC", false, false).unwrap();
        assert_eq!(matches.len(), 1);
        let m = &matches[0];
        // Slicing the UTF-16 view (as JS String.slice does) yields exactly "GVC".
        let units: Vec<u16> = m.line_text.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&units[m.column_start..m.column_end]).unwrap(),
            "GVC"
        );
        // The UTF-16 start is strictly less than the byte index (multi-byte
        // chars precede the match) — proving offsets aren't bytes.
        assert!(m.column_start < m.line_text.find("GVC").unwrap());
    }

    // ── Tauri-command body mutation guards (Linear DJA-43) ─────────────
    //
    // Each test below invokes a `#[tauri::command] async fn` directly so
    // that `cargo mutants` cannot replace its body with `Ok(...)` and have
    // every helper-level test still pass. The guards close the gap that
    // surfaced in the 2026-05-08 mutation-testing benchmark (DJA-36):
    // 11 mutations in this file survived because no test was actually
    // observing the side-effect or the returned content, only that the
    // lower-level `_impl` function did the right thing.

    #[tokio::test]
    async fn read_dir_command_returns_real_entries() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        touch(&root.join("alpha.md"));
        touch(&root.join("bravo.md"));

        let entries = super::read_dir(root.to_string_lossy().to_string(), None, None, None)
            .await
            .unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(
            names.contains(&"alpha.md"),
            "expected alpha.md in {:?}",
            names
        );
        assert!(
            names.contains(&"bravo.md"),
            "expected bravo.md in {:?}",
            names
        );
        // Ok(vec![]) mutation would make the assertions above fail.
        assert!(!entries.is_empty(), "Ok(vec![]) mutation must not pass");
    }

    #[tokio::test]
    async fn find_in_files_command_returns_real_matches() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("a.md"), "needle\n");

        let matches = super::find_in_files(
            root.to_string_lossy().to_string(),
            "needle".to_string(),
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "a.md");
        assert_eq!(matches[0].line_text, "needle");
    }

    #[tokio::test]
    async fn read_file_command_returns_actual_content() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let file_path = root.join("hello.txt");
        write_file(&file_path, "markdraw-mutation-guard\n");

        let content = super::read_file(file_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(content, "markdraw-mutation-guard\n");
        assert!(
            !content.is_empty(),
            "Ok(String::new()) mutation must not pass"
        );
        assert_ne!(
            content, "xyzzy",
            "Ok(\"xyzzy\".into()) mutation must not pass"
        );
    }

    #[tokio::test]
    async fn read_file_relative_command_returns_actual_content() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("rel.txt"), "relative-content\n");

        let content =
            super::read_file_relative(root.to_string_lossy().to_string(), "rel.txt".to_string())
                .await
                .unwrap();
        assert_eq!(content, "relative-content\n");
        assert!(
            !content.is_empty(),
            "Ok(String::new()) mutation must not pass"
        );
        assert_ne!(
            content, "xyzzy",
            "Ok(\"xyzzy\".into()) mutation must not pass"
        );
    }

    #[tokio::test]
    async fn write_file_command_actually_writes_to_disk() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let file_path = root.join("out.txt");
        let payload = "markdraw-write-guard\n";

        super::write_file(
            Place::last(&[&file_path]),
            file_path.to_string_lossy().to_string(),
            payload.to_string(),
        )
        .await
        .unwrap();
        let read_back = fs::read_to_string(&file_path).unwrap();
        assert_eq!(read_back, payload, "Ok(()) mutation would skip the write");
    }

    #[tokio::test]
    async fn the_one_file_command_knows_two_names_of_one_file() {
        let dir = tempdir().unwrap();
        let name = |path: &Path| path.to_string_lossy().into_owned();
        let upper = dir.path().join("Plan");
        write_file(&upper, "a");
        // One file behind two names: so it is on Windows and macOS. On Linux a hard link
        // stands for the disk that does not tell capitals apart.
        let lower = dir.path().join("plan");
        if !lower.exists() {
            fs::hard_link(&upper, &lower).unwrap();
        }
        assert!(
            super::are_one_file(name(&upper), name(&lower)).await,
            "two names of one file"
        );
        let gone = dir.path().join("gone");
        assert!(
            !super::are_one_file(name(&upper), name(&gone)).await,
            "a name that is not there"
        );
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        assert!(
            !super::are_one_file(name(&upper), name(&folder)).await,
            "a folder is not one file"
        );
        let other = dir.path().join("other");
        write_file(&other, "b");
        assert!(
            !super::are_one_file(name(&upper), name(&other)).await,
            "two files that only share a folder"
        );
    }

    #[tokio::test]
    async fn rename_file_command_actually_moves_file() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("old.md"), "x");

        super::rename_file(
            Place::last(&[&root.join("old.md"), &root.join("new.md")]),
            root.to_string_lossy().to_string(),
            "old.md".to_string(),
            "new.md".to_string(),
        )
        .await
        .unwrap();
        assert!(!root.join("old.md").exists(), "old path should be gone");
        assert!(root.join("new.md").exists(), "new path should exist");
        assert_eq!(fs::read_to_string(root.join("new.md")).unwrap(), "x");
    }

    #[tokio::test]
    async fn trash_path_command_validates_path_escape() {
        // The OS trash service is unreliable in headless environments, so we
        // exercise the `resolve_within_root` pre-flight guard that
        // `trash_path` runs *before* calling `trash::delete`. The Ok(())
        // mutation skips this guard entirely and would erroneously succeed.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write_file(&root.join("inside.md"), "x");

        let escape = super::trash_path(
            Place::last(&[&root.join("../escape.md")]),
            root.to_string_lossy().to_string(),
            "../escape.md".to_string(),
        )
        .await;
        assert!(
            escape.is_err(),
            "trash_path must reject path-escaping inputs; Ok(()) mutation would pass"
        );
    }

    #[test]
    fn find_in_files_skips_files_with_nul_byte_in_first_8k_probe() {
        // Guard for `const FIND_IN_FILES_BINARY_PROBE: usize = 8 * 1024;`
        // (line ~227). Mutating `*` to `+` flips the probe size from 8192
        // to 1032. A NUL planted at offset 5000 is within 8 KiB but outside
        // 1 KiB; the current code skips the file, the mutated code does
        // not — and would surface the planted "needle" further down.
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut bytes = vec![b' '; 8000];
        bytes[5000] = 0u8;
        bytes[6000..6006].copy_from_slice(b"needle");
        fs::write(root.join("planted.bin"), &bytes).unwrap();

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert!(
            matches.is_empty(),
            "binary probe must catch NUL within first 8 KiB; \
             mutation 8*1024 -> 8+1024 (=1032) would miss the NUL at offset 5000 and match the planted needle"
        );
    }

    #[test]
    fn find_in_files_processes_file_at_exact_size_limit() {
        // Guard for `if metadata.len() > FIND_IN_FILES_FILE_SIZE_LIMIT`
        // (line ~290). Mutating `>` to `>=` would skip files at *exactly*
        // the limit; this fixture sits the file at the boundary so the
        // mutation flips the visible result.
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut content = String::from("needle\n");
        let pad = FIND_IN_FILES_FILE_SIZE_LIMIT as usize - content.len();
        content.push_str(&"a".repeat(pad));
        assert_eq!(
            content.len() as u64,
            FIND_IN_FILES_FILE_SIZE_LIMIT,
            "fixture must sit exactly at the boundary"
        );
        write_file(&root.join("at-limit.md"), &content);

        let matches = find_in_files_impl(root, "needle", true, false).unwrap();
        assert_eq!(
            matches.len(),
            1,
            "file at exactly FIND_IN_FILES_FILE_SIZE_LIMIT must be processed; \
             mutation > -> >= would skip it"
        );
    }

    /// Invoke a command of the opener plugin as the page does, through the
    /// capabilities of the app.
    #[cfg(target_os = "linux")]
    fn invoke_opener(
        window: &str,
        command: &str,
        body: serde_json::Value,
    ) -> Result<(), serde_json::Value> {
        let app = tauri::test::mock_builder()
            .plugin_boxed(link_opener())
            .build(tauri_context())
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, window, Default::default())
            .build()
            .unwrap();
        tauri::test::get_ipc_response(
            &window,
            tauri::webview::InvokeRequest {
                cmd: format!("plugin:opener|{command}"),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(drop)
    }

    /// A plugin with the name of a real one, that only tells what reaches it.
    #[cfg(target_os = "linux")]
    fn telling_plugin(
        name: &'static str,
        told: &std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    ) -> tauri::plugin::TauriPlugin<tauri::test::MockRuntime> {
        let told = told.clone();
        tauri::plugin::Builder::new(name)
            .invoke_handler(move |invoke| {
                let command = invoke.message.command().to_string();
                told.lock().unwrap().push(command);
                invoke.resolver.respond(Ok::<_, tauri::ipc::InvokeError>("done"));
                true
            })
            .build()
    }

    /// The same call sent twice, as a page that loads again does, for each plugin
    /// that has the guard: the first one reaches the plugin, and the second one is
    /// answered with no error and does not. Without a number, or with another one,
    /// it is a new request.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_numbered_call_reaches_its_plugin_once() {
        use serde_json::{json, Value};
        let told = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = tauri::test::mock_builder()
            .plugin(link_opener::clean_links(telling_plugin("opener", &told), false))
            .plugin(dialog_once::wrap(telling_plugin("dialog", &told)))
            .build(tauri_context())
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let call = |command: &str, id: Option<&str>| -> Result<Value, Value> {
            let mut body = json!({ "url": "https://example.com", "paths": ["/a"], "message": "a" });
            if let Some(id) = id {
                body["callId"] = json!(id);
            }
            let request = tauri::webview::InvokeRequest {
                cmd: format!("plugin:{command}"),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            };
            let answer = tauri::test::get_ipc_response(&window, request)?;
            Ok(answer.deserialize().unwrap())
        };
        for command in ["opener|open_url", "opener|reveal_item_in_dir", "dialog|message"] {
            let name = command.split_once('|').unwrap().1;
            let id = Some(command);
            assert_eq!(call(command, id), Ok(json!("done")), "{command}, the first");
            assert_eq!(call(command, id), Ok(Value::Null), "{command}, again");
            assert_eq!(std::mem::take(&mut *told.lock().unwrap()), [name]);
            for id in [Some("another"), None, None] {
                let id = id.map(|id| format!("{id} {command}"));
                assert_eq!(call(command, id.as_deref()), Ok(json!("done")), "{command}, a new one");
            }
            assert_eq!(std::mem::take(&mut *told.lock().unwrap()).len(), 3);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "runs as the app of the tests below"]
    fn open_a_link_of_the_page() {
        let link = serde_json::json!({ "url": "https://example.com/?a=1&b=c d" });
        invoke_opener("main", "open_url", link).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_browser_gets_the_environment_of_the_person() {
        use child_env::testkit::FakeApp;
        for app in [FakeApp::packaged(), FakeApp::installed()] {
            let app = app.finding_programs();
            let session = "echo $$ $(cut -d' ' -f6 /proc/$$/stat) > \"$0.session.part\"\n\
                           mv \"$0.session.part\" \"$0.session\"";
            let browser = app.program("xdg-open", session);
            app.run("tests::open_a_link_of_the_page", &browser);
            let (args, _) = app.report(&browser);
            assert_eq!(args, ["https://example.com/?a=1&b=c d"]);
            // In a session of its own, so it outlives the app and its terminal.
            let session = browser.with_extension("session");
            let session = std::iter::repeat_with(|| {
                std::thread::sleep(std::time::Duration::from_millis(10));
                std::fs::read_to_string(&session).ok()
            });
            let session = session.take(2000).flatten().next().expect("the session");
            let (process, leader) = session.trim().split_once(' ').unwrap();
            assert_eq!(process, leader);
            if app.is_packaged() {
                app.assert_person_environment(&browser);
            } else {
                app.assert_same_environment(&browser);
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_system_without_xdg_open_uses_the_next_program() {
        let app = child_env::testkit::FakeApp::packaged().finding_only_programs();
        let gio = app.program("gio", "");
        app.run("tests::open_a_link_of_the_page", &gio);
        let (args, _) = app.report(&gio);
        assert_eq!(args, ["open", "https://example.com/?a=1&b=c d"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "runs as the app of the test below"]
    fn ask_the_opener_for_what_it_refuses() {
        use serde_json::json;
        for body in [
            json!({ "url": "file:///etc/passwd" }),
            json!({ "url": "/usr/bin/true" }),
            json!({ "url": "javascript:alert(1)" }),
            json!({ "url": "https:evil" }),
            json!({ "url": "https://example.com", "with": "sh" }),
        ] {
            let error = invoke_opener("main", "open_url", body.clone()).unwrap_err();
            let error = error.as_str().unwrap();
            assert!(
                error.starts_with("Not allowed to open url"),
                "{body}: {error}"
            );
        }
        // The capabilities name the window.
        let link = json!({ "url": "https://example.com" });
        let error = invoke_opener("other", "open_url", link).unwrap_err();
        assert!(error.as_str().unwrap().contains("not allowed"), "{error}");
        // The rest of the plugin is there: it looks for the file.
        let nowhere = json!({ "paths": ["/markdraw/no/such/file"] });
        let error = invoke_opener("main", "reveal_item_in_dir", nowhere).unwrap_err();
        assert!(error.as_str().unwrap().contains("No such file"), "{error}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_appimage_opens_no_more_than_the_plugin() {
        use child_env::testkit::FakeApp;
        for app in [FakeApp::packaged(), FakeApp::installed()] {
            let app = app.finding_programs();
            let browser = app.program("xdg-open", "");
            app.run("tests::ask_the_opener_for_what_it_refuses", &browser);
            assert!(!browser.with_extension("report").exists());
        }
    }

    /// The script that makes a click on a link of the page call the plugin.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_links_of_the_page_still_reach_the_plugin() {
        use tauri::plugin::Plugin;
        type Runtime = tauri::test::MockRuntime;
        let script = |plugin: &dyn Plugin<Runtime>| {
            let script = plugin.initialization_script_2().expect("a script");
            (script.script, script.for_main_frame_only)
        };
        let ours = link_opener::clean_links::<Runtime>(tauri_plugin_opener::init(), false);
        assert_eq!(ours.name(), "opener");
        let theirs = tauri_plugin_opener::init::<Runtime>();
        assert_eq!(script(&ours), script(&theirs));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_scope_that_is_not_understood_opens_nothing() {
        use std::sync::Arc;
        let scope = |entries: serde_json::Value| {
            let entries: Vec<link_opener::ScopeEntry> = serde_json::from_value(entries).unwrap();
            entries.into_iter().map(Arc::new).collect::<Vec<_>>()
        };
        let opens =
            |allow, deny| link_opener::allowed("https://example.com/", &scope(allow), &scope(deny));
        use serde_json::json;
        assert!(opens(json!([{ "url": "https://*" }]), json!([])));
        assert!(!opens(json!([]), json!([])));
        assert!(!opens(json!([{ "url": "http://*" }]), json!([])));
        assert!(!opens(
            json!([{ "url": "https://example.com/" }]),
            json!([])
        ));
        assert!(!opens(json!([{ "url": "https://*.com/*" }]), json!([])));
        assert!(!opens(
            json!([{ "url": "https://*", "app": "x" }]),
            json!([])
        ));
        assert!(!opens(json!([{ "path": "/*" }]), json!([])));
        // To the plugin `[::1]` is one character of the set, not this address.
        let set = scope(json!([{ "url": "https://[::1]/*" }]));
        assert!(!link_opener::allowed("https://[::1]/", &set, &[]));
        // The plugin would match it; here any refusal refuses all.
        let deny = json!([{ "url": "https://other.com/*" }]);
        assert!(!opens(json!([{ "url": "https://*" }]), deny));
    }

    // ── Tree watch: only what the tree reads (MRK-408 stage 3) ──────────

    fn tree_events(
        app: &tauri::App<MockRuntime>,
        name: &str,
    ) -> std::sync::mpsc::Receiver<Vec<String>> {
        let (tx, rx) = std::sync::mpsc::channel();
        let tx = StdMutex::new(tx);
        app.listen(name, move |event| {
            let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            let paths = payload["paths"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_str().unwrap().to_string())
                .collect();
            let _ = tx.lock().unwrap().send(paths);
        });
        rx
    }

    fn take_event(
        rx: &std::sync::mpsc::Receiver<Vec<String>>,
        needle: &str,
        timeout: Duration,
    ) -> Option<Vec<String>> {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            if let Ok(paths) = rx.recv_timeout(Duration::from_millis(50)) {
                if paths.iter().any(|p| p.contains(needle)) {
                    return Some(paths);
                }
            }
        }
        None
    }

    fn saw_event(
        rx: &std::sync::mpsc::Receiver<Vec<String>>,
        needle: &str,
        timeout: Duration,
    ) -> bool {
        take_event(rx, needle, timeout).is_some()
    }

    fn tree_req(roots: Vec<String>) -> TreeWatchRequest {
        TreeWatchRequest {
            roots,
            ..Default::default()
        }
    }

    async fn call_watch_dirs<R: Runtime>(app: &AppHandle<R>, req: &TreeWatchRequest) -> Result<Vec<String>, String> {
        watch_dirs(
            app.clone(),
            req.roots.clone(),
            Some(req.include_hidden_entries),
            Some(req.respect_gitignore),
            Some(req.opened.clone()),
            Some(req.documents.clone()),
        )
        .await
    }

    fn watch_dirs_sync(app: &tauri::App<MockRuntime>, req: &TreeWatchRequest) -> Result<Vec<String>, String> {
        tauri::async_runtime::block_on(call_watch_dirs(app.handle(), req))
    }

    /// The inotify watches of what is in `folder`, by their inode. The tests run at
    /// the same time in one process: a count of all would count those of the others.
    #[cfg(target_os = "linux")]
    fn inotify_watches_in(folder: &Path) -> usize {
        use std::os::unix::fs::MetadataExt;
        let mut inodes = std::collections::HashSet::new();
        let mut pending = vec![folder.to_path_buf()];
        while let Some(path) = pending.pop() {
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            inodes.insert(format!("ino:{:x}", meta.ino()));
            if meta.is_dir() {
                pending.extend(fs::read_dir(&path).into_iter().flatten().flatten().map(|entry| entry.path()));
            }
        }
        fs::read_dir("/proc/self/fdinfo")
            .unwrap()
            .flatten()
            .filter_map(|fd| fs::read_to_string(fd.path()).ok())
            .flat_map(|info| info.lines().map(str::to_string).collect::<Vec<_>>())
            .filter(|line| line.starts_with("inotify wd:"))
            .filter(|line| line.split(' ').any(|part| inodes.contains(part)))
            .count()
    }

    /// The number of inotify watch descriptors of this process.
    #[cfg(target_os = "linux")]
    fn inotify_watch_count() -> usize {
        let mut total = 0;
        let Ok(fds) = fs::read_dir("/proc/self/fd") else {
            return 0;
        };
        for fd in fds.flatten() {
            let Ok(info) = fs::read_to_string(format!("/proc/self/fdinfo/{}", fd.file_name().to_string_lossy())) else {
                continue;
            };
            total += info.matches("inotify wd:").count();
        }
        total
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_covers_only_read_folders_and_follows_new_ones() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs/sub")).unwrap();
        for i in 0..20 {
            fs::create_dir_all(root.join(format!(".git/objects/{i:02}"))).unwrap();
        }
        for i in 0..100 {
            fs::create_dir_all(root.join(format!("node_modules/p{i:03}"))).unwrap();
        }
        fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            respect_gitignore: true,
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        // Root + docs + docs/sub, and nothing inside .git or node_modules.
        let expected = 3;
        let live = app.state::<DirWatcherHolder>().0.clone();
        assert_eq!(live.update_count(), expected, "watched folders");
        std::thread::sleep(Duration::from_millis(200));

        // T3: a new folder, filled right away, must be watched with what is in it.
        let fresh = root.join("docs/fresh");
        fs::create_dir(&fresh).unwrap();
        fs::write(fresh.join("inside.md"), "# new\n").unwrap();
        assert!(
            saw_event(&events, "fresh/inside.md", Duration::from_secs(10)),
            "a file created right after its folder was lost",
        );
        fs::create_dir_all(fresh.join("deep")).unwrap();
        fs::write(fresh.join("deep/deep.md"), "# deep\n").unwrap();
        assert!(
            saw_event(&events, "fresh/deep/deep.md", Duration::from_secs(10)),
            "a nested new folder was not followed",
        );
        // Nothing from the closed folders.
        fs::write(root.join(".git/HEAD"), "ref: main\n").unwrap();
        fs::write(root.join("node_modules/p000/index.js"), "x").unwrap();
        std::thread::sleep(Duration::from_millis(1200));
        let mut from_closed = Vec::new();
        while let Ok(batch) = events.try_recv() {
            from_closed.extend(batch);
        }
        assert!(
            !from_closed.iter().any(|p| p.contains(".git/HEAD") || p.contains("node_modules/")),
            "closed folder events reached the page: {from_closed:?}",
        );
        runtime_stop_dirs(&app);
    }

    fn runtime_stop_dirs(app: &tauri::App<MockRuntime>) {
        tauri::async_runtime::block_on(async {
            stop_watching_dirs(app.handle().clone()).await.unwrap();
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_opened_folder_and_options_change_the_watch() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git/objects/ab")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref: main\n").unwrap();
        fs::write(root.join("docs.md"), "# docs\n").unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let git = root.join(".git");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            include_hidden_entries: true,
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join(".git/HEAD"), "ref: other\n").unwrap();
        assert!(!saw_event(&events, ".git/HEAD", Duration::from_millis(500)), "closed .git was watched");

        let mut opened = req.clone();
        opened.opened = vec![shown(&git)];
        assert!(watch_dirs_sync(&app, &opened).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join(".git/HEAD"), "ref: opened\n").unwrap();
        assert!(saw_event(&events, ".git/HEAD", Duration::from_secs(5)), "opened .git was not watched");
        fs::write(root.join(".git/objects/ab/blob"), "x").unwrap();
        assert!(!saw_event(&events, "objects/ab/blob", Duration::from_millis(500)), "opened .git was watched past its first level");

        // A change of an option changes the watch with it.
        let mut hidden_off = opened.clone();
        hidden_off.include_hidden_entries = false;
        assert!(watch_dirs_sync(&app, &hidden_off).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join(".git/HEAD"), "ref: hidden-off\n").unwrap();
        assert!(!saw_event(&events, "hidden-off", Duration::from_millis(500)));
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_hears_parked_document_in_closed_folder_without_tree_refresh() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        let parked = root.join(".git/parked.md");
        fs::write(&parked, "old\n").unwrap();
        let tree = tree_events(&app, "fs-tree-change");
        let docs = tree_events(&app, "fs-closed-doc-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            documents: vec![shown(&parked)],
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));

        // Another file in the closed folder reaches neither channel.
        fs::write(root.join(".git/HEAD"), "ref: main\n").unwrap();
        assert!(!saw_event(&tree, ".git/HEAD", Duration::from_millis(500)));
        assert!(!saw_event(&docs, ".git/HEAD", Duration::from_millis(100)));

        // A parked document open in a tab is still heard, without a tree event.
        fs::write(&parked, "changed\n").unwrap();
        assert!(saw_event(&docs, "parked.md", Duration::from_secs(5)), "parked document not heard");
        assert!(!saw_event(&tree, "parked.md", Duration::from_millis(500)), "tree was read again for a parked document");

        // The closed folder itself going away still counts.
        fs::remove_dir_all(root.join(".git")).unwrap();
        assert!(saw_event(&tree, ".git", Duration::from_secs(5)), "closed folder removal not told");
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_reports_one_refused_folder_and_watches_all_others() {
        use std::os::unix::fs::PermissionsExt;
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("locked")).unwrap();
        fs::create_dir_all(root.join("ok/sub")).unwrap();
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = tree_req(vec![shown(&root)]);
        let refused = watch_dirs_sync(&app, &req).unwrap();
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(refused, vec![shown(&root.join("locked"))], "only the refused folder");
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join("ok/sub/a.md"), "# ok\n").unwrap();
        assert!(saw_event(&events, "ok/sub/a.md", Duration::from_secs(5)), "other folders stopped watching");
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_a_folder_made_later_beside_the_refused_one() {
        use std::os::unix::fs::PermissionsExt;
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        // `locked` is made first, so a walk that stopped at the folder it cannot
        // read never reaches `ok/sub` — and loses `later` with it.
        fs::create_dir_all(root.join("locked")).unwrap();
        fs::create_dir_all(root.join("ok/sub")).unwrap();
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let refused = watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap();
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(refused, vec![shown(&root.join("locked"))], "only the refused folder");
        std::thread::sleep(Duration::from_millis(200));
        let later = root.join("ok/sub/later");
        fs::create_dir(&later).unwrap();
        fs::write(later.join("a.md"), "# later\n").unwrap();
        assert!(
            saw_event(&events, "ok/sub/later/a.md", Duration::from_secs(5)),
            "a folder made later beside the refused one was not watched"
        );
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_gitignore_change_changes_the_watch() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("gen")).unwrap();
        let ignore = root.join(".gitignore");
        fs::write(&ignore, "gen/\n").unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            respect_gitignore: true,
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join("gen/a.md"), "# ignored\n").unwrap();
        assert!(!saw_event(&events, "gen/a.md", Duration::from_millis(500)), "ignored folder was watched");
        fs::write(&ignore, "").unwrap();
        // Let the .gitignore event rewalk the root, then test a new change.
        assert!(saw_event(&events, ".gitignore", Duration::from_secs(5)));
        fs::write(root.join("gen/b.md"), "# listed\n").unwrap();
        assert!(saw_event(&events, "gen/b.md", Duration::from_secs(5)), "watch did not follow .gitignore");
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_a_thousand_new_folders_ends_complete() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("branch")).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        for i in 0..1000 {
            fs::create_dir(root.join(format!("branch/f{i:04}"))).unwrap();
        }
        assert!(saw_event(&events, "branch/f0999", Duration::from_secs(20)));
        // Give the event thread a moment to finish the last additions, then
        // prove the last folder is watched by changing a file inside it.
        let last = root.join("branch/f0999/after.md");
        let start = std::time::Instant::now();
        let mut heard = false;
        while start.elapsed() < Duration::from_secs(10) {
            fs::write(&last, "# after\n").unwrap();
            if saw_event(&events, "f0999/after.md", Duration::from_millis(300)) {
                heard = true;
                break;
            }
        }
        assert!(heard, "the 1000th folder was not watched after the burst");
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_does_not_block_another_command() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("probe")).unwrap();
        // Enough folders that installing the watch takes far longer than 50 ms.
        for r in 0..20 {
            for d in 0..40 {
                fs::create_dir_all(root.join(format!("repo-{r:02}/folder-{d:02}"))).unwrap();
            }
        }
        let handle = app.handle().clone();
        let req = tree_req(vec![shown(&root)]);
        let start = std::time::Instant::now();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        tauri::async_runtime::spawn(async move {
            let _ = done_tx.send(call_watch_dirs(&handle, &req).await);
        });
        std::thread::sleep(Duration::from_millis(30));
        let command_start = std::time::Instant::now();
        let entries = tauri::async_runtime::block_on(async {
            read_dir(shown(&root.join("probe")), None, None, None).await
        })
        .unwrap();
        let elapsed = command_start.elapsed();
        assert!(entries.is_empty());
        assert!(elapsed < Duration::from_millis(50), "another command took {elapsed:?}");
        done_rx.recv_timeout(Duration::from_secs(60)).unwrap().unwrap();
        runtime_stop_dirs(&app);
        let _ = start;
    }

    /// T7: a path that went away before the watch attached is never reported
    /// as refused.
    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_does_not_report_a_path_that_vanished() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir(&root).unwrap();
        let gone = root.join("gone.md");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            documents: vec![shown(&gone)],
            ..Default::default()
        };
        let refused = watch_dirs_sync(&app, &req).unwrap();
        assert!(refused.is_empty(), "a vanished path was reported as refused: {refused:?}");
        runtime_stop_dirs(&app);
    }

    /// T7: why the notice appeared before — `notify`'s recursive walk stops
    /// at the first folder it cannot read or that vanishes, so the whole
    /// root was reported refused with no reason. The new watch reports only
    /// that folder (see `tree_watch_reports_one_refused_folder_and_watches_all_others`).
    #[cfg(target_os = "linux")]
    #[test]
    fn baseline_recursive_watch_aborts_the_whole_root_on_one_closed_folder() {
        use notify::Watcher as _;
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("locked")).unwrap();
        fs::create_dir_all(root.join("ok")).unwrap();
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let mut watcher =
            notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let result = watcher.watch(&root, notify::RecursiveMode::Recursive);
        fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.is_err(), "one closed folder must fail the whole recursive walk on the baseline");
    }

    /// T8: a link root, a root inside another root, a root that goes away
    /// and comes back, and the order of quick changes of the list.
    #[cfg(target_os = "linux")]
    #[test]
    fn tree_watch_link_nested_root_gone_and_back_and_ticket_order() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let outer = dir.path().join("outer");
        let nested = outer.join("inner");
        fs::create_dir_all(nested.join("docs")).unwrap();
        let link = dir.path().join("link-to-outer");
        crate::test_links::link_dir(&outer, &link);
        let events = tree_events(&app, "fs-tree-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&link), shown(&nested)],
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(nested.join("docs/a.md"), "# a\n").unwrap();
        assert!(saw_event(&events, "docs/a.md", Duration::from_secs(5)), "link or nested root lost events");

        // Ticket order: a stale update must not undo the newer one.
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let current = slot.ticket();
        let stale = current - 1;
        let make = |w: std::sync::Arc<std::sync::Mutex<folder_watch::Watched>>| {
            new_tree_debouncer(w, |_| {}, |_| {})
        };
        assert!(slot.update(stale, &tree_req(vec![]), make).unwrap().is_empty());
        assert!(slot.update(current, &req, make).unwrap().is_empty());
        assert!(slot.update(stale, &tree_req(vec![]), make).unwrap().is_empty());
        assert!(slot.update_count() > 0, "stale ticket removed the newer watch");

        // A root that goes away and comes back is watched again.
        let gone = dir.path().join("gone");
        fs::create_dir(&gone).unwrap();
        let gone_req = tree_req(vec![shown(&gone), shown(&outer)]);
        assert!(watch_dirs_sync(&app, &gone_req).unwrap().is_empty());
        fs::remove_dir(&gone).unwrap();
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&outer)])).unwrap().is_empty());
        fs::create_dir(&gone).unwrap();
        assert!(watch_dirs_sync(&app, &gone_req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(gone.join("back.md"), "# back\n").unwrap();
        assert!(saw_event(&events, "back.md", Duration::from_secs(5)), "remade root not watched");
        runtime_stop_dirs(&app);
    }

    /// T1/T7: the exact workspace of the brief, baseline recursive watch vs
    /// the new per-folder watch. Run with `--ignored --nocapture`.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn tree_watch_scale_before_and_after() {
        use notify::Watcher as _;
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let roots: Vec<PathBuf> = (0..2).map(|r| dir.path().join(format!("root-{r}"))).collect();
        for root in &roots {
            for repo in 0..30 {
                let repo = root.join(format!("repo-{repo:02}"));
                fs::create_dir_all(repo.join("src")).unwrap();
                for d in 0..300 {
                    fs::create_dir_all(repo.join(format!(".git/objects/{d:03}"))).unwrap();
                }
                for p in 0..2000 {
                    fs::create_dir_all(repo.join(format!("node_modules/pkg-{p:04}"))).unwrap();
                }
            }
        }
        let before_watches = inotify_watch_count();
        let start = std::time::Instant::now();
        let mut baseline = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        for root in &roots {
            baseline.watch(root, notify::RecursiveMode::Recursive).unwrap();
        }
        let before_time = start.elapsed();
        let with_baseline = inotify_watch_count();
        println!("baseline: before={before_watches} with_baseline={with_baseline} time={before_time:?}");
        let baseline_watches = with_baseline.saturating_sub(before_watches);
        drop(baseline);
        // The notify event loop removes its watches asynchronously.
        let wait_start = std::time::Instant::now();
        while inotify_watch_count() > before_watches + 10 && wait_start.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(100));
        }

        let after_watches_start = inotify_watch_count();
        let req = TreeWatchRequest {
            roots: roots.iter().map(|r| shown(r)).collect(),
            respect_gitignore: true,
            ..Default::default()
        };
        let start = std::time::Instant::now();
        let refused = watch_dirs_sync(&app, &req).unwrap();
        let after_time = start.elapsed();
        let after_total = inotify_watch_count();
        println!("read-only: before={after_watches_start} after={after_total}");
        let after_watches = after_total.saturating_sub(after_watches_start);
        println!(
            "BEFORE recursive: watches={baseline_watches} time={before_time:?} refused=0\n\
             AFTER read-only: watches={after_watches} time={after_time:?} refused={refused:?} \
             expected_folders={}",
            app.state::<DirWatcherHolder>().0.update_count(),
        );
        assert!(refused.is_empty());
        assert!(after_watches < baseline_watches / 10);
        runtime_stop_dirs(&app);
    }

    // ── Corrections C1–C12 (tests written before the fixes) ─────────────

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c1_removed_and_remade_folder_is_watched() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        let folder = root.join("docs/branch");
        fs::create_dir_all(folder.join("sub")).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::remove_dir_all(&folder).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        fs::create_dir_all(folder.join("sub")).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        fs::write(folder.join("sub/after.md"), "# after\n").unwrap();
        assert!(
            saw_event(&events, "branch/sub/after.md", Duration::from_secs(5)),
            "a folder removed and made again with the same name was not watched",
        );
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c1_moved_out_and_remade_folder_is_watched() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        let folder = root.join("docs/branch");
        let away = dir.path().join("away");
        fs::create_dir_all(folder.join("sub")).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::rename(&folder, &away).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        fs::create_dir_all(folder.join("sub")).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        fs::write(folder.join("sub/back.md"), "# back\n").unwrap();
        assert!(
            saw_event(&events, "branch/sub/back.md", Duration::from_secs(5)),
            "a folder moved away and made again was not watched",
        );
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c6_git_info_exclude_change_reaches_the_page() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), "old/\n").unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            respect_gitignore: true,
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join(".git/info/exclude"), "new/\n").unwrap();
        assert!(
            saw_event(&events, ".git/info/exclude", Duration::from_secs(5)),
            "a change of .git/info/exclude was not heard",
        );
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c7_nested_opened_folder_hears_events() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git/a/b")).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            include_hidden_entries: true,
            opened: vec![shown(&root.join(".git")), shown(&root.join(".git/a"))],
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join(".git/a/open.md"), "# opened\n").unwrap();
        assert!(
            saw_event(&events, ".git/a/open.md", Duration::from_secs(5)),
            "a folder opened inside an opened closed folder was not watched",
        );
        fs::write(root.join(".git/a/b/deep.md"), "# deep\n").unwrap();
        assert!(!saw_event(&events, "b/deep.md", Duration::from_millis(500)));
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c9_many_refusals_give_one_root_notice() {
        use std::os::unix::fs::PermissionsExt;
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir(&root).unwrap();
        for i in 0..20 {
            let locked = root.join(format!("locked-{i:02}"));
            fs::create_dir(&locked).unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        }
        let refused = watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap();
        for i in 0..20 {
            fs::set_permissions(root.join(format!("locked-{i:02}")), fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(refused, vec![shown(&root)], "many refused folders must produce one root notice");
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c10_lost_event_reports_only_roots() {
        use notify::{event::Flag, Event, EventKind};
        use std::collections::HashSet;
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        let mut asked = HashSet::from([root.clone()]);
        for i in 0..100 {
            asked.insert(root.join(format!("folder-{i:03}")));
        }
        let w = Watched {
            asked,
            roots: vec![root.clone()],
            plans: vec![folder_watch::RootPlan {
                root: root.clone(),
                include_hidden_entries: false,
                respect_gitignore: false,
                opened: HashSet::new(),
            }],
            ..Default::default()
        };
        let paths = w.filter(Event::new(EventKind::Other).set_flag(Flag::Rescan)).unwrap().paths;
        assert_eq!(paths, vec![root], "a lost event must report the roots, not every watched folder");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c11_stop_does_not_wait_for_the_walk() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        for i in 0..4000 {
            fs::create_dir_all(root.join(format!("repo-{i:04}/sub"))).unwrap();
        }
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let ticket = slot.ticket();
        let req = tree_req(vec![shown(&root)]);
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let thread_req = req.clone();
        std::thread::spawn(move || {
            let make = |w: std::sync::Arc<std::sync::Mutex<folder_watch::Watched>>| {
                let _ = started_tx.send(());
                new_tree_debouncer(w, |_| {}, |_| {})
            };
            let _ = done_tx.send(slot.update(ticket, &thread_req, make));
        });
        assert!(started_rx.recv_timeout(Duration::from_secs(10)).is_ok());
        let start = std::time::Instant::now();
        runtime_stop_dirs(&app);
        let elapsed = start.elapsed();
        assert!(elapsed < Duration::from_millis(50), "stop waited for the walk: {elapsed:?}");
        assert!(!app.state::<DirWatcherHolder>().0.is_active());
        let _ = done_rx.recv_timeout(Duration::from_secs(20));
    }

    /// C11: a list that is overtaken mid-walk stops doing work, using the
    /// same cancellation check `TreeWatcherSlot::update` passes to the walk.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c11_stale_list_ends_mid_walk() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        for i in 0..4000 {
            fs::create_dir_all(root.join(format!("repo-{i:04}/sub"))).unwrap();
        }
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let cancelled = || calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 10;
        let req = tree_req(vec![shown(&root)]);
        let plan = folder_watch::watch_plan(&req, &cancelled);
        assert!(
            plan.folders.len() < 100,
            "an overtaken list kept walking: {} folders, {} checks",
            plan.folders.len(),
            calls.load(std::sync::atomic::Ordering::SeqCst),
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn corr_c12_closed_folder_document_uses_its_own_event() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git")).unwrap();
        let parked = root.join(".git/parked.md");
        fs::write(&parked, "old\n").unwrap();
        let doc_events = tree_events(&app, "fs-closed-doc-change");
        let fs_change = tree_events(&app, "fs-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            documents: vec![shown(&parked)],
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(&parked, "changed\n").unwrap();
        assert!(saw_event(&doc_events, "parked.md", Duration::from_secs(5)), "fs-doc-change not emitted");
        assert!(!saw_event(&fs_change, "parked.md", Duration::from_millis(500)), "duplicate on fs-change");
        runtime_stop_dirs(&app);
    }

    /// C2/C8: 60,000 readable folders in 2 roots, no cap, and the three
    /// costs stay under 2 s / 0.5 s / 0.5 s.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "60,000 directories and inotify watches; run explicitly"]
    fn corr_c2_sixty_thousand_read_folders() {
        use notify::event::{CreateKind, Event, EventKind};
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let roots: Vec<PathBuf> = (0..2).map(|r| dir.path().join(format!("root-{r}"))).collect();
        let make_start = std::time::Instant::now();
        for root in &roots {
            for repo in 0..30 {
                let base = root.join(format!("repo-{repo:02}"));
                fs::create_dir_all(&base).unwrap();
                for folder in 0..1000 {
                    fs::create_dir(base.join(format!("src-{folder:04}"))).unwrap();
                }
            }
        }
        println!("fixture: 60000 folders created in {:?}", make_start.elapsed());
        let req = TreeWatchRequest {
            roots: roots.iter().map(|r| shown(r)).collect(),
            ..Default::default()
        };
        let before = inotify_watch_count();
        let start = std::time::Instant::now();
        let refused = watch_dirs_sync(&app, &req).unwrap();
        let first = start.elapsed();
        let watches = inotify_watch_count() - before;
        println!("C2 first watch_dirs: {first:?}, watches={watches}, refused={refused:?}");
        assert!(refused.is_empty(), "refused: {refused:?}");
        assert_eq!(watches, 60_062, "all readable folders must be watched, no cap");
        assert_eq!(app.state::<DirWatcherHolder>().0.update_count(), 60_062);

        let start = std::time::Instant::now();
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        let second = start.elapsed();
        println!("C2 second watch_dirs (nothing changed): {second:?}");

        // A changed option forces a full rewalk: the O(n) structures keep it
        // linear even though the cache does not apply.
        let mut changed = req.clone();
        changed.respect_gitignore = true;
        let start = std::time::Instant::now();
        assert!(watch_dirs_sync(&app, &changed).unwrap().is_empty());
        println!("C2 forced rewalk (respect_gitignore changed): {:?}", start.elapsed());

        let watched = app.state::<DirWatcherHolder>().0.live_watched().unwrap();
        let sample = roots[0].join("repo-00/src-0000/a.md");
        let start = std::time::Instant::now();
        for _ in 0..10_000 {
            assert!(watched.filter(Event::new(EventKind::Create(CreateKind::File)).add_path(sample.clone())).is_some());
        }
        let events = start.elapsed();
        println!("C2 10,000 events: {events:?}");
        assert!(first < Duration::from_secs(2), "first watch_dirs took {first:?}");
        assert!(second < Duration::from_millis(500), "second watch_dirs took {second:?}");
        assert!(events < Duration::from_millis(500), "10,000 events took {events:?}");
        runtime_stop_dirs(&app);
    }

    // ── Corrections D1–D9 ─────────────────────────────────────────────

    /// D1: the event thread holds a Weak, so stopping or overtaking the
    /// watcher gives back its inotify descriptors. The thread reads the channel
    /// that the owner of the descriptor holds, and ends with it.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d1_watches_end() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        for i in 0..10 {
            fs::create_dir_all(root.join(format!("docs-{i}/sub"))).unwrap();
        }
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        assert_eq!(inotify_watches_in(&root), 21, "one for each folder");
        // 20 overtaken lists: tickets are taken up front, then applied in
        // reverse order so 19 of them are stale on arrival.
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let tickets: Vec<u64> = (0..20).map(|_| slot.ticket()).collect();
        for ticket in tickets.iter().rev() {
            let r = TreeWatchRequest {
                documents: vec![shown(&root.join(format!("docs-{}/a.md", ticket)))],
                ..req.clone()
            };
            let _ = slot.update(*ticket, &r, |w| {
                new_tree_debouncer(w, |_| {}, |_| {})
            });
        }
        assert_eq!(inotify_watches_in(&root), 21, "an overtaken list left watches");
        runtime_stop_dirs(&app);
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(3) {
            if inotify_watches_in(&root) == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(inotify_watches_in(&root), 0, "inotify descriptors leaked");
    }

    /// D5: parked documents in a closed folder survive saves by replacement,
    /// removal/recreation, and removal/recreation of the closed folder.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d5_parked_document_survives_replacement_saves() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git")).unwrap();
        let parked = root.join(".git/parked.md");
        fs::write(&parked, "v0\n").unwrap();
        let events = tree_events(&app, "fs-closed-doc-change");
        let req = TreeWatchRequest {
            roots: vec![shown(&root)],
            documents: vec![shown(&parked)],
            ..Default::default()
        };
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        for v in 1..=3 {
            let tmp = root.join(format!(".git/.parked-{v}.tmp"));
            fs::write(&tmp, format!("v{v}\n")).unwrap();
            fs::rename(&tmp, &parked).unwrap();
            assert!(
                saw_event(&events, "parked.md", Duration::from_secs(4)),
                "replacement save {v} of the parked document was not heard",
            );
            if v < 3 { std::thread::sleep(Duration::from_secs(2)); }
        }
        // Removed and made again 2 s later.
        fs::remove_file(&parked).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        fs::write(&parked, "back\n").unwrap();
        assert!(saw_event(&events, "parked.md", Duration::from_secs(4)), "re-made document was not heard");

        // Its closed folder removed and made again with it.
        fs::remove_dir_all(root.join(".git")).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        fs::create_dir_all(root.join(".git")).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        fs::write(&parked, "folder-back\n").unwrap();
        assert!(saw_event(&events, "parked.md", Duration::from_secs(5)), "re-made closed folder was not heard");
        runtime_stop_dirs(&app);
    }

    /// D6: a stop between the last walk check and publication must win.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d6_stop_between_walk_and_publish_wins() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs")).unwrap();
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let ticket = slot.ticket();
        let stop_ticket = slot.ticket();
        let req = tree_req(vec![shown(&root)]);
        let make = |w| {
            slot.stop(stop_ticket).unwrap();
            new_tree_debouncer(w, |_| {}, |_| {})
        };
        let _ = slot.update(ticket, &req, make);
        assert!(!slot.is_active(), "an old list took the place of a stop");
        // A newer ticket that has arrived but not finished also ends the old
        // list right away, not only when the newer list is published.
        let old = slot.ticket();
        let _newer = slot.ticket();
        assert!(!slot.is_cancelled(_newer));
        assert!(slot.is_cancelled(old), "a newer list that waits does not end the one before");
        runtime_stop_dirs(&app);
    }

    /// D7: the live watcher stays in place while a list is applied, so an
    /// event during an overtaken walk is still heard.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d7_live_watcher_stays_during_a_walk() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs")).unwrap();
        for i in 0..4000 {
            fs::create_dir_all(root.join(format!("repo-{i:04}/sub"))).unwrap();
        }
        let events = tree_events(&app, "fs-tree-change");
        let slot = app.state::<DirWatcherHolder>().0.clone();
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        // Hold the walks lock so the next list waits before walking; the live
        // watcher must stay in place and keep hearing events meanwhile.
        let walks = slot.hold_walks();
        let slot2 = slot.clone();
        let ticket = slot.ticket();
        let req = TreeWatchRequest {
            respect_gitignore: true,
            ..tree_req(vec![shown(&root)])
        };
        let worker = std::thread::spawn(move || {
            let _ = slot2.update(ticket, &req, |w| {
                new_tree_debouncer(w, |_| {}, |_| {})
            });
        });
        std::thread::sleep(Duration::from_millis(100));
        assert!(app.state::<DirWatcherHolder>().0.is_active(), "live watcher dropped during a walk");
        fs::write(root.join("docs/during-walk.md"), "# during\n").unwrap();
        assert!(
            saw_event(&events, "during-walk.md", Duration::from_secs(4)),
            "nothing was heard while a list was being applied",
        );
        drop(walks);
        let _ = worker.join();
        assert!(slot.is_active(), "live watcher was replaced during the walk");
        runtime_stop_dirs(&app);
    }

    /// D3: a burst of 50 rule changes makes one walk or two, not 50.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_d3_rules_burst_is_coalesced() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), "").unwrap();
        for i in 0..50 {
            fs::create_dir_all(root.join(format!("folder-{i:02}"))).unwrap();
        }
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        for i in 0..50 {
            fs::write(root.join(format!("folder-{i:02}/.gitignore")), "ignored.md\n").unwrap();
        }
        std::thread::sleep(Duration::from_millis(400));
        let w = app.state::<DirWatcherHolder>().0.live_watched().unwrap();
        println!("D3 rules rewalks for 50 .gitignore files: {}", w.rewalks);
        assert!(w.rewalks >= 1 && w.rewalks <= 2, "50 rule changes caused {} walks", w.rewalks);
        runtime_stop_dirs(&app);
    }

    #[cfg(target_os = "linux")]
    fn inotify_fd_count() -> usize {
        let mut total = 0;
        let Ok(fds) = fs::read_dir("/proc/self/fd") else { return 0 };
        for fd in fds.flatten() {
            if let Ok(info) = fs::read_to_string(format!("/proc/self/fdinfo/{}", fd.file_name().to_string_lossy())) {
                if info.contains("inotify wd:") { total += 1; }
            }
        }
        total
    }


    // ── Corrections G1–G3 ─────────────────────────────────────────────

    /// G1: an event 100 ms before a list change is not lost with a replaced
    /// debouncer.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_g1_event_before_list_change_is_heard() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs")).unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join("docs/before.md"), "# before\n").unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let changed = TreeWatchRequest {
            documents: vec![shown(&root.join("docs/before.md"))],
            ..req
        };
        assert!(watch_dirs_sync(&app, &changed).unwrap().is_empty());
        assert!(
            saw_event(&events, "docs/before.md", Duration::from_secs(4)),
            "a file made 100 ms before a list change was not heard",
        );
        runtime_stop_dirs(&app);
    }

    /// Closing the last tab of a folder that the tree reads leaves its watch alone.
    #[test]
    fn closing_a_document_keeps_the_folder_of_the_tree_heard() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join(".git/notes")).unwrap();
        fs::write(root.join("docs/open.md"), "# open\n").unwrap();
        fs::write(root.join(".git/notes/open.md"), "# open\n").unwrap();
        let events = tree_events(&app, "fs-tree-change");
        let closed = tree_events(&app, "fs-closed-doc-change");
        let none = tree_req(vec![shown(&root)]);
        let both = TreeWatchRequest {
            documents: vec![shown(&root.join("docs/open.md")), shown(&root.join(".git/notes/open.md"))],
            ..none.clone()
        };
        for list in [&none, &both, &none] {
            assert!(watch_dirs_sync(&app, list).unwrap().is_empty());
        }
        // The folder that was watched only for its document is let go.
        #[cfg(target_os = "linux")]
        {
            let slot = app.state::<DirWatcherHolder>().0.clone();
            let watched = slot.live_watched().unwrap();
            assert!(!watched.folders.contains(&root.join(".git/notes")));
        }
        std::thread::sleep(Duration::from_millis(1200));
        fs::write(root.join("docs/later.md"), "# later\n").unwrap();
        assert!(
            saw_event(&events, "docs/later.md", Duration::from_secs(4)),
            "the folder of a closed tab is not heard any more",
        );
        fs::write(root.join(".git/notes/open.md"), "# again\n").unwrap();
        assert!(
            !saw_event(&closed, ".git/notes/open.md", Duration::from_secs(2)),
            "the document of a closed folder is heard with no tab",
        );
        runtime_stop_dirs(&app);
    }

    /// A folder that came after the last list is still closed by the next one.
    #[test]
    fn a_folder_that_came_later_is_closed_by_a_new_option() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".gitignore"), "late/\n").unwrap();
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        let events = tree_events(&app, "fs-tree-change");
        fs::create_dir(root.join("late")).unwrap();
        assert!(saw_event(&events, "late", Duration::from_secs(4)));
        let strict = TreeWatchRequest { respect_gitignore: true, ..req };
        assert!(watch_dirs_sync(&app, &strict).unwrap().is_empty());
        #[cfg(target_os = "linux")]
        assert!(!slot.live_watched().unwrap().asked.contains(&root.join("late")));
        assert!(slot.live_watched().unwrap().blocked.contains(&root.join("late")));
        runtime_stop_dirs(&app);
    }

    /// G1: 20 document list changes never double the inotify watches.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_g1_watch_count_stable_across_document_changes() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        for i in 0..10 {
            fs::create_dir_all(root.join(format!("docs-{i}/sub"))).unwrap();
        }
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        let initial = inotify_watches_in(&root);
        assert_eq!(initial, 21, "one for each folder");
        let (stop_tx, stop_rx) = std::sync::mpsc::channel();
        let sampled = root.clone();
        let sampler = std::thread::spawn(move || {
            let mut max = initial;
            while stop_rx.try_recv().is_err() {
                max = max.max(inotify_watches_in(&sampled));
                std::thread::sleep(Duration::from_millis(2));
            }
            max
        });
        for i in 0..20 {
            let doc = root.join(format!("docs-0/d{i}.md"));
            fs::write(&doc, "x").unwrap();
            let r = TreeWatchRequest {
                documents: vec![shown(&doc)],
                ..req.clone()
            };
            assert!(watch_dirs_sync(&app, &r).unwrap().is_empty());
        }
        let _ = stop_tx.send(());
        let peak = sampler.join().unwrap();
        println!("G1 watch descriptors: initial={initial} peak={peak}");
        assert!(peak <= initial + 4, "watch descriptors doubled: initial={initial} peak={peak}");
        assert_eq!(inotify_watches_in(&root), initial + 1, "only the document file watch was added");
        runtime_stop_dirs(&app);
    }

    /// G1: one more document and one more opened closed folder with 60,000
    /// read folders take less than 20 ms / 1 s and add no inotify descriptor.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "60,000 directories; run explicitly"]
    fn corr_g1_document_and_closed_folder_diff_fast() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        for repo in 0..30 {
            let base = root.join(format!("repo-{repo:02}"));
            fs::create_dir_all(&base).unwrap();
            for folder in 0..1000 {
                fs::create_dir(base.join(format!("src-{folder:04}"))).unwrap();
            }
        }
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        let descriptors = inotify_watch_count();
        let instances = inotify_fd_count();
        let doc = root.join("repo-00/src-0000/note.md");
        fs::write(&doc, "# note\n").unwrap();
        let with_doc = TreeWatchRequest {
            documents: vec![shown(&doc)],
            ..req.clone()
        };
        let start = std::time::Instant::now();
        assert!(watch_dirs_sync(&app, &with_doc).unwrap().is_empty());
        let doc_ms = start.elapsed();
        println!("G1 one more document with 60,000 folders: {doc_ms:?}");
        assert!(doc_ms < Duration::from_millis(20), "one document took {doc_ms:?}");

        let with_closed = TreeWatchRequest {
            opened: vec![shown(&root.join(".git"))],
            ..with_doc.clone()
        };
        let start = std::time::Instant::now();
        assert!(watch_dirs_sync(&app, &with_closed).unwrap().is_empty());
        let closed_ms = start.elapsed();
        println!("G1 one more opened closed folder with 60,000 folders: {closed_ms:?}");
        assert!(closed_ms < Duration::from_secs(1), "one closed folder took {closed_ms:?}");
        assert!(inotify_watch_count() <= descriptors + 2, "too many watch descriptors added");
        assert_eq!(inotify_fd_count(), instances, "no extra inotify descriptor");
        runtime_stop_dirs(&app);
    }

    /// G1 risk: a folder made and one removed while a walk is in progress must
    /// both agree with the live watcher when the difference is applied.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_g1_folder_created_and_removed_between_walk_and_diff() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join("going")).unwrap();
        for i in 0..12000 {
            fs::create_dir(root.join(format!("f-{i:05}"))).unwrap();
        }
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let req = tree_req(vec![shown(&root)]);
        assert!(watch_dirs_sync(&app, &req).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        let events = tree_events(&app, "fs-tree-change");
        let changed = TreeWatchRequest {
            respect_gitignore: true,
            ..req.clone()
        };
        let ticket = slot.ticket();
        let slot2 = slot.clone();
        let req2 = changed.clone();
        let worker = std::thread::spawn(move || {
            let _ = slot2.update(ticket, &req2, |w| {
                new_tree_debouncer(w, |_| {}, |_| {})
            });
        });
        // Let the walk read the root's entries first, so `late-folder` is
        // added by the event thread between the walk and the difference.
        // The live watcher must stay in place and hear events meanwhile.
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            slot.is_active(),
            "the live watcher was dropped at the start of the walk",
        );
        fs::write(root.join("docs/during-walk.md"), "# during\n").unwrap();
        let late = root.join("late-folder");
        fs::create_dir(&late).unwrap();
        fs::remove_dir(root.join("going")).unwrap();
        // Wait until the event thread has heard the new folder before the
        // walk finishes, so the difference sees it already in `asked`.
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(5) {
            if slot
                .live_watched()
                .is_some_and(|w| w.asked.contains(&late))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = worker.join();
        assert!(
            saw_event(&events, "docs/during-walk.md", Duration::from_secs(4)),
            "the live watcher missed an event during the walk",
        );
        let w = slot.live_watched().unwrap();
        assert!(w.asked.contains(&late), "a folder made during the walk was lost");
        assert!(!w.asked.contains(&root.join("going")), "a removed folder stayed in asked");
        std::thread::sleep(Duration::from_millis(100));
        fs::write(late.join("inside.md"), "# inside\n").unwrap();
        assert!(
            saw_event(&events, "late-folder/inside.md", Duration::from_secs(4)),
            "a folder made during the walk is not followed",
        );
        runtime_stop_dirs(&app);
    }

    /// G1 risk: a stop while the first watch of a large root is installing
    /// must not wait for it.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_g1_stop_during_first_watch_does_not_wait() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(&root).unwrap();
        let slot = app.state::<DirWatcherHolder>().0.clone();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let slot2 = slot.clone();
        let req = tree_req(vec![shown(&root)]);
        let ticket = slot.ticket();
        let worker = std::thread::spawn(move || {
            let _ = slot2.update(ticket, &req, |w| {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
                new_tree_debouncer(w, |_| {}, |_| {})
            });
        });
        assert!(entered_rx.recv_timeout(Duration::from_secs(5)).is_ok());
        let stop_ticket = slot.ticket();
        let start = std::time::Instant::now();
        slot.stop(stop_ticket).unwrap();
        let elapsed = start.elapsed();
        println!("G1 stop during first watch: {elapsed:?}");
        assert!(elapsed < Duration::from_millis(100), "stop waited {elapsed:?}");
        let _ = release_tx.send(());
        let _ = worker.join();
        assert!(!slot.is_active(), "an overtaken first watch published its debouncer");
        runtime_stop_dirs(&app);
    }

    /// G2: a continuous burst of events must not starve the rules walk.
    #[cfg(target_os = "linux")]
    #[test]
    fn corr_g2_rules_walk_not_starved_by_burst() {
        let app = build_test_app();
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(root.join("generated")).unwrap();
        fs::write(root.join(".gitignore"), "").unwrap();
        assert!(watch_dirs_sync(&app, &tree_req(vec![shown(&root)])).unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let log = root.join("activity.log");
        let writer = std::thread::spawn(move || {
            let start = std::time::Instant::now();
            while start.elapsed() < Duration::from_secs(3) {
                fs::write(&log, format!("{}\n", start.elapsed().as_millis())).unwrap();
                std::thread::sleep(Duration::from_millis(10));
                if done_rx.try_recv().is_ok() { break; }
            }
        });
        std::thread::sleep(Duration::from_millis(100));
        fs::write(root.join(".gitignore"), "generated/\n").unwrap();
        let start = std::time::Instant::now();
        let mut seen = false;
        while start.elapsed() < Duration::from_millis(1500) {
            if let Some(w) = app.state::<DirWatcherHolder>().0.live_watched() {
                if w.blocked.contains(&root.join("generated")) {
                    seen = true;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let elapsed = start.elapsed();
        let _ = done_tx.send(());
        let _ = writer.join();
        println!("G2 rules walk after {elapsed:?}");
        assert!(seen, "the rules walk was starved for 1.5 s by a 10 ms event burst");
        runtime_stop_dirs(&app);
    }
}
