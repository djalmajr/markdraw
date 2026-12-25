// MRK-238: what the person wrote in the chat is never lost. An edit of a sent
// message gives the draft back and stays with its conversation; several
// messages wait in line, each with its own ×; Stop gives their text back.
// The replies come from the scripted mock (packages/ai/src/mock-provider.ts):
// in the Ask mode a request of a tool holds the reply for as long as needed.
// Unit proof: packages/ui/src/components/ai-panel-writing.vtest.tsx.
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { mentionEntry } from "./support/locators.ts";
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
      "mrk238",
      `writing-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** The chat on the screen: its field, the mentions in it, the bar of an edit,
 *  the messages that wait and the ones of the person. */
interface Seen {
  text: string;
  mentions: string[];
  editing: boolean;
  waiting: string[];
  asked: string[];
}
async function seen(tauri: Tauri): Promise<Seen> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const texts = (selector) => Array.from(document.querySelectorAll('.ai-panel ' + selector), (el) => el.innerText.trim());
        return JSON.stringify({
          text: document.querySelector('.ai-panel .ai-composer-input').value,
          mentions: Array.from(document.querySelectorAll('.ai-panel .ai-inline-mention'), (el) => el.textContent),
          editing: document.querySelector('.ai-panel .ai-editing-bar') !== null,
          waiting: texts('.ai-queued-text'),
          asked: texts('[data-slot="bubble-content"]'),
        });
      })()`),
    ),
  ) as Seen;
}
const caret = async (tauri: Tauri): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => { const f = document.querySelector('.ai-panel .ai-composer-input'); return [document.activeElement === f, f.selectionStart, f.selectionEnd].join(); })()`,
    ),
  );

const composer = (screen: Screen) => screen.getByPlaceholder(/ask about|ask anything/i);

async function send(screen: Screen, tauri: Tauri, text: string): Promise<void> {
  const before = (await seen(tauri)).asked.length;
  await composer(screen).fill(text);
  await composer(screen).press("Enter");
  await expect.poll(async () => (await seen(tauri)).asked.length).toBe(before + 1);
  await expect(screen.getByRole("button", "Send")).toBeVisible();
}

const tab = (tauri: Tauri, index: number) =>
  tauri.evalJs(
    `(() => { const tab = document.querySelectorAll('[data-rp-tab^="chat:"]')[${index}]; if (!(tab instanceof HTMLElement)) throw new Error('chat tab not found'); tab.click(); return 'shown'; })()`,
  );

describe("MRK-238 what was written in the chat", () => {
  test(
    "an edit gives the draft back with its mention and its caret, and stays with its chat",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await send(screen, tauri, "one");
      await send(screen, tauri, "two");

      await composer(screen).fill("look at @guide");
      await expect(mentionEntry(screen, "guide.adoc")).toBeVisible();
      await composer(screen).press("Enter");
      const draft = { text: "look at @guide.adoc ", mentions: ["@guide.adoc"], editing: false };
      await expect.poll(() => seen(tauri)).toMatchObject(draft);
      await tauri.evalJs(
        `(() => { document.querySelector('.ai-panel .ai-composer-input').setSelectionRange(4, 4); return 'set'; })()`,
      );

      const edit = screen.getByRole("button", "Edit and resend");
      await edit.first().tap();
      await expect.poll(() => seen(tauri)).toMatchObject({ text: "one", mentions: [], editing: true });
      await screen.getByRole("button", "Cancel editing").tap();
      await expect.poll(() => seen(tauri)).toMatchObject(draft);
      await expect.poll(() => caret(tauri)).toBe("true,4,4");

      // Another chat, and back; then the Outline, and back.
      await edit.last().tap();
      await expect.poll(() => seen(tauri)).toMatchObject({ text: "two", editing: true });
      await composer(screen).fill("two, changed");
      const changed = { text: "two, changed", editing: true, asked: ["one", "two"] };
      await screen.getByRole("button", "New chat").tap();
      await expect.poll(() => seen(tauri)).toMatchObject({ text: "", editing: false, asked: [] });
      await tab(tauri, 0);
      await expect.poll(() => seen(tauri)).toMatchObject(changed);
      const outline = `(() => { const b = document.querySelector('[aria-label="Toggle table of contents"]'); if (!(b instanceof HTMLElement)) throw new Error('outline button not found'); b.click(); return 'pressed'; })()`;
      const panel = async () =>
        String(await tauri.evalJs(`(() => String(document.querySelector('.ai-panel') !== null))()`));
      await tauri.evalJs(outline);
      await expect.poll(panel).toBe("false");
      await tab(tauri, 0);
      await expect.poll(panel).toBe("true");
      await expect.poll(() => seen(tauri)).toMatchObject(changed);

      await composer(screen).press("Enter");
      await expect.poll(() => seen(tauri)).toMatchObject({ ...draft, asked: ["one", "two, changed"] });
    },
  );

  test(
    "the messages that wait are all kept, each with its ×, and Stop gives them back unsent",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await tauri.evalJs(
        `(() => { const pill = document.querySelector('.ai-composer-bar .ai-mp-trigger'); if (!(pill instanceof HTMLElement)) throw new Error('mode button not found'); pill.click(); return 'opened'; })()`,
      );
      const pick = `(() => { const row = Array.from(document.querySelectorAll('.ai-mp-popover-compact .ai-mp-row')).find((el) => el.textContent.trim() === 'Ask'); if (!(row instanceof HTMLElement)) return false; row.click(); return true; })()`;
      await expect.poll(async () => String(await tauri.evalJs(pick))).toBe("true");

      const field = composer(screen);
      const request = `#mock-tool app__create_file ${JSON.stringify({ path: "never.md", content: "# New\n" })}`;
      await field.fill(request);
      await field.press("Enter");
      await expect(screen.getByRole("button", "Accept")).toBeVisible();

      const line: string[] = [];
      for (const text of ["second", "not this one", "third"]) {
        await field.fill(text);
        await field.press("Enter");
        line.push(text);
        await expect.poll(async () => (await seen(tauri)).waiting).toEqual(line);
      }
      await screen.getByRole("button", "Cancel queued message").nth(1).tap();
      await expect.poll(async () => (await seen(tauri)).waiting).toEqual(["second", "third"]);

      await field.fill("being written");
      await screen.getByRole("button", "Stop").tap();
      await expect(screen.getByRole("button", "Send")).toBeVisible();
      expect(await settled(() => seen(tauri))).toEqual({
        text: "second\n\nthird\n\nbeing written",
        mentions: [],
        editing: false,
        waiting: [],
        asked: [request],
      });
      expect(existsSync(join(wsRoot, "never.md"))).toBe(false);
    },
  );
});
