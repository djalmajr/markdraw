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
// The document is on disk before the folder opens, so the counter
// starts from the loader (7 words) and only the edit converts it.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "../support/settled.ts";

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
    writeFileSync(
      join(root, "probe.html"),
      "# Probe heading\nHello from the probe file.",
    );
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

describe("bugbash OM3 html word counter after undo", () => {
  test(
    "the counter keeps counting the html document after an edit + undo",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OM3 app defect: editing an .html file runs it through the AsciiDoc converter, whose output drops all but the title, so the word counter reads the converted fragment (2 words) instead of the document (7)",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("probe.html").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      const words = screen.getByText(/^\d+ words?$/);
      await expect(words).toHaveText("7 words");

      await screen
        .getByRole("textbox")
        .filter({ hasText: "Probe heading" })
        .pressSequentially("x");
      await screen.getByRole("button", "Undo").tap();

      // The document is what it was. The edit conversion runs 300 ms after
      // the last change, so read the counter once it has settled.
      expect(await settled(() => words.textContent())).toBe("7 words");
    },
  );
});
