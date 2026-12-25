// MRK-166 — when the process that draws the page ends, the window comes back.
//
// Linux only: WebKitGTK draws the page in a process of its own, and nobody heard
// when it ended, so the window stayed open and dead. The page now comes back with
// its tabs; the third end in a minute opens it without them, and says which files
// were open.
//
// One test, because the count belongs to the app and lasts a minute: to repeat
// it, run the file again, and not with `--repeat-each`. It ends only
// the page process of the app that holds the bridge port of the suite: the app is
// found by that port, and the process among its own children.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { markdrawApp } from "./support/markdraw-app.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "page-process-ends");
const FILES = ["guide.adoc", "notes.md"];

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const processes = () => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number);

/** The process that listens on the bridge port: the app under test. */
function appProcess(): number {
  const port = markdrawApp.bridgePort.toString(16).toUpperCase().padStart(4, "0");
  const LISTENING = "0A";
  const sockets = readFileSync("/proc/net/tcp", "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((field) => field[1]?.endsWith(`:${port}`) && field[3] === LISTENING)
    .map((field) => `socket:[${field[9]}]`);
  const holders = processes().filter((pid) => {
    try {
      return readdirSync(`/proc/${pid}/fd`).some((fd) => {
        try {
          return sockets.includes(readlinkSync(`/proc/${pid}/fd/${fd}`));
        } catch {
          return false; // closed meanwhile
        }
      });
    } catch {
      return false; // of another user, or gone
    }
  });
  expect(holders).toHaveLength(1);
  return holders[0]!;
}

/** The name and the parent of a process; undefined when it is gone. */
function readProcess(pid: number): { name: string; parent: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    return { name: stat.slice(stat.indexOf("(") + 1, end), parent: Number(stat.slice(end + 2).split(" ")[1]) };
  } catch {
    return undefined;
  }
}

/** The page processes of `app`. The system cuts their names at 15 letters. */
const pageProcesses = (app: number): number[] =>
  processes().filter((pid) => {
    const found = readProcess(pid);
    return found?.name === "WebKitWebProces" && found.parent === app;
  });

const historyLength = async (tauri: Tauri): Promise<number> =>
  Number(await tauri.evalJs("(() => history.length)()"));

/** Ends the page and waits for the next one, which has no mark. */
async function endPage(tauri: Tauri): Promise<void> {
  await tauri.evalJs("window.__mrk166OldPage = true; 'marked'");
  const entries = await historyLength(tauri);
  const pages = pageProcesses(appProcess());
  expect(pages).toHaveLength(1);
  // As a crash for WebKit, and with no core dump.
  process.kill(pages[0]!, "SIGKILL");
  await expect
    .poll(
      async () => {
        try {
          return await tauri.evalJs(
            `(() => (${markdrawApp.ready}) && !window.__mrk166OldPage && document.querySelector('.workspace-root-name') !== null)()`,
          );
        } catch {
          return false; // no page answers yet
        }
      },
      { timeout: 45_000 },
    )
    .toBe(true);
  // With an entry of the dead page, the Back button of a mouse loads the app.
  expect(await historyLength(tauri)).toBe(entries);
}

const savedTabs = async (tauri: Tauri): Promise<string[]> =>
  (JSON.parse(
    String(
      await tauri.evalJs(
        "(() => JSON.stringify((JSON.parse(localStorage.getItem('markdraw-tab-session-pane-0') || '{\"tabs\":[]}')).tabs.map((tab) => tab.fileName)))()",
      ),
    ),
  ) as string[]).sort();

const openTabs = async (tauri: Tauri): Promise<number> =>
  Number(await tauri.evalJs("(() => document.querySelectorAll('.tab-bar-item').length)()"));

describe("the page process ends (MRK-166)", () => {
  test("the tabs come back twice, and the third time the page opens without them", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const tree = screen.getByRole("navigation");
    for (const name of FILES) {
      await tree.getByText(name).doubleTap();
      await expect(fileTabs(screen, name)).toBeVisible();
    }
    const notice = screen.getByText("The window stopped several times");

    for (const end of ["first", "second"]) {
      await expect.poll(() => savedTabs(tauri), { timeout: 10_000 }).toEqual(FILES);
      await endPage(tauri);
      for (const name of FILES) await expect(fileTabs(screen, name), end).toBeVisible();
      await expect(notice, end).toBeHidden();
    }

    await endPage(tauri);
    await expect(notice).toBeVisible();
    await expect(screen.getByText(/^Your tabs were not opened, .* the cause: .*notes\.md/)).toBeVisible();
    await expect(tree.getByText("notes.md")).toBeVisible();
    expect(await settled(() => openTabs(tauri))).toBe(0);
    // They are only closed: the next start has them.
    expect(await savedTabs(tauri)).toEqual(FILES);

    // The page works: a file opens from its tree.
    await tree.getByText("notes.md").doubleTap();
    await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
  });
});
