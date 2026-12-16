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
const unknownPlugin = new Set<string>();

function servedOnce(cmd: string): void {
  if (!served.has(cmd)) {
    served.add(cmd);
    console.info(`[e2e-web-mock] IPC served: ${cmd}`);
  }
}
function unknownOnce(key: string): undefined {
  if (!unknown.has(key)) {
    unknown.add(key);
    console.warn(`[e2e-web-mock] unknown IPC command: ${key}`);
  }
  return undefined;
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
      case "get_startup_args": {
        servedOnce(cmd);
        return [];
      }
      case "window_capabilities": {
        servedOnce(cmd);
        return { minimize: true, maximize: true };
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
      case "plugin:app|version": {
        servedOnce(cmd);
        return "0.0.0-e2e-web";
      }
      case "watch_dirs":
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
        if (cmd.startsWith("plugin:")) {
          if (!unknownPlugin.has(cmd)) {
            unknownPlugin.add(cmd);
            console.warn(`[e2e-web-mock] unknown plugin IPC: ${cmd}`);
          }
          return undefined;
        }
        return unknownOnce(cmd);
      }
    }
  }, { shouldMockEvents: true });

  (window as unknown as { __E2E_WEB_MOCK__?: unknown }).__E2E_WEB_MOCK__ = {
    root: E2E_FIXTURE_ROOT,
    served: [...served],
    unknown: [...unknown],
  };
  console.info("[e2e-web-mock] MARKDRAW_E2E_WEB_MOCK_IPC installed");
}
