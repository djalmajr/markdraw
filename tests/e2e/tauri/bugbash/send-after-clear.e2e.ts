// Bugbash AT8/IN6 (ai-attachments-and-context +
// ai-inline-selection-actions explore triage, 2026-12-16,
// phase 1 static): after emptying the composer, Send stayed
// enabled (AT8: select-all + delete; IN6: context removed and
// input cleared). Verdict: engine artifact for the empty-clear
// path, app side correct. Send is `disabled={!input().trim()}`
// (packages/ui/src/components/ai-panel.tsx) driven by the
// textarea's input event; a real user's select-all + Backspace
// fires that event with an empty value. The engine's `fill`
// with an empty value goes through typeText (tools/
// e2e-engine-tauri/src/perform.ts): clearValue writes through
// the native setter but dispatches no `input` event, and with
// zero characters to type no per-character event follows — so
// a framework reading `currentTarget.value` on `input` never
// learns the field is empty, while the DOM value (what the
// reader reports) is []. The explore summary noted the Send
// transitions "behaved differently depending on how the text
// was cleared", matching this split. Needed engine change,
// for the engine batch: typeText's clear step dispatches the
// same input event the `clear` action already dispatches.
// Fail-marked until then.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `tf-at8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AT8 Send after clearing", () => {
  test(
    "emptying the composer disables Send",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AT8 engine artifact: fill('') clears via the native setter without an input event, so the app's input signal keeps the stale non-empty draft and Send stays enabled",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const composer = screen.getByPlaceholder("Ask about this document…");
      const send = screen.getByRole("button", "Send");
      await composer.fill("hello world");
      await expect(send).toBeEnabled();
      await composer.fill("");
      await expect(send).toBeDisabled();
    },
  );
});
