// MRK-136 #1 — deterministic reproductions of the tab bar's keyboard
// context-menu hypothesis. These specs assert the correct behaviour from a
// clean workspace; a failure on main is a reproduction, not a reason to add
// a fail marker here. The Tauri engine is run by the orchestrator, not here.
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
      `mrk136-keyboard-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

// A tree row and a tab both expose a button named after the file. The tab
// is the one containing its Close Tab button; keep the tree navigation
// locator separate for the tree actions.
const tabButton = (screen: TestFixtures["screen"], name: string) =>
  screen
    .getByRole("button", name)
    .filter({ has: screen.getByRole("button", "Close Tab") });

function isUnsupportedKey(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return (
    code === "UNSUPPORTED_CAPABILITY" ||
    code === "INVALID_ARGUMENT" ||
    String(error).includes("UNSUPPORTED_CAPABILITY") ||
    String(error).includes("INVALID_ARGUMENT")
  );
}

/** Fallback for an engine that refuses the key grammar. This proves the
 *  app's key handling only; it does not prove WebKitGTK's native Shift+F10
 *  or ContextMenu key default action. */
async function dispatchTabKey(
  tauri: TauriFixtures["tauri"],
  name: string,
  key: string,
  shiftKey: boolean,
): Promise<void> {
  await tauri.evalJs(
    `(() => { const tab = document.querySelector('.tab-bar-item[aria-label=${JSON.stringify(name)}]'); if (!tab) throw new Error('tab not found'); tab.focus(); tab.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, shiftKey: ${shiftKey}, bubbles: true, cancelable: true })); return 'keydown'; })()`,
  );
}

async function openNotes(screen: TestFixtures["screen"]): Promise<void> {
  const nav = screen.getByRole("navigation");
  await nav.getByText("notes.md").tap();
  await expect(
    screen.getByRole("heading", "Sample notes"),
  ).toBeVisible();
}

describe("bugbash MRK-136 #1 tab keyboard context menu", () => {
  test(
    "MRK-136 #1: Shift+F10 opens the focused tab's context menu",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openNotes(screen);
      const tab = tabButton(screen, "notes.md");
      await expect(tab).toBeVisible();
      await tab.focus();
      try {
        await tab.press("Shift+F10");
      } catch (error) {
        if (!isUnsupportedKey(error)) throw error;
        await dispatchTabKey(tauri, "notes.md", "F10", true);
      }
      await expect(
        screen.getByRole("menuitem", "Close Others"),
      ).toBeVisible();
    },
  );

  test(
    "MRK-136 #1: the ContextMenu key opens the focused tab's context menu",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openNotes(screen);
      const tab = tabButton(screen, "notes.md");
      await expect(tab).toBeVisible();
      await tab.focus();
      try {
        await tab.press("ContextMenu");
      } catch (error) {
        if (!isUnsupportedKey(error)) throw error;
        await dispatchTabKey(tauri, "notes.md", "ContextMenu", false);
      }
      await expect(
        screen.getByRole("menuitem", "Close Others"),
      ).toBeVisible();
    },
  );
});
