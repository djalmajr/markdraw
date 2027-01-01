// MRK-166 — when the process that draws the page ends, the window comes back.
//
// Linux only: WebKitGTK draws the page in a process of its own, and nobody heard
// when it ended, so the window stayed open and dead. The page now comes back with
// its tabs; the third end in a minute opens it without them, and says which files
// were open. What was not on the disk is kept by the app itself, and comes back
// too (MRK-300); there, only when the person asks. Every other case of it is in
// packages/ui/src/composables/desktop-unsaved-back.vtest.ts.
//
// One test, because the count belongs to the app and lasts a minute: to repeat
// it, run the file again, and not with `--repeat-each`. It ends only
// the page process of the app that holds the bridge port of the suite: the app is
// found by that port, and the process among its own children.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { drawRectangle, WITH_FRAME } from "./support/drawing.ts";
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

/** Closes the only window of `app` as its close button does: with no page, no script can
 *  ask for it, so the desktop (Hyprland) does. */
function closeWindow(app: number): void {
  const clients = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" })) as { address: string; pid: number }[];
  const [window, ...others] = clients.filter(({ pid }) => pid === app);
  if (!window || others.length > 0) throw new Error(`the app under test has ${others.length + (window ? 1 : 0)} windows`);
  const said = execFileSync("hyprctl", ["repl", `for _,w in ipairs(hl.get_windows()) do if w.address=="${window.address}" then return hl.dispatch(hl.dsp.window.close({window=w})) end end return "notfound"`], { encoding: "utf8" });
  if (said.includes("notfound")) throw new Error("the desktop does not know the window of the app under test");
}

const savedTabs = async (tauri: Tauri): Promise<string[]> =>
  (JSON.parse(
    String(
      await tauri.evalJs(
        "(() => JSON.stringify((JSON.parse(localStorage.getItem('markdraw-tab-session-pane-0') || '{\"tabs\":[]}')).tabs.map((tab) => tab.fileName)))()",
      ),
    ),
  ) as string[]).sort();

/** Once the page wrote them, which waits 500 ms. */
const savedTabsOnceStable = (tauri: Tauri) => settled(() => savedTabs(tauri), { quietMs: 1_000 });

const openTabs = async (tauri: Tauri): Promise<number> =>
  Number(await tauri.evalJs("(() => document.querySelectorAll('.tab-bar-item').length)()"));

/** Records the texts that the app has already got from this page. */
const watchKept = (tauri: Tauri) =>
  tauri.evalJs(
    `(() => {
      const original = window.fetch;
      window.__kept = {};
      window.fetch = async (input, init) => {
        const answer = await original.call(window, input, init);
        if (String(input?.url ?? input).endsWith('/unsaved_text_replace')) {
          const body = typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body);
          for (const { place, content } of JSON.parse(body).tabs) if (content) window.__kept[place.name] = content.text;
        }
        return answer;
      };
      return 'watching';
    })()`,
  );
const isKept = (tauri: Tauri, name: RegExp, text: string) =>
  expect
    .poll(
      () => tauri.evalJs(`(() => Object.entries(window.__kept).some(([name, text]) => ${name}.test(name) && text.includes(${JSON.stringify(text)})))()`),
      { timeout: 15_000 },
    )
    .toBe(true);

/** The text of the editor on the screen; null when there is none. */
const shownText = (tauri: Tauri) =>
  tauri.evalJs(
    "(() => [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0)?.textContent ?? null)()",
  );
const typeAtStart = async (tauri: Tauri, text: string) =>
  expect(
    await tauri.evalJs(`(() => {
      [...document.querySelectorAll('.cm-content')].find((el) => el.getClientRects().length > 0).focus();
      return document.execCommand('insertText', false, ${JSON.stringify(text)});
    })()`),
  ).toBe(true);

const canvasReady = (tauri: Tauri) =>
  expect
    .poll(() => tauri.evalJs(`(() => { ${WITH_FRAME} return !!frame?.contentDocument.querySelector('canvas.interactive'); })()`), { timeout: 30_000 })
    .toBe(true);
/** How many shapes the canvas on the screen has. */
const shapes = (tauri: Tauri) =>
  tauri.evalJs("(async () => { const canvas = document.querySelector('z-frame'); return canvas?.getScene ? (await canvas.getScene()).elements.filter((shape) => !shape.isDeleted).length : -1; })()");

async function newDraft(screen: Screen, kind: "Markdown" | "Excalidraw"): Promise<void> {
  await screen.getByRole("navigation").press("Control+Shift+p");
  const palette = screen.getByPlaceholder("Type a command…");
  await expect(palette).toBeVisible();
  await palette.fill(`New Scratch: ${kind}`);
  await screen.getByRole("option", { name: new RegExp(`New Scratch: ${kind}`) }).tap();
  await expect(palette).toBeHidden();
}

const DRAFT = "mrk300 draft";
const TYPED = "mrk300 typed ";
const OUTSIDE = "written by another program\n";

/** The tab of a file or draft, also with unsaved text: a dot takes the place of its
 *  "Close Tab" then, so `fileTabs` does not find it. The row of the tree has options. */
const anyTab = (screen: Screen, name: string) =>
  screen.getByRole("button", name).filter({ hasNot: screen.getByRole("button", "More options") });

