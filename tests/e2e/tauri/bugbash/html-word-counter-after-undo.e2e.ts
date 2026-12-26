// MRK-82: after typing "x" and Undo in probe.html, a text of 7 words, the
// counter read "2 words": every edit of a file that is not Markdown went to the
// AsciiDoc converter, and the counter read its output. An .html file has no
// converter, and the counter reads the words that its page shows.
// The document is on disk before the folder opens, so the counter starts from
// the loader.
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

      // The document is what it was. The counter may still follow the edit
      // for 300 ms, so read the counter once it has settled.
      expect(await settled(() => words.textContent())).toBe("7 words");
    },
  );
});
