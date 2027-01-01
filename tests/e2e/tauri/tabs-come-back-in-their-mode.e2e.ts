// MRK-395 — each tab comes back in the mode the person left it in, fixed or temporary as it
// was. The orders of the folders and the session fields are in
// packages/ui/src/composables/create-pane-store.test.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "tabs-come-back-in-their-mode");
const FILES = ["temp.md", "preview.md", "split.md", "edit.md"];

const test = base.extend<{ root: string }>({
  root: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      for (const name of FILES) writeFileSync(join(root, name), `# Text of ${name.replace(/\.md$/, "")}\n`);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("edit.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The tabs of the bar: "*" is the one on the screen, "~" the one with the name in italic. */
const tabs = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`[...document.querySelectorAll('.tab-bar-item')].map((el) =>
    (el.classList.contains('tab-bar-item-active') ? '*' : '')
    + (el.dataset.preview === 'true' ? '~' : '')
    + el.getAttribute('aria-label'))`) as Promise<string[]>;

/** Where the person sees `text`: in the editor, in the preview or in both. */
const parts = (tauri: TauriFixtures["tauri"], text: string) =>
  tauri.evalJs(`(() => {
    const shown = (el) => el !== null && el.textContent.includes(${JSON.stringify(text)}) && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    const seen = [];
    if (shown(document.querySelector('[data-pane-index="0"] .cm-content'))) seen.push('editor');
    if (shown(document.querySelector('article.doc-body'))) seen.push('preview');
    return seen.join('+') || 'nothing';
  })()`) as Promise<string>;

const savedTabs = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`JSON.parse(localStorage.getItem('markdraw-tab-session-pane-0') ?? '{"tabs":[]}')
    .tabs.map((t) => [t.fileName, t.editorMode, t.isPinned])`) as Promise<[string, string, boolean][]>;

const clickTab = (tauri: TauriFixtures["tauri"], name: string) =>
  tauri.evalJs(`(() => { const el = document.querySelector('.tab-bar-item[aria-label="${name}"]');
    if (!el) throw new Error('no tab ${name}'); el.click(); return 'activated'; })()`);

describe("close-and-reopen-tab: each tab comes back in its mode, fixed or temporary as it was (MRK-395)", () => {
  test(
    "close-and-reopen-tab: the Edit, Split and Preview tabs and the temporary one come back as the person left them",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      void root;
      const nav = screen.getByRole("navigation");
      const choose = async (mode: string) => {
        await screen.getByRole("tab", mode, { exact: true }).tap();
        await expect(screen.getByRole("tab", mode, { exact: true })).toBeSelected();
      };
      for (const [name, mode] of [["preview.md", "Preview"], ["split.md", "Edit & Preview"], ["edit.md", "Preview"]] as const) {
        await nav.getByText(name, { exact: true }).doubleTap();
        await choose(mode);
      }
      // Last: a double click takes the place of the temporary tab.
      await nav.getByText("temp.md", { exact: true }).tap();
      await expect(screen.getByRole("heading", "Text of temp")).toBeVisible();
      await choose("Preview");
      await clickTab(tauri, "edit.md");
      await expect(screen.getByRole("heading", "Text of edit")).toBeVisible();
      await choose("Edit");
      // The Edit tab is on the screen and its mode was the last thing changed: it must reach
      // the session with that mode, with no other action to carry it there.
      await expect.poll(() => savedTabs(tauri), { timeout: 20_000 }).toEqual([
        ["preview.md", "preview", true],
        ["split.md", "split", true],
        ["edit.md", "edit", true],
        ["temp.md", "preview", false],
      ]);

      await tauri.evalJs(`window.__mrk395BeforeReload = true; setTimeout(() => location.reload(), 0); 'reloading'`);
      await expect.poll(
        async () => {
          try {
            return await tauri.evalJs(`String(window.__mrk395BeforeReload !== true && typeof window.__DEV__ === 'object')`);
          } catch {
            return "loading";
          }
        },
        { timeout: 20_000 },
      ).toBe("true");

      // None is lost, the order stays, and only the one that was temporary keeps the italic name.
      expect(await settled(() => tabs(tauri))).toEqual(["preview.md", "split.md", "*edit.md", "~temp.md"]);
      expect(await tauri.evalJs(`getComputedStyle(document.querySelector('.tab-bar-item[aria-label="temp.md"] .tab-bar-item-name')).fontStyle`)).toBe("italic");

      // Each mode is what the person sees once the tab is on the screen, after its text loads.
      await expect.poll(() => parts(tauri, "Text of edit"), { timeout: 10_000 }).toBe("editor");
      for (const [name, seen] of [["preview.md", "preview"], ["split.md", "editor+preview"], ["edit.md", "editor"]] as const) {
        await clickTab(tauri, name);
        await expect.poll(() => tabs(tauri), { timeout: 10_000 }).toContain(`*${name}`);
        expect(await settled(() => parts(tauri, `Text of ${name.replace(/\.md$/, "")}`))).toBe(seen);
      }
    },
  );
});
