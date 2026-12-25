// MRK-241: the chat history by the keyboard alone. From the search to the rows,
// through the menu of a row, and to the field of the message of the chat that
// was opened. Every key goes to what has the focus (`tauri.press`).
// Unit proof: packages/ui/src/components/chat-history-menu.vtest.tsx.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `history-keys-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(root)}); return 'opened'; })()`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Seen {
  /** The groups of the history, each with the names of its chats. */
  groups: Record<string, string[]> | null;
  /** The name of what has the focus. */
  focus: string;
  menu: boolean;
  /** The messages of the person in the chat on the screen. */
  asked: string[];
}
async function seen(tauri: Tauri): Promise<Seen> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const history = document.querySelector('.rp-history');
        const groups = history && Object.fromEntries(Array.from(history.querySelectorAll('ul'), (ul) => [
          document.getElementById(ul.getAttribute('aria-labelledby')).textContent.trim(),
          Array.from(ul.querySelectorAll('.rp-history-row-open'), (row) => row.textContent.trim()),
        ]));
        const el = document.activeElement;
        const composer = el.matches('.ai-panel .ai-composer-input');
        return JSON.stringify({
          groups,
          focus: composer ? 'the field of the message' : (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60),
          menu: document.querySelector('[role="menu"]') !== null,
          asked: Array.from(document.querySelectorAll('.ai-panel [data-slot="bubble-content"]'), (b) => b.innerText.trim()),
        });
      })()`),
    ),
  ) as Seen;
}

/** Presses the keys, and waits for the focus that the last one gives. */
async function press(tauri: Tauri, keys: string[], focus: string): Promise<void> {
  for (const key of keys) await tauri.press(key);
  await expect.poll(async () => (await seen(tauri)).focus, { timeout: 10_000 }).toBe(focus);
}

async function send(screen: Screen, tauri: Tauri, text: string): Promise<void> {
  const field = screen.getByPlaceholder(/ask about|ask anything/i);
  await field.fill(text);
  await field.press("Enter");
  await expect.poll(async () => (await seen(tauri)).asked).toEqual([text]);
  await expect(screen.getByRole("button", "Send")).toBeVisible();
}

/** Three chats of today: Gamma, Beta and Alpha, and the history open. */
async function threeChats(screen: Screen, tauri: Tauri): Promise<void> {
  await send(screen, tauri, "Alpha report");
  for (const text of ["Beta report", "Gamma report"]) {
    await screen.getByRole("button", "New chat").tap();
    await expect.poll(async () => (await seen(tauri)).asked).toEqual([]);
    await send(screen, tauri, text);
  }
  await screen.getByRole("button", "Chat history").press("Enter");
  await expect
    .poll(async () => (await seen(tauri)).groups)
    .toEqual({ Today: ["Gamma report", "Beta report", "Alpha report"] });
  await press(tauri, [], "Search chats…");
}

describe("MRK-241 the chat history by the keyboard", () => {
  test(
    "the arrows, Home and End go through the rows, and Enter opens a chat with its field ready",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await threeChats(screen, tauri);
      await press(tauri, ["ArrowDown"], "Gamma report");
      await press(tauri, ["ArrowDown"], "Beta report");
      await press(tauri, ["End"], "Alpha report");
      await press(tauri, ["Home"], "Gamma report");
      await press(tauri, ["ArrowUp"], "Search chats…");
      await press(tauri, ["ArrowDown", "ArrowDown"], "Beta report");
      await press(tauri, ["Enter"], "the field of the message");
      await expect.poll(async () => (await seen(tauri)).groups).toBe(null);
      expect(await settled(() => seen(tauri))).toMatchObject({
        asked: ["Beta report"],
        focus: "the field of the message",
      });
    },
  );

  test(
    "letters typed on a row search, and Enter opens the first one found",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await threeChats(screen, tauri);
      await tauri.press("Enter");
      expect((await settled(() => seen(tauri))).groups).not.toBe(null);
      await press(tauri, ["ArrowDown", "a", "l", "p"], "Search chats…");
      await expect.poll(async () => (await seen(tauri)).groups).toEqual({ Today: ["Alpha report"] });
      await press(tauri, ["Enter"], "the field of the message");
      await expect.poll(async () => (await seen(tauri)).asked).toEqual(["Alpha report"]);
    },
  );

  test(
    "archives, restores and deletes by the menu of a row, and the focus goes to the row in its place",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await threeChats(screen, tauri);

      // Escape closes the menu alone.
      await press(tauri, ["ArrowDown", "ArrowDown", "ArrowRight"], "Duplicate chat");
      await press(tauri, ["Escape"], "Beta report");
      expect(await settled(() => seen(tauri))).toMatchObject({ menu: false, focus: "Beta report" });
      expect((await seen(tauri)).groups).not.toBe(null);

      await press(tauri, ["Shift+F10"], "Duplicate chat");
      await press(tauri, ["ArrowDown"], "Archive");
      await press(tauri, ["Enter"], "Alpha report");
      expect(await settled(() => seen(tauri))).toMatchObject({
        groups: { Today: ["Gamma report", "Alpha report"], Archived: ["Beta report"] },
        focus: "Alpha report",
        asked: ["Gamma report"],
      });

      // The last row: the one before it takes the focus.
      await press(tauri, ["End", "Tab"], "More options: Beta report");
      await press(tauri, ["Enter"], "Duplicate chat");
      await press(tauri, ["ArrowDown"], "Restore");
      await press(tauri, ["Enter"], "Alpha report");
      await expect
        .poll(async () => (await seen(tauri)).groups)
        .toEqual({ Today: ["Beta report", "Gamma report", "Alpha report"] });

      await press(tauri, ["ArrowRight"], "Duplicate chat");
      await press(tauri, ["End"], "Delete");
      await tauri.press("Enter");
      const question = screen.getByRole("alertdialog");
      await expect(question.getByText("“Alpha report” and its messages will be deleted. This cannot be undone.")).toBeVisible();
      await question.getByRole("button", "Delete").press("Enter");
      await expect(question).toBeHidden();
      await press(tauri, [], "Gamma report");
      expect((await settled(() => seen(tauri))).groups).toEqual({ Today: ["Beta report", "Gamma report"] });

      await press(tauri, ["Escape"], "Chat history");
      await expect.poll(async () => (await seen(tauri)).groups).toBe(null);
    },
  );
});
