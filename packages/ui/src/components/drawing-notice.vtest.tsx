// MRK-198: a drawing is never written over what somebody else wrote.
//
// The production graph runs here: the real panes, tabs, folder store, frame,
// file queue, close and exit, over a disk in memory. The only other double is the
// drawing page: a test calls `save` on the <z-frame>, as the page does after each
// change.
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemo, createRoot, createSignal, flush, For, Show } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createDrawingFiles, drawingFiles, withOpenDrawings } from "../../../../apps/desktop/src/components/drawing-files.ts";
import { createDrawingNotices } from "../../../../apps/desktop/src/components/drawing-notice.ts";
import { ExcalidrawFrame, type Scene } from "../../../../apps/desktop/src/components/excalidraw-frame.tsx";
import { writeGeneratedDrawing } from "../../../../apps/desktop/src/components/generate-drawing.ts";
import { runPaneTabsCloseGesture } from "../../../../apps/desktop/src/lib/close-unsaved-tabs.ts";
import { createFileLoader, pathMatcher } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { writeFile } from "../../../../apps/desktop/src/lib/fs.ts";
import { createQuit } from "../../../../apps/desktop/src/lib/quit.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createAppState, type AppState } from "../composables/create-app-state.ts";
import { createPaneManager } from "../composables/create-pane-manager.ts";
import type { PaneStore } from "../composables/create-pane-store.ts";
import { PaneView } from "./pane-view.tsx";

vi.mock("./tab-bar.tsx", () => ({ TabBar: () => null, fromTabDndId: () => null }));
vi.mock("./empty-state.tsx", () => ({ EmptyState: () => null }));
vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<object>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

interface Guest extends HTMLElement {
  drawingData?: { elements: { id: string }[] };
  save: (scene: Scene) => Promise<unknown>;
}

const ROOT = "/ws";
const ONE = `${ROOT}/one.excalidraw`;
const file = (name: string): FSEntry => ({ kind: "file", name, path: name });
const one = file("one.excalidraw");
const two = file("two.excalidraw");
const scene = (...ids: string[]): Scene => ({ elements: ids.map((id) => ({ id })), appState: {}, files: {} });
/** As another program writes it: not the form the app uses. */
const text = (...ids: string[]) => JSON.stringify(scene(...ids));
const NOTICE = "“one.excalidraw” could not be saved. The file was changed somewhere else after the last save. Your drawing is still here.";
const CHOICES = ["Keep mine", "Use the one on disk", "Save a copy…"];
const DENIED = "Permission denied (os error 13)";

const invoke = vi.fn<(command: string, args: Record<string, string>) => Promise<unknown>>();
let disk: Map<string, string>;
/** Runs before a read or a write touches the disk: it can wait, or refuse. */
let before: (command: string, path: string) => Promise<void> | void;
let picked: string | null;
const disposers: (() => Promise<void>)[] = [];

const shapes = (path = ONE): string[] | null => {
  const content = disk.get(path);
  return content === undefined ? null : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
};
const count = (command: string) => invoke.mock.calls.filter(([name]) => name === command).length;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  vi.spyOn(console, "error").mockImplementation(() => {});
  disk = new Map([[ONE, text("one")], [`${ROOT}/two.excalidraw`, text("two")]]);
  before = () => {};
  picked = null;
  invoke.mockImplementation(async (command, args) => {
    const path = args?.path ?? "";
    switch (command) {
      case "plugin:event|listen": return 1;
      case "read_dir":
        return [...disk.keys()].filter((name) => name.startsWith(`${path}/`)).map((name) => file(name.slice(path.length + 1)));
      case "read_file":
        await before(command, path);
        if (!disk.has(path)) throw "No such file or directory (os error 2)";
        return disk.get(path);
      case "write_file":
        await before(command, path);
        disk.set(path, args.content!);
        return;
      case "rename_file": {
        const [from, to] = [`${args.root}/${args.oldRelative}`, `${args.root}/${args.newRelative}`];
        disk.set(to, disk.get(from)!);
        disk.delete(from);
        return;
      }
      case "trash_path": disk.delete(`${args.root}/${args.relative}`); return;
      case "save_file_dialog": return picked;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, convertFileSrc: (path: string) => path });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) await dispose();
  // The file queue belongs to the window: leave it empty for the next test.
  before = () => {};
  await vi.advanceTimersByTimeAsync(5_000);
  for (const { path } of drawingFiles.unsavedChanges()) drawingFiles.replaced(path);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  invoke.mockReset();
});

const settle = async (ms = 5) => {
  for (let i = 0; i < 4; i += 1) { await vi.advanceTimersByTimeAsync(ms); flush(); }
};
/** Longer than the wait before a write (400 ms) and one retry. */
const written = () => settle(400);

