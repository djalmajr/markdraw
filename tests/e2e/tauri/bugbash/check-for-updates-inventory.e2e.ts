// Bugbash TB6 (toolbar-menu-and-native-menu explore triage, 2026-12-16,
// phase 1 static): "Check for updates" appeared to hang on a
// stuck "Loading" status with no result. Verdict: undecidable
// statically — and the executing branch is blocked in e2e by
// design. A manual check ends in a native message() dialog for
// both outcomes (checkForAppUpdates in
// apps/desktop/src/lib/updater.ts: up-to-date and error both call
// `message(...)`), an OS surface the webview tree cannot show;
// and the e2e Tauri config disables the updater plugin
// ("active": false in apps/desktop/src-tauri/tauri.e2e.conf.json),
// so the spawned instance can never produce an in-webview result
// (the about-and-updates charter says the same). The two explore
// runs also disagree (one stuck "Loading", three silent with the
// item re-enabled), so no single symptom can be pinned from
// code. This draft therefore inventories the item only and must
// NOT click it: phase 2 needs a native-dialog-aware probe
// (screenshot/OS-level) before anyone executes this item against
// the single instance.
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
      `bd-tb6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash TB6 Check for updates inventory", () => {
  test(
    "the Menu lists an enabled Check for updates item (execution is a native dialog, not driven here)",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", "Menu").tap();
      await expect(
        screen.getByRole("menuitem", /check for updates/i),
      ).toBeVisible();
      await expect(
        screen.getByRole("menuitem", /check for updates/i),
      ).toBeEnabled();
    },
  );
});
