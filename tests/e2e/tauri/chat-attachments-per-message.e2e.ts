// MRK-254: an attached file goes only with the message, and the conversation,
// it was attached for. Before, the attached items were one list for the whole
// app, read when a message left: the first of two waiting messages took the
// file of the second, and a file of one chat went with the messages of another.
// The replies come from the scripted mock (packages/ai/src/mock-provider.ts),
// and in the Ask mode a request of a tool holds the reply. What is checked is
// the text that this mock received, see `record`.
// Unit proof: packages/ui/src/components/ai-panel-attachments.vtest.tsx.
import { cpSync, rmSync, writeFileSync } from "node:fs";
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
      "mrk254",
      `attachments-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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
      await stopRecording(tauri);
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Keeps the last message of each request, as the mock received it. The mock
 *  answers a fixed text and shows nothing of the request, but the first thing
 *  it does with that message is to look for the header of the attached files
 *  (`typedUserText`): that one call is recorded, and answers as always. */
const record = (tauri: Tauri) =>
  tauri.evalJs(`(() => {
    const real = String.prototype.startsWith;
    window.__received = [];
    window.__stopRecording = () => { String.prototype.startsWith = real; };
    String.prototype.startsWith = function (search, at) {
      if (search === 'The user attached the following context — use it when relevant:') window.__received.push(String(this));
      return real.call(this, search, at);
    };
    return 'recording';
  })()`);
const stopRecording = (tauri: Tauri) =>
  tauri.evalJs(`(() => { if (window.__stopRecording) window.__stopRecording(); return 'stopped'; })()`);

/** The requests so far: the words of the person, and the attached files with
 *  their text. */
async function received(tauri: Tauri): Promise<{ words: string; files: string[]; text: string }[]> {
  const requests = JSON.parse(
    String(await tauri.evalJs(`JSON.stringify(window.__received)`)),
  ) as string[];
  return requests.map((text) => ({
    // The skills of this computer come first too, also with no file attached.
    words: text.split(/(?:<\/context>|\[\/Agent skills\])\n\n/).at(-1)!.trim(),
    files: Array.from(text.matchAll(/<context kind="file" source="([^"]+)"/g), (match) => match[1]!),
    text,
  }));
}
const filesOf = async (tauri: Tauri, words: string): Promise<string[] | undefined> =>
  (await received(tauri)).find((request) => request.words === words)?.files;

/** The chat on the screen: its chips, the mentions in the field, and the
 *  messages that wait. */
async function seen(tauri: Tauri): Promise<{ chips: string[]; mentions: string[]; waiting: string[] }> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const texts = (selector) => Array.from(document.querySelectorAll('.ai-panel ' + selector), (el) => el.textContent.trim());
        return JSON.stringify({
          chips: texts('.ai-context-chip-label'),
          mentions: texts('.ai-inline-mention'),
          waiting: texts('.ai-queued-text'),
        });
      })()`),
    ),
  ) as { chips: string[]; mentions: string[]; waiting: string[] };
}

const composer = (screen: Screen) => screen.getByPlaceholder(/ask about|ask anything/i);

async function send(screen: Screen, text: string): Promise<void> {
  await composer(screen).fill(text);
  await composer(screen).press("Enter");
}

/** Writes `before` and chooses `file` in the "@" list. */
async function mention(screen: Screen, tauri: Tauri, before: string, file: string): Promise<void> {
  await composer(screen).fill(`${before}@${file.split(".")[0]}`);
  await expect(mentionEntry(screen, file)).toBeVisible();
  await composer(screen).press("Enter");
  await expect.poll(async () => (await seen(tauri)).mentions).toEqual([`@${file}`]);
}

/** "Add to chat" in the menu of a row of the tree. Its button shows only under
 *  the pointer, so it is pressed in the page. */
async function addFromTree(screen: Screen, tauri: Tauri, file: string): Promise<void> {
  await tauri.evalJs(
    `(() => { const row = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.querySelector('.tree-name')?.textContent.trim() === ${JSON.stringify(file)}); const more = row?.querySelector('button.tree-item-more'); if (!(more instanceof HTMLElement)) throw new Error('row menu button not found'); more.click(); return 'opened'; })()`,
  );
  await screen.getByRole("menuitem", /add to chat/i).tap();
}

/** Opens a file with a click on its row of the tree, and waits for its chip. */
async function openFromTree(screen: Screen, tauri: Tauri, file: string): Promise<void> {
  await tauri.evalJs(
    `(() => { const row = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.querySelector('.tree-name')?.textContent.trim() === ${JSON.stringify(file)}); if (!(row instanceof HTMLElement)) throw new Error('tree row not found'); row.click(); return 'opened'; })()`,
  );
  await expect.poll(async () => (await seen(tauri)).chips).toEqual([file]);
}

