// MRK-329 and MRK-304: on Windows no key and no menu of the browser loads the app
// again, which would lose the text that is not saved. MRK-393: the keys of the app that
// work from a page do so with the real keyboard too. Only there: the keys and the
// mouse are the real ones of the computer (support/windows-desktop.ts), and the other
// systems have no such keys. In CI: the job "Windows App", with this file in `files`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { WITH_FRAME } from "./support/drawing.ts";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";
import { leftClick, menuAt, pressKeys, sideButtons } from "./support/windows-desktop.ts";
import type { Point } from "./support/windows-desktop.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
type Tauri = TauriFixtures["tauri"];

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "windows-keys-load-nothing-again");

/** For `SendKeys`, and as the page hears it. */
const KEYS = [
  ["{F5}", "f5"],
  ["^{F5}", "ctrl+f5"],
  ["+{F5}", "shift+f5"],
  ["^r", "ctrl+r"],
  ["^+r", "ctrl+shift+r"],
  ["%{LEFT}", "alt+arrowleft"],
  ["%{RIGHT}", "alt+arrowright"],
] as const;
const PRESS = KEYS.map(([key]) => key);
const HEARD = KEYS.map(([, name]) => name);
/** In the tree Ctrl+Shift+R is of the app: it shows the file in the Explorer, which
 *  then has the keyboard. */
const KEYS_OF_TREE = KEYS.filter(([key]) => key !== "^+r");

/** Runs in a page: tells each key and each side button of the mouse to `tell`. */
const LISTEN = `(target, tell) => {
  target.addEventListener("keydown", (e) => {
    if (["Control", "Shift", "Alt"].includes(e.key)) return;
    tell([e.ctrlKey && "ctrl", e.shiftKey && "shift", e.altKey && "alt", e.key.toLowerCase()].filter(Boolean).join("+"));
  }, true);
  target.addEventListener("mouseup", (e) => { if (e.button > 2) tell("button " + e.button); }, true);
}`;

const PAGE = `<!doctype html><title>Page</title>
<body style="margin:0;height:100vh"><h1 style="margin:0;font-size:80px">Some text</h1>
<script>
(${LISTEN})(window, (heard) => parent.postMessage({ heard }, "*"));
addEventListener("message", (e) => { if (e.data === "select") getSelection().selectAllChildren(document.querySelector("h1")); });
</script>`;

const test = base.extend<{ workspace: string }>({
  workspace: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "page.html"), PAGE);
      writeFileSync(join(root, "notes.md"), "# Notes\n");
      writeFileSync(join(root, "sketch.excalidraw"), "");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("page.html")).toBeVisible();
      // Gone when the app is loaded again.
      await tauri.evalJs(`(() => {
        window.heard = [];
        const tell = (heard) => window.heard.push(heard);
        (${LISTEN})(window, tell);
        window.addEventListener("message", (e) => { if (e.data?.heard) tell(e.data.heard); });
        return "listening";
      })()`);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What the pages heard since the app was loaded, or that it was loaded again. */
const heard = (tauri: Tauri) =>
  settled(async () => {
    // Between two pages nobody answers.
    const said = await tauri.evalJs(`(() => JSON.stringify(window.heard ?? "loaded again"))()`).catch(() => `"no answer"`);
    return JSON.parse(String(said)) as string[] | string;
  });

async function open(screen: Screen, name: string) {
  await screen.getByRole("navigation").getByText(name).doubleTap();
  await expect(fileTabs(screen, name)).toHaveCount(1);
}

/** Opens the page and gives two places in it: over its text, and where it is empty. */
async function openPage(screen: Screen, tauri: Tauri): Promise<{ text: Point; empty: Point }> {
  await open(screen, "page.html");
  await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
  await screen.getByRole("tab", "Preview").tap();
  const read = async () =>
    JSON.parse(
      String(
        await tauri.evalJs(`(() => {
          const box = document.querySelector("iframe.html-preview-frame")?.getBoundingClientRect();
          const at = (x, y) => [x, y].map((n) => Math.round(n * devicePixelRatio));
          return JSON.stringify(box && box.width > 0 ? {
            text: at(screenX + box.x + 40, screenY + box.y + 45),
            empty: at(screenX + box.x + box.width / 2, screenY + box.y + box.height * 0.8),
          } : null);
        })()`),
      ),
    ) as { text: Point; empty: Point } | null;
  await expect.poll(read, { timeout: 30_000 }).not.toBeNull();
  return (await settled(read))!;
}

