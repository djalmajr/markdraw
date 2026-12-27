// Two renames, moves or deletes that reach one file from two open folders, while the
// disk takes long to tell where the folders are (MRK-352). They never wait for each
// other for ever: the second one happens after the first, or the person hears that it
// did not. The folder store, the queue of the drawings and the operations of the tree
// are the real ones; the disk is in memory.
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createAppState } from "./create-app-state.ts";
import { createPaneManager } from "./create-pane-manager.ts";
import { createFolder } from "../../../../apps/desktop/src/lib/folder.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { drawingFiles, quitAfterSavingDrawings, withOpenDrawings } from "../../../../apps/desktop/src/components/drawing-files.ts";

const toasts = vi.hoisted((): { title: string; description?: string }[] => []);
vi.mock("../components/ui/toast.tsx", async (importOriginal) => ({
  ...await importOriginal<object>(), showToast: (toast: { title: string }) => { toasts.push(toast); },
}));

const MISSING = "No such file or directory (os error 2)";
const drawing = (id: string) => JSON.stringify({ type: "excalidraw", elements: [{ id }], appState: {}, files: {} });
const LAST = JSON.stringify({ elements: [{ id: "last" }], appState: {}, files: {} });

let disk: Map<string, string>;
/** Links of the disk: the name, and the folder it leads to. */
let links: Record<string, string>;
/** The answer about where a folder is comes after this. */
let hold: (path: string) => Promise<unknown> | undefined;
/** Runs before the disk renames, moves or deletes. */
let before: (command: string) => Promise<unknown> | undefined;
/** What the disk was asked while a name of a file was taken. */
let askedWhileTaken: string[];
let watched: string[];
/** When the disk was asked to act, in the time of the test. */
let actions: { command: string; at: number }[];
const disposers: (() => void)[] = [];

/** For the system, slashes that follow each other are one. */
function real(path: string): string {
  const plain = path.replace(/\/+/g, "/");
  const link = Object.keys(links).find((from) => plain === from || plain.startsWith(`${from}/`));
  return link ? links[link]! + plain.slice(link.length) : plain;
}
const isIn = (path: string, top: string) => path === top || path.startsWith(`${top}/`);

/** What the disk does by itself, with no app: it is also what the tests compare with. */
function relocateIn(files: Map<string, string>, from: string, to: string | null): void {
  const paths = [...files.keys()].filter((path) => isIn(path, from));
  if (paths.length === 0) throw MISSING;
  if (to !== null && [...files.keys()].some((path) => isIn(path, to))) throw "destination already exists";
  for (const path of paths) {
    if (to !== null) files.set(to + path.slice(from.length), files.get(path)!);
    files.delete(path);
  }
}

const isTaken = (path: string) => {
  const others = drawingFiles.othersEnd([{ from: path, to: null }]);
  others?.catch(() => {});
  return others !== undefined;
};

// The first message loads it, in real time.
beforeAll(async () => { await import("@markdraw/ui/components/ui/toast.tsx"); });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  vi.spyOn(console, "error").mockImplementation(() => {});
  toasts.length = 0;
  links = {};
  askedWhileTaken = [];
  watched = [];
  actions = [];
  hold = () => undefined;
  before = () => undefined;
  const act = async (command: string, from: string, to: string | null) => {
    actions.push({ command, at: Date.now() });
    await before(command);
    relocateIn(disk, real(from), to && real(to));
  };
  const invoke = async (command: string, args: Record<string, string> & { links: string[] }) => {
    if (["reply_link_destination", "read_dir"].includes(command) && watched.some(isTaken)) askedWhileTaken.push(command);
    switch (command) {
      case "plugin:event|listen": return 1;
      case "read_dir": return [];
      case "read_file":
        if (!disk.has(real(args.path!))) throw MISSING;
        return disk.get(real(args.path!));
      case "write_file": disk.set(real(args.path!), args.content!); return;
      case "rename_file": return act(command, `${args.root}/${args.oldRelative}`, `${args.root}/${args.newRelative}`);
      case "move_path": return act(command, `${args.srcRoot}/${args.srcRelative}`, `${args.dstRoot}/${args.dstRelative}`);
      case "trash_path": return act(command, `${args.root}/${args.relative}`, null);
      case "reply_link_destination": {
        await hold(args.links[0]!);
        return { path: real(args.links[0]!), folder: true, exists: true, looked: true, inside: true, place: null, spelled: null };
      }
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, convertFileSrc: (path: string) => path });
});