/** Renames a file with F2 on its row of the tree. */
const renameInTree = (tauri: Tauri, from: string, to: string) =>
  tauri.evalJs(`(async () => {
    const row = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.querySelector('.tree-name')?.textContent.trim() === ${JSON.stringify(from)});
    if (!row) throw new Error('tree row not found');
    const press = (target, key) => target.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
    press(row, 'F2');
    let name = null;
    for (let i = 0; i < 100 && !name; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (document.activeElement?.matches('.tree-item [contenteditable]')) name = document.activeElement;
    }
    if (!name) throw new Error('F2 opened no name');
    name.textContent = ${JSON.stringify(to)};
    press(name, 'Enter');
    return 'renamed';
  })()`);

/** The files on the row of each waiting message. */
async function waitingFiles(tauri: Tauri): Promise<string[][]> {
  return JSON.parse(
    String(
      await tauri.evalJs(
        `JSON.stringify(Array.from(document.querySelectorAll('.ai-panel .ai-queued-bar'), (row) => Array.from(row.querySelectorAll('.ai-queued-file-label'), (el) => el.textContent.trim())))`,
      ),
    ),
  ) as string[][];
}

/** Holds a reply: in the Ask mode, a request of a tool waits for the person. */
async function holdReply(screen: Screen, tauri: Tauri): Promise<void> {
  await tauri.evalJs(
    `(() => { const pill = document.querySelector('.ai-composer-bar .ai-mp-trigger'); if (!(pill instanceof HTMLElement)) throw new Error('mode button not found'); pill.click(); return 'opened'; })()`,
  );
  const pick = `(() => { const row = Array.from(document.querySelectorAll('.ai-mp-popover-compact .ai-mp-row')).find((el) => el.textContent.trim() === 'Ask'); if (!(row instanceof HTMLElement)) return false; row.click(); return true; })()`;
  await expect.poll(async () => String(await tauri.evalJs(pick))).toBe("true");
  await send(
    screen,
    `#mock-tool app__create_file ${JSON.stringify({ path: "never.md", content: "# New\n" })}`,
  );
  await expect(screen.getByRole("button", "Reject")).toBeVisible();
}

const tabScript = (index: number) =>
  `(() => { const tab = document.querySelectorAll('[data-rp-tab^="chat:"]')[${index}]; if (!(tab instanceof HTMLElement)) throw new Error('chat tab not found'); tab.click(); return 'shown'; })()`;

