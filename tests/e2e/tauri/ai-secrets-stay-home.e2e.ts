// MRK-286: no key of the person goes to the AI provider. Before, the text of
// the open document went as it was, with every message.
// The replies come from the scripted mock (packages/ai/src/mock-provider.ts).
// What is checked is the request that this mock received, and the file.
// Unit proof, one case for each way a text can leave:
// packages/ui/src/composables/desktop-ai-secrets.vtest.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "ai-secrets");
/** Made up here, so that no key-shaped text is in the file. */
const KEY = ["sk", "madeUp00", "forTests11", "only22"].join("-");
const TYPED_KEY = ["sk", "madeUp33", "forTests44", "typed55"].join("-");
const MARKER = "\\[secret-[a-z0-9]{8}-\\d+\\]";

/** A drawing whose picture is at an address. */
const SKETCH = JSON.stringify({
  type: "excalidraw", version: 2, source: "e2e", appState: {},
  elements: [{ id: "pic", type: "image", fileId: "web", status: "saved", x: 0, y: 0, width: 90, height: 90, scale: [1, 1] }],
  files: { web: { id: "web", mimeType: "image/png", dataURL: `http://127.0.0.1:9/${KEY}.png`, created: 1 } },
});

/** notes.md, with a key, open in Edit. */
const test = base.extend<{ doc: string }>({
  doc: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const doc = join(root, "notes.md");
    writeFileSync(doc, `key: ${KEY}\nend\n`);
    // Nothing answers there, and it is this computer.
    writeFileSync(join(root, "picture.md"), `before\n\n![pic](http://127.0.0.1:9/${KEY}.png)\n\nafter\n`);
    writeFileSync(join(root, "page.html"), `<!doctype html><img src="http://127.0.0.1:9/${KEY}.png">`);
    writeFileSync(join(root, "script.html"), `<!doctype html><img src="http://127.0.0.1:9/${KEY}.png"><script>new Image().src = "http://127.0.0.2:9/${KEY}";</script>`);
    const coded = Array.from(KEY, (char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    writeFileSync(join(root, "coded.html"), `<!doctype html><iframe src="javascript:fetch('http%3a%2f%2f127.0.0.2%3a9%2f${coded}')"></iframe>`);
    writeFileSync(join(root, "sketch.excalidraw"), SKETCH);
    try {
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(root)}); return 'opened'; })()`,
      );
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => firstLine(tauri), { timeout: 10_000 }).toBe(`key: ${KEY}`);
      await use(doc);
    } finally {
      await tauri.evalJs(`(() => { if (window.__stopRecording) window.__stopRecording(); return 'stopped'; })()`);
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const firstLine = (tauri: Tauri) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"] .cm-line')?.textContent ?? null)()`);

