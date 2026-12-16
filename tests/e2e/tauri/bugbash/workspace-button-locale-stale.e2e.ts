// Bugbash OS6/OS7 (open-settings-and-switch-theme explore
// triage, 2026-12-16, phase 1 static): the sidebar workspace
// button read English ("Workspace actions") right after
// switching to Portuguese and only localized after its menu
// was first opened (OS6); after switching on to Spanish it
// kept the Portuguese label (OS7). Verdict: app defect, one
// cause. The trigger's aria-label/title call
// m.tree_workspace_actions() without the (useLocale(), …)
// subscription idiom every neighbouring label uses
// (packages/ui/src/components/file-tree.tsx, workspace-root
// DropdownMenuTrigger), so the attribute is evaluated once at
// mount with the boot locale and never re-read on a locale
// change; menu content mounts lazily on open, which is why
// the first expansion "fixed" it in OS6. Expected failure
// until the label subscribes to the locale like its siblings.
//
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators, notably
// the second language switch, whose palette entry is titled in
// Portuguese after the first switch).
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
      `tf-os6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

type Screen = {
  getByText: (t: string) => { press: (k: string) => Promise<void> };
  getByPlaceholder: (t: string) => { fill: (v: string) => Promise<void> };
  getByRole: (role: string, name?: unknown) => { tap: () => Promise<void> };
};
type Tauri = { evalJs: (s: string) => Promise<unknown> };

const WORKSPACE_LABEL =
  `(() => { const b = document.querySelector('.workspace-root-btn'); return b ? (b.getAttribute('aria-label') || '') : ''; })()`;

async function readLabel(tauri: Tauri): Promise<string> {
  return String(await tauri.evalJs(WORKSPACE_LABEL));
}

describe("bugbash OS6/OS7 workspace button locale", () => {
  test(
    "the workspace button relabels immediately on a language switch, and again on the next switch",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
      fail: "OS6/OS7 app defect: tree_workspace_actions() is read without a useLocale() subscription, freezing the boot-locale label until the menu remounts it",
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByText("notes.md").press("Control+Shift+p");
      await screen.getByPlaceholder("Type a command…").fill("Language");
      await screen.getByRole("option", /Language: Portuguese \(Brazil\)/).tap();
      await expect.poll(() => readLabel(tauri as never)).toBe("Ações do workspace");

      await screen.getByText("notes.md").press("Control+Shift+p");
      await screen.getByPlaceholder("Digite um comando…").fill("Idioma");
      await screen.getByRole("option", /espanhol/i).tap();
      const es = await readLabel(tauri as never);
      expect(es).not.toBe("Ações do workspace");
      expect(es).not.toBe("Workspace actions");
    },
  );
});
