// MRK-237, MRK-242: the request that waits for a decision and the chat mode
// belong to one conversation. The card shows only in the chat that asked, whose
// tab says so; Stop leaves the call interrupted; closing the chat or a folder
// is a refusal, so no file is created.
// The replies come from the scripted mock (packages/ai/src/mock-provider.ts).
// Unit proof: packages/ui/src/components/ai-conversation-scope.vtest.tsx.
import { cpSync, existsSync, rmSync } from "node:fs";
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

const openFolder = (tauri: Tauri, path: string) =>
  tauri.evalJs(
    `(async () => { await window.__DEV__.openFolder(${JSON.stringify(path)}); return 'opened'; })()`,
  );

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "mrk237",
      `approval-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await openFolder(tauri, root);
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What the screen says: the file of the card on it, the tabs with the mark
 *  that a decision waits, the mode of the composer and the rows of the tools. */
interface Seen {
  card: string | null;
  marked: number[];
  active: number;
  mode: string;
  rows: string[];
}
async function seen(tauri: Tauri): Promise<Seen> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const tabs = Array.from(document.querySelectorAll('[data-rp-tab^="chat:"]'));
        const details = document.querySelector('.ai-messages-wrap [role="group"][aria-label="Details"]');
        const path = details && /"path": "([^"]*)"/.exec(details.textContent);
        return JSON.stringify({
          card: path ? path[1] : null,
          marked: tabs.flatMap((tab, i) => tab.querySelector('[role="img"][aria-label="Waiting for your decision"]') ? [i] : []),
          active: tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true'),
          mode: document.querySelector('.ai-composer-bar .ai-mp-trigger-label').textContent.trim(),
          rows: Array.from(document.querySelectorAll('.ai-messages-wrap [data-slot="trace-title"]'), (el) => el.textContent.trim()),
        });
      })()`),
    ),
  ) as Seen;
}

const tab = (tauri: Tauri, index: number) =>
  tauri.evalJs(
    `(() => { const tab = document.querySelectorAll('[data-rp-tab^="chat:"]')[${index}]; if (!(tab instanceof HTMLElement)) throw new Error('chat tab not found'); tab.click(); return 'shown'; })()`,
  );

async function chooseMode(tauri: Tauri, mode: "Ask" | "Build" | "Plan"): Promise<void> {
  await tauri.evalJs(
    `(() => { const pill = document.querySelector('.ai-composer-bar .ai-mp-trigger'); if (!(pill instanceof HTMLElement)) throw new Error('mode button not found'); pill.click(); return 'opened'; })()`,
  );
  const pick = `(() => { const row = Array.from(document.querySelectorAll('.ai-mp-popover-compact .ai-mp-row')).find((el) => el.textContent.trim() === ${JSON.stringify(mode)}); if (!(row instanceof HTMLElement)) return false; row.click(); return true; })()`;
  await expect.poll(async () => String(await tauri.evalJs(pick))).toBe("true");
  await expect.poll(async () => (await seen(tauri)).mode).toBe(mode);
}

/** Asks for a file in the chat on screen and waits for its card. */
async function askForFile(screen: Screen, tauri: Tauri, path: string): Promise<void> {
  const composer = screen.getByPlaceholder(/ask about|ask anything/i);
  await composer.fill(`#mock-tool app__create_file ${JSON.stringify({ path, content: "# New\n" })}`);
  await composer.press("Enter");
  await expect.poll(async () => (await seen(tauri)).card).toBe(path);
}