async function mountApp() {
  const watcher = new FileWatcher(() => {});
  const told: string[] = [];
  const asked: string[] = [];
  const answers: ("confirm" | "deny" | "cancel")[] = [];
  const saveErrors: string[] = [];
  const answer = (question: string) => { asked.push(question); return answers.shift() ?? "cancel"; };
  const app = createRoot((dispose) => {
    disposers.push(async () => { dispose(); await watcher.destroy(); });
    const manager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const noticeOf = createDrawingNotices({
      rootPathOf: (rootId) => rootPaths().get(rootId),
      confirmDrop: async (name) => answer(`drop ${name}`) === "confirm",
      saveAs: {
        pick: (defaultName) => invoke("save_file_dialog", { defaultName }) as Promise<string | null>,
        write: writeFile, tell: (message) => { told.push(message); }, platform: "Linux x86_64",
      },
    });
    const state: AppState = createAppState({
      paneManager: manager, getStoredTheme: () => "system", applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      documentNotice: noticeOf,
    });
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
    const ask = async (tabs: readonly { fileName: string }[]) => answer(`close ${tabs.map((tab) => tab.fileName).join(", ")}`);
    const onFailure = (error: unknown, tab: { filePath: string }) => { told.push(`${tab.filePath}: ${String(error)}`); };
    const folder: ReturnType<typeof createFolder> = createFolder({
      state, rootPaths, setRootPaths, watcher, onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: ask, onRootCloseSaveFailed: onFailure,
    });
    const exits: number[] = [];
    const leaving = createQuit({
      chats: { flush: async () => {} },
      panes: manager.panes, activePane: manager.activePane, scratchHasContent: () => false,
      rootPathOf: (rootId) => rootPaths().get(rootId), rootNameOf: folder.getPathName, disk: folder.documentDisk,
      ask: async ({ files }) => answer(`quit ${files.map((entry) => entry.fileName).join(", ")}`) === "confirm",
      isDialogOpen: () => false, showWindow: async () => {}, isInstalling: () => false,
      exit: async (code) => { exits.push(code); },
    });
    const closeTab = (pane: PaneStore, id: string) => runPaneTabsCloseGesture({
      panes: manager.panes, originPane: pane, tabIds: [id],
      rootPathOf: (tab) => rootPaths().get(tab.rootId), rootNameOf: folder.getPathName,
      isDestinationless: () => false, scratchHasContent: () => false,
      confirm: ask, reportSaveFailure: onFailure, disk: folder.documentDisk,
    });
    return { state, manager, actions, folder, leaving, closeTab, exits, rootPaths, drawings: withOpenDrawings({ folder }) };
  });
  await app.folder.openFolderPath(ROOT);
  flush();
  render(() => (
    <For each={app.manager.panes()}>
      {(pane, i) => (
        <PaneView
          pane={pane} paneIndex={i()} isActive={i() === app.manager.activePaneIndex()} state={app.state}
          renderExcalidraw={(entry, rootId) => {
            const path = createMemo(() => app.rootPaths().has(rootId) ? `${app.rootPaths().get(rootId)}/${entry.path}` : null);
            return (
              <Show when={path()}>
                {(now) => <ExcalidrawFrame filePath={now()} onSaveError={(_path, message) => { saveErrors.push(message); }} />}
              </Show>
            );
          }}
        />
      )}
    </For>
  ));
  return { ...app, told, asked, answers, saveErrors };
}
type App = Awaited<ReturnType<typeof mountApp>>;

const paneEl = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const guest = (index = 0) => paneEl(index).querySelector("z-frame") as unknown as Guest;
const onScreen = (index = 0) => guest(index)?.drawingData?.elements.map(({ id }) => id);
const strip = (index = 0) => paneEl(index).querySelector<HTMLElement>('[data-slot="pane-notice"]');
const noticeText = (index = 0) => strip(index)?.querySelector("p")?.textContent ?? null;
const buttons = (index = 0) => [...strip(index)!.querySelectorAll("button")].map((el) => el.textContent);
async function press(name: string, index = 0) {
  [...strip(index)!.querySelectorAll("button")].find((el) => el.textContent === name)!.click();
  await settle();
}
/** The page also tells the pictures of the last scene that it got. */
const draw = (index: number, ...ids: string[]) =>
  guest(index).save({ ...scene(...ids), files: (guest(index).drawingData as { files?: object } | undefined)?.files ?? {} } as never);
/** The event of the watcher for a file. */
async function event(path = ONE) {
  drawingFiles.changedOnDisk(pathMatcher([path]).matches);
  await settle();
}
async function open(app: App, entry = one) {
  void app.actions.openFile(entry, ROOT, true);
  await settle();
}

/** `one` open, drawn on, while another program wrote "outside" into it. */
async function held() {
  const app = await mountApp();
  await open(app);
  await draw(0, "one", "mine");
  disk.set(ONE, text("outside"));
  await written();
  expect([shapes(), noticeText()]).toEqual([["outside"], NOTICE]);
  return app;
}

describe("the file of a drawing changed on the disk (MRK-198)", () => {
  it("a stroke is not written over it, and the notice asks which one", async () => {
    await held();
    expect(buttons()).toEqual(CHOICES);
    expect([count("write_file"), onScreen()]).toEqual([0, ["one"]]);
  });

  for (const [language, choices] of [
    ["pt-BR", ["Manter o meu", "Usar o do disco", "Salvar uma cópia…"]],
    ["es", ["Conservar el mío", "Usar el del disco", "Guardar una copia…"]],
  ] as const) {
    it(`speaks of a drawing, not of a text: ${language}`, async () => {
      await held();
      switchLocale(language);
      flush();
      expect(buttons()).toEqual(choices);
      expect(noticeText()).toMatch(/desenho continua aqui|dibujo sigue aquí/);
    });
  }

  it("the watcher gives the notice at once, before the write", async () => {
    const app = await mountApp();
    await open(app);
    await draw(0, "one", "mine");
    disk.set(ONE, text("outside"));
    await event();
    expect(noticeText()).toBe(NOTICE);
    await written();
    expect(shapes()).toEqual(["outside"]);
  });

  it("an outside write during our write is found by the next stroke", async () => {
    const app = await mountApp();
    await open(app);
    const writing = Promise.withResolvers<void>();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    await draw(0, "one", "a");
    await settle(110);
    expect(count("write_file")).toBe(1);
    await draw(0, "one", "a", "b");
    writing.resolve();
    before = () => {};
    await settle();
    expect(shapes()).toEqual(["one", "a"]);
    disk.set(ONE, text("outside"));
    await written();
    expect([shapes(), noticeText()]).toEqual([["outside"], NOTICE]);
  });

  it("an outside write during the read before our write", async () => {
    const app = await mountApp();
    await open(app);
    const reading = Promise.withResolvers<void>();
    before = (command) => (command === "read_file" ? reading.promise : undefined);
    await draw(0, "one", "mine");
    await written();
    disk.set(ONE, text("outside"));
    reading.resolve();
    await written();
    expect([shapes(), noticeText()]).toEqual([["outside"], NOTICE]);
  });

  for (const [what, content] of [
    ["empty", ""], ["broken", "{ not a drawing"], ["much bigger", text(...Array.from({ length: 20_000 }, (_, i) => `shape ${i}`))],
  ] as const) {
    it(`is not written over when it is ${what}`, async () => {
      const app = await mountApp();
      await open(app);
      await draw(0, "one", "mine");
      disk.set(ONE, content);
      await written();
      expect(disk.get(ONE) === content).toBe(true);
      expect(noticeText()).toBe(NOTICE);
    });
  }

  it("is not written over when it is no text any more", async () => {
    const app = await mountApp();
    await open(app);
    before = (command) => { if (command === "read_file") throw "stream did not contain valid UTF-8"; };
    await draw(0, "one", "mine");
    await written();
    expect([count("write_file"), noticeText()]).toEqual([0, NOTICE]);
  });

  it("a read that is refused writes nothing, and says why like a write that fails", async () => {
    const app = await mountApp();
    await open(app);
    before = (command) => { if (command === "read_file") throw DENIED; };
    await draw(0, "one", "mine");
    await written();
    expect([count("write_file"), noticeText(), app.saveErrors]).toEqual([0, null, [DENIED]]);
    before = () => {};
    await drawingFiles.saveFile(ONE);
    expect(shapes()).toEqual(["one", "mine"]);
  });

  it("a file deleted by another program is made again, as before", async () => {
    const app = await mountApp();
    await open(app);
    await draw(0, "one", "mine");
    disk.delete(ONE);
    await written();
    expect([shapes(), noticeText()]).toEqual([["one", "mine"], null]);
  });
});

