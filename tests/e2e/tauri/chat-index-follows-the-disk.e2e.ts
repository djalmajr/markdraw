// MRK-350: the index that the chat searches reads a file again only when something says
// that it changed. Only here do the events come from the watcher of the system.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "e2e", `mrk350-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    cpSync(SAMPLE, root, { recursive: true });
    mkdirSync(join(root, "inner"));
    writeFileSync(join(root, "listed.md"), "# Listed\n\nzebraone\n");
    writeFileSync(join(root, "inner", "deep.md"), "# Deep\n\nzebradeep\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const dev = window.__DEV__; if (!dev) throw new Error('__DEV__ not exposed'); await dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("listed.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The files in which the index finds this word. */
const found = async (tauri: Tauri, root: string, word: string) =>
  ((await tauri.invoke("ai_index_search", { request: { rootPath: root, query: word, tier: "lite" } })) as { path: string }[])
    .map((hit) => hit.path)
    .filter((path, at, all) => all.indexOf(path) === at);

describe("the index of the chat (MRK-350)", () => {
  test(
    "a file changed, made or deleted by another program is found as it is now",
    { platforms: ["tauri"] },
    async ({ tauri, wsRoot }) => {
      const finds = (word: string) => expect.poll(() => found(tauri, wsRoot, word), { timeout: 15_000 });
      await finds("zebraone").toEqual(["listed.md"]);
      await finds("zebradeep").toEqual(["inner/deep.md"]);

      // No name in the tree changes.
      writeFileSync(join(wsRoot, "listed.md"), "# Listed\n\nzebratwo\n");
      await finds("zebratwo").toEqual(["listed.md"]);
      await finds("zebraone").toEqual([]);

      writeFileSync(join(wsRoot, "made.md"), "# Made\n\nzebrathree\n");
      await finds("zebrathree").toEqual(["made.md"]);

      rmSync(join(wsRoot, "listed.md"));
      await finds("zebratwo").toEqual([]);
      await finds("zebradeep").toEqual(["inner/deep.md"]);
    },
  );

  test(
    "Refresh Workspace finds a change that the system did not tell of",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const finds = (word: string) => expect.poll(() => found(tauri, wsRoot, word), { timeout: 15_000 });
      await finds("zebraone").toEqual(["listed.md"]);

      await tauri.invoke("stop_watching");
      await tauri.invoke("stop_watching_dirs");
      writeFileSync(join(wsRoot, "listed.md"), "# Listed\n\nzebraquiet\n");
      // Longer than the watcher takes to tell of a change: without this, the test would
      // pass with a watcher that still works.
      await new Promise((done) => setTimeout(done, 2_000));
      expect(await found(tauri, wsRoot, "zebraquiet")).toEqual([]);

      await screen.getByRole("navigation").press("Control+Shift+p");
      const palette = screen.getByPlaceholder("Type a command…");
      await expect(palette).toBeVisible();
      await palette.fill("Refresh Workspace");
      await screen.getByRole("option", { name: /Refresh Workspace/ }).tap();
      await expect(palette).toBeHidden();

      await finds("zebraquiet").toEqual(["listed.md"]);
      await finds("zebraone").toEqual([]);
    },
  );
});