afterEach(async () => {
  hold = () => undefined;
  before = () => undefined;
  for (const dispose of disposers.splice(0)) dispose();
  // The queue belongs to the window: let it empty before the next test.
  await vi.advanceTimersByTimeAsync(10_000);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
};
const later = (ms: number) => () => new Promise((resolve) => setTimeout(resolve, ms));

async function app(roots: string[]) {
  const parts = createRoot((dispose) => {
    disposers.push(dispose);
    const state = createAppState({
      paneManager: createPaneManager(), getStoredTheme: () => "system", applyTheme: () => {},
      convertAdoc: async () => { throw new Error("unexpected"); },
      convertMarkdown: async () => ({ html: "", frontmatter: null, toc: null, meta: {} }),
    });
    const [rootPaths, setRootPaths] = createSignal(new Map<string, string>());
    const folder = createFolder({ state, rootPaths, setRootPaths, watcher: new FileWatcher(() => {}) });
    return { folder, tree: withOpenDrawings({ folder }) };
  });
  for (const root of roots) await parts.folder.openFolderPath(root);
  await pass();
  return parts;
}
type App = Awaited<ReturnType<typeof app>>;

const entry = (path: string): FSEntry => (path.endsWith(".excalidraw")
  ? { kind: "file", name: path.split("/").pop()!, path }
  : { kind: "directory", name: path.split("/").pop()!, path, children: [] });

/** A canvas that shows the drawing at `path`. */
async function canvasAt(path: string) {
  const canvas = drawingFiles.open(path, () => {});
  disposers.push(() => canvas.close());
  await canvas.read();
  return canvas;
}

/** What an operation answered, or "waits". */
function answerOf(action: Promise<void>): { value: unknown } {
  const answer: { value: unknown } = { value: "waits" };
  action.then(() => { answer.value = "done"; }, (error: unknown) => { answer.value = error; });
  return answer;
}

interface Operation { run: (app: App) => Promise<void>; from: string; to: string | null; isRename?: boolean }
const PLACES: [string, string, string, string, Record<string, string>][] = [
  ["a drive and a folder of it", "D:/", "D:/sub", "sub/", {}],
  ["a folder and one inside it", "/w", "/w/sub", "sub/", {}],
  ["a folder and a link to it", "/real", "/link", "", { "/link": "/real" }],
];
/** Each way to take the drawing away by the folder at `root`, which calls it `path`. */
function operationsOn(root: string, path: string, name: string): Record<string, Operation> {
  const at = (relative: string) => `${root}/${relative}`;
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  return {
    rename: { run: ({ tree }) => tree.rename(entry(path), root, name), from: at(path), to: at(folder + name), isRename: true },
    move: { run: ({ tree }) => tree.move(entry(path), "dir", root), from: at(path), to: at(`dir/${path.split("/").pop()}`) },
    delete: { run: ({ tree }) => tree.delete(entry(path), root), from: at(path), to: null },
  };
}

const CASES = PLACES.flatMap(([place, outer, inner, between, disklinks]) => {
  const ofOuter = operationsOn(outer, `${between}a.excalidraw`, "b.excalidraw");
  const ofInner = operationsOn(inner, "a.excalidraw", "c.excalidraw");
  const { rename, delete: trash } = operationsOn(outer, "sub", "new");
  const ofFolder: Record<string, Operation> = between ? {
    "rename of the folder": rename!, "delete of the folder": trash!,
    "move of the folder": { run: ({ tree }) => tree.move(entry("sub"), "dir", outer), from: `${outer}/sub`, to: `${outer}/dir/sub` },
  } : {};
  return Object.entries({ ...ofOuter, ...ofFolder }).flatMap(([one, first]) => Object.entries(ofInner).flatMap(([two, second]) => [
    { what: `${one}, then ${two} by the other: ${place}`, outer, inner, between, disklinks, first, second },
    { what: `${two} by the other, then ${one}: ${place}`, outer, inner, between, disklinks, first: second, second: first },
  ]));
});

describe("two operations on one drawing, from two open folders, while the disk is slow", () => {
  it.each(CASES)("$what", async ({ outer, inner, between, disklinks, first, second }) => {
    for (const shownBy of [outer, inner]) {
      links = disklinks;
      disk = new Map([[real(`${outer}/${between}a.excalidraw`), drawing("old")], [real(`${outer}/other.md`), "other"]]);
      toasts.length = 0;
      const t = await app([outer, inner]);
      watched = [`${outer}/${between}a.excalidraw`, `${inner}/a.excalidraw`];
      const canvas = await canvasAt(`${shownBy}/${shownBy === outer ? between : ""}a.excalidraw`);
      hold = later(600);
      const one = answerOf(first.run(t));
      await pass(100);
      const two = answerOf(second.run(t));
      await pass(550);
      canvas.change(LAST);
      await pass(20_000);

      // One after the other, on a disk that nobody else uses.
      const expected = new Map([[real(`${outer}/${between}a.excalidraw`), ""], [real(`${outer}/other.md`), ""]]);
      relocateIn(expected, real(first.from), first.to && real(first.to));
      let refused: unknown = "done";
      try {
        relocateIn(expected, real(second.from), second.to && real(second.to));
      } catch (error) {
        refused = error;
      }
      expect([one.value, two.value]).toEqual(["done", refused]);
      expect([...disk.keys()].toSorted()).toEqual([...expected.keys()].toSorted());
      // The stroke is in the file, whatever name it has now.
      for (const [path, content] of disk) if (path.endsWith(".excalidraw")) expect(content, path).toContain('"last"');
      // The field of a rename says it by itself.
      const told = refused === "done" || second.isRename ? [] : [{
        title: `“${second.from.split("/").pop()}” could not be ${second.to ? "moved" : "deleted"}.`, description: "The file or its folder is no longer there.",
      }];
      expect(toasts).toMatchObject(told);
      expect(toasts).toHaveLength(told.length);
      expect(askedWhileTaken).toEqual([]);
      expect(watched.filter(isTaken)).toEqual([]);
      hold = () => undefined;
      for (const dispose of disposers.splice(0)) dispose();
    }
  });
});

describe("a disk that does not answer", () => {
  const NEVER = new Promise(() => {});
  beforeEach(() => {
    disk = new Map([["/w/a.excalidraw", drawing("old")], ["/w/z.excalidraw", drawing("old")], ["/two/x.excalidraw", drawing("old")]]);
  });

  it("the folder of it holds a rename in another one for 2 s, and no more", async () => {
    const t = await app(["/w", "/dead"]);
    hold = (path) => (path === "/dead" ? NEVER : undefined);
    const start = Date.now();
    const answer = answerOf(t.tree.rename(entry("a.excalidraw"), "/w", "b.excalidraw"));
    await pass(5_000);
    expect(answer.value).toBe("done");
    expect(actions.map(({ at }) => at - start)).toEqual([2_000]);
  });

  it.each(["rename", "move", "delete"] as const)("a rename that never ends: the person hears that the %s after it did not happen, and another file is free", async (kind) => {
    links = { "/link": "/w" };
    const t = await app(["/w", "/link"]);
    const renaming = Promise.withResolvers<void>();
    // The queue belongs to the window: the next test must find it free.
    disposers.push(renaming.resolve);
    before = () => (actions.length === 1 ? renaming.promise : undefined);
    void t.tree.rename(entry("a.excalidraw"), "/w", "b.excalidraw");
    await pass(100);
    const second = answerOf({
      rename: () => t.tree.rename(entry("a.excalidraw"), "/link", "c.excalidraw"),
      move: () => t.tree.move(entry("a.excalidraw"), "dir", "/link"),
      delete: () => t.tree.delete(entry("a.excalidraw"), "/link"),
    }[kind]());
    await pass(5_000);
    expect(second.value).toMatchObject({ message: "The disk did not answer" });
    expect(toasts).toMatchObject(kind === "rename" ? [] : [{ title: `“a.excalidraw” could not be ${kind}d.`, description: "Another change to it has not finished yet. Try again when it does." }]);
    const other = answerOf(t.tree.delete(entry("z.excalidraw"), "/link"));
    await pass(3_000);
    expect([other.value, disk.has("/w/z.excalidraw")]).toEqual(["done", false]);
  });
});

describe("what changes while an operation waits", () => {
  it("a link that opens while the disk is asked is asked about too: its drawing follows", async () => {
    links = { "/link": "/w" };
    disk = new Map([["/w/a.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/two"]);
    hold = later(500);
    const answer = answerOf(t.tree.rename(entry("a.excalidraw"), "/w", "b.excalidraw"));
    await pass(100);
    await t.folder.openFolderPath("/link");
    const canvas = await canvasAt("/link/a.excalidraw");
    await pass(3_000);
    canvas.change(LAST);
    await pass(3_000);
    expect(answer.value).toBe("done");
    expect([...disk.keys()]).toEqual(["/w/b.excalidraw"]);
    expect(disk.get("/w/b.excalidraw")).toContain('"last"');
  });

  it("a link that leads elsewhere when the first operation ends: its drawing stays", async () => {
    links = { "/link": "/w/sub" };
    disk = new Map([["/w/sub/a.excalidraw", drawing("old")], ["/w/sub/c.excalidraw", drawing("old")], ["/else/c.excalidraw", drawing("else")]]);
    const t = await app(["/w", "/link"]);
    const renaming = Promise.withResolvers<void>();
    before = () => (actions.length === 1 ? renaming.promise : undefined);
    void t.tree.rename(entry("sub/a.excalidraw"), "/w", "b.excalidraw");
    await pass(300);
    const second = answerOf(t.tree.rename(entry("sub"), "/w", "new"));
    await pass(300);
    links["/link"] = "/else";
    const canvas = await canvasAt("/link/c.excalidraw");
    renaming.resolve();
    await pass(3_000);
    expect(second.value).toBe("done");
    canvas.change(LAST);
    await pass(3_000);
    expect([...disk.keys()].toSorted()).toEqual(["/else/c.excalidraw", "/w/new/b.excalidraw", "/w/new/c.excalidraw"]);
    expect([disk.get("/else/c.excalidraw"), disk.get("/w/new/c.excalidraw")]).toEqual([expect.stringContaining('"last"'), drawing("old")]);
  });

  it("two questions at a time: the first one also knows where a closed folder is", async () => {
    links = { "/link": "/w" };
    disk = new Map([["/w/a.excalidraw", drawing("old")], ["/w/z.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/link"]);
    const canvas = await canvasAt("/link/a.excalidraw");
    await t.folder.handleCloseRoot("/link");
    hold = later(600);
    void t.tree.rename(entry("a.excalidraw"), "/w", "b.excalidraw");
    await pass(100);
    void t.tree.rename(entry("z.excalidraw"), "/w", "y.excalidraw");
    await pass(5_000);
    canvas.change(LAST);
    await pass(3_000);
    expect([...disk.keys()].toSorted()).toEqual(["/w/b.excalidraw", "/w/y.excalidraw"]);
    expect(disk.get("/w/b.excalidraw")).toContain('"last"');
  });

  it.each([["while the disk is asked", 300], ["while the disk renames", 1_000]])("its folder closes %s: it ends, and nothing stays taken", async (_, at) => {
    links = { "/link": "/w" };
    disk = new Map([["/w/a.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/link"]);
    hold = later(600);
    before = later(800);
    const answer = answerOf(t.tree.rename(entry("a.excalidraw"), "/link", "b.excalidraw"));
    await pass(at);
    await t.folder.handleCloseRoot("/link");
    await pass(5_000);
    expect([answer.value, [...disk.keys()]]).toEqual(["done", ["/w/b.excalidraw"]]);
    const next = answerOf(t.tree.delete(entry("b.excalidraw"), "/w"));
    await pass(5_000);
    expect([next.value, disk.size]).toEqual(["done", 0]);
  });

  it("the canvas closes and the app quits in the middle: the stroke is on the disk, and the quit does not wait", async () => {
    links = { "/link": "/w" };
    disk = new Map([["/w/a.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/link"]);
    const canvas = await canvasAt("/link/a.excalidraw");
    hold = later(1_500);
    void t.tree.rename(entry("a.excalidraw"), "/w", "b.excalidraw");
    await pass(100);
    canvas.change(LAST);
    canvas.close();
    const exit = vi.fn(async () => {});
    void quitAfterSavingDrawings(exit);
    await pass(500);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(disk.get("/w/a.excalidraw")).toContain('"last"');
  });
});

describe("a folder that is still on its way", () => {
  it.each(["rename", "move", "delete"] as const)("a %s of a drawing in it, by the other folder, starts only after it ends", async (kind) => {
    disk = new Map([["/w/sub/a.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/w/sub"]);
    before = () => (actions.length === 1 ? later(1_000)() : undefined);
    const start = Date.now();
    const one = answerOf(t.tree.rename(entry("sub"), "/w", "new")); await pass(100);
    const two = answerOf(operationsOn("/w/sub", "a.excalidraw", "c.excalidraw")[kind]!.run(t)); await pass(5_000);
    expect(actions[1]!.at - start).toBeGreaterThanOrEqual(1_000);
    expect([one.value, two.value, [...disk.keys()]]).toEqual(["done", MISSING, ["/w/new/a.excalidraw"]]);
  });
});

describe("the reason of a move that the disk refused", () => {
  it("a file with the same name is there", async () => {
    disk = new Map([["/w/a.excalidraw", drawing("old")], ["/w/dir/a.excalidraw", drawing("other")]]);
    const t = await app(["/w"]);
    const answer = answerOf(t.tree.move(entry("a.excalidraw"), "dir", "/w")); await pass(1_000);
    expect(answer.value).toBe("destination already exists");
    expect(toasts).toMatchObject([{ title: "“a.excalidraw” could not be moved.", description: "“a.excalidraw” already exists there." }]);
  });

  it("a folder dropped into itself, by another open folder, is no news", async () => {
    links = { "/link": "/w" };
    disk = new Map([["/w/sub/a.excalidraw", drawing("old")]]);
    const t = await app(["/w", "/link"]);
    before = () => Promise.reject("cannot move a folder into itself");
    const answer = answerOf(t.tree.move(entry("sub"), "sub/in", "/w", "/link")); await pass(1_000);
    expect(answer.value).toBe("cannot move a folder into itself");
    expect(toasts).toEqual([]);
  });
});
