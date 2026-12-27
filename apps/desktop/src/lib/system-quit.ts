// The system asks the app to end: "Quit" in the menu of the Dock, log out, restart,
// shut down, a signal. `system_quit.rs` has the rules of each system.

import { createEffect } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import * as m from "@markdraw/i18n";
import type { SystemAnswer } from "./quit.ts";

export interface SystemQuitDeps {
  /** The system waits for an answer, and the app may stay (macOS, Windows).
   *  Resolves when the person answered. */
  systemQuit: (answer: SystemAnswer) => Promise<void>;
  /** The app ends after the answer, whatever it is (Windows, Linux). */
  lastSave: (answer: SystemAnswer) => Promise<void>;
}

function answerTo(request: number): SystemAnswer {
  return async (said) => {
    try {
      return await invoke<boolean>("system_quit_answer", { request, said });
    } catch (error) {
      // As if nobody waited: the page then ends the app by itself.
      console.error("Failed to answer the system:", error);
      return false;
    }
  };
}

/** Returns what ends the listeners. */
export function listenToSystemQuit({ systemQuit, lastSave }: SystemQuitDeps): () => void {
  const listeners = [
    listen<number>("system-quit", async ({ payload: request }) => {
      await systemQuit(answerTo(request));
      // Windows shows a reason until then.
      await invoke("system_quit_over", { request }).catch((error: unknown) =>
        console.error("Failed to tell the system about the answer:", error));
    }),
    listen<number>("system-end", ({ payload: request }) => { void lastSave(answerTo(request)); }),
  ];
  return () => { for (const unlisten of listeners) void unlisten.then((stop) => stop()); };
}

/** Tells the Rust side, in the same turn, when there starts or stops being something
 *  unsaved: Windows wants an answer at once when the session ends. The list of
 *  `unsaved-keeper.ts` cannot tell it: it has the texts, so it waits for a pause. */
export function tellUnsaved(isUnsaved: () => boolean): void {
  let now = false;
  let told: boolean | undefined;
  let telling = false;
  let isRead = true;

  /** One at a time: an older answer can never arrive after a newer one. */
  async function tell(): Promise<void> {
    if (telling) return;
    telling = true;
    try {
      while (isRead && told !== now) {
        told = now;
        // Falsy where nobody reads it (macOS, Linux).
        isRead = await invoke<boolean>("session_unsaved", { reason: now ? m.session_end_unsaved() : null });
      }
    } catch (error) {
      told = undefined;
      console.error("Failed to tell the system about unsaved text:", error);
    } finally {
      telling = false;
    }
  }

  createEffect(isUnsaved, (value) => {
    now = value;
    void tell();
  });
}
