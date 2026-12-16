import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../tools/e2e-engine-tauri/src/index.ts";

// Port of apps/desktop/e2e/specs/golden-path.webview.test.ts (bun suite)
// to the tauri engine: backend steps through the `tauri` fixture
// (invoke/emit/evalJs), UI steps through `screen`/`expect` — the runner
// polls locators, so the bun spec's hand-rolled expectEventually poller
// is gone. One behaviour per test. See MIGRATION.md (stage B2).

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<
  TauriTestFixtures,
  WorkerFixtures
>;

const FIXTURE_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "apps/desktop/e2e/fixtures/sample-workspace",
);

interface TrackedFiles {
  /** Register a fixture-relative file name for trash cleanup at teardown. */
  track(name: string): void;
}

// Cleanup lives in the fixture teardown (try/finally around `use`), so
// trash_path runs even when the test body fails — never at the end of a
// test body.
const test = base.extend<{ trackedFiles: TrackedFiles }>({
  trackedFiles: async ({ tauri }, use) => {
    const names: string[] = [];
    try {
      await use({
        track: (name: string) => {
          names.push(name);
        },
      });
    } finally {
      for (const name of names) {
        // The trash command refuses paths outside the root, so use the
        // relative form against the fixture (as the bun spec did).
        await tauri.invoke("trash_path", {
          root: FIXTURE_ROOT,
          relative: name,
        });
      }
    }
  },
});

async function openSampleWorkspace(
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(FIXTURE_ROOT)}); 'opened'`,
  );
}

describe("desktop golden path (real app, tauri engine)", () => {
  test(
    "the webview is reachable and document.readyState is complete/interactive",
    { platforms: ["tauri"] },
    async ({ tauri }) => {
      const ready = (await tauri.evalJs("document.readyState")) as string;
      expect(["complete", "interactive"]).toContain(ready);
    },
  );

  test(
    "the Tauri internals are present (so invoke is callable from JS)",
    { platforms: ["tauri"] },
    async ({ tauri }) => {
      const hasTauri = (await tauri.evalJs(
        "typeof window.__TAURI_INTERNALS__?.invoke === 'function'",
      )) as boolean;
      expect(hasTauri).toBe(true);
    },
  );

  test(
    "emit open-folder + invoke read_dir lists the fixture entries",
    { platforms: ["tauri"] },
    async ({ tauri }) => {
      // Same event the deep-link handler uses on cold start, then the
      // backend command itself (the bun spec asserted the command, not
      // the UI tree, for this step).
      await tauri.emit("open-folder", FIXTURE_ROOT);
      const tree = (await tauri.invoke("read_dir", {
        path: FIXTURE_ROOT,
      })) as Array<{ name: string }>;
      const names = tree.map((e) => e.name);
      expect(names).toContain("notes.md");
      expect(names).toContain("guide.adoc");
    },
  );

  test(
    "a write_file round-trip lands on disk and reads back identically",
    { platforms: ["tauri"] },
    async ({ tauri, trackedFiles }) => {
      const ts = Date.now();
      const name = `_e2e-${ts}.md`;
      const path = `${FIXTURE_ROOT}/${name}`;
      const body = `# e2e write\nstamp: ${ts}\n`;
      // Register before writing: the fixture's teardown trashes the
      // file even if the write or the assertion below fails.
      trackedFiles.track(name);

      await tauri.invoke("write_file", { path, content: body });
      const read = (await tauri.invoke("read_file", { path })) as string;
      expect(read).toBe(body);
    },
  );

  test(
    "the AppShell renders with the fixture workspace open (file-tree filter visible)",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // Reset persisted state, then open the fixture workspace through
      // the app's own DEV surface (proven path; the bun spec's DOM probe
      // for `.app, .file-tree-search-wrapper` becomes semantic queries:
      // the filter textbox only exists once a workspace root is in the
      // tree, which also proves the AppShell mounted).
      await app.clearState();
      await openSampleWorkspace(tauri);

      await expect(screen.getByText("notes.md")).toBeVisible();
      await expect(
        screen.getByRole("textbox", /filtrar|filter/i),
      ).toBeVisible();
    },
  );
});
