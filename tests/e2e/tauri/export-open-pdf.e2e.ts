// MRK-284 — "Export PDF" with a PDF open saves a copy of the file.
//
// It printed the pages as images: the new file lost the text, the links and the
// sharpness. The other cases (cancel, the refusals, the split, the languages) are
// in packages/ui/src/composables/desktop-export-pdf.vtest.ts and in the tests of
// `save_file_copy`, apps/desktop/src-tauri/src/lib.rs.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ dirs: { root: string; outside: string } }>({
  dirs: async ({ app, screen, tauri }, use) => {
    const home = join(PROJECT_ROOT, ".tmp", "e2e", `mrk284-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const root = join(home, "workspace");
    const outside = join(home, "outside");
    cpSync(SAMPLE, root, { recursive: true });
    mkdirSync(outside);
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use({ root, outside });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
});

/** Answers the save dialog of the system, which no test can drive, with `path`,
 *  and keeps what the app asked it. The app's commands travel through the
 *  webview's own `fetch`. */
const answerSaveDialog = (tauri: TauriFixtures["tauri"], path: string) =>
  tauri.evalJs(
    `(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (!String(input?.url ?? input).endsWith('/save_file_dialog')) return original.call(window, input, init);
        window.fetch = original;
        window.__mrk284Asked = String(init?.body);
        return Promise.resolve(new Response(${JSON.stringify(JSON.stringify(path))}, { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
      };
      return 'answering';
    })()`,
  );

describe("export-pdf: a PDF that is open is copied (MRK-284)", () => {
  test(
    "export-pdf: Save a copy… writes the same bytes where the person chooses, and a document still says Export PDF",
    { platforms: ["tauri"] },
    async ({ screen, tauri, dirs }) => {
      const original = join(dirs.root, "media", "sample.pdf");
      const bytes = readFileSync(original);
      const nav = screen.getByRole("navigation");

      await nav.getByText("notes.md").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      await screen.getByRole("button", "Menu").tap();
      await expect(screen.getByRole("menuitem", "Export PDF")).toBeVisible();
      await expect(screen.getByRole("menuitem", "Save a copy…")).toBeHidden();
      await screen.getByRole("menuitem", "Export PDF").press("Escape");
      await expect(screen.getByRole("menuitem", "Export PDF")).toBeHidden();

      await nav.getByText("media").doubleTap();
      await nav.getByText("sample.pdf").tap();
      await expect(screen.getByText(/1 page/)).toBeVisible();

      const target = join(dirs.outside, "my copy.pdf");
      await answerSaveDialog(tauri, target);
      await screen.getByRole("button", "Menu").tap();
      await expect(screen.getByRole("menuitem", "Export PDF")).toBeHidden();
      await screen.getByRole("menuitem", "Save a copy…").tap();

      await expect
        .poll(() => existsSync(target) && readFileSync(target).equals(bytes), { timeout: 10_000 })
        .toBe(true);
      expect(readdirSync(dirs.outside)).toEqual(["my copy.pdf"]);
      expect(readFileSync(original).equals(bytes)).toBe(true);
      expect(JSON.parse(String(await tauri.evalJs(`(() => window.__mrk284Asked)()`)))).toMatchObject({
        defaultDir: join(dirs.root, "media"),
        defaultName: "sample.pdf",
      });
    },
  );
});
