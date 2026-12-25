// MRK-291 — an exported document comes out whole.
//
// The last one or two paragraphs of a long text were not on the paper, and in
// Edit the paper was blank, with no notice. The app's page is taken at the
// moment the app asks the system to print it, and is printed to a file
// (support/paper.ts). The style rules by themselves are in
// packages/ui/src/styles/print.vtest.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { printedPages } from "./support/paper.ts";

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
        await expect(screen.getByRole("tab", mode, { exact: true })).toHaveAttribute("aria-selected", "true");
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
