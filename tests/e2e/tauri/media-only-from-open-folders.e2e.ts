// MRK-358: the app shows a picture only from a folder that is open.
//
// Only the real app has the page, the engine and the backend together. The written
// forms are in the tests of apps/desktop/src-tauri/src/local_files.rs and in
// packages/ui/src/components/preview-local-files.vtest.tsx.
//
// The files are not under `.tmp`: in a hidden folder a file has no address. On the
// page of a development build WebKitGTK shows no picture of this scheme
// (window-policy.e2e.ts), so what the backend answers is asked with `fetch`.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openWorkspaceMenu } from "./support/workspace-menu.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const PICTURE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace/media/sample.png");

/** The address that the app makes for a file, on this system. */
const addressOf = async (tauri: Tauri, path: string) =>
  String(await tauri.evalJs(
    `(() => window.__TAURI_INTERNALS__.convertFileSrc(${JSON.stringify(path)}, navigator.platform.startsWith("Win") ? "asset.page" : "asset"))()`,
  ));
/** What the page of the app gets for a file, whatever the page itself checks. */
const statusOf = async (tauri: Tauri, path: string) =>
  String(await tauri.evalJs(`(async () => String((await fetch(${JSON.stringify(await addressOf(tauri, path))})).status))()`));

const test = base.extend<{ parent: string }>({
  parent: async ({ app, screen, tauri }, use) => {
    const parent = mkdtempSync(join(tmpdir(), "markdraw-media-"));
    try {
      const root = join(parent, "vault");
      mkdirSync(root);
      for (const name of ["beside.png", "shared.png", "vault/photo.png"]) copyFileSync(PICTURE, join(parent, name));
      symlinkSync(join(parent, "shared.png"), join(root, "linked.png"));
      const beside = await addressOf(tauri, join(parent, "beside.png"));
      writeFileSync(
        join(root, "letter.md"),
        `# Letter\n\n![beside](${beside})\n\n<img alt="raw" src="${beside}">\n\n![photo](photo.png)\n\n![linked](linked.png)\n`,
      );
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("letter.md")).toBeVisible();
      await use(parent);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

describe("open-media-and-diagram-files: a picture is shown only from an open folder (MRK-358)", () => {
  test(
    "open-media-and-diagram-files: the document shows the pictures of its folder and none from beside it, and a closed folder gives no more",
    { platforms: ["tauri"] },
    async ({ screen, tauri, parent }) => {
      const root = join(parent, "vault");
      await screen.getByRole("navigation").getByText("letter.md").doubleTap();
      await expect(screen.getByRole("heading", "Letter")).toBeVisible();
      const images = async () =>
        JSON.parse(String(await tauri.evalJs(
          `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index="0"] article.doc-body img'), (image) => [image.alt, image.getAttribute('src')])))()`,
        ))) as [string, string][];
      await expect.poll(images, { timeout: 20_000 }).toEqual([
        ["beside", "data:,"],
        ["raw", "data:,"],
        ["photo", await addressOf(tauri, `${root}/photo.png`)],
        ["linked", await addressOf(tauri, `${root}/linked.png`)],
      ]);

      // The backend decides by itself, and says the same of a file that is not there.
      expect(await statusOf(tauri, `${root}/photo.png`)).toBe("200");
      expect(await statusOf(tauri, `${root}/linked.png`)).toBe("200");
      for (const path of [`${parent}/beside.png`, `${parent}/shared.png`, `${parent}/gone.png`, `${root}/../beside.png`]) {
        expect(await statusOf(tauri, path)).toBe("404");
      }

      await openWorkspaceMenu(screen, tauri);
      await screen.getByRole("menuitem", "Close Workspace").tap();
      await expect(screen.getByRole("heading", "Letter")).toBeHidden();
      expect(await statusOf(tauri, `${root}/photo.png`)).toBe("404");
    },
  );
});