describe("MRK-254 the attached files of a message", () => {
  test(
    "two messages wait, each with a file, and each goes with its own",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await record(tauri);
      await holdReply(screen, tauri);

      await mention(screen, tauri, "first ", "guide.adoc");
      await composer(screen).press("Enter");
      await expect.poll(async () => (await seen(tauri)).waiting).toEqual(["first @guide.adoc"]);
      await mention(screen, tauri, "second ", "notes.md");
      await composer(screen).press("Enter");
      await expect
        .poll(() => seen(tauri))
        .toEqual({ chips: [], mentions: [], waiting: ["first @guide.adoc", "second @notes.md"] });

      await screen.getByRole("button", "Reject").tap();
      await expect.poll(async () => (await received(tauri)).length).toBe(3);
      const [, first, second] = await received(tauri);
      expect(first).toMatchObject({ words: "first @guide.adoc", files: ["guide.adoc"] });
      expect(first!.text).toContain("A short AsciiDoc file used by the desktop E2E harness.");
      expect(first!.text).not.toContain("A short markdown file used by the desktop E2E harness.");
      expect(second).toMatchObject({ words: "second @notes.md", files: ["notes.md"] });
      expect(second!.text).toContain("A short markdown file used by the desktop E2E harness.");
      expect(second!.text).not.toContain("A short AsciiDoc file used by the desktop E2E harness.");
    },
  );

  test(
    "a file attached in one chat does not go with the messages of another",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await record(tauri);
      await addFromTree(screen, tauri, "notes.md");
      await expect.poll(async () => (await seen(tauri)).chips).toEqual(["notes.md"]);

      await screen.getByRole("button", "New chat").tap();
      await expect.poll(async () => (await seen(tauri)).chips).toEqual([]);
      await send(screen, "in the second");
      await expect.poll(() => filesOf(tauri, "in the second")).toEqual([]);

      await tauri.evalJs(tabScript(0));
      await expect.poll(async () => (await seen(tauri)).chips).toEqual(["notes.md"]);
      await send(screen, "in the first");
      await expect.poll(() => filesOf(tauri, "in the first")).toEqual(["notes.md"]);

      // The other chat comes to the screen while the file is still being read:
      // both happen in the same turn of the page, and a read never ends in it.
      await composer(screen).fill("look at @guide");
      await expect(mentionEntry(screen, "guide.adoc")).toBeVisible();
      await tauri.evalJs(
        `(() => { const row = document.querySelector('.ai-panel .ai-mention-item'); if (!row) throw new Error('mention row not found'); row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return ${tabScript(1)}; })()`,
      );
      expect(await settled(() => seen(tauri))).toEqual({ chips: [], mentions: [], waiting: [] });
      await send(screen, "again in the second");
      await expect.poll(() => filesOf(tauri, "again in the second")).toEqual([]);

      await tauri.evalJs(tabScript(0));
      await expect
        .poll(() => seen(tauri))
        .toEqual({ chips: ["notes.md"], mentions: ["@guide.adoc"], waiting: [] });
    },
  );

  // MRK-279: the waiting message took the document that was open when it left.
  test(
    "a message that waits goes with the document that was open when it was sent",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await record(tauri);
      await openFromTree(screen, tauri, "notes.md");
      await holdReply(screen, tauri);
      await send(screen, "about the first");
      await expect.poll(() => waitingFiles(tauri)).toEqual([["notes.md"]]);

      // One click opens in the same temporary tab: notes.md is closed.
      await openFromTree(screen, tauri, "guide.adoc");
      expect(await settled(() => waitingFiles(tauri))).toEqual([["notes.md"]]);

      await screen.getByRole("button", "Reject").tap();
      await expect.poll(() => filesOf(tauri, "about the first")).toEqual(["notes.md"]);
      const request = (await received(tauri)).find(({ words }) => words === "about the first")!;
      expect(request.text).toContain("A short markdown file used by the desktop E2E harness.");
      expect(request.text).not.toContain("A short AsciiDoc file used by the desktop E2E harness.");
    },
  );

  // MRK-287: Regenerate took the document that was open when it was pressed.
  test(
    "Regenerate sends the document of the message, with another one open",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await record(tauri);
      await openFromTree(screen, tauri, "notes.md");
      await send(screen, "about the first");
      await expect.poll(() => filesOf(tauri, "about the first")).toEqual(["notes.md"]);
      const regenerate = screen.getByRole("button", "Regenerate");
      await expect(regenerate).toBeVisible();

      // One click opens in the same temporary tab: notes.md is closed, and only
      // the disk has its text of now.
      await openFromTree(screen, tauri, "guide.adoc");
      writeFileSync(join(wsRoot, "notes.md"), "# Notes\n\nThe text of now.\n");
      await regenerate.tap();
      await expect.poll(async () => (await received(tauri)).length).toBe(2);
      const [, again] = await received(tauri);
      expect(again).toMatchObject({ words: "about the first", files: ["notes.md"] });
      expect(again!.text).toContain("The text of now.");
      expect(again!.text).not.toContain("A short AsciiDoc file used by the desktop E2E harness.");
      // The field is still about the open document.
      expect((await seen(tauri)).chips).toEqual(["guide.adoc"]);
    },
  );

  // MRK-257: after a rename, the same file went twice, once with its old text.
  test(
    "a file renamed after its message goes once in the edit, with its new name and its text of now",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await record(tauri);
      await openFromTree(screen, tauri, "notes.md");
      await addFromTree(screen, tauri, "notes.md");
      await send(screen, "about the file");
      await expect.poll(() => filesOf(tauri, "about the file")).toEqual(["notes.md"]);
      await expect(screen.getByRole("button", "Regenerate")).toBeVisible();

      await renameInTree(tauri, "notes.md", "renamed.md");
      await expect.poll(async () => (await seen(tauri)).chips).toEqual(["renamed.md"]);
      writeFileSync(join(wsRoot, "renamed.md"), "# Notes\n\nThe text of now.\n");
      await expect.poll(async () => tauri.evalJs(`document.body.textContent.includes('The text of now.')`), { timeout: 15_000 }).toBe(true);

      await tauri.evalJs(
        `(() => { const edit = document.querySelector('.ai-panel [aria-label="Edit and resend"]'); if (!(edit instanceof HTMLElement)) throw new Error('edit button not found'); edit.click(); return 'editing'; })()`,
      );
      await expect(composer(screen)).toHaveValue("about the file");
      expect((await seen(tauri)).chips).toEqual(["renamed.md"]);
      await send(screen, "about the renamed file");
      await expect.poll(() => filesOf(tauri, "about the renamed file")).toEqual(["renamed.md"]);
      const request = (await received(tauri)).find(({ words }) => words === "about the renamed file")!;
      expect(request.text).toContain("The text of now.");
      expect(request.text).not.toContain("A short markdown file used by the desktop E2E harness.");
    },
  );

  // MRK-279, review 2: opening a file only to read it sent the message.
  test(
    "a message whose document was gone waits for the person, also when the document is open again",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await record(tauri);
      await openFromTree(screen, tauri, "notes.md");
      await holdReply(screen, tauri);
      await send(screen, "about the gone one");
      await expect.poll(() => waitingFiles(tauri)).toEqual([["notes.md"]]);
      await openFromTree(screen, tauri, "guide.adoc");
      const row = async () =>
        JSON.parse(
          String(
            await tauri.evalJs(`(() => {
              const row = document.querySelector('.ai-panel .ai-queued-bar');
              const text = (selector) => row?.querySelector(selector)?.textContent.trim() ?? null;
              return JSON.stringify({ says: text('.ai-queued-state'), button: text('.ai-queued-send') });
            })()`),
          ),
        ) as { says: string | null; button: string | null };
      const inTree = async () =>
        (await tauri.evalJs(
          `Array.from(document.querySelectorAll('.tree-item .tree-name')).some((el) => el.textContent.trim() === 'notes.md')`,
        )) === true;

      rmSync(join(wsRoot, "notes.md"));
      await expect.poll(inTree, { timeout: 15_000 }).toBe(false);
      await screen.getByRole("button", "Reject").tap();
      await expect.poll(row).toEqual({ says: "Failed to read notes.md", button: "Send anyway" });

      writeFileSync(join(wsRoot, "notes.md"), "# Back\n\nThe text that came back.\n");
      await expect.poll(inTree, { timeout: 15_000 }).toBe(true);
      await openFromTree(screen, tauri, "notes.md");
      await expect.poll(row).toEqual({ says: null, button: "Send" });
      expect(await settled(() => filesOf(tauri, "about the gone one"))).toBeUndefined();

      await tauri.evalJs(
        `(() => { const button = document.querySelector('.ai-panel .ai-queued-bar .ai-queued-send'); if (!(button instanceof HTMLElement)) throw new Error('send button of the row not found'); button.click(); return 'sent'; })()`,
      );
      await expect.poll(() => filesOf(tauri, "about the gone one")).toEqual(["notes.md"]);
      const request = (await received(tauri)).find(({ words }) => words === "about the gone one")!;
      expect(request.text).toContain("The text that came back.");
    },
  );

  // MRK-279, review 1: a file added with no chat open was of no chat.
  test(
    "a file added with no chat open goes with the message of the chat that opens",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await record(tauri);
      await tauri.evalJs(
        `(() => { const more = document.querySelector('.rp-strip .rp-icon-btn[aria-label="More options"]'); if (!(more instanceof HTMLElement)) throw new Error('strip menu button not found'); more.click(); return 'opened'; })()`,
      );
      await screen.getByRole("menuitem", /outline/i).tap();
      const chats = async () =>
        Number(await tauri.evalJs(`document.querySelectorAll('[data-rp-tab^="chat:"]').length`));
      const outlineShown = async () =>
        (await tauri.evalJs(
          `(() => { const pane = document.querySelector('[data-pane="toc"]'); return !!pane && pane.hidden === false; })()`,
        )) === true;
      await expect.poll(outlineShown).toBe(true);
      await tauri.evalJs(
        `(() => { const close = document.querySelector('[data-rp-tab^="chat:"] .rp-tab-close'); if (!(close instanceof HTMLElement)) throw new Error('close button of the chat not found'); close.click(); return 'closed'; })()`,
      );
      await expect.poll(chats).toBe(0);

      await addFromTree(screen, tauri, "notes.md");
      await expect.poll(chats).toBe(1);
      await send(screen, "about the file");
      await expect.poll(() => filesOf(tauri, "about the file")).toEqual(["notes.md"]);
      await expect.poll(async () => (await seen(tauri)).chips).toEqual(["notes.md"]);
    },
  );

  // MRK-281: the row of a waiting message shows its files, each with its ×.
  test(
    "a file leaves a waiting message by the × of its row, and not by the × of the field",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await record(tauri);
      await holdReply(screen, tauri);
      await addFromTree(screen, tauri, "notes.md");
      await expect.poll(async () => (await seen(tauri)).chips).toEqual(["notes.md"]);
      await mention(screen, tauri, "first ", "guide.adoc");
      await composer(screen).press("Enter");
      await expect.poll(() => waitingFiles(tauri)).toEqual([["notes.md", "guide.adoc"]]);

      await screen.getByRole("button", "Remove from context").tap();
      await expect.poll(async () => (await seen(tauri)).chips).toEqual([]);
      expect(await settled(() => waitingFiles(tauri))).toEqual([["notes.md", "guide.adoc"]]);

      await screen.getByRole("button", "Remove guide.adoc from the message").tap();
      await expect.poll(() => waitingFiles(tauri)).toEqual([["notes.md"]]);

      await screen.getByRole("button", "Reject").tap();
      await expect.poll(() => filesOf(tauri, "first @guide.adoc")).toEqual(["notes.md"]);
    },
  );
});
