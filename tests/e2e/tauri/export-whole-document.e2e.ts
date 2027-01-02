// MRK-291 — an exported document comes out whole.
//
// The last one or two paragraphs of a long text were not on the paper, and in
// Edit the paper was blank, with no notice. The app's page is taken at the
// moment the app asks the system to print it, and is printed to a file
// (support/paper.ts). The style rules by themselves are in
// packages/ui/src/styles/print.vtest.ts.
//
// MRK-298 and MRK-297 — it has the text of now, in light colours, and a .html
// file is printed by its own frame.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { colorsOnPaper, printedPages } from "./support/paper.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua";
const PARAGRAPHS = Array.from({ length: 100 }, (_, i) => `P${i} ${WORDS} P${i}z`);

const test = base.extend<{ workspace: string }>({
  workspace: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "e2e", `mrk291-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "long.md"), PARAGRAPHS.join("\n\n"));
    writeFileSync(join(root, "short.md"), "the old text");
    writeFileSync(join(root, "page.html"), "<!doctype html><title>page</title><p>the page</p>");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("long.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Takes the place of the print dialog, once: keeps the page as it is at that
 *  moment. The app's commands travel through the webview's own `fetch`. */
const takeThePaper = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(
    `(() => {
      const original = window.fetch;
      window.__mrk291Paper = undefined;
      window.fetch = (input, init) => {
        if (!String(input?.url ?? input).endsWith('/print_webview')) return original.call(window, input, init);
        window.fetch = original;
        window.__mrk291Paper = document.documentElement.outerHTML;
        return Promise.resolve(new Response('null', { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
      };
      return 'waiting';
    })()`,
  );

/** The page that was taken, in pieces: it carries every style sheet of the app. */
async function paper(tauri: TauriFixtures["tauri"]): Promise<string> {
  const size = () => tauri.evalJs(`(() => window.__mrk291Paper?.length ?? 0)()`).then(Number);
  await expect.poll(size, { timeout: 10_000 }).toBeGreaterThan(0);
  const length = await size();
  const piece = 100_000;
  let html = "";
  for (let at = 0; at < length; at += piece) {
    html += String(await tauri.evalJs(`(() => window.__mrk291Paper.slice(${at}, ${at + piece}))()`));
  }
  expect(html.length).toBe(length);
  return html;
}

describe("export-pdf: the whole document is on the paper (MRK-291)", () => {
  test(
    "export-pdf: 100 paragraphs are printed, each one once and in order, from the preview and from Edit",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace: _workspace }) => {
      const expected = PARAGRAPHS.join(" ").split(" ");
      await screen.getByRole("navigation").getByText("long.md").tap();
      await expect(screen.getByRole("article").getByText(/^P0 lorem/)).toBeVisible();

      for (const mode of ["Preview", "Edit"]) {
        await screen.getByRole("banner").getByRole("tab", mode, { exact: true }).tap();
        await expect(screen.getByRole("tab", mode, { exact: true })).toBeSelected();
        await takeThePaper(tauri);
        await screen.getByRole("button", "Menu").tap();
        await screen.getByRole("menuitem", "Export PDF").tap();
        const pages = await printedPages(await paper(tauri));
        // Nothing missing, and nothing of the window: not one word more.
        expect(pages.flat()).toEqual(expected);
        expect(pages.filter((words) => words.length === 0)).toEqual([]);
      }
    },
  );
});

describe("export-pdf: what is wider than the sheet (MRK-299)", () => {
  test(
    "export-pdf: a big formula and a long path fit their columns, the words beside them are whole, and the screen stays as it was",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      const terms = Array.from({ length: 40 }, (_, i) => `d_{${i + 10}}`).join("+");
      const path = "packages_ui_src_components_preview_very_long_folder_name_another_folder_name_create_preview_document_state";
      writeFileSync(join(workspace, "wide.md"), [
        "Start of the document",
        `$$\\frac{${terms}}{2}$$`,
        "| Name | Meaning | Formula | File | Unit |\n|---|---|---|---|---|",
      ].join("\n\n") + `\n| average | arithmetic | $\\frac{${terms}}{2}$ | ${path} | seconds |\n\nEnd of the document\n`);
      await screen.getByRole("navigation").getByText("wide.md").tap();
      await expect(screen.getByRole("article").getByText("End of the document")).toBeVisible();
      const scrolled = () => tauri.evalJs("(() => document.querySelector('article.doc-body .table-wrapper').scrollLeft)()").then(Number);
      await tauri.evalJs("(() => { document.querySelector('article.doc-body .table-wrapper').scrollLeft = 120; })()");
      expect(await scrolled()).toBe(120);

      await takeThePaper(tauri);
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", "Export PDF").tap();
      const words = (await printedPages(await paper(tauri))).flat();
      for (const word of ["Start", "Name", "Meaning", "Formula", "File", "Unit", "average", "arithmetic", "seconds", "End"]) expect(words).toContain(word);
      const text = words.join("");
      expect(text.replace(/[^a-z_]/g, "")).toContain(path);
      // The first and the last term of each of the two.
      for (const term of ["10", "49"]) expect(text.split(term)).toHaveLength(3);
      expect(await scrolled()).toBe(120);
    },
  );
});

describe("export-pdf: the document is ready when it is printed (MRK-298)", () => {
  test(
    "export-pdf: the text typed just before is on the paper",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace: _workspace }) => {
      await screen.getByRole("navigation").getByText("short.md").tap();
      // The modes are off until the file is read.
      await expect(screen.getByRole("article").getByText("the old text")).toBeVisible();
      await screen.getByRole("banner").getByRole("tab", "Edit & Preview", { exact: true }).tap();
      await expect(screen.getByRole("article").getByText("the old text")).toBeVisible();
      // The editor comes a moment after the mode changed.
      await expect.poll(() => tauri.evalJs(
        `!!document.querySelector('[data-pane-index="0"] .cm-content')?.textContent.includes('the old text')`,
      )).toBe(true);
      await takeThePaper(tauri);
      // In one go: a tap of the test takes longer than the preview to follow.
      await tauri.evalJs(
        `(() => {
          const press = (el) => ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) =>
            el.dispatchEvent(new (type.startsWith('p') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, ...(type.startsWith('p') ? { pointerType: 'mouse' } : {}) })));
          const pane = document.querySelector('[data-pane-index="0"]');
          pane.querySelector('.cm-content').focus();
          getSelection().collapse(pane.querySelector('.cm-line'), 0);
          if (!document.execCommand('insertText', false, 'typed ')) throw new Error('nothing was typed');
          press(document.querySelector('.toolbar button[aria-label="Menu"]'));
          const look = setInterval(() => {
            const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => /Export PDF/.test(el.textContent));
            if (item) { clearInterval(look); press(item); }
          }, 5);
          return 'asked';
        })()`,
      );
      expect((await printedPages(await paper(tauri))).flat()).toEqual("typed the old text".split(" "));
    },
  );

  test(
    "export-pdf: in the dark theme the paper is light, and the screen stays dark",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace: _workspace }) => {
      const dark = (on: boolean) => tauri.evalJs(`(() => { document.documentElement.classList.toggle('dark', ${on}); return 'set'; })()`);
      await screen.getByRole("navigation").getByText("short.md").tap();
      await expect(screen.getByRole("article").getByText("the old text")).toBeVisible();
      await dark(true);
      try {
        await takeThePaper(tauri);
        await screen.getByRole("button", "Menu").tap();
        await screen.getByRole("menuitem", "Export PDF").tap();
        const html = await paper(tauri);
        expect(html).toMatch(/^<html[^>]*class="[^"]*\bdark\b/);
        // `--foreground` of the light theme, on white.
        expect(await colorsOnPaper(html)).toEqual({ text: "rgb(9, 9, 11)", paper: "rgb(255, 255, 255)" });
      } finally {
        await dark(false);
      }
    },
  );
});

/** The last message to the frame, the one that opens the dialog of the system, stops
 *  here, once. It keeps what the page said to the app until then. */
const stopThePrint = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(
    `(() => {
      const Original = window.MessageChannel;
      window.__mrk297Asked = '';
      window.MessageChannel = function () {
        window.MessageChannel = Original;
        const channel = new Original();
        const post = channel.port1.postMessage.bind(channel.port1);
        channel.port1.postMessage = (message) => {
          if (message !== 'print') return post(message);
          window.__mrk308AtPrint = (window.__mrk308Said ?? []).join();
          window.__mrk297Asked = 'print';
        };
        return channel;
      };
      return 'waiting';
    })()`,
  );

describe("export-pdf: a .html file in the preview (MRK-297)", () => {
  test(
    "export-pdf: the page answers from its frame, and it is the one asked to print",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace: _workspace }) => {
      await screen.getByRole("navigation").getByText("page.html").tap();
      const ready = () => tauri.evalJs(`(() => String(!!document.querySelector('iframe.html-preview-frame[data-ready]')))()`).then(String);
      await expect.poll(ready, { timeout: 20_000 }).toBe("true");
      await takeThePaper(tauri);
      await stopThePrint(tauri);
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", "Export PDF").tap();
      await expect.poll(() => tauri.evalJs(`(() => window.__mrk297Asked)()`).then(String), { timeout: 10_000 }).toBe("print");
      expect(String(await tauri.evalJs(`(() => String(window.__mrk291Paper === undefined))()`))).toBe("true");
    },
  );

  test(
    "export-pdf: an image far below, which the page did not load yet, is there when it is printed (MRK-308)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      writeFileSync(join(workspace, "far.svg"), "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>");
      writeFileSync(
        join(workspace, "far.html"),
        `<!doctype html><p>top</p><div style="height: 20000px"></div><img loading="lazy" src="far.svg" onload="parent.postMessage('far image', '*')">`,
      );
      const said = () => tauri.evalJs(`(() => window.__mrk308Said.join())()`).then(String);
      await tauri.evalJs(
        `(() => {
          window.__mrk308Said = [];
          window.addEventListener('message', (event) => { if (event.data === 'far image') window.__mrk308Said.push(event.data); });
          return 'listening';
        })()`,
      );
      await screen.getByRole("navigation").getByText("far.html").tap();
      const ready = () => tauri.evalJs(`(() => String(!!document.querySelector('iframe.html-preview-frame[data-ready]')))()`).then(String);
      await expect.poll(ready, { timeout: 20_000 }).toBe("true");
      expect(await said()).toBe("");
      await stopThePrint(tauri);
      await screen.getByRole("button", "Menu").tap();
      await screen.getByRole("menuitem", "Export PDF").tap();
      await expect.poll(() => tauri.evalJs(`(() => window.__mrk297Asked)()`).then(String), { timeout: 10_000 }).toBe("print");
      expect(String(await tauri.evalJs(`(() => window.__mrk308AtPrint)()`))).toBe("far image");
      await expect(screen.getByText(/is not complete on the paper/)).not.toBeVisible();
    },
  );
});
