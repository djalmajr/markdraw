// The system asks the app to end, and waits for an answer: "Quit" in the menu of
// the Dock, log out, restart, shut down. Only macOS sends this (`mac_quit.rs`).

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SystemAnswer } from "./quit.ts";

/** Returns what ends the listener. */
export function listenToSystemQuit(onQuit: (answer: SystemAnswer) => Promise<void>): () => void {
  const unlisten = listen<number>("system-quit", ({ payload: request }) => {
    const answer: SystemAnswer = async (said) => {
      try {
        return await invoke<boolean>("system_quit_answer", { request, said });
      } catch (error) {
        // As if nobody waited: the page then ends the app by itself.
        console.error("Failed to answer the system:", error);
        return false;
      }
    };
    void onQuit(answer);
  });
  return () => { void unlisten.then((stop) => stop()); };
}
