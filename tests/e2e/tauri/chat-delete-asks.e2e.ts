// MRK-241: "Delete" of a chat asks first, from the history and from its tab.
// The history is a popup and the question is a dialog over it: that it stays
// open below, and takes the focus back, is true only in the real app.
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
      `delete-asks-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** The button of a chat in the history, by its whole name. */
const inHistory = (screen: Screen, name: string) =>
  screen.getByRole("dialog", "Chat history").getByRole("button", name);
const chooseDelete = (screen: Screen) =>
  screen.getByRole("menu").getByRole("menuitem", "Delete").tap();

const ALL = { Today: ["Gamma report", "Beta report", "Alpha report"] };
const TEXT = "“Beta report” and its messages will be deleted. This cannot be undone.";

describe("MRK-241 Delete of a chat asks first", () => {
  test(
    "over the history: Cancel and Escape keep the chat and its row, Delete deletes it alone",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await threeChats(screen, tauri);
      const question = screen.getByRole("alertdialog");

      await inHistory(screen, "Beta report").secondaryTap();
      await chooseDelete(screen);
      await expect(question.getByText("Delete chat")).toBeVisible();
      await expect(question.getByText(TEXT)).toBeVisible();
      expect((await settled(() => seen(tauri))).groups).toEqual(ALL);
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      const row = async () => {
        const { groups, menu } = await settled(() => seen(tauri));
        const chat = await tauri.evalJs(
          `(() => document.activeElement.closest('.rp-history-row')?.querySelector('.rp-history-row-open').textContent.trim() ?? 'no row')()`,
        );
        return { groups, menu, chat: String(chat) };
      };
      expect(await row()).toEqual({ groups: ALL, menu: false, chat: "Beta report" });

      // The row has the focus, which shows its button as the pointer does: the
      // engine points at an element but turns on no `:hover`.
      await inHistory(screen, "More options: Beta report").tap();
      await chooseDelete(screen);
      await expect(question.getByText(TEXT)).toBeVisible();
      await tauri.press("Escape");
      await expect(question).toBeHidden();
      expect(await row()).toEqual({ groups: ALL, menu: false, chat: "Beta report" });

      // With the menu of another row open, one right click is enough. Alpha is
      // below, so its menu does not cover Beta.
      await inHistory(screen, "Alpha report").secondaryTap();
      await expect(screen.getByRole("menu")).toBeVisible();
      await inHistory(screen, "Beta report").secondaryTap();
      await chooseDelete(screen);
      await expect(question.getByText(TEXT)).toBeVisible();
      await question.getByRole("button", "Delete").tap();
      await expect(question).toBeHidden();
      expect(await settled(() => seen(tauri))).toMatchObject({
        groups: { Today: ["Gamma report", "Alpha report"] },
        focus: "Alpha report",
        asked: ["Gamma report"],
      });

      // The history closes by itself again after the question.
      await press(tauri, ["Escape"], "Chat history");
      await expect.poll(async () => (await seen(tauri)).groups).toBe(null);
    },
  );

  test(
    "in the menu of the tab, and a chat with nothing in it goes without the question",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await send(screen, tauri, "Beta report");
      const question = screen.getByRole("alertdialog");
      const tabs = async () =>
        JSON.parse(
          String(
            await tauri.evalJs(
              `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-rp-tab^="chat:"] .rp-tab-name'), (el) => el.textContent.trim())))()`,
            ),
          ),
        ) as string[];
      const deleteTab = async (name: string) => {
        await screen.getByRole("tab", new RegExp(`^${name}`)).secondaryTap();
        await screen.getByRole("menu").getByRole("menuitem", "Delete").tap();
      };

      await deleteTab("Beta report");
      await expect(question.getByText(TEXT)).toBeVisible();
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      expect(await settled(tabs)).toEqual(["Beta report"]);

      await screen.getByRole("button", "New chat").tap();
      await expect.poll(tabs).toEqual(["Beta report", "New chat"]);
      await deleteTab("New chat");
      await expect.poll(tabs).toEqual(["Beta report"]);
      await expect(question).toHaveCount(0);

      await deleteTab("Beta report");
      await question.getByRole("button", "Delete").tap();
      await expect.poll(tabs).toEqual(["New chat"]);
    },
  );
});