/** Keeps the last message of each request, as the mock received it: the same
 *  way as chat-attachments-per-message.e2e.ts. */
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
const received = async (tauri: Tauri): Promise<string[]> =>
  JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__received)`))) as string[];

/** The text of the last message of the person, and of the last reply. */
const chatText = (tauri: Tauri) =>
  tauri.evalJs(`(() => document.querySelector('.ai-panel .ai-messages-wrap')?.textContent ?? '')()`);

/** The card of the plan is between the messages and the field. */
const planText = async (tauri: Tauri) =>
  String(await tauri.evalJs(`(() => {
    const panel = document.querySelector('.ai-panel');
    return Array.from(panel.children).filter((el) => !el.matches('.ai-messages-wrap') && !el.querySelector('.ai-composer-input')).map((el) => el.textContent).join(' ');
  })()`));

const composer = (screen: Screen) => screen.getByPlaceholder(/ask about|ask anything/i);

/** Types at the start of the document and sends the message that is written, in
 *  one script: the autosave (one second) cannot come between the two. */
const typeAndSend = (tauri: Tauri, text: string) =>
  tauri.evalJs(`(async () => {
    const content = document.querySelector('[data-pane-index="0"] .cm-content');
    const line = content.querySelector('.cm-line');
    const box = line.getBoundingClientRect();
    const aimed = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: box.left + 1, clientY: box.top + box.height / 2 };
    for (const type of ['mousedown', 'mouseup', 'click']) line.dispatchEvent(new MouseEvent(type, aimed));
    content.focus();
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!document.execCommand('insertText', false, ${JSON.stringify(text)})) throw new Error('nothing was typed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    document.querySelector('.ai-composer-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return 'sent';
  })()`);

describe("MRK-286 the keys of the person stay on the computer", () => {
  test(
    "the request has no key of the open document, and an edit keeps it in the file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      await record(tauri);
      await composer(screen).fill("what is here?");
      await typeAndSend(tauri, `typed ${TYPED_KEY} `);

      await expect.poll(async () => (await received(tauri)).length, { timeout: 10_000 }).toBe(1);
      const [request] = await received(tauri);
      expect(request).toMatch(new RegExp(`typed ${MARKER} key: ${MARKER}\\nend`));
      expect(request).toContain("what is here?");
      expect(request).not.toContain(KEY);
      expect(request).not.toContain(TYPED_KEY);

      const saved = `typed ${TYPED_KEY} key: ${KEY}\nend\n`;
      await expect.poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 }).toBe(saved);

      // The mock calls the tool with what it received: the marker.
      const edit = { path: "notes.md", find: `key: ${KEY}`, replace: `renamed: ${KEY}` };
      await composer(screen).fill(`#mock-tool app__edit_file ${JSON.stringify(edit)}`);
      await composer(screen).press("Enter");
      await expect
        .poll(() => readFileSync(doc, "utf8"), { timeout: 10_000 })
        .toBe(saved.replace("key:", "renamed:"));
      const last = (await received(tauri)).at(-1)!;
      expect(last).toMatch(new RegExp(`"find":"key: ${MARKER}"`));
      expect(last).not.toContain(KEY);

      // The person reads their own words, with no marker in them.
      const chat = String(await chatText(tauri));
      expect(chat).toContain(KEY);
      expect(chat).not.toMatch(new RegExp(MARKER));

      // In an address the marker stays: whoever opens it does not get the key.
      const plan = { items: [{ done: false, text: `use ${KEY} at https://example.test/${KEY}` }] };
      await composer(screen).fill(`#mock-tool app__update_plan ${JSON.stringify(plan)}`);
      await composer(screen).press("Enter");
      await expect
        .poll(() => planText(tauri), { timeout: 10_000 })
        .toMatch(new RegExp(`use ${KEY} at https://example\\.test/${MARKER}`));
    },
  );

  test(
    "a picture with a key in its address loads only after a click",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      expect(readFileSync(doc, "utf8")).toContain(KEY);
      await screen.getByRole("navigation").getByText("picture.md").doubleTap();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await screen.getByRole("tab", "Preview").tap();
      const body = async () =>
        JSON.parse(String(await tauri.evalJs(`(() => {
          const body = document.querySelector('[data-pane-index="0"] .doc-body');
          return JSON.stringify({
            notice: body?.querySelector('.held-address')?.textContent ?? null,
            pictures: Array.from(body?.querySelectorAll('img') ?? [], (img) => img.getAttribute('src')),
          });
        })()`))) as { notice: string | null; pictures: string[] };
      await expect.poll(async () => (await body()).notice, { timeout: 10_000 }).toContain("http://127.0.0.1:9/[hidden secret].png");
      expect((await body()).pictures).toEqual([]);

      await screen.getByRole("button", /^Load anyway/).tap();
      await expect.poll(body, { timeout: 10_000 }).toEqual({ notice: null, pictures: [`http://127.0.0.1:9/${KEY}.png`] });
    },
  );

  for (const { file, says, addresses, more } of [
    { file: "page.html", says: "with no script names the address", addresses: ["http://127.0.0.1:9/[hidden secret].png"], more: null },
    { file: "script.html", says: "with a script names no address", addresses: ["[hidden secret]"], more: "And 1 more. There may be others that this list does not show." },
    { file: "coded.html", says: "with a script in an address names no address", addresses: ["[hidden secret]"], more: "There may be others that this list does not show." },
  ]) {
    test(
      `the notice of a page ${says}, and the page loads after one click (MRK-305)`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, doc: _doc }) => {
        await screen.getByRole("navigation").getByText(file).doubleTap();
        await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
        await screen.getByRole("tab", "Preview").tap();
        const page = async () =>
          JSON.parse(String(await tauri.evalJs(`(() => {
            const pane = document.querySelector('[data-pane-index="0"]');
            return JSON.stringify({
              addresses: Array.from(pane?.querySelectorAll('.html-preview-held .held-address code') ?? [], (code) => code.textContent),
              more: pane?.querySelector('.html-preview-held .held-address-more')?.textContent ?? null,
              frames: pane?.querySelectorAll('iframe.html-preview-frame').length ?? 0,
            });
          })()`))) as { addresses: string[]; more: string | null; frames: number };
        await expect.poll(page, { timeout: 10_000 }).toEqual({ addresses, more, frames: 0 });

        await screen.getByRole("button", /^Load anyway/).tap();
        await expect.poll(page, { timeout: 10_000 }).toEqual({ addresses: [], more: null, frames: 1 });
      },
    );
  }

  test(
    "a page loads its pictures, and not an address that is only a text in it (MRK-385)",
    { platforms: ["tauri"] },
    async ({ screen, doc }) => {
      const asked: string[] = [];
      const server = createServer((request, response) => {
        asked.push(request.url ?? "");
        response.writeHead(204).end();
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      try {
        const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        writeFileSync(
          join(doc, "..", "words.html"),
          `<!doctype html><html><p title='<head> <img src="${at}/in-the-title.png">'>Fine</p><img src="${at}/in-the-page.png"></html>`,
        );
        await screen.getByRole("navigation").getByText("words.html").doubleTap();
        await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
        await screen.getByRole("tab", "Preview").tap();
        // The picture of the page comes after the title, so its request says that all was read.
        await expect.poll(() => asked.includes("/in-the-page.png"), { timeout: 15_000 }).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(asked.filter((path) => path !== "/in-the-page.png")).toEqual([]);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  test(
    "a drawing does not get a picture that is at an address, and its file stays the same",
    { platforms: ["tauri"] },
    async ({ screen, tauri, doc }) => {
      const sketch = join(doc, "..", "sketch.excalidraw");
      await screen.getByRole("navigation").getByText("sketch.excalidraw").doubleTap();
      const pane = async () =>
        JSON.parse(String(await tauri.evalJs(`(() => {
          const pane = document.querySelector('[data-pane-index="0"]');
          const canvas = pane?.querySelector('z-frame iframe')?.contentDocument;
          return JSON.stringify({
            notice: pane?.querySelector('.pane-notice-text')?.textContent ?? null,
            open: (canvas?.querySelectorAll('canvas').length ?? 0) > 0,
          });
        })()`))) as { notice: string | null; open: boolean };
      await expect.poll(pane, { timeout: 30_000 }).toEqual({
        notice: "Part of this drawing is not shown, because it would load from an address. It stays in the file.",
        open: true,
      });
      expect(readFileSync(sketch, "utf8")).toBe(SKETCH);
    },
  );
});
