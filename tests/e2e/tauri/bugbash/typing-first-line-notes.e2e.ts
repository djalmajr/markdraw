// Bugbash F3 (edit-save-document explore triage, 2026-12-16, phase 1
// static): typing one character "x" in the notes.md editor deleted the
// first line ("q zz---" became "xtitle: Sample notes", word count
// 51 → 47) and autosave persisted the loss. Verdict: ENGINE ARTIFACT,
// fixed in tools/e2e-engine-tauri/src/perform.ts (this slice). The old
// contenteditable insertion path hand-deleted the live selection's
// contents when execCommand('insertText') refused, announced a fake
// `input` event over a change that never landed, and reported success
// — on the CodeMirror editor (packages/ui/src/components/editor.tsx)
// that DOM surgery removes whole line nodes and the editor syncs the
// wreckage back as a user edit. The fix removes the surgery, refuses
// loudly instead, and is unit-tested with mutations. This is the
// on-app proof for phase 2.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably the
// editor textbox, whose CodeMirror content has no accessible name).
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
      `esd-f3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F3 typing keeps the first line (notes.md)", () => {
  test(
    "typing one character inserts it and leaves every line intact",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();

      const editor = screen
        .getByRole("textbox")
        .filter({ hasText: "Sample notes" });
      await editor.pressSequentially("x");

      // The first line (the frontmatter fence) survives the keystroke:
      // the document still starts "x---" and the next line is intact.
      // The textbox node's own (direct) text is empty — CodeMirror
      // lines are child nodes — so poll the editor DOM instead.
      const editorText = async () =>
        String(
          await tauri.evalJs(
            `(() => { const cm = document.querySelector('.cm-content'); return cm ? cm.textContent : ''; })()`,
          ),
        );
      await expect.poll(editorText, { timeout: 10_000 }).toContain("x---");
      await expect
        .poll(editorText, { timeout: 10_000 })
        .toContain("title: Sample notes");

      // And the loss is not persisted by the autosave either.
      const path = `${wsRoot}/notes.md`;
      let saved = "";
      for (let i = 0; i < 20; i++) {
        saved = (await tauri.invoke("read_file", { path })) as string;
        if (saved.startsWith("x---")) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(saved.startsWith("x---")).toBe(true);
      expect(saved).toContain("title: Sample notes");
    },
  );
});