/** Gives the focus to what `find` finds, once it is there. */
const focus = (tauri: Tauri, find: string) =>
  expect
    .poll(
      () =>
        tauri.evalJs(`(() => { const place = ${find}; place?.focus(); return !!place && place.getRootNode().activeElement === place; })()`),
      { timeout: 30_000 },
    )
    .toBe(true);

describe("the keys and the menu of the browser on Windows", () => {
  test(
    "open-media-and-diagram-files: with the focus in a page, its keys and the side buttons of the mouse load nothing again (MRK-329)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      test.skip(process.platform !== "win32", "the real keyboard of Windows");
      void workspace;
      const { empty } = await openPage(screen, tauri);
      await leftClick(empty);
      await pressKeys(PRESS);
      expect(await heard(tauri)).toEqual(HEARD);
      await sideButtons(empty);
      expect(await heard(tauri)).toEqual([...HEARD, "button 3", "button 4"]);
    },
  );

  test(
    "open-media-and-diagram-files: after a click in a page, Ctrl+P and Ctrl+/ are of the app, and Ctrl+W closes nothing (MRK-393)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      test.skip(process.platform !== "win32", "the real keyboard of Windows");
      void workspace;
      const { empty } = await openPage(screen, tauri);
      await leftClick(empty);
      await pressKeys(["^w", "^p"]);
      await expect(screen.getByRole("combobox")).toBeVisible();
      await pressKeys(["{ESC}"]);
      await expect(screen.getByRole("combobox")).toBeHidden();
      await expect(fileTabs(screen, "page.html")).toHaveCount(1);
      await leftClick(empty);
      await pressKeys(["^/"]);
      await expect(screen.getByRole("dialog", "Keyboard shortcuts")).toBeVisible();
    },
  );

  test(
    "edit-save-document: with the focus in the editor, the tree, the chat, a dialog or a drawing, they load nothing again (MRK-329)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      test.skip(process.platform !== "win32", "the real keyboard of Windows");
      void workspace;
      const expected: string[] = [];
      const pressed = async (keys: readonly (typeof KEYS)[number][] = KEYS) => {
        await pressKeys(keys.map(([key]) => key));
        expected.push(...keys.map(([, name]) => name));
        expect(await heard(tauri)).toEqual(expected);
      };
      await open(screen, "notes.md");
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await focus(tauri, `document.querySelector(".cm-content")`);
      await pressed();
      await focus(tauri, `document.querySelector("nav.file-tree")`);
      await pressed(KEYS_OF_TREE);
      await focus(tauri, `document.querySelector(".ai-panel .ai-composer-input")`);
      await pressed();

      await pressKeys(["^/"]);
      expected.push("ctrl+/");
      const help = screen.getByRole("dialog", "Keyboard shortcuts");
      await expect(help).toBeVisible();
      await pressed();
      await expect(help).toBeVisible();
      await pressKeys(["{ESC}"]);
      expected.push("escape");
      await expect(help).toBeHidden();

      await open(screen, "sketch.excalidraw");
      await expect
        .poll(
          () =>
            tauri.evalJs(`(() => { ${WITH_FRAME}
              if (!frame) return "no drawing";
              (${LISTEN})(frame.contentWindow, (heard) => window.heard.push(heard));
              frame.contentWindow.focus();
              frame.contentDocument.querySelector(".excalidraw-container").focus();
              return "in the drawing";
            })()`),
          { timeout: 30_000 },
        )
        .toBe("in the drawing");
      await pressed();
    },
  );

  test(
    "open-media-and-diagram-files: the menu of the right button over a page has no Back, Forward or Refresh, and keeps Copy (MRK-304)",
    { platforms: ["tauri"] },
    async ({ screen, tauri, workspace }) => {
      test.skip(process.platform !== "win32", "the real menu of Windows");
      void workspace;
      const { text, empty } = await openPage(screen, tauri);
      const menu = await menuAt(empty);
      // It did open. The names come with their keys on some versions.
      expect(menu.some((name) => /^Print/.test(name)), menu.join(" | ")).toBe(true);
      expect(menu.filter((name) => /^(Back|Forward|Refresh|Reload)/.test(name))).toEqual([]);

      await tauri.evalJs(`(() => { document.querySelector("iframe.html-preview-frame").contentWindow.postMessage("select", "*"); return "asked"; })()`);
      const ofText = await menuAt(text);
      expect(ofText.some((name) => /^Copy/.test(name)), ofText.join(" | ")).toBe(true);
      expect(await heard(tauri)).not.toBe("loaded again");
    },
  );
});