describe("Keep mine", () => {
  it("writes the last strokes, also over a second outside change, and the drawing saves alone again", async () => {
    await held();
    await draw(0, "one", "mine", "after the notice");
    disk.set(ONE, text("outside again"));
    await press("Keep mine");
    expect([shapes(), noticeText()]).toEqual([["one", "mine", "after the notice"], null]);
    await draw(0, "one", "next");
    await written();
    expect([shapes(), noticeText()]).toEqual([["one", "next"], null]);
  });

  it("a stroke made while it writes is saved after it", async () => {
    await held();
    const writing = Promise.withResolvers<void>();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    await press("Keep mine");
    await draw(0, "one", "mine", "late");
    before = () => {};
    writing.resolve();
    await settle();
    // The choice is done, although a stroke still waits for its own write.
    expect([shapes(), noticeText()]).toEqual([["one", "mine"], null]);
    await written();
    expect([shapes(), noticeText()]).toEqual([["one", "mine", "late"], null]);
  });

  it("stays when the disk refuses it, and says why", async () => {
    const app = await held();
    before = (command) => { if (command === "write_file") throw DENIED; };
    await press("Keep mine");
    await written();
    expect([app.saveErrors, noticeText(), shapes()]).toEqual([[DENIED], NOTICE, ["outside"]]);
    before = () => {};
    // Nothing chooses for the person afterwards.
    await draw(0, "one", "mine", "more");
    await written();
    expect([shapes(), noticeText()]).toEqual([["outside"], NOTICE]);
    await press("Keep mine");
    expect([shapes(), noticeText()]).toEqual([["one", "mine", "more"], null]);
  });
});

describe("Use the one on disk", () => {
  it("asks first: No changes nothing, Yes shows the file, which saves alone again", async () => {
    const app = await held();
    await press("Use the one on disk");
    expect([app.asked, onScreen(), noticeText()]).toEqual([["drop one.excalidraw"], ["one"], NOTICE]);
    expect(drawingFiles.unsaved(ONE)).toContain("mine");
    app.answers.push("confirm");
    await press("Use the one on disk");
    await written();
    expect([onScreen(), shapes(), noticeText()]).toEqual([["outside"], ["outside"], null]);
    await draw(0, "outside", "next");
    await written();
    expect([shapes(), noticeText()]).toEqual([["outside", "next"], null]);
  });

  for (const [what, content, reason] of [
    ["broken", "{ not a drawing", "Expected property name"],
    ["not a drawing", '{"name":"x"}', '"elements" is not a list of shapes'],
    ["gone", undefined, "No such file"],
  ] as const) {
    it(`with a file that is ${what} says why, asks nothing and keeps mine`, async () => {
      const app = await held();
      if (content === undefined) disk.delete(ONE); else disk.set(ONE, content);
      app.answers.push("confirm");
      await press("Use the one on disk");
      expect(app.asked).toEqual([]);
      expect(app.told).toEqual([expect.stringContaining(`Could not open this drawing. No change was made to the file. Reason: ${reason}`)]);
      expect([onScreen(), noticeText(), disk.get(ONE)]).toEqual([["one"], NOTICE, content]);
      expect(drawingFiles.unsaved(ONE)).toContain("mine");
    });
  }

  it("the file breaks while the question is open: mine stays", async () => {
    const app = await held();
    app.answers.push("confirm");
    let reads = 0;
    before = (command) => { if (command === "read_file" && (reads += 1) === 2) disk.set(ONE, "{ cut"); };
    await press("Use the one on disk");
    expect(app.asked).toEqual(["drop one.excalidraw"]);
    expect([app.told.length, onScreen(), noticeText()]).toEqual([1, ["one"], NOTICE]);
  });
});

it("Save a copy writes the drawing elsewhere, and the notice stays", async () => {
  await held();
  picked = `${ROOT}/copy.excalidraw`;
  await press("Save a copy…");
  expect([shapes(picked), shapes(), noticeText()]).toEqual([["one", "mine"], ["outside"], NOTICE]);
});

