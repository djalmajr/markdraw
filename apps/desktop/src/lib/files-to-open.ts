// The files the person asked for from outside the app: the command line of this
// start, and the ones a second start sends. The Rust side keeps each one until a
// page says that it is open (src-tauri/src/files_to_open.rs), so a page that ends
// first does not lose it, and a page that comes back does not open it again.

import { invoke } from "./chaos-invoke.ts";

/** Longer than the 500 ms the tab store waits before it saves the session: a file
 *  is only said to be open once the next page would have its tab. */
const SAVED_MS = 1000;

interface SentFile {
  path: string;
  /** An earlier page got it and ended before it was open. */
  tried: boolean;
}

export function createFilesToOpen(open: (path: string) => Promise<unknown>) {
  /** The ones this page opened, or is opening. */
  const seen = new Set<string>();

  /** No other page gets this file. */
  function settle(path: string): void {
    seen.add(path);
    setTimeout(() => {
      invoke("file_opened", { path })
        .then(() => seen.delete(path))
        .catch((error: unknown) => console.error("Failed to tell that a file is open:", error));
    }, SAVED_MS);
  }

  async function openAndSettle(path: string): Promise<void> {
    seen.add(path);
    try {
      await open(path);
    } finally {
      settle(path);
    }
  }

  return {
    open: openAndSettle,
    settle,
    startup: (isFile: (path: string) => boolean): Promise<string | null> =>
      invoke<string[]>("get_startup_args").then((args) => args.find((arg) => !arg.startsWith("-") && isFile(arg)) ?? null),
    /** The files a second start sent and this page did not hear about. */
    sent: async (): Promise<SentFile[]> =>
      ((await invoke<SentFile[] | undefined>("files_sent_to_open")) ?? []).filter(({ path }) => !seen.has(path)),
  };
}
