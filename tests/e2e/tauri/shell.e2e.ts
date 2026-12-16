import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../tools/e2e-engine-tauri/src/index.ts";

// The tauri fixture is contributed by the tauri engine (platform 'tauri');
// `baseTest` is the same runtime test, retyped with that fixture so tests
// here name `tauri` without touching `app.baseUrl` (undefined: no URL).
type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<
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

async function openSampleWorkspace(tauri: TauriFixtures["tauri"]): Promise<void> {
  await tauri.evalJs(
    `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(FIXTURE_ROOT)}); 'opened'`,
  );
}

describe("tauri shell (real app, attach mode)", () => {
  test(
    "opens the sample workspace, taps notes.md and shows its heading",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      // Reset persisted state first (storage clear + reload): openFolder
      // otherwise *adds* a workspace root on every run, duplicating the
      // file-tree entries (and the run would not be green twice in a row).
      await app.clearState();
      await openSampleWorkspace(tauri);

      const notes = screen.getByText("notes.md");
      await notes.waitFor();
      await expect(notes).toBeVisible();

      await notes.tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );

  test(
    "fill in the file-tree filter leaves only the matching file visible",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      await app.clearState();
      await openSampleWorkspace(tauri);

      const notes = screen.getByText("notes.md");
      await notes.waitFor();
      await expect(notes).toBeVisible();

      // The filter input (packages/ui file-tree.tsx) is a plain
      // `<input type="text">` whose only name is its placeholder
      // ("Filter files…" en / "Filtrar…" pt/es from tree_filter_files);
      // our reader names a textbox by that placeholder (HTML-AAM), and
      // both queries below match it. fill dispatches per-character DOM
      // events including `input`, which the Solid onInput handler reads.
      const filter = screen.getByRole("textbox", /filtrar|filter/i);
      await filter.fill("notes");
      await expect(screen.getByText("notes.md")).toBeVisible();
      await expect(screen.getByText("guide.adoc")).toBeHidden();
    },
  );
});
