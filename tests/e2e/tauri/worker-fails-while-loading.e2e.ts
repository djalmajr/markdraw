// MRK-153 — the conversion worker dies while a file loads.
//
// The worker instance itself is not reachable from the page, so the failure
// is injected at the boundary a dead worker triggers: `postMessage` is
// wrapped once, and the handler the converter registered as `onerror` is
// invoked before the message is posted. The converter retries each request
// once on a fresh worker, so a worker that fails once is never seen; a
// worker that fails every time for one document leaves its text in Edit,
// with the error message, and the next document opens whole.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "worker-fails-while-loading");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Fail the first conversion only: the retry on a new worker must answer. */
const ARM_FAIL_ONCE = `(() => {
  const original = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (msg) {
    if (!window.__workerFailsOnce) return original.call(this, msg);
    window.__workerFailsOnce = false;
    if (typeof this.onerror === 'function') this.onerror(new ErrorEvent('error', { message: 'worker died' }));
    return original.call(this, msg);
  };
  window.__workerFailsOnce = true;
  return 'armed';
})()`;

/** Fail every conversion of notes.md: its two attempts both die. */
const ARM_FAIL_NOTES = `(() => {
  const original = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (msg) {
    const text = String(msg.processedContent ?? msg.fileContent ?? '');
    if (!text.includes('Sample notes')) return original.call(this, msg);
    if (typeof this.onerror === 'function') this.onerror(new ErrorEvent('error', { message: 'worker died' }));
    return original.call(this, msg);
  };
  return 'armed';
})()`;

const hasError = (tauri: TauriFixtures["tauri"]) =>
  tauri.evalJs(`(() => document.querySelector('[data-pane-index="0"]')?.textContent.includes('Error converting file:') ?? false)()`);

const editorHas = (tauri: TauriFixtures["tauri"], text: string) =>
  tauri.evalJs(`(() => Array.from(document.querySelectorAll('[data-pane-index="0"] .cm-line')).some((el) => el.textContent.includes(${JSON.stringify(text)})))()`);

describe("open-file-from-tree: the conversion worker fails while a file loads", () => {
  test(
    "open-file-from-tree: a worker that fails once leaves the document whole, with preview and buttons",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const before = readFileSync(join(wsRoot, "notes.md"), "utf8");
      await tauri.evalJs(ARM_FAIL_ONCE);
      await screen.getByRole("navigation").getByText("notes.md").tap();

      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible({ timeout: 15_000 });
      await expect(fileTabs(screen, "notes.md")).toHaveCount(1);
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await expect.poll(() => hasError(tauri), { timeout: 15_000 }).toBe(false);
      expect(await tauri.evalJs("String(window.__workerFailsOnce)")).toBe("false");
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(before);
    },
  );

  test(
    "open-file-from-tree: a worker that fails every time for one document leaves its text in Edit and the next document whole",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const before = readFileSync(join(wsRoot, "notes.md"), "utf8");
      await tauri.evalJs(ARM_FAIL_NOTES);
      const tree = screen.getByRole("navigation");
      await tree.getByText("notes.md").tap();

      // Both attempts died: the text is in Edit, the buttons are on, the
      // error message is seen, and the file on disk did not change.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled({ timeout: 15_000 });
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled({ timeout: 15_000 });
      await expect.poll(() => hasError(tauri), { timeout: 15_000 }).toBe(true);
      await screen.getByRole("tab", "Edit").tap();
      await expect.poll(() => editorHas(tauri, "Sample notes"), { timeout: 15_000 }).toBe(true);
      expect(readFileSync(join(wsRoot, "notes.md"), "utf8")).toBe(before);

      // The next document converts whole on a new worker.
      await tree.getByText("guide.adoc").tap();
      // It opens in Edit, as the one before.
      await expect.poll(() => editorHas(tauri, "Sample guide"), { timeout: 15_000 }).toBe(true);
      await screen.getByRole("tab", "Preview").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible({ timeout: 15_000 });
      await expect(fileTabs(screen, "guide.adoc")).toHaveCount(1);
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await expect(screen.getByRole("tab", "Edit & Preview")).toBeEnabled();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await expect.poll(() => hasError(tauri), { timeout: 15_000 }).toBe(false);
    },
  );
});