describe("the notice leaves by itself", () => {
  it("when the file has the old drawing again, and mine is saved", async () => {
    await held();
    disk.set(ONE, text("one"));
    await event();
    expect([shapes(), noticeText()]).toEqual([["one", "mine"], null]);
  });

  it("when the file has mine, also in another form", async () => {
    await held();
    disk.set(ONE, `${JSON.stringify(JSON.parse(drawingFiles.unsaved(ONE)!), null, 4)}\r\n`);
    await event();
    expect([count("write_file"), noticeText(), drawingFiles.unsaved(ONE)]).toEqual([0, null, undefined]);
  });

  it("not when the file has a third drawing", async () => {
    await held();
    disk.set(ONE, text("third"));
    await event();
    expect([shapes(), noticeText()]).toEqual([["third"], NOTICE]);
  });
});

describe("our own writes are no outside change", () => {
  it("drawing without a stop, with the event of each write and a slow disk", async () => {
    const app = await mountApp();
    await open(app);
    before = () => new Promise((resolve) => { setTimeout(resolve, 90); });
    let notices = 0;
    const seen = new MutationObserver(() => { if (strip()) notices += 1; });
    seen.observe(document.body, { childList: true, subtree: true });
    const ids = ["one"];
    let events = 0;
    for (let i = 0; i < 40; i += 1) {
      ids.push(`stroke ${i}`);
      // The page does not wait for the disk.
      expect(await Promise.race([draw(0, ...ids), Promise.resolve().then(() => Promise.resolve()).then(() => "later")])).not.toBe("later");
      await vi.advanceTimersByTimeAsync(i % 4 === 3 ? 520 : 60);
      flush();
      if (count("write_file") > events) {
        events += 1;
        drawingFiles.changedOnDisk(pathMatcher([ONE]).matches);
      }
    }
    await written();
    seen.disconnect();
    expect([shapes(), notices, events > 5]).toEqual([ids, 0, true]);
    // The events of our writes write nothing by themselves.
    expect(count("write_file")).toBeLessThanOrEqual(11);
  });

  it("another program changes only the form of the file", async () => {
    const app = await mountApp();
    await open(app);
    disk.set(ONE, `\uFEFF${JSON.stringify(scene("one"), null, 2).replace(/\n/g, "\r\n")}`);
    await draw(0, "one", "mine");
    await written();
    expect([shapes(), noticeText()]).toEqual([["one", "mine"], null]);
  });

  it("a write that failed and left a cut file is ours too", async () => {
    const app = await mountApp();
    await open(app);
    let cut = true;
    before = (command) => {
      if (command !== "write_file" || !cut) return;
      disk.set(ONE, drawingFiles.unsaved(ONE)!.slice(0, 20));
      throw "No space left on device (os error 28)";
    };
    await draw(0, "one", "mine");
    await written();
    expect([app.saveErrors.length, noticeText()]).toEqual([1, null]);
    cut = false;
    await draw(0, "one", "mine", "more");
    await written();
    expect([shapes(), noticeText()]).toEqual([["one", "mine", "more"], null]);
  });

  it("the same drawing in two panes: the strokes of both stay (MRK-351)", async () => {
    const app = await mountApp();
    await open(app);
    app.manager.splitFromActive();
    flush();
    await open(app);
    expect([onScreen(0), onScreen(1)]).toEqual([["one"], ["one"]]);
    await draw(0, "one", "left");
    await written();
    expect(shapes()).toEqual(["one", "left"]);
    await draw(1, "one", "right");
    await written();
    expect([shapes(), noticeText(1)]).toEqual([["one", "left", "right"], null]);
    await draw(0, "one", "left again");
    await written();
    expect([shapes(), noticeText(0), noticeText(1)]).toEqual([["one", "right", "left again"], null, null]);
  });
});

