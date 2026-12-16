// Bugbash AI-7 (ai-model-and-mode-selection explore triage,
// 2026-12-16, phase 1 static): a typed composer draft ("probe
// draft 123", Send enabled) was permanently lost after opening a
// second chat tab, closing it, and returning to the first tab —
// the textbox came back empty with Send disabled (the mode label
// survived). Verdict: app defect. AiPanel is a single instance
// fed the active session's store
// (packages/ui/src/components/ai-panel.tsx:229 comment; the
// `input` signal is component-local at :220), and a store-change
// effect calls cancelEditing() (:263), which sets the input to ""
// — designed to kill a pending edit-and-resend index (:229-236)
// but collateral-wiping every plain per-chat draft on any chat
// switch. No per-session draft storage exists in the chat store.
// Expected failure until drafts are kept per session (saved on
// switch, restored on return) or at least not wiped by a switch.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators. The
// Close tap is scoped with .last() to the SECOND tab's close
// button (every chat tab renders aria-label "Close",
// right-panel-tabs.tsx:329 — review F6).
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
      `trie-chat-draft-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash AI-7 composer draft across chat tabs", () => {
  test(
    "a draft typed in the first chat tab survives opening and closing a second tab",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "AI-7 app defect: AiPanel is one instance for all chats (ai-panel.tsx:220 input signal) and the store-change effect runs cancelEditing() (:263), wiping the draft on every switch",
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText("guide.adoc").tap();
      await expect(screen.getByRole("heading", "Sample guide")).toBeVisible();

      const composer = screen.getByPlaceholder("Ask about this document…");
      await composer.fill("probe draft 123");
      await expect(composer).toHaveValue("probe draft 123");
      await expect(screen.getByRole("button", /send/i)).toBeEnabled();

      // Open a second chat tab (the + icon button), then close it
      // via its own Close button, landing back on the first tab.
      await screen.getByRole("button", { name: "New chat" }).tap();
      await expect(
        screen.getByRole("tab", { name: /new chat/i }).last(),
      ).toBeVisible();
      // Scoped to the second (probe) tab: both tabs render a
      // "Close" button, so the bare locator is ambiguous (F6).
      await screen.getByRole("button", { name: "Close" }).last().tap();

      // Correct behaviour: the first tab's draft is still there.
      await expect(composer).toHaveValue("probe draft 123");
    },
  );
});
