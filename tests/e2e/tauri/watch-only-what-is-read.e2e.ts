// MRK-408 stage 3 — the app watches only the folders that the tree reads.
//
// What only the real app shows: the new `watch_dirs` payload travels through
// the Tauri IPC, a change inside a closed folder does not reach `fs-tree-change`
// (so the tree is not read again), and a document open in a parked tab inside
// that closed folder still reaches `fs-closed-doc-change`. The Rust behavior is proved in
// apps/desktop/src-tauri/src/folder_watch.rs and the `tree_watch_*` tests of
// lib.rs; this journey proves the page and the command agree.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;
const test = base;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "watch-less");

const START_PROBE = `(async () => {
  const seen = { tree: [], docs: [] };
  const offs = [];
  offs.push(await window.__TAURI__.event.listen('fs-tree-change', (event) => seen.tree.push(...event.payload.paths)));
  offs.push(await window.__TAURI__.event.listen('fs-closed-doc-change', (event) => seen.docs.push(...event.payload.paths)));
  window.__watchProbe = { seen, stop: () => offs.forEach((off) => off()) };
  return 'started';
})()`;

const probe = async (tauri: Tauri) =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(window.__watchProbe.seen))()`,
      ),
    ),
  ) as { tree: string[]; docs: string[] };

describe("watch-only-what-is-read: the watch follows the tree (MRK-408)", () => {
  test(
    "watch-only-what-is-read: closed folders do not refresh the tree, parked documents still reload",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      mkdirSync(TMP_BASE, { recursive: true });
      const root = mkdtempSync(join(TMP_BASE, "ws-"));
      try {
        mkdirSync(join(root, "docs"));
        mkdirSync(join(root, ".git/objects"), { recursive: true });
        mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
        writeFileSync(join(root, "docs/note.md"), "# note\n");
        writeFileSync(join(root, ".git/parked.md"), "# parked\n");
        writeFileSync(join(root, ".git/HEAD"), "ref: main\n");
        writeFileSync(join(root, "node_modules/pkg/index.js"), "x");

        await app.clearState();
        await openFolder(tauri, root);
        await expandRow(tauri, "docs");
        await expect(screen.getByRole("navigation").getByText("note.md", { exact: true })).toBeVisible();
        // The page sends roots, both options, open closed folders, and tabs.
        expect(
          await tauri.evalJs(
            `window.__TAURI__.core.invoke('watch_dirs', {
              paths: [${JSON.stringify(root)}],
              includeHiddenEntries: false,
              respectGitignore: true,
              opened: [],
              documents: [${JSON.stringify(join(root, ".git/parked.md"))}],
            }).then((r) => JSON.stringify(r))`,
          ),
        ).toBe("[]");
        expect(await tauri.evalJs(START_PROBE)).toBe("started");

        // A change in readable folders reaches fs-tree-change.
        writeFileSync(join(root, "docs/added.md"), "# added\n");
        await expect.poll(async () => (await probe(tauri)).tree, { timeout: 10_000 })
          .toContain(join(root, "docs/added.md"));

        // A change deeper inside an opened closed folder is stopped in Rust,
        // while the parked document open in a tab still reaches fs-closed-doc-change.
        writeFileSync(join(root, ".git/parked.md"), "# parked changed\n");
        await expect.poll(async () => (await probe(tauri)).docs, { timeout: 10_000 })
          .toContain(join(root, ".git/parked.md"));
        writeFileSync(join(root, ".git/objects/blob"), "x");
        writeFileSync(join(root, "node_modules/pkg/index.js"), "y");
        await expect.poll(async () => (await probe(tauri)).tree.length, { timeout: 2_000 })
          .toBe(1);

        expect(await tauri.evalJs(`(() => { window.__watchProbe.stop(); return 'stopped'; })()`))
          .toBe("stopped");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test(
    "watch-only-what-is-read: the tree goes on showing what other programs do after a tab closes, in a folder made again, and in a closed one that is open",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      mkdirSync(TMP_BASE, { recursive: true });
      const root = mkdtempSync(join(TMP_BASE, "ws-"));
      try {
        mkdirSync(join(root, "docs"));
        mkdirSync(join(root, ".git/notes"), { recursive: true });
        writeFileSync(join(root, "docs/note.md"), "# The note\n");
        writeFileSync(join(root, ".git/HEAD"), "ref: main\n");
        await app.clearState();
        await openFolder(tauri, root);
        const nav = screen.getByRole("navigation");
        const comes = async (path: string, name: string) => {
          writeFileSync(join(root, path), "# Outside\n");
          await expect(nav.getByText(name, { exact: true })).toBeVisible();
        };

        await expandRow(tauri, "docs");
        await nav.getByText("note.md", { exact: true }).tap();
        await expect(screen.getByRole("heading", "The note")).toBeVisible();
        await comes("docs/with-the-tab.md", "with-the-tab.md");
        await tauri.press("Control+w");
        await expect(screen.getByRole("heading", "The note")).toBeHidden();
        await comes("docs/after-the-tab.md", "after-the-tab.md");

        // As `git checkout` does with a folder that only one branch has.
        rmSync(join(root, "docs"), { recursive: true });
        await expect(nav.getByText("docs", { exact: true })).toBeHidden();
        mkdirSync(join(root, "docs"));
        await comes("docs/made-again.md", "made-again.md");
        await comes("docs/and-later.md", "and-later.md");

        await expandRow(tauri, ".git");
        await expect(nav.getByText("HEAD", { exact: true })).toBeVisible();
        await comes(".git/FETCH_HEAD", "FETCH_HEAD");
        await expandRow(tauri, ".git/notes");
        await comes(".git/notes/commits", "commits");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
