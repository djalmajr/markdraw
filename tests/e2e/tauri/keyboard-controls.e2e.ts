// The controls of the window by the keyboard alone (MRK-201, MRK-94) and the
// id of a new MCP server (MRK-247). The keys are KeyboardEvents sent by the
// page, because the engine refuses Space on what is not a button; the order of
// Tab in the real window is not proved here.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `keys-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Sends a key to the element with the focus and answers whether the default
 *  action of the key (the click of a button) is still allowed. */
const key = (name: string) =>
  `String(document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true })))`;
const focus = (selector: string) =>
  `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); return String(document.activeElement === el); })()`;
const FOCUSED = `(() => { const el = document.activeElement; return el ? (el.getAttribute('aria-label') || el.textContent || '').trim() : ''; })()`;

describe("the controls of the window by the keyboard", () => {
  test(
    "Enter and Space on Tree options leave the open file alone",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();
      await nav.press("ArrowDown");
      const tabs = `String(document.querySelectorAll('[data-tab-id]').length) + document.querySelector('.doc-body').textContent.slice(0, 40)`;
      const before = await tauri.evalJs(tabs);

      expect(await tauri.evalJs(focus(".file-tree-levels"))).toBe("true");
      expect(await tauri.evalJs(key("Enter"))).toBe("true");
      expect(await tauri.evalJs(key(" "))).toBe("true");
      await screen.getByRole("button", "Tree options").press("Enter");
      const menu = screen.getByRole("menu");
      await expect(menu).toBeVisible();
      await menu.press("Escape");
      await expect(menu).toBeHidden();
      expect(await tauri.evalJs(tabs)).toBe(before);
    },
  );

  test(
    "the arrows move the tabs of Settings and the options of Indexing",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").press("Control+,");
      const dialog = screen.getByRole("alertdialog");
      await dialog.getByRole("tab", "MCP servers").tap();
      await dialog.getByRole("tab", "MCP servers").press("ArrowDown");
      await expect.poll(async () => String(await tauri.evalJs(FOCUSED)), { timeout: 10_000 }).toBe("Skills");
      await dialog.getByRole("tab", "Skills").press("ArrowDown");
      await expect(dialog.getByRole("radiogroup", "Workspace indexing")).toBeVisible();

      await dialog.getByRole("radio", "Fast").press("ArrowUp");
      await expect
        .poll(async () => String(await tauri.evalJs(
          `document.activeElement.getAttribute('role') + ' ' + document.activeElement.getAttribute('aria-checked') + ' ' + document.activeElement.querySelector('.settings-tier-title')?.textContent`,
        )), { timeout: 10_000 })
        .toBe("radio true Off");
    },
  );

  test(
    "About opened by the command palette gives the focus back to the tree",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.tap();
      await nav.press("Control+Shift+p");
      const input = screen.getByRole("combobox");
      await input.fill("About");
      await input.press("Enter");
      const dialog = screen.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await dialog.press("Escape");
      await expect(dialog).toBeHidden();
      await expect
        .poll(async () => String(await tauri.evalJs(`String(document.activeElement.matches('nav.file-tree'))`)), { timeout: 10_000 })
        .toBe("true");
    },
  );

  test(
    "a new MCP server with an id that exists is refused at the field",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      // The list is kept on the disk: a test that fails halfway must not leave its
      // server to the next run.
      const removeServer = () => tauri.evalJs(`(async () => {
        const { invoke } = window.__TAURI_INTERNALS__;
        const config = JSON.parse((await invoke('ai_read_config')) || '{}');
        if (!config.mcp?.some((server) => server.id === 'keys-e2e')) return 'nothing';
        await invoke('ai_write_config', { contents: JSON.stringify({ ...config, mcp: config.mcp.filter((server) => server.id !== 'keys-e2e') }) });
        return 'removed';
      })()`);
      // The card comes after four turns at the disk, which a busy computer makes slow.
      const SAVED = { timeout: 20_000 };
      try {
        await screen.getByRole("navigation").press("Control+,");
        const dialog = screen.getByRole("alertdialog");
        await dialog.getByRole("tab", "MCP servers").tap();
        const add = async (command: string) => {
          await dialog.getByRole("button", /New MCP Server/).tap();
          await dialog.getByRole("textbox", "ID").fill("keys-e2e");
          await dialog.getByRole("textbox", "Command").fill(command);
        };
        await add("true");
        await dialog.getByRole("button", "Add server").tap();
        await expect(dialog.getByRole("group", "keys-e2e")).toBeVisible(SAVED);

        await add("false");
        await expect(dialog.getByText("A server with this ID already exists. Choose another ID.")).toBeVisible();
        await expect(dialog.getByRole("button", "Add server")).toBeDisabled();
        await dialog.getByRole("button", "Back").tap();
        await expect(dialog.getByRole("group", "keys-e2e").getByText("true")).toBeVisible();
        await dialog.getByRole("group", "keys-e2e").getByRole("button", "Remove").tap();
        await expect(dialog.getByRole("group", "keys-e2e")).toBeHidden(SAVED);
      } finally {
        await removeServer();
      }
    },
  );

  test(
    "Copy in the menu of a row, then Ctrl+V in the tree, pastes a copy",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      expect(await tauri.evalJs(focus('.tree-item[data-path="notes.md"] .tree-item-more'))).toBe("true");
      const more = `document.querySelector('.tree-item[data-path="notes.md"] .tree-item-more').click(); 'open'`;
      await tauri.evalJs(more);
      const copy = screen.getByRole("menu").getByRole("menuitem", /^Copy Ctrl\+C/);
      await copy.press("Enter");
      await expect(copy).toBeHidden();
      await expect
        .poll(async () => String(await tauri.evalJs(
          `String(document.activeElement.matches('nav.file-tree')) + ' ' + document.querySelector('.tree-item.focused')?.dataset.path`,
        )), { timeout: 10_000 })
        .toBe("true notes.md");
      const files = `String(document.querySelectorAll('.tree-item[data-path^="notes"]').length)`;
      const before = Number(await tauri.evalJs(files));
      await nav.press("Control+v");
      await expect.poll(async () => Number(await tauri.evalJs(files)), { timeout: 10_000 }).toBe(before + 1);
    },
  );

  test(
    "one click on the composer closes Chat mode and leaves the focus there",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Chat mode").tap();
      const build = screen.getByRole("menuitemradio", { name: /^Build$/ });
      await expect(build).toBeVisible();
      await screen.getByPlaceholder(/^Ask/).tap();
      await expect(build).toBeHidden();
      await expect
        .poll(async () => String(await tauri.evalJs(`document.activeElement.tagName + ' ' + String(!!document.activeElement.closest('.ai-panel'))`)), { timeout: 10_000 })
        .toBe("TEXTAREA true");
    },
  );

  test(
    "a click outside Quick Open gives the focus back to the tree",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.tap();
      await nav.press("Control+p");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();
      await tauri.evalJs(
        `document.querySelector('.quick-open-backdrop').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 2, clientY: 2 })); 'pressed'`,
      );
      await expect(input).toBeHidden();
      await expect
        .poll(async () => String(await tauri.evalJs(`String(document.activeElement.matches('nav.file-tree'))`)), { timeout: 10_000 })
        .toBe("true");
    },
  );

  test(
    "the help shows the recorded keys, and F11 is refused",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.press("Control+,");
      const dialog = screen.getByRole("alertdialog");
      await dialog.getByRole("tab", "Keybindings").tap();
      const recorder = dialog.getByRole("button", { name: /press a key/i });

      await dialog.getByRole("button", "Open AI chat Ctrl+L").tap();
      await recorder.press("F11");
      await expect(dialog.getByText(/^Already used by “Toggle Reader/)).toBeVisible();
      await expect(dialog.getByRole("button", "Use here Open AI chat")).toBeHidden();
      await dialog.getByRole("button", "Cancel Open AI chat").tap();

      await dialog.getByRole("button", "Open AI chat Ctrl+L").tap();
      await recorder.press("Control+j");
      await expect(dialog.getByRole("button", "Open AI chat Ctrl+J")).toBeVisible();
      await dialog.press("Escape");
      await expect(dialog).toBeHidden();
      await nav.press("Control+/");
      const help = screen.getByRole("dialog", "Keyboard shortcuts");
      await expect(help).toBeVisible();
      await expect
        .poll(async () => String(await tauri.evalJs(
          `Array.from(document.querySelectorAll('.shortcuts-help-row')).filter((row) => row.querySelector('.shortcuts-help-desc').textContent.trim() === 'Open AI chat').map((row) => row.querySelector('.shortcuts-help-keys').textContent.trim()).join(' | ')`,
        )), { timeout: 10_000 })
        .toBe("Ctrl+J");
    },
  );
});
