// MRK-225: an exploration starts where its journey starts. The three start
// states of `e2e.explore.config.ts`, in the real app and without a model.
//
// Each test starts from cleared storage and checks the state on the screen with
// locators of its own, not with what the start functions read.
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriAfterReadyContext, TauriFixtures } from "e2e-tauri";
import { startOfJourney } from "./support/markdraw-app.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const test = baseTest as unknown as TestAPI<
  TauriTestFixtures,
  WorkerFixtures
>;

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const RECENT = /^recent$/i;
const DROP_AREA = /drop a folder\/file here/i;

let copy = "";

beforeEach(() => {
  mkdirSync(join(ROOT, ".tmp"), { recursive: true });
  copy = mkdtempSync(join(ROOT, ".tmp", "explore-start-"));
  cpSync(SAMPLE, copy, { recursive: true });
});

afterEach(() => {
  rmSync(copy, { recursive: true, force: true });
});

/** What the engine gives to `afterReady`, from the fixture of a test. */
const pageOf = (tauri: TauriFixtures["tauri"]): TauriAfterReadyContext => ({
  evalJs: (script) => tauri.evalJs(script),
  invoke: (command, args) => tauri.invoke(command, args),
  signal: AbortSignal.timeout(30_000),
});

describe("the start states of an exploration", () => {
  test(
    "workspace: the folder is open, and its files are in the tree",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      await app.clearState();
      await startOfJourney({ start: "workspace", allows: [] }, copy)(pageOf(tauri));

      await expect(screen.getByText("notes.md")).toBeVisible();
      await expect(screen.getByText(DROP_AREA)).toBeHidden();
    },
  );

  test(
    "recents: no folder is open, and the row of the folder opens it again",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      await app.clearState();
      await startOfJourney({ start: "recents", allows: [] }, copy)(pageOf(tauri));

      await expect(screen.getByText(DROP_AREA)).toBeVisible();
      await expect(screen.getByRole("heading", RECENT)).toBeVisible();
      await expect(screen.getByText("notes.md")).toBeHidden();

      // The row shows the whole path; its Pin and Remove buttons do not.
      const row = screen
        .getByRole("button")
        .filter({ has: screen.getByText(copy) });
      await expect(row).toBeVisible();
      await expect(
        screen.getByRole("button", `Pin ${basename(copy)}`),
      ).toBeVisible();
      await row.tap();
      await expect(screen.getByText("notes.md")).toBeVisible();
      await expect(screen.getByText(DROP_AREA)).toBeHidden();
    },
  );

  test(
    "empty: no folder is open, and there is no list of recents",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      await app.clearState();
      await startOfJourney({ start: "empty", allows: [] }, copy)(pageOf(tauri));

      await expect(screen.getByText(DROP_AREA)).toBeVisible();
      await expect(screen.getByRole("heading", RECENT)).toBeHidden();
      await expect(screen.getByText("notes.md")).toBeHidden();
    },
  );

  test(
    "a journey with the AI panel does not start with a model chosen",
    { platforms: ["tauri"] },
    async ({ app, screen, tauri }) => {
      await app.clearState();
      await tauri.evalJs(
        "localStorage.setItem('markdraw-ai-model', 'ollama/some-model')",
      );
      const start = startOfJourney({ start: "workspace", allows: ["ai-mock"] }, copy);
      const failure = await start(pageOf(tauri)).then(
        () => "it started",
        (err: Error) => err.message,
      );
      expect(failure).toContain("must answer with the mock only");
      expect(failure).toContain("markdraw-ai-model");
      await expect(screen.getByText(DROP_AREA)).toBeVisible();
      await app.clearState();
    },
  );
});