describe("the notice is there, then", () => {
  it("both panes show it, and Keep mine in one settles both", async () => {
    const app = await mountApp();
    await open(app);
    app.manager.splitFromActive();
    flush();
    await open(app);
    await draw(0, "one", "mine");
    disk.set(ONE, text("outside"));
    await written();
    expect([noticeText(0), noticeText(1)]).toEqual([NOTICE, NOTICE]);
    await press("Keep mine", 1);
    expect([shapes(), noticeText(0), noticeText(1)]).toEqual([["one", "mine"], null, null]);
    await draw(1, "one", "right");
    await written();
    expect([shapes(), noticeText(1)]).toEqual([["one", "mine", "right"], null]);
  });

  it("both panes show it, and Use the one on disk in one shows it in both", async () => {
    const app = await mountApp();
    await open(app);
    app.manager.splitFromActive();
    flush();
    await open(app);
    await draw(0, "one", "mine");
    disk.set(ONE, text("outside"));
    await written();
    app.answers.push("confirm");
    await press("Use the one on disk", 1);
    expect([onScreen(0), onScreen(1), noticeText(0), noticeText(1)]).toEqual([["outside"], ["outside"], null, null]);
  });

  it("a visit to another tab, and Save, change nothing; the strokes come back", async () => {
    const app = await held();
    await open(app, two);
    await written();
    expect([onScreen(), noticeText(), shapes()]).toEqual([["two"], null, ["outside"]]);
    await open(app);
    expect([onScreen(), noticeText()]).toEqual([["one", "mine"], NOTICE]);
    await drawingFiles.saveFile(ONE);
    expect(shapes()).toEqual(["outside"]);
    await draw(0, "one", "mine", "more");
    await press("Keep mine");
    expect(shapes()).toEqual(["one", "mine", "more"]);
  });

  it("a canvas opened again still knows what the strokes were drawn over", async () => {
    const app = await held();
    await open(app, two);
    await open(app);
    await draw(0, "one", "mine", "more");
    disk.set(ONE, text("one"));
    await event();
    expect([shapes(), noticeText()]).toEqual([["one", "mine", "more"], null]);
  });

  it("a read that is refused changes nothing, and opens no message over it", async () => {
    const app = await held();
    before = (command) => { if (command === "read_file") throw DENIED; };
    await draw(0, "one", "mine", "more");
    await written();
    expect([app.saveErrors, noticeText(), shapes()]).toEqual([[], NOTICE, ["outside"]]);
  });

  it("the other pane, which already showed the outside change, draws on top of what Keep mine wrote", async () => {
    const app = await mountApp();
    await open(app);
    app.manager.splitFromActive();
    flush();
    await open(app, two);
    disk.set(ONE, text("outside"));
    await open(app);
    expect([onScreen(0), onScreen(1)]).toEqual([["one"], ["outside"]]);
    await draw(0, "one", "mine");
    await written();
    await press("Keep mine");
    await draw(1, "outside", "right");
    await written();
    expect([shapes(), noticeText(0), noticeText(1)]).toEqual([["one", "mine", "right"], null, null]);
  });

  it("a rename takes it along", async () => {
    const app = await held();
    void app.drawings.rename(one, ROOT, "new.excalidraw");
    await written();
    const to = `${ROOT}/new.excalidraw`;
    expect([shapes(to), shapes(), onScreen(), noticeText()]).toEqual([
      ["outside"], null, ["one", "mine"], NOTICE.replace("one.", "new."),
    ]);
    await press("Keep mine");
    expect([shapes(to), noticeText()]).toEqual([["one", "mine"], null]);
  });

  it("a delete by the person ends it, and brings nothing back", async () => {
    const app = await held();
    void app.drawings.delete(one, ROOT);
    await written();
    expect([shapes(), drawingFiles.heldChanges()]).toEqual([null, []]);
  });

  for (const gesture of ["tab", "folder"] as const) {
    describe(`the close of the ${gesture}`, () => {
      const close = async (app: App) => {
        const pane = app.manager.activePane();
        void (gesture === "tab" ? app.closeTab(pane, pane.tabs.activeTabId()!) : app.folder.requestCloseRoot(ROOT));
        await written();
        return app.manager.activePane().tabs.tabs().some((tab) => tab.filePath === one.path);
      };

      it("asks; Cancel keeps everything", async () => {
        const app = await held();
        expect(await close(app)).toBe(true);
        expect([app.asked, noticeText(), shapes()]).toEqual([["close one.excalidraw"], NOTICE, ["outside"]]);
      });

      it("Save and close writes nothing over it, and stays open", async () => {
        const app = await held();
        app.answers.push("confirm");
        expect(await close(app)).toBe(true);
        expect([app.told.length, noticeText(), shapes()]).toEqual([1, NOTICE, ["outside"]]);
      });

      it("Save and close saves and closes once the file has the old drawing again", async () => {
        const app = await held();
        disk.set(ONE, text("one"));
        app.answers.push("confirm");
        expect(await close(app)).toBe(false);
        expect([app.told, shapes()]).toEqual([[], ["one", "mine"]]);
      });

      it("Discard closes it and drops the strokes", async () => {
        const app = await held();
        app.answers.push("deny");
        expect(await close(app)).toBe(false);
        expect([shapes(), drawingFiles.heldChanges()]).toEqual([["outside"], []]);
      });
    });
  }

  for (const gesture of ["tab", "folder"] as const) {
    const close = async (app: App) => {
      const pane = app.manager.activePane();
      void (gesture === "tab" ? app.closeTab(pane, pane.tabs.activeTabId()!) : app.folder.requestCloseRoot(ROOT));
      await settle();
      return app.manager.activePane().tabs.tabs().some((tab) => tab.filePath === one.path);
    };

    it(`the ${gesture} closes before the stroke was written over a changed file: it asks too`, async () => {
      const app = await mountApp();
      await open(app);
      await draw(0, "one", "mine");
      disk.set(ONE, text("outside"));
      expect(await close(app)).toBe(true);
      expect([app.asked, noticeText(), shapes()]).toEqual([["close one.excalidraw"], NOTICE, ["outside"]]);
    });

    it(`the ${gesture} closes before the stroke was written over our own file: saved, with no question`, async () => {
      const app = await mountApp();
      await open(app);
      await draw(0, "one", "mine");
      expect(await close(app)).toBe(false);
      expect([app.asked, shapes()]).toEqual([[], ["one", "mine"]]);
    });
  }

  it("the exit asks: Cancel keeps the strokes, Yes leaves, and nothing is written", async () => {
    const app = await held();
    void app.leaving.quit();
    await settle(600);
    expect([app.asked, app.exits, noticeText()]).toEqual([["quit one.excalidraw"], [], NOTICE]);
    app.answers.push("confirm");
    void app.leaving.quit();
    await settle(600);
    expect([app.asked.length, app.exits, shapes()]).toEqual([2, [0], ["outside"]]);
  });

  it("the exit finds the change by itself", async () => {
    const app = await mountApp();
    await open(app);
    await draw(0, "one", "mine");
    disk.set(ONE, text("outside"));
    void app.leaving.quit();
    await settle(100);
    expect([app.asked, app.exits, shapes()]).toEqual([["quit one.excalidraw"], [], ["outside"]]);
  });
});

describe("the person accepted to lose the strokes, and the other program saves again (MRK-294)", () => {
  const again = () => disk.set(ONE, JSON.stringify({ ...JSON.parse(text("outside")), tag: "v2" }));

  it("during the download of an update: it installs", async () => {
    const app = await held();
    app.answers.push("confirm");
    let mayInstall: boolean | undefined;
    void app.leaving.update(async (beforeInstall) => { again(); mayInstall = await beforeInstall(); });
    for (let i = 0; i < 6; i += 1) await written();
    expect([app.asked, mayInstall]).toEqual([["quit one.excalidraw"], true]);
  });

  it("while the exit asks: it leaves with one question", async () => {
    const app = await held();
    app.answers.push("confirm", "confirm");
    const shift = app.answers.shift.bind(app.answers);
    app.answers.shift = () => {
      if (app.asked.length === 1) again();
      return shift();
    };
    void app.leaving.quit();
    for (let i = 0; i < 6; i += 1) await written();
    expect([app.asked, app.exits]).toEqual([["quit one.excalidraw"], [0]]);
  });
});

