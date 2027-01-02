// MARKDRAW_E2E_WEB_MOCK_IPC — Tauri IPC mock for the e2e-web Vite mode only.
// Imported solely from src/main.tsx behind `import.meta.env.MODE === "e2e-web"`;
// a production build must not contain this module (grep proof in MIGRATION.md).
import { mockConvertFileSrc, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import snapshot from "./fixture-snapshot.json";

export const E2E_FIXTURE_ROOT = "/__markdraw_e2e__/sample-workspace";

interface Entry {
  name: string;
  kind: "file" | "directory";
  path: string;
  children?: Entry[];
}
interface Snapshot {
  entries: Entry[];
  files: Record<string, string>;
}
const snap = snapshot as unknown as Snapshot;

const served = new Set<string>();
const unknown = new Set<string>();
const chatFiles = new Map<string, string>();
let nextResourceRid = 1000;

function servedOnce(cmd: string): void {
  if (!served.has(cmd)) {
    served.add(cmd);
    console.info(`[e2e-web-mock] IPC served: ${cmd}`);
  }
}
// Unknown commands reject loudly (mockIPC's invoke is async, so a throw in
// the handler becomes a rejected invoke) instead of resolving undefined,
// which let an unimplemented command look successful and corrupted app
// state at boot (F1). The command is still recorded in `unknown` first.
function unknownCommand(cmd: string): never {
  if (!unknown.has(cmd)) {
    unknown.add(cmd);
    console.warn(`[e2e-web-mock] unknown IPC command: ${cmd}`);
  }
  throw new Error(`[e2e-web-mock] unknown IPC command: ${cmd}`);
}

// The fixture is served from a virtual absolute root so the app's own
// path handling (root id = absolute path, rel paths in the tree) works
// unchanged against the in-memory snapshot.
function relOf(absPath: string): string {
  const p = absPath.startsWith(E2E_FIXTURE_ROOT) ? absPath.slice(E2E_FIXTURE_ROOT.length) : absPath;
  return p.replace(/^\//, "");
}
function entriesAt(rel: string): Entry[] {
  if (rel === "") return snap.entries;
  let level = snap.entries;
  for (const part of rel.split("/")) {
    const found = level.find((e) => e.name === part && e.kind === "directory");
    if (!found?.children) throw new Error(`mock-ipc: no such directory: ${rel}`);
    level = found.children;
  }
  return level;
}
function fileContent(rel: string): string {
  const content = snap.files[rel];
  if (content === undefined) throw new Error(`mock-ipc: no such fixture file: ${rel}`);
  return content;
}

export function installE2eWebMock(): void {
  mockWindows("main");
  mockConvertFileSrc("linux");
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
    switch (cmd) {
      case "read_dir_changes":
        return { whole: true, folders: [] };
      case "read_dir": {
        servedOnce(cmd);
        return entriesAt(relOf(str("path")));
      }
      case "read_file": {
        servedOnce(cmd);
        return fileContent(relOf(str("path")));
      }
      case "read_file_relative": {
        servedOnce(cmd);
        return fileContent(str("relativePath"));
      }
      case "read_files_relative": {
        servedOnce(cmd);
        const out: Record<string, string> = {};
        for (const p of (a.paths as string[]) ?? []) {
          if (snap.files[p] !== undefined) out[p] = snap.files[p];
        }
        return out;
      }
      case "find_in_files": {
        servedOnce(cmd);
        const query = str("query").toLowerCase();
        const hits: { path: string; line_number: number; line_text: string; column_start: number }[] = [];
        for (const [path, content] of Object.entries(snap.files)) {
          content.split("\n").forEach((line, i) => {
            const at = line.toLowerCase().indexOf(query);
            if (at >= 0) hits.push({ path, line_number: i, line_text: line, column_start: at });
          });
        }
        return hits;
      }
      case "open_directory_dialog":
      case "plugin:dialog|open": {
        servedOnce(cmd);
        return E2E_FIXTURE_ROOT;
      }
      case "save_file_dialog":
      case "plugin:dialog|save": {
        servedOnce(cmd);
        return null;
      }
      case "plugin:updater|check": {
        servedOnce(cmd);
        return null;
      }
      // Nothing brings a page back here, as on Windows and macOS.
      // No real program opens in the web mock: the command refuses, and
      // the app tells the refusal. The real rule is in Rust.
      case "open_in_default_app": {
        servedOnce(cmd);
        return { result: "no_program", path: null };
      }
      case "unsaved_text_read": {
        servedOnce(cmd);
        return null;
      }
      case "unsaved_text_replace": {
        servedOnce(cmd);
        return true;
      }
      // False: nobody reads it here, as on Linux and macOS.
      case "session_unsaved": {
        servedOnce(cmd);
        return false;
      }
      // No save was cut by a crash here, so no document waits for its name.
      case "find_crash_recoveries":
      case "files_sent_to_open":
      case "get_startup_args": {
        servedOnce(cmd);
        return [];
      }
      case "window_capabilities": {
        servedOnce(cmd);
        return { minimize: true, maximize: true };
      }
      // The chats in files (MRK-264): an in-memory stand-in for chats.rs.
      case "chats_list": {
        servedOnce(cmd);
        return [...chatFiles.keys()].sort();
      }
      case "chats_read": {
        servedOnce(cmd);
        return chatFiles.get(str("name")) ?? null;
      }
      case "chats_write": {
        servedOnce(cmd);
        const text = str("text");
        if (text.length > 32 * 1024 * 1024) throw new Error("the chat is too large");
        chatFiles.set(str("name"), text);
        return undefined;
      }
      case "chats_delete": {
        servedOnce(cmd);
        chatFiles.delete(str("name"));
        return undefined;
      }
      case "chats_set_aside": {
        servedOnce(cmd);
        const text = chatFiles.get(str("name"));
        if (text !== undefined) {
          for (let n = 1; ; n++) {
            const aside = `${str("name")}.set-aside-${n}`;
            if (!chatFiles.has(aside)) {
              chatFiles.set(aside, text);
              chatFiles.delete(str("name"));
              break;
            }
          }
        }
        return undefined;
      }
      case "mcp_server_get_settings": {
        servedOnce(cmd);
        return { maskSecrets: true };
      }
      case "ai_read_config":
      case "ai_read_env":
      case "ai_get_api_key": {
        servedOnce(cmd);
        return null;
      }
      case "ai_index_status": {
        servedOnce(cmd);
        return { state: "ready", indexedFiles: 0, totalFiles: 0 };
      }
      case "system_theme": {
        servedOnce(cmd);
        return "light";
      }
      // Boot/smoke stubs for commands the previous default branch resolved
      // to undefined (F1). Shapes are what the real command returns for an
      // empty environment, per its Rust signature / TS caller:
      // `ai_mcp_list_servers -> Result<Vec<McpServerStatus>, String>` and
      // `ai_mcp_list_tools -> Result<Vec<McpToolInfo>, String>`
      // (src-tauri/src/ai_mcp.rs) — no servers connected, so `[]`.
      // `skills_discover -> Result<Vec<DiscoveredSkillFile>, String>`
      // (src-tauri/src/skill_discovery.rs) — none treated as present.
      case "ai_mcp_list_servers":
      case "ai_mcp_list_tools":
      case "skills_discover": {
        servedOnce(cmd);
        return [];
      }
      // `window_is_maximized(window) -> Result<bool, String>`
      // (src-tauri/src/lib.rs); callers invoke<boolean> it.
      case "window_is_maximized": {
        servedOnce(cmd);
        return false;
      }
      // `ai_index_staleness -> Result<StalenessResponse, String>`
      // (src-tauri/src/ai_index/mod.rs: {needs_reindex, stale_in_index}).
      // Both lists empty: no pending index work, so the boot path never
      // reaches the mutating ai_index_sync/ai_index_delete commands.
      case "ai_index_staleness": {
        servedOnce(cmd);
        return { needsReindex: [], staleInIndex: [] };
      }
      // `ai_http_get_json -> Result<GetJsonResponse, ModelListError>`
      // (src-tauri/src/model_list.rs: {status: u16, body: String});
      // TS caller `getJson` in lib/model-refresh.ts parses `body`.
      case "ai_http_get_json": {
        servedOnce(cmd);
        return { status: 200, body: "{}" };
      }
      // `@tauri-apps/api/menu` `newMenu` (menu/base.js) destructures the
      // plugin:menu|new invoke result as `[rid, id]` for Menu/MenuItem/
      // Submenu/PredefinedMenuItem construction; the setters are void.
      case "plugin:menu|new": {
        servedOnce(cmd);
        const opts = (a.options ?? {}) as { id?: unknown };
        const id = typeof opts.id === "string" ? opts.id : typeof a.kind === "string" ? a.kind : "menu";
        return [nextResourceRid++, id];
      }
      case "plugin:menu|set_as_app_menu":
      case "plugin:menu|set_enabled":
      case "plugin:menu|set_text":
      case "plugin:menu|set_as_window_menu": {
        servedOnce(cmd);
        return undefined;
      }
      // `@tauri-apps/plugin-http` fetch: `plugin:http|fetch` returns a rid,
      // `plugin:http|fetch_send` returns {status, statusText, url, headers,
      // rid}, and the body streams via `plugin:http|fetch_read_body` chunks
      // whose last byte 1 closes. An empty environment is a failed request
      // the app already tolerates at boot (models.dev catalog warn).
      case "plugin:http|fetch": {
        servedOnce(cmd);
        return nextResourceRid++;
      }
      case "plugin:http|fetch_send": {
        servedOnce(cmd);
        return { status: 503, statusText: "Service Unavailable", url: "", headers: [], rid: nextResourceRid++ };
      }
      case "plugin:http|fetch_read_body": {
        servedOnce(cmd);
        return [1];
      }
      case "plugin:http|fetch_cancel":
      case "plugin:http|fetch_cancel_body": {
        servedOnce(cmd);
        return undefined;
      }
      // `@tauri-apps/api/path` resolve_directory returns a string path;
      // its callers then read_dir under it (a miss is caught there).
      case "plugin:path|resolve_directory": {
        servedOnce(cmd);
        return "/__markdraw_e2e__/config";
      }
      case "plugin:app|version": {
        servedOnce(cmd);
        return "0.0.0-e2e-web";
      }
      case "watch_dirs": {
        servedOnce(cmd);
        return [];
      }
      case "watch_paths":
      case "stop_watching":
      case "stop_watching_dirs":
      case "mcp_set_roots":
      case "mcp_server_set_settings":
      case "hide_window_menu":
      case "hide_main_window":
      case "show_main_window":
      case "set_dock_visible":
      case "toggle_maximize_instant":
      case "hyprland_window_control":
      case "plugin:process|exit":
      case "plugin:opener|open_url":
      case "plugin:opener|open_path":
      case "plugin:opener|reveal_item_in_dir":
      case "plugin:clipboard-manager|write_text":
      case "plugin:window|close":
      case "plugin:window|minimize":
      case "plugin:window|maximize":
      case "plugin:window|unmaximize":
      case "plugin:window|toggle_maximize":
      case "plugin:window|start_dragging":
      case "plugin:window|set_focus":
      case "plugin:event|unlisten": {
        servedOnce(cmd);
        return undefined;
      }
      case "plugin:window|is_maximized":
      case "plugin:window|is_minimized":
      case "plugin:window|is_focused":
      case "plugin:window|is_visible": {
        servedOnce(cmd);
        return cmd.endsWith("is_visible") || cmd.endsWith("is_focused");
      }
      case "plugin:window|theme":
      case "plugin:window|scale_factor":
      case "plugin:window|inner_size":
      case "plugin:window|outer_size":
      case "plugin:window|inner_position":
      case "plugin:window|outer_position":
      case "plugin:window|current_monitor":
      case "plugin:window|primary_monitor": {
        servedOnce(cmd);
        if (cmd.endsWith("theme")) return "light";
        if (cmd.endsWith("scale_factor")) return 1;
        if (cmd.endsWith("size")) return { width: 1440, height: 900, type: "Physical" };
        if (cmd.endsWith("position")) return { x: 0, y: 0, type: "Physical" };
        return null;
      }
      default: {
        // Mutating fs commands (write_file and the like) and every other
        // unimplemented command stay here: recorded, then rejected.
        return unknownCommand(cmd);
      }
    }
  }, { shouldMockEvents: true });

  // Live views (F2): getters read the sets at access time, not spreads
  // frozen at install time when both were still empty.
  (window as unknown as { __E2E_WEB_MOCK__?: unknown }).__E2E_WEB_MOCK__ = {
    root: E2E_FIXTURE_ROOT,
    get served() {
      return [...served];
    },
    get unknown() {
      return [...unknown];
    },
  };
  console.info("[e2e-web-mock] MARKDRAW_E2E_WEB_MOCK_IPC installed");
}