describe("MRK-237 the approval of a tool belongs to one conversation", () => {
  test(
    "two chats ask at once: each shows its own card, and an answer does not touch the other",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await chooseMode(tauri, "Ask");
      await askForFile(screen, tauri, "first.md");
      await screen.getByRole("button", "New chat").tap();
      await expect.poll(async () => (await seen(tauri)).active).toBe(1);
      expect(await settled(() => seen(tauri))).toMatchObject({ card: null, marked: [0], mode: "Ask" });

      await askForFile(screen, tauri, "second.md");
      expect((await seen(tauri)).marked).toEqual([0, 1]);
      await screen.getByRole("button", "Accept").tap();
      await expect.poll(async () => (await seen(tauri)).marked).toEqual([0]);
      await expect.poll(() => existsSync(join(wsRoot, "second.md"))).toBe(true);
      expect(existsSync(join(wsRoot, "first.md"))).toBe(false);

      await tab(tauri, 0);
      await expect.poll(async () => (await seen(tauri)).card).toBe("first.md");
      await screen.getByRole("button", "Reject").tap();
      await expect.poll(async () => (await seen(tauri)).rows).toEqual(["Did not create first.md"]);
      expect(existsSync(join(wsRoot, "first.md"))).toBe(false);
    },
  );

  // The two ways a person hides the panel. The button of the panel hides it
  // with the Outline in front; the reader mode, with the chat in front.
  for (const [way, front] of [
    ["the reader mode", "chat"],
    ["its button", "toc"],
  ] as const) {
    test(
      `a request of a chat that is not on screen opens the panel hidden by ${way}, and moves nobody to that chat`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        await chooseMode(tauri, "Ask");
        await screen.getByRole("button", "New chat").tap();
        await expect.poll(async () => (await seen(tauri)).active).toBe(1);
        await tab(tauri, 0);
        await expect.poll(async () => (await seen(tauri)).active).toBe(0);
        const composer = screen.getByPlaceholder(/ask about|ask anything/i);
        await composer.fill(
          `#mock-tool app__create_file ${JSON.stringify({ path: "late.md", content: "# New\n" })}`,
        );
        // Send in the first chat, then the second chat in front, then hide the
        // panel, in one task of the page: the app asks the backend for the tools
        // before the request, and that answer cannot come in the same task.
        const before = JSON.parse(
          String(
            await tauri.evalJs(`(async () => {
              const drawn = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
              const press = async (selector, index = 0) => {
                const el = document.querySelectorAll(selector)[index];
                if (!(el instanceof HTMLElement)) throw new Error(selector + ' not found');
                el.click();
                await drawn();
              };
              await press('.ai-panel [aria-label="Send"]');
              await press('[data-rp-tab^="chat:"]', 1);
              if (${JSON.stringify(front)} === 'toc') {
                await press('[aria-label="Toggle table of contents"]');
                await press('[aria-label="Toggle table of contents"]');
              } else {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', bubbles: true, cancelable: true }));
                await drawn();
              }
              return JSON.stringify({
                panel: getComputedStyle(document.querySelector('.toc-panel')).display,
                marks: document.querySelectorAll('.rp-tab-awaiting').length,
              });
            })()`),
          ),
        ) as { panel: string; marks: number };
        expect(before).toEqual({ panel: "none", marks: 0 });

        const now = async () =>
          JSON.parse(
            String(
              await tauri.evalJs(`(() => {
                const tabs = Array.from(document.querySelectorAll('[data-rp-tab]'));
                const chats = tabs.filter((tab) => tab.dataset.rpTab.startsWith('chat:'));
                const front = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
                const accept = Array.from(document.querySelectorAll('.ai-messages-wrap button')).filter((b) => b.textContent.trim() === 'Accept');
                return JSON.stringify({
                  shown: document.querySelector('.toc-panel').getBoundingClientRect().width > 0,
                  marked: chats.flatMap((tab, i) => tab.querySelector('[role="img"][aria-label="Waiting for your decision"]') ? [i] : []),
                  front: front ? (front.dataset.rpTab === 'toc' ? 'toc' : chats.indexOf(front)) : null,
                  cards: accept.length,
                });
              })()`),
            ),
          ) as { shown: boolean; marked: number[]; front: number | "toc" | null; cards: number };
        const waiting = { shown: true, marked: [0], front: front === "toc" ? "toc" : 1, cards: 0 };
        await expect.poll(now).toEqual(waiting);
        expect(await settled(now)).toEqual(waiting);

        await tab(tauri, 0);
        await expect.poll(async () => (await seen(tauri)).card).toBe("late.md");
        expect(existsSync(join(wsRoot, "late.md"))).toBe(false);
        await screen.getByRole("button", "Accept").tap();
        await expect.poll(() => existsSync(join(wsRoot, "late.md"))).toBe(true);
      },
    );
  }

  test(
    "Stop leaves the call interrupted, also after the chat is closed and opened again",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await chooseMode(tauri, "Ask");
      await askForFile(screen, tauri, "never.md");
      await screen.getByRole("button", "Stop").tap();
      await expect.poll(async () => (await seen(tauri)).rows).toEqual(["Interrupted never.md"]);
      await expect(screen.getByText("Response stopped before it finished.")).toBeVisible();

      await screen.getByRole("button", { name: "Close" }).last().tap();
      await expect.poll(async () => (await seen(tauri)).rows).toEqual([]);
      await screen.getByRole("button", "Chat history").tap();
      await screen.getByText(/^#mock-tool app__create_file/).last().tap();
      await expect.poll(async () => (await seen(tauri)).rows).toEqual(["Interrupted never.md"]);
      expect(existsSync(join(wsRoot, "never.md"))).toBe(false);
    },
  );

  test(
    "closing the chat that asked creates nothing, and its row opens interrupted",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await chooseMode(tauri, "Ask");
      await askForFile(screen, tauri, "never.md");
      await screen.getByRole("button", { name: "Close" }).last().tap();
      await expect.poll(async () => (await seen(tauri)).card).toBe(null);
      await screen.getByRole("button", "Chat history").tap();
      await screen.getByText(/^#mock-tool app__create_file/).last().tap();
      await expect.poll(async () => (await seen(tauri)).rows).toEqual(["Interrupted never.md"]);
      expect(await settled(() => seen(tauri))).toMatchObject({ card: null, marked: [] });
      expect(existsSync(join(wsRoot, "never.md"))).toBe(false);
    },
  );

  test(
    "closing a folder that was open at the request refuses it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const other = `${wsRoot}-other`;
      cpSync(SAMPLE, other, { recursive: true });
      try {
        await openFolder(tauri, other);
        const folders = async () =>
          Number(await tauri.evalJs("document.querySelectorAll('.workspace-root-name').length"));
        await expect.poll(folders).toBe(2);
        await chooseMode(tauri, "Ask");
        await askForFile(screen, tauri, "never.md");
        await tauri.evalJs(
          `(() => { const b = document.querySelector('.workspace-root-actions button'); if (!(b instanceof HTMLElement)) throw new Error('folder menu button not found'); b.click(); return 'opened'; })()`,
        );
        await screen.getByRole("menuitem", "Close Workspace").tap();
        await expect.poll(folders).toBe(1);
        await expect.poll(async () => (await seen(tauri)).rows).toEqual(["Did not create never.md"]);
        expect((await seen(tauri)).card).toBe(null);
        expect([wsRoot, other].filter((root) => existsSync(join(root, "never.md")))).toEqual([]);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    },
  );
});

describe("MRK-242 each conversation has its mode", () => {
  test(
    "a change in one chat does not change the other, and a new one starts with the last chosen",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await chooseMode(tauri, "Ask");
      await screen.getByRole("button", "New chat").tap();
      await expect.poll(async () => (await seen(tauri)).active).toBe(1);
      expect((await seen(tauri)).mode).toBe("Ask");
      await chooseMode(tauri, "Plan");
      await tab(tauri, 0);
      await expect.poll(async () => (await seen(tauri)).active).toBe(0);
      expect((await settled(() => seen(tauri))).mode).toBe("Ask");
      await screen.getByRole("button", "New chat").tap();
      await expect.poll(async () => (await seen(tauri)).active).toBe(2);
      expect((await seen(tauri)).mode).toBe("Plan");
    },
  );
});
