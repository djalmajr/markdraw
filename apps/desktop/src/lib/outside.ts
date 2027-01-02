// What the app asks the system to show. When the page loads again while one of these
// waits, Tauri sends the same call a second time: by its `callId`, Rust does nothing for
// it (`invoke_once.rs`). Each request of the person has its own.
import { invoke } from "@tauri-apps/api/core";

const ask = (command: string, args: Record<string, unknown>): Promise<void> =>
  invoke(command, { ...args, callId: crypto.randomUUID() });

/** Opens a link in the browser of the person. */
export const openUrl = (url: string): Promise<void> => ask("plugin:opener|open_url", { url });

/** Shows a file or a folder in the file manager. */
export const revealItemInDir = (path: string): Promise<void> =>
  ask("plugin:opener|reveal_item_in_dir", { paths: [path] });

/** A message of the system, with "OK". */
export const showMessage = (message: string, options: { title: string; kind: "info" | "error" }): Promise<void> =>
  ask("plugin:dialog|message", { message, ...options });

/** The print window, for the page of the app. */
export const printPage = (): Promise<void> => ask("print_webview", {});
