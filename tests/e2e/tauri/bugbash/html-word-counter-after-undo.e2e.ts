// Bugbash OM3 (open-media-and-diagram-files explore triage, 2026-12-16,
// phase 1 static): after typing "x" and Undo in probe.html (7-word
// document), the status footer read "2 words". Verdict: app defect,
// mechanism measured statically. The loader keeps html() empty for
// .html files (isSupportedFile is md/adoc only;
// apps/desktop/src/lib/file-loader.ts, the `!isSupportedFile` early
// return), so the counter counts the raw editor text (readingMetrics
// in packages/ui/src/composables/create-app-state.ts). But every edit
// goes through debouncedConvert -> convertWith, which routes any
// non-markdown path to convertAdoc — and convertAdoc of
// "# Probe heading\nHello from the probe file." yields only
// "<h1>Probe heading</h1>" (2 words, measured with bun against
// packages/core/src/asciidoc.ts). Once that conversion lands
// (300ms debounce), readingMetrics counts the mangled HTML instead
// of the document. Expected failure until html (and other
// non-document) files skip the edit conversion, as the loader does.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably the
// unnamed CodeMirror textbox position).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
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
      "bugbash",
      `bd-om3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// The workspace-actions button sits in a hover-reveal wrapper
// (resting opacity 0, .workspace-root-actions in index.css); see
// openRowMenu above for why a locator cannot tap it.
async function openWorkspaceMenu(
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.workspace-root-btn'); if (!(b instanceof HTMLElement)) throw new Error('workspace actions button not found'); b.focus(); const seq = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']; for (const t of seq) { const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent; b.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true })); } return 'opened'; })()`,
  );
}

describe("bugbash OM3 html word counter after undo", () => {
  test(
    "the counter keeps counting the html document after an edit + undo",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OM3 app defect: editing an .html file runs it through the AsciiDoc converter, whose output drops all but the title, so the word counter reads the converted fragment (2 words) instead of the document (7)",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openWorkspaceMenu(tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();
      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("probe.html");
      await input.press("Enter");
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      // Unnamed CodeMirror textbox; phase 2 confirms its position
      // among the named filter/chat textboxes.
      const editor = screen.getByRole("textbox").nth(1);
      await editor.fill("# Probe heading\nHello from the probe file.");

      // Settle past the 300ms edit-conversion debounce: a correct
      // counter still reads the raw document's 7 words afterwards.
      const words = screen.getByText(/^\d+ words?$/);
      const settledAt = Date.now();
      await expect
        .poll(
          async () =>
            (await words.textContent()) === "7 words" &&
            Date.now() - settledAt > 2_500,
          { timeout: 15_000 },
        )
        .toBe(true);

      await editor.pressSequentially("x");
      await screen.getByRole("button", /undo/i).tap();

      const undoneAt = Date.now();
      await expect
        .poll(
          async () =>
            (await words.textContent()) === "7 words" &&
            Date.now() - undoneAt > 2_500,
          { timeout: 15_000 },
        )
        .toBe(true);
    },
  );
});
