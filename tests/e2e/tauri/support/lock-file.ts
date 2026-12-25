// A text that stays unsaved for as long as a test needs it.
//
// The app saves every text one second after the last key, also from another
// pane, another tab or Preview (MRK-250). A disk that refuses the write is the
// one thing that keeps the text only in the tab.
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect } from "e2e";
import { settled } from "./settled.ts";

/** Makes the file read-only until the function it returns is called, which may be
 *  more than once. The folder is locked too: a file is replaced through a new one
 *  beside it (safe_write.rs), so the file alone refuses nothing. */
export function lockFile(path: string): () => void {
  const folder = dirname(path);
  chmodSync(path, 0o444);
  chmodSync(folder, 0o555);
  return () => {
    if (existsSync(folder)) chmodSync(folder, 0o755);
    if (existsSync(path)) chmodSync(path, 0o644);
  };
}

/** Behind an open question: the disk accepts writes again, and for longer than the
 *  second of the autosave nothing writes the file. A file that is still locked
 *  would prove nothing. */
export async function staysUnwritten(path: string, unlock: () => void, text: string): Promise<void> {
  unlock();
  expect(await settled(async () => readFileSync(path, "utf8"), { quietMs: 2_500 })).toBe(text);
}