describe("the exit with drawings that the disk refuses (MRK-199)", () => {
  const TWO = `${ROOT}/two.excalidraw`;
  let refused: Set<string>;
  beforeEach(() => {
    refused = new Set();
    before = (command, path) => { if (command === "write_file" && refused.has(path)) throw DENIED; };
  });
  const long = async () => { for (let i = 0; i < 4; i += 1) await written(); };

  async function twoDrawings() {
    const app = await mountApp();
    await open(app);
    app.manager.splitFromActive();
    flush();
    await open(app, two);
    await draw(0, "one", "left");
    await draw(1, "two", "right");
    return app;
  }

  /** `one` has a stroke that the person accepted to lose, and the update downloads. */
  async function accepted() {
    const app = await mountApp();
    await open(app);
    refused.add(ONE);
    await draw(0, "one", "mine");
    app.answers.push("confirm");
    const download = Promise.withResolvers<void>();
    void app.leaving.update(() => download.promise);
    await written();
    expect(app.asked).toEqual(["quit one.excalidraw"]);
    refused.clear();
    return { ...app, download };
  }

  describe.each(["tab", "folder"] as const)("the close of the %s", (gesture) => {
    /** `one` has a stroke that the disk does not take. */
    async function drawn() {
      const app = await mountApp();
      await open(app);
      refused.add(ONE);
      await draw(0, "one", "mine");
      await written();
      app.saveErrors.length = 0;
      return app;
    }
    const isOpen = (app: App) => app.manager.activePane().tabs.tabs().some((tab) => tab.filePath === one.path);
    async function close(app: App) {
      const pane = app.manager.activePane();
      void (gesture === "tab" ? app.closeTab(pane, pane.tabs.activeTabId()!) : app.folder.requestCloseRoot(ROOT));
      await long();
      return !isOpen(app);
    }

    it("asks by name, with no other message; Cancel keeps the strokes, and Save writes them later", async () => {
      const app = await drawn();
      expect(await close(app)).toBe(false);
      expect([app.asked, app.saveErrors, drawingFiles.unsaved(ONE)]).toEqual([["close one.excalidraw"], [], expect.stringContaining('"mine"')]);
      refused.clear();
      await drawingFiles.saveFile(ONE);
      expect(shapes()).toEqual(["one", "mine"]);
    });

    it("Save and close stays open and says why, while the disk refuses", async () => {
      const app = await drawn();
      app.answers.push("confirm");
      expect(await close(app)).toBe(false);
      expect([app.told, app.saveErrors, shapes()]).toEqual([[`one.excalidraw: Error: ${DENIED}`], [], ["one"]]);
    });

    it("Save and close saves and closes, once the disk takes it", async () => {
      const app = await drawn();
      app.answers.push("confirm");
      const shift = app.answers.shift.bind(app.answers);
      app.answers.shift = () => { refused.clear(); return shift(); };
      expect(await close(app)).toBe(true);
      expect([app.told, shapes()]).toEqual([[], ["one", "mine"]]);
    });

    it("Discard closes and writes nothing, also when the disk works again just then", async () => {
      const app = await drawn();
      app.answers.push("deny");
      const shift = app.answers.shift.bind(app.answers);
      app.answers.shift = () => { refused.clear(); return shift(); };
      expect(await close(app)).toBe(true);
      await long();
      expect([shapes(), drawingFiles.unsavedChanges()]).toEqual([["one"], []]);
    });

    it("a write that does not end is in the question after 2 seconds", async () => {
      const app = await mountApp();
      await open(app);
      const write = Promise.withResolvers<void>();
      // The queue is shared by the tests: this write must not stay on its way.
      onTestFinished(write.resolve);
      before = (command) => (command === "write_file" ? write.promise : undefined);
      await draw(0, "one", "mine");
      const pane = app.manager.activePane();
      void (gesture === "tab" ? app.closeTab(pane, pane.tabs.activeTabId()!) : app.folder.requestCloseRoot(ROOT));
      await settle(450);
      expect([app.asked, isOpen(app)]).toEqual([[], true]);
      await settle(100);
      expect([app.asked, isOpen(app)]).toEqual([["close one.excalidraw"], true]);
    });
  });

  it("two drawings: one question with both names, and nothing is written after the answer", async () => {
    const app = await twoDrawings();
    refused = new Set([ONE, TWO]);
    app.answers.push("confirm");
    void app.leaving.quit();
    await long();
    expect([app.asked, app.exits]).toEqual([["quit one.excalidraw, two.excalidraw"], [0]]);
    expect([app.saveErrors, shapes(), shapes(TWO)]).toEqual([[], ["one"], ["two"]]);
  });

  it("two drawings, one refused: the other is saved and is not in the question", async () => {
    const app = await twoDrawings();
    refused = new Set([TWO]);
    void app.leaving.quit();
    await settle(200);
    expect([app.asked, app.exits, shapes()]).toEqual([["quit two.excalidraw"], [], ["one", "left"]]);
  });

  it("a stroke made while the question is open gets its own question", async () => {
    const app = await mountApp();
    await open(app);
    refused.add(ONE);
    await draw(0, "one", "a");
    app.answers.push("confirm", "confirm");
    const shift = app.answers.shift.bind(app.answers);
    app.answers.shift = () => {
      if (app.asked.length === 1) void draw(0, "one", "a", "b");
      return shift();
    };
    void app.leaving.quit();
    await long();
    expect([app.asked, app.exits]).toEqual([["quit one.excalidraw", "quit one.excalidraw"], [0]]);
  });

  it("a stroke made while the question is open is saved when the disk works again by then", async () => {
    const app = await mountApp();
    await open(app);
    refused.add(ONE);
    await draw(0, "one", "a");
    app.answers.push("confirm");
    const shift = app.answers.shift.bind(app.answers);
    app.answers.shift = () => {
      refused.clear();
      void draw(0, "one", "a", "b");
      return shift();
    };
    void app.leaving.quit();
    await long();
    expect([app.asked, app.exits, shapes()]).toEqual([["quit one.excalidraw"], [0], ["one", "a", "b"]]);
  });

  it("an accepted drawing whose canvas closed during the download is saved when the update stops", async () => {
    const app = await accepted();
    await open(app, two);
    await long();
    expect(shapes()).toEqual(["one"]);
    app.download.resolve();
    await written();
    expect(shapes()).toEqual(["one", "mine"]);
  });

  it("Save of an accepted drawing writes it: the person asked", async () => {
    await accepted();
    await drawingFiles.saveFile(ONE);
    expect(shapes()).toEqual(["one", "mine"]);
  });

  it("a new stroke on an accepted drawing is saved during the download", async () => {
    await accepted();
    await draw(0, "one", "mine", "more");
    await written();
    expect(shapes()).toEqual(["one", "mine", "more"]);
  });

  it("a write that hangs, is accepted and then fails is not tried again, unless the app stays", async () => {
    const app = await mountApp();
    await open(app);
    const write = Promise.withResolvers<void>();
    let hangs = true;
    before = (command) => (command === "write_file" && hangs ? write.promise : undefined);
    await draw(0, "one", "mine");
    app.answers.push("confirm");
    const download = Promise.withResolvers<void>();
    void app.leaving.update(() => download.promise);
    await settle(600);
    expect(app.asked).toEqual(["quit one.excalidraw"]);
    hangs = false;
    write.reject(DENIED);
    await long();
    expect([count("write_file"), shapes(), app.saveErrors]).toEqual([1, ["one"], []]);
    download.resolve();
    await written();
    expect(shapes()).toEqual(["one", "mine"]);
  });

  for (const [what, command] of [["read", "read_file"], ["first write", "write_file"]] as const) {
    it(`an accepted drawing is not written after a ${what} that ends late`, async () => {
      const app = await mountApp();
      await open(app);
      const late = Promise.withResolvers<void>();
      before = (called) => (called === command ? late.promise : undefined);
      await draw(0, "one", "mine");
      app.answers.push("confirm");
      void app.leaving.update(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(1_900);
      expect(app.asked).toEqual([]);
      before = () => {};
      // The write is tried again 400 ms later, when the person has answered.
      if (command === "write_file") late.reject(DENIED);
      await settle(100);
      expect(app.asked).toEqual(["quit one.excalidraw"]);
      if (command === "read_file") late.resolve();
      await long();
      expect([shapes(), count("write_file")]).toEqual([["one"], command === "write_file" ? 1 : 0]);
    });
  }

  it("the last try of a write fails after the answer: no message, and it is saved when the update stops", async () => {
    const app = await mountApp();
    await open(app);
    const late = Promise.withResolvers<void>();
    before = (command) => {
      if (command !== "write_file") return;
      if (count("write_file") === 1) throw DENIED;
      return late.promise;
    };
    await draw(0, "one", "mine");
    app.answers.push("confirm");
    const download = Promise.withResolvers<void>();
    void app.leaving.update(() => download.promise);
    await settle(600);
    expect([app.asked, count("write_file")]).toEqual([["quit one.excalidraw"], 2]);
    late.reject(DENIED);
    await open(app, two);
    await long();
    expect([app.saveErrors, count("write_file"), shapes()]).toEqual([[], 2, ["one"]]);
    before = () => {};
    download.resolve();
    await written();
    expect(shapes()).toEqual(["one", "mine"]);
  });

  it("another program saves the file of an accepted drawing during the download: the update installs", async () => {
    const app = await mountApp();
    await open(app);
    refused.add(ONE);
    await draw(0, "one", "mine");
    app.answers.push("confirm");
    let mayInstall: boolean | undefined;
    void app.leaving.update(async (beforeInstall) => {
      disk.set(ONE, JSON.stringify({ ...scene("outside"), tag: "v2" }));
      drawingFiles.changedOnDisk(pathMatcher([ONE]).matches);
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      mayInstall = await beforeInstall();
    });
    await long();
    expect([app.asked, mayInstall, shapes()]).toEqual([["quit one.excalidraw"], true, ["outside"]]);
  });

  it("Keep mine on an accepted drawing writes it: the person chose", async () => {
    const app = await held();
    app.answers.push("confirm");
    void app.leaving.update(() => new Promise(() => {}));
    await written();
    expect(app.asked).toEqual(["quit one.excalidraw"]);
    await press("Keep mine");
    expect([shapes(), noticeText()]).toEqual([["one", "mine"], null]);
  });

  it("Keep mine on an accepted drawing says why when the disk refuses it", async () => {
    const app = await held();
    app.answers.push("confirm");
    void app.leaving.update(() => new Promise(() => {}));
    await written();
    refused.add(ONE);
    await press("Keep mine");
    await written();
    expect([app.saveErrors, noticeText(), shapes()]).toEqual([[DENIED], NOTICE, ["outside"]]);
  });

  it("the host that takes the file over after Cancel is not written over", async () => {
    const files = new Map([["/f", "old"]]);
    let refuses = true;
    const drawings = createDrawingFiles({
      read: async (path) => files.get(path)!,
      write: async (path, content) => { if (refuses) throw DENIED; files.set(path, content); },
    });
    const canvas = drawings.open("/f", () => {});
    await canvas.read();
    canvas.change("mine");
    await written();
    drawings.resume();
    await written();
    canvas.discard();
    refuses = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(files.get("/f")).toBe("old");
  });
});

describe("the diagram of the assistant", () => {
  const target = { absPath: ONE, rel: one.path, root: ROOT };
  /** What the assistant hears when it generates: null when it wrote. */
  async function refusal(mode: "append" | "replace-all", at = target): Promise<string | null> {
    const result = await writeGeneratedDrawing(at, scene("generated"), mode, {
      createFile: async () => { disk.set(at.absPath, ""); },
      readFileByPath: async () => disk.get(at.absPath) ?? null,
      writeFile: async (path, content) => { disk.set(path, content); },
    });
    return result.ok ? null : result.error;
  }

  it("is refused while the person has not chosen", async () => {
    await held();
    for (const mode of ["append", "replace-all"] as const) {
      expect(await refusal(mode)).toContain("has not chosen");
      expect([shapes(), noticeText()]).toEqual([["outside"], NOTICE]);
    }
  });

  it("does not replace a change that no canvas shows; the canvas shows it then, and the next call goes on", async () => {
    const app = await mountApp();
    await open(app);
    disk.set(ONE, text("outside"));
    expect(await refusal("replace-all")).toContain("was changed outside the app");
    await settle();
    expect([shapes(), onScreen()]).toEqual([["outside"], ["outside"]]);
    expect(await refusal("replace-all")).toBeNull();
    expect(shapes()).toEqual(["generated"]);
  });

  it("replaces what the canvas shows, and adds to a change that no canvas shows", async () => {
    const app = await mountApp();
    await open(app);
    disk.set(ONE, text("outside"));
    expect(await refusal("append")).toBeNull();
    expect(shapes()).toEqual(["outside", "generated"]);
    disk.set(ONE, text("one"));
    expect(await refusal("replace-all")).toBeNull();
    expect(shapes()).toEqual(["generated"]);
  });

  it("may make a file, and replace one that is not open", async () => {
    await mountApp();
    expect(await refusal("replace-all")).toBeNull();
    expect(shapes()).toEqual(["generated"]);
    const added = `${ROOT}/new.excalidraw`;
    expect(await refusal("replace-all", { absPath: added, rel: "new.excalidraw", root: ROOT })).toBeNull();
    expect(shapes(added)).toEqual(["generated"]);
  });
});

describe("the queue of the changes, with a disk that answers late", () => {
  /** Every read takes the text at once and answers when the test says. */
  function queue() {
    const files = new Map([["/f", "old"]]);
    const reads: (() => void)[] = [];
    const writes: string[] = [];
    let late = false;
    let gate: Promise<void> | undefined;
    const drawings = createDrawingFiles({
      read: async (path) => {
        const now = files.get(path)!;
        if (late) await new Promise<void>((resolve) => { reads.push(resolve); });
        return now;
      },
      write: async (path, content) => {
        writes.push(content);
        await gate;
        files.set(path, content);
      },
    });
    const errors: string[] = [];
    const canvas = async () => {
      const file = drawings.open("/f", (_path, message) => { errors.push(message); });
      await file.read();
      return file;
    };
    /** The next writes wait for the function this returns. */
    const gateWrite = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return resolve;
    };
    return { drawings, files, reads, writes, canvas, gateWrite, setLate: (value: boolean) => { late = value; } };
  }

  it("a canvas that opens during a write of the other one shows the newer text", async () => {
    const q = queue();
    const first = await q.canvas();
    q.setLate(true);
    const second = q.drawings.open("/f", () => {});
    const opened = second.read();
    await settle();
    q.setLate(false);
    first.change("new");
    await q.drawings.saveFile("/f");
    expect(q.files.get("/f")).toBe("new");
    q.reads[0]!();
    expect(await opened).toBe("new");
    second.change("newer");
    await q.drawings.saveFile("/f");
    expect([q.files.get("/f"), q.drawings.isHeld("/f")]).toEqual(["newer", false]);
  });

  it("a drawing whose write failed and left nothing, written by somebody else later, is not ours", async () => {
    const files = new Map([["/f", "old"]]);
    let refused = true;
    const drawings = createDrawingFiles({
      read: async (path) => files.get(path)!,
      write: async (path, content) => { if (refused) throw "full"; files.set(path, content); },
    });
    const file = drawings.open("/f", () => {});
    await file.read();
    file.change("mine");
    await written();
    drawings.changedOnDisk(() => true);
    await settle();
    files.set("/f", "mine");
    refused = false;
    file.change("mine, and more");
    await written();
    expect([files.get("/f"), drawings.isHeld("/f")]).toEqual(["mine", true]);
  });

  it("a change that the host dropped during the read is not written", async () => {
    const q = queue();
    const file = await q.canvas();
    q.setLate(true);
    file.change("new");
    const saving = q.drawings.saveFile("/f");
    await settle();
    q.drawings.replaced("/f");
    q.reads[0]!();
    await saving;
    expect(q.writes).toEqual([]);
  });

  it("the event of our write, read before it lands and answered after it, is no outside change", async () => {
    const q = queue();
    const file = await q.canvas();
    file.change("a");
    const landing = q.gateWrite();
    const saving = q.drawings.saveFile("/f");
    while (q.writes.length === 0) await Promise.resolve();
    file.change("a b");
    q.setLate(true);
    q.drawings.changedOnDisk(() => true);
    await settle();
    landing();
    await saving;
    q.setLate(false);
    for (let i = 0; i < 3; i += 1) {
      for (const answer of q.reads) answer();
      await settle();
    }
    expect(q.drawings.isHeld("/f")).toBe(false);
    await written();
    expect(q.files.get("/f")).toBe("a b");
  });

  it("strokes made during a write are written after their canvas closed", async () => {
    const q = queue();
    const file = await q.canvas();
    file.change("a");
    const landing = q.gateWrite();
    const saving = q.drawings.saveFile("/f");
    while (q.writes.length === 0) await Promise.resolve();
    file.change("a b");
    file.close();
    landing();
    await saving;
    await written();
    expect([q.files.get("/f"), q.drawings.isHeld("/f")]).toEqual(["a b", false]);
  });

  it("the host that takes the file over does not lose a change that waits for the person", async () => {
    const q = queue();
    const file = await q.canvas();
    q.files.set("/f", "outside");
    file.change("mine");
    await q.drawings.saveFile("/f");
    file.discard();
    expect([q.drawings.isHeld("/f"), q.drawings.unsaved("/f"), q.files.get("/f")]).toEqual([true, "mine", "outside"]);
  });
});