describe("the page process ends (MRK-166, MRK-300)", () => {
  test("the tabs and the unsaved text come back twice, and the third time the page opens without them", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    const tree = screen.getByRole("navigation");
    const notes = join(wsRoot, "notes.md");
    for (const name of FILES) {
      await tree.getByText(name).doubleTap();
      await expect(fileTabs(screen, name)).toBeVisible();
    }
    const notice = screen.getByText("The window stopped several times");
    const back = screen.getByText("What you had not saved is open again. It is still not saved.");
    const useDisk = screen.getByRole("button", "Use the one on disk");
    await watchKept(tauri);

    // A file whose save waits for an answer: the disk has the text of another program.
    await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
    await screen.getByRole("tab", "Edit").tap();
    await expect.poll(async () => String(await shownText(tauri)).includes("Sample notes"), { timeout: 10_000 }).toBe(true);
    await typeAtStart(tauri, TYPED);
    writeFileSync(notes, OUTSIDE);
    await expect(useDisk).toBeVisible();
    await isKept(tauri, /^notes\.md$/, TYPED);

    await newDraft(screen, "Excalidraw");
    await canvasReady(tauri);
    await drawRectangle(tauri);
    await isKept(tauri, /\.excalidraw$/, '"rectangle"');

    await newDraft(screen, "Markdown");
    await expect.poll(() => shownText(tauri), { timeout: 10_000 }).toBe("");
    await typeAtStart(tauri, DRAFT);
    await isKept(tauri, /^Untitled-\d+\.md$/, DRAFT);
    const names = await savedTabsOnceStable(tauri);
    expect(names).toHaveLength(4);
    const drawing = names.find((name) => name.endsWith(".excalidraw"))!;

    for (const end of ["first", "second"]) {
      await endPage(tauri);
      for (const name of names) await expect(anyTab(screen, name), end).toHaveCount(1);
      await expect(back, end).toBeVisible();
      await expect(notice, end).toBeHidden();
      await expect.poll(() => shownText(tauri), { timeout: 10_000 }).toBe(DRAFT);

      await anyTab(screen, "notes.md").tap();
      await expect.poll(async () => String(await shownText(tauri)).includes(TYPED), { timeout: 10_000 }).toBe(true);
      await expect(useDisk, end).toBeVisible();

      await anyTab(screen, drawing).tap();
      await canvasReady(tauri);
      await expect.poll(() => shapes(tauri), { timeout: 10_000 }).toBe(1);

      await anyTab(screen, names.find((name) => name.startsWith("Untitled") && name.endsWith(".md"))!).tap();
      await expect.poll(() => shownText(tauri), { timeout: 10_000 }).toBe(DRAFT);
      expect(await savedTabsOnceStable(tauri)).toEqual(names);
    }

    await endPage(tauri);
    await expect(notice).toBeVisible();
    await expect(screen.getByText(/^Your tabs were not opened, .* the cause: .*notes\.md/)).toBeVisible();
    await expect(tree.getByText("notes.md")).toBeVisible();
    expect(await settled(() => openTabs(tauri))).toBe(0);
    // They are only closed: the next start has them.
    expect(await savedTabs(tauri)).toEqual(names);

    await screen.getByRole("button", "Open the unsaved text").tap();
    await expect.poll(() => openTabs(tauri), { timeout: 10_000 }).toBe(3);
    await expect.poll(() => shownText(tauri), { timeout: 10_000 }).toBe(DRAFT);
    // Nothing of this wrote the file.
    expect(readFileSync(notes, "utf8")).toBe(OUTSIDE);

    // The page works: a file opens from its tree.
    await tree.getByText("guide.adoc").doubleTap();
    await expect(fileTabs(screen, "guide.adoc")).toHaveCount(1);

    if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) {
      console.warn("Not checked: a close while the app waits to load the page. It needs Hyprland.");
      return;
    }
    // From here on the app waits before it loads the page: 1, 2, 4 and then 8 seconds
    // (MRK-400). A close in that time brings the page at once, also without the tabs.
    for (let end = 4; end <= 6; end += 1) {
      await endPage(tauri);
      await expect(screen.getByRole("button", "Open the unsaved text"), `end ${end}`).toBeVisible();
    }
    const app = appProcess();
    const [page] = pageProcesses(app);
    const ended = Date.now();
    process.kill(page!, "SIGKILL");
    await expect.poll(() => pageProcesses(app)).toEqual([]);
    await new Promise((done) => setTimeout(done, 500));
    closeWindow(app);
    await expect.poll(
      async () => {
        try {
          return Number(await tauri.evalJs("performance.timeOrigin")) > ended;
        } catch {
          return false; // no page answers yet
        }
      },
      { timeout: 45_000 },
    ).toBe(true);
    expect(Number(await tauri.evalJs("performance.timeOrigin")) - ended).toBeLessThan(6_000);
    await expect(notice).toBeVisible();
    expect(await settled(() => openTabs(tauri))).toBe(0);
    await screen.getByRole("button", "Open the unsaved text").tap();
    await expect.poll(() => shownText(tauri), { timeout: 10_000 }).toBe(DRAFT);
  });
});
