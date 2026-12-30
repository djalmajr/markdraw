// A file asked from outside the app: the `open-file` event is the half a
// second start and the macOS Finder event both take (the Rust side keeps
// the same paths until a page opens them, files_to_open.rs). These tests
// emit that event, as a person opening a file with Markdraw does, and
// check the page opens it the way the tree does — or says why not.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";

type Tauri = TauriFixtures["tauri"];
type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "open-from-outside");

const SKETCH = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "e2e",
  elements: [],
  files: {},
});

/** Keeps the text of every notice that comes up, also of the ones that left. */
const KEEP = `(() => {
  window.__notices = [];
  new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      if (!(node instanceof Element)) continue;
      const notices = node.matches('[data-slot="toast"]') ? [node] : [...node.querySelectorAll('[data-slot="toast"]')];
      for (const notice of notices) window.__notices.push(notice.textContent);
    }
  }).observe(document.body, { childList: true, subtree: true });
  return "kept";
})()`;

const told = async (tauri: Tauri) =>
  (JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__notices)`))) as string[]);

/** Dispatches a synthetic HTML5 drop on the window, as a file manager's
 *  drag arrives on Linux (folder-drop-html5.e2e.ts). */
async function dispatchHtml5Drop(tauri: Tauri, uriList: string): Promise<void> {
  await tauri.evalJs(
    `(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["<h1>Outside page</h1>"], "page.html"));
      dt.setData("text/uri-list", ${JSON.stringify(uriList)});
      const init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 10, clientY: 10 };
      for (const type of ['dragenter', 'dragover', 'drop']) {
        document.body.dispatchEvent(new DragEvent(type, init));
      }
      return 'dropped';
    })()`,
  );
}

const test = base.extend<{ root: string }>({
  root: async ({ app }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    writeFileSync(join(root, "page.html"), "<!doctype html><h1>Outside page</h1><p>from outside the app</p>");
    writeFileSync(join(root, "sketch.excalidraw"), SKETCH);
    writeFileSync(join(root, "notes.md"), "# Outside notes\n");
    writeFileSync(join(root, "refused.bin"), "not a file Markdraw opens");
    try {
      await app.clearState();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("open-from-outside: a file asked from outside opens as from the tree", () => {
  test(
    "open-from-outside: an .html opened from outside opens its folder and shows in the preview",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      await tauri.emit("open-file", join(root, "page.html"));
      await expect(fileTabs(screen, "page.html")).toHaveCount(1);
      await expect(screen.getByRole("navigation").getByText("page.html")).toBeVisible();
    },
  );

  test(
    "open-from-outside: a folder opens as a workspace",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      mkdirSync(join(root, "inside"));
      writeFileSync(join(root, "inside", "deep.md"), "# Deep\n");
      await tauri.emit("open-file", join(root, "inside"));
      const tree = screen.getByRole("navigation");
      await expect(tree.getByText("deep.md")).toBeVisible();
      await expect(tree.getByText("notes.md")).toHaveCount(0);
    },
  );

  test(
    "open-from-outside: an .excalidraw opened from outside opens as a drawing",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      await tauri.emit("open-file", join(root, "sketch.excalidraw"));
      await expect(fileTabs(screen, "sketch.excalidraw")).toHaveCount(1);
    },
  );

  // The folder that opens for it makes a page on the screen draw itself again.
  for (const shown of ["page.html", "notes.md", "sketch.excalidraw"]) {
    test(
      `open-from-outside: with ${shown} on the screen, a file of a folder that is not open opens`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, root }) => {
        const other = mkdtempSync(join(TMP_BASE, "other-"));
        try {
          writeFileSync(join(other, "far.md"), "# Far away\n");
          await tauri.emit("open-file", join(root, shown));
          await expect(fileTabs(screen, shown)).toHaveCount(1);
          if (shown === "page.html") await expect.poll(() => tauri.evalJs(`[...document.querySelectorAll("iframe")].some((el) => el.getClientRects().length > 0)`)).toBe(true);
          await tauri.emit("open-file", join(other, "far.md"));
          await expect(fileTabs(screen, "far.md")).toHaveCount(1);
          await expect(screen.getByRole("heading", "Far away")).toBeVisible();
        } finally {
          rmSync(other, { recursive: true, force: true });
        }
      },
    );
  }

  test(
    "open-from-outside: files that are asked for together all stay, each in its own folder",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const other = mkdtempSync(join(TMP_BASE, "other-"));
      try {
        writeFileSync(join(other, "far.md"), "# Far away\n");
        writeFileSync(join(other, "far.html"), "<!doctype html><h1>Far page</h1>");
        const asked = [join(root, "page.html"), join(other, "far.html"), join(root, "notes.md"), join(root, "sketch.excalidraw"), join(other, "far.md")];
        for (const path of asked) await tauri.emit("open-file", path);
        for (const name of ["page.html", "far.html", "notes.md", "sketch.excalidraw", "far.md"]) await expect(fileTabs(screen, name)).toHaveCount(1);
        await expect(screen.getByRole("heading", "Far away")).toBeVisible();
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    },
  );

  test(
    "open-from-outside: a file that does not open says why, and does not stop the next one",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      const toldOnce = (text: string) =>
        expect.poll(() => told(tauri).then((notices) => notices.filter((notice) => notice.includes(text))), { timeout: 10_000 }).toHaveLength(1);
      expect(await tauri.evalJs(KEEP)).toBe("kept");
      // Only the documents, as the tree then lists. With "Show All Files" every type opens.
      await tauri.emit("open-file", join(root, "notes.md"));
      await expect(fileTabs(screen, "notes.md")).toHaveCount(1);
      const options = screen.getByRole("button", /tree options/i);
      await options.tap();
      await screen.getByRole("menuitemcheckbox").filter({ hasText: /show all files/i }).tap();
      await options.tap();
      await expect(screen.getByRole("navigation").getByText("refused.bin")).toBeHidden();

      await tauri.emit("open-file", join(root, "refused.bin"));
      await toldOnce("Markdraw does not open this type of file: refused.bin");
      await tauri.emit("open-file", join(root, "gone.md"));
      await toldOnce("gone.md");
      await tauri.emit("open-file", join(root, "refused.bin"));
      await tauri.emit("open-file", join(root, "page.html"));
      await expect(fileTabs(screen, "page.html")).toHaveCount(1);
      await expect(fileTabs(screen, "refused.bin")).toHaveCount(0);
      await expect(fileTabs(screen, "gone.md")).toHaveCount(0);
    },
  );

  test(
    "open-from-outside: an .html dropped on the window opens its folder and shows in the preview",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      await dispatchHtml5Drop(tauri, `file://${encodeURI(join(root, "page.html"))}`);
      await expect(fileTabs(screen, "page.html")).toHaveCount(1);
      await expect(screen.getByRole("navigation").getByText("page.html")).toBeVisible();
    },
  );
});
