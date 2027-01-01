// Bugbash F2 (stage C2 triage): clicking a collapsed folder row
// ("diagramas") did not expand it, and clicking the expanded row did
// not collapse it. Verdict: NOT a defect — intended behaviour.
// FileTreeItem.handleClick (packages/ui/src/components/
// file-tree-item.tsx) selects/focuses a folder row WITHOUT expanding
// ("Expansion is the chevron's job (or a double-click), keeping select
// and expand separate"); the chevron span toggles (handleChevronClick)
// and handleDoubleClick toggles too. This test pins the intended
// behaviour so a future change has to update it deliberately.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `f2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

describe("bugbash F2 folder row click", () => {
  test(
    "folder row click focuses without expanding; double-click expands",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      const child = nav.getByText("arquitetura");

      await expect(child).toBeHidden();
      await nav.getByText("diagramas").tap();
      // Intended: a single click selects/focuses the folder only.
      await expect(child).toBeHidden();

      await nav.getByText("diagramas").doubleTap();
      await expect(child).toBeVisible();
    },
  );

  test(
    "a folder is a button with its name that says open or closed, and opens by the keyboard (MRK-118, MRK-144)",
    { platforms: ["tauri"], tags: ["tree"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      const child = nav.getByText("arquitetura");
      const folder = nav.getByRole("button", { name: /^diagramas/ });
      const said = (selector: string) =>
        tauri.evalJs(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-expanded') ?? 'nothing'`);
      const row = '.tree-item[data-path="diagramas"][role="button"]';
      const press = (key: string) =>
        tauri.evalJs(`document.querySelector(${JSON.stringify(row)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })); 'pressed'`);

      await expect(folder).toBeVisible();
      expect(await said(row)).toBe("false");
      await expect(child).toBeHidden();
      await folder.tap();
      await press("ArrowRight");
      await expect(child).toBeVisible();
      expect(await said(row)).toBe("true");
      await press("ArrowLeft");
      await expect(child).toBeHidden();
      expect(await said(row)).toBe("false");

      // With a second workspace the name in the header is a button too, and tells the same.
      const second = join(wsRoot, "partials");
      await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(second)}); 'opened'`);
      const header = `.workspace-root-header[data-root-id="${second}"]`;
      const name = `${header} .workspace-root-name[role="button"]`;
      await expect.poll(() => said(name)).toBe("true");
      await tauri.evalJs(`document.querySelector(${JSON.stringify(header)}).querySelector('.tree-chevron').click(); 'closed'`);
      await expect.poll(() => said(name)).toBe("false");
      // No button of a header is inside another: a screen reader finds each one.
      expect(await tauri.evalJs(`document.querySelectorAll('.workspace-root-header [role="button"] button, .workspace-root-header[role="button"] button').length`)).toBe(0);
      await expect.poll(() => tauri.evalJs(`document.querySelectorAll('.workspace-root-header[aria-roledescription], .workspace-root-header[tabindex]').length`)).toBe(0);
    },
  );
});
