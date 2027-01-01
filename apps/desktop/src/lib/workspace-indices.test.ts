// MRK-206: the references, the symbols and the anchors follow the text that is on
// the disk, and a new text of one file costs that file only.
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { flush } from "solid-js";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { resolveAnchor } from "@markdraw/core/asciidoc-anchors.ts";
import { findBacklinks, type BacklinkIndex } from "@markdraw/core/backlinks.ts";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import type { WorkspaceSymbol } from "@markdraw/core/workspace-symbols.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";

installLocalStorageMock();

/** The disk of the tests, by absolute path. */
let disk: Map<string, string>;
/** Every read of a file, in order. */
let reads: string[];
/** When a test holds a read, it answers it. */
let hold: ((path: string) => Promise<string> | undefined) | undefined;
let refuseWrites: boolean;

async function readDisk(path: string): Promise<string> {
  reads.push(path);
  const held = hold?.(path);
  if (held) return held;
  if (!disk.has(path)) throw "No such file or directory (os error 2)";
  return disk.get(path)!;
}

// bun shares the mocks of a module between test files: every export stays.
const nothing = async () => {};
mock.module("./fs.ts", () => ({
  writeFile: async (path: string, content: string) => {
    if (refuseWrites) throw "Permission denied (os error 13)";
    disk.set(path, content);
  },
  readFileContent: readDisk,
  renameFile: nothing, trashPath: nothing, movePath: nothing, copyPath: nothing, createFile: nothing, createDir: nothing,
  readTree: async () => [], openDirectory: async () => null,
  readFileByPath: async () => null, readFilesRelative: async () => new Map<string, string>(),
}));
mock.module("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: nothing }));
mock.module("@tauri-apps/plugin-opener", () => ({ revealItemInDir: nothing }));
mock.module("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path, invoke: nothing, Resource: class {}, Channel: class {},
}));
mock.module("@tauri-apps/api/event", () => ({
  listen: async () => () => {}, once: async () => () => {}, emit: nothing, emitTo: nothing, TauriEvent: {},
}));

const { createWorkspaceIndices, supportedFilesOf } = await import("./workspace-indices.ts");
const { createFolder } = await import("./folder.ts");

const entry = (path: string): FSEntry => ({ kind: "file", name: path.split("/").pop()!, path });
const root = (id: string, ...paths: string[]): WorkspaceRoot =>
  ({ id, name: id.split("/").pop()!, collapsed: false, entries: paths.map(entry) }) as WorkspaceRoot;
/** An open folder has its absolute path as its id. */
const pathsOf = (roots: WorkspaceRoot[]) => new Map(roots.map(({ id }) => [id, id]));
const settle = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };
const deferred = () => {
  let answer!: (text: string) => void;
  let refuse!: (error: unknown) => void;
  const promise = new Promise<string>((resolve, reject) => { answer = resolve; refuse = reject; });
  return { promise, answer, refuse };
};

function setup() {
  let shown: { backlinks: BacklinkIndex; symbols: WorkspaceSymbol[] } = { backlinks: new Map(), symbols: [] };
  let publications = 0;
  const indices = createWorkspaceIndices({
    readFile: readDisk,
    publish: (next) => { shown = next; publications += 1; },
  });
  return {
    indices,
    open: async (...roots: WorkspaceRoot[]) => { indices.setTree(roots, pathsOf(roots)); await settle(); },
    /** Who references the file, as the References tab asks it. A file of another
     *  folder comes with its folder. */
    references: (path: string, rootId = "/w") => findBacklinks({ path, rootId }, shown.backlinks)
      .map((source) => source.rootId === rootId ? source.path : `${source.rootId}: ${source.path}`),
    symbols: () => shown.symbols.map(({ path, heading }) => `${path}: ${heading.text}`),
    /** The file that has the anchor, as a click on a link asks it. */
    anchor: (id: string, from: { rootId: string; path: string }) => {
      const { index } = indices.anchorState();
      return index ? resolveAnchor(index, id, from)?.path : "waits";
    },
    publications: () => publications,
  };
}

beforeEach(() => {
  disk = new Map();
  reads = [];
  hold = undefined;
  refuseWrites = false;
  localStorage.clear();
});

describe("a text that was saved", () => {
  it("adds and takes away a reference, with no read at all", async () => {
    disk = new Map([["/w/README.md", "nothing"], ["/w/notes.md", "# Notes"], ["/w/more.md", "[n](notes.md)"]]);
    const app = setup();
    await app.open(root("/w", "README.md", "notes.md", "more.md"));
    expect(app.references("notes.md")).toEqual(["more.md"]);
    expect(reads).toEqual(["/w/README.md", "/w/notes.md", "/w/more.md"]);

    app.indices.saved("/w/README.md", "see [notes](notes.md)");
    // In the order of the tree.
    expect(app.references("notes.md")).toEqual(["README.md", "more.md"]);
    app.indices.saved("/w/README.md", "nothing again");
    expect(app.references("notes.md")).toEqual(["more.md"]);
    expect(reads).toHaveLength(3);
  });

  it("reaches the symbols and the anchors too, and only the ones of that file", async () => {
    disk = new Map([["/w/a.adoc", "= Old\n\n[[old]]\ntext"], ["/w/b.adoc", "= Other\n\n[[other]]\ntext"], ["/w/c.adoc", "<<x>>"]]);
    const app = setup();
    await app.open(root("/w", "a.adoc", "b.adoc", "c.adoc"));
    const from = { rootId: "/w", path: "c.adoc" };
    expect(app.symbols()).toEqual(["a.adoc: Old", "b.adoc: Other"]);
    expect(app.anchor("old", from)).toBe("a.adoc");

    app.indices.saved("/w/a.adoc", "= New\n\n[[new]]\ntext");
    expect(app.symbols()).toEqual(["a.adoc: New", "b.adoc: Other"]);
    expect([app.anchor("new", from), app.anchor("old", from), app.anchor("other", from)]).toEqual(["a.adoc", undefined, "b.adoc"]);
  });

  it.each([
    ["page.md", "[n](notes.md)"], ["PAGE.MD", "[n](notes.md)"], ["Page.Md", "[n](notes.md)"],
    ["page.adoc", "xref:notes.md[n]"], ["PAGE.ADOC", "include::notes.md[]"],
  ])("is followed in %s", async (name, text) => {
    disk = new Map([[`/w/${name}`, ""], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", name, "notes.md"));
    app.indices.saved(`/w/${name}`, text);
    expect(app.references("notes.md")).toEqual([name]);
  });

  it("is nothing to the indices in a drawing, and in a file of no open folder", async () => {
    disk = new Map([["/w/notes.md", ""], ["/w/d.excalidraw", "{}"]]);
    const app = setup();
    await app.open(root("/w", "notes.md", "d.excalidraw"));
    expect(reads).toEqual(["/w/notes.md"]);
    const before = app.publications();
    for (const path of ["/w/d.excalidraw", "/other/README.md", "/w2/README.md"]) {
      app.indices.saved(path, "[n](notes.md)");
      app.indices.changedOnDisk([path]);
    }
    await settle();
    expect([app.publications(), reads.length, app.references("notes.md")]).toEqual([before, 1, []]);
  });

  it("is seen from a folder and from its parent, when both are open", async () => {
    disk = new Map([["/w/sub/a.md", ""], ["/w/sub/b.md", ""]]);
    const app = setup();
    await app.open(root("/w", "sub/a.md", "sub/b.md"), root("/w/sub", "a.md", "b.md"));
    app.indices.saved("/w/sub/a.md", "[b](b.md)");
    expect(app.references("sub/b.md")).toEqual(["sub/a.md"]);
    expect(app.references("b.md", "/w/sub")).toEqual(["a.md"]);
  });

  it("takes away only the link of its own file, whichever of the sources it is", async () => {
    disk = new Map([["/w/a.md", "[n](notes.md)"], ["/w/b.md", "[n](notes.md)"], ["/w/c.md", "[n](notes.md)"], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "b.md", "c.md", "notes.md"));
    expect(app.references("notes.md")).toEqual(["a.md", "b.md", "c.md"]);
    app.indices.saved("/w/b.md", "nothing");
    expect(app.references("notes.md")).toEqual(["a.md", "c.md"]);
    app.indices.saved("/w/c.md", "nothing");
    expect(app.references("notes.md")).toEqual(["a.md"]);
  });

  it("takes away only the anchor of its own file, whichever of the files that have it", async () => {
    const text = "[[same]]\ntext";
    disk = new Map([["/w/a.adoc", text], ["/w/b.adoc", text], ["/w/c.adoc", text]]);
    const app = setup();
    await app.open(root("/w", "a.adoc", "b.adoc", "c.adoc"));
    const places = () => app.indices.anchorState().index!.get("same")!.map(({ path }) => path);
    expect(places()).toEqual(["a.adoc", "b.adoc", "c.adoc"]);
    app.indices.saved("/w/b.adoc", "nothing");
    expect(places()).toEqual(["a.adoc", "c.adoc"]);
    app.indices.saved("/w/c.adoc", "nothing");
    expect(places()).toEqual(["a.adoc"]);
  });

  it("an include counts only in its own folder, as the preview reads it, and a link beside it in the other", async () => {
    const t = setup();
    disk = new Map([
      ["/one/a.adoc", "include::shared.adoc[]\ninclude::own.adoc[]"], ["/one/b.adoc", "xref:shared.adoc[s]"], ["/one/own.adoc", ""],
      ["/two/shared.adoc", ""],
    ]);
    await t.open(root("/one", "a.adoc", "b.adoc", "own.adoc"), root("/two", "shared.adoc"));
    expect(t.references("own.adoc", "/one").map(String)).toEqual(["a.adoc"]);
    expect(t.references("shared.adoc", "/two")).toEqual(["/one: b.adoc"]);
    // Its own folder has the file now, and the include shows it.
    disk.set("/one/shared.adoc", "");
    await t.open(root("/one", "a.adoc", "b.adoc", "own.adoc", "shared.adoc"), root("/two", "shared.adoc"));
    expect(t.references("shared.adoc", "/one")).toEqual(["a.adoc", "b.adoc"]);
  });

  it("follows the includes the preview follows, and no include:: in Markdown", async () => {
    disk = new Map([
      ["/w/main.adoc", ":p: .\ninclude::{p}/notes.adoc[]"],
      ["/w/cell.adoc", "|===\nx|include::notes.adoc[]\n|==="],
      ["/w/plain.md", "include::notes.adoc[]\n<!-- include: notes.md -->"],
      ["/w/notes.adoc", ""], ["/w/notes.md", ""],
    ]);
    const app = setup();
    await app.open(root("/w", "main.adoc", "cell.adoc", "plain.md", "notes.adoc", "notes.md"));
    expect(app.references("notes.adoc")).toEqual(["main.adoc", "cell.adoc"]);
    expect(app.references("notes.md")).toEqual(["plain.md"]);
  });

  it("of one folder is of that folder only, also with the same paths in three", async () => {
    const folders = ["/one", "/two", "/three"];
    disk = new Map(folders.flatMap((folder) => [[`${folder}/a.md`, "[n](notes.md)"], [`${folder}/notes.md`, ""]]));
    disk.set("/two/b.md", "# Two\n\n[n](notes.md)");
    const app = setup();
    await app.open(root("/one", "a.md", "notes.md"), root("/two", "a.md", "b.md", "notes.md"), root("/three", "a.md", "notes.md"));
    const all = () => folders.map((folder) => app.references("notes.md", folder));
    expect(all()).toEqual([["a.md"], ["a.md", "b.md"], ["a.md"]]);
    app.indices.saved("/one/a.md", "# One");
    expect(all()).toEqual([[], ["a.md", "b.md"], ["a.md"]]);
    expect(app.symbols()).toEqual(["a.md: One", "b.md: Two"]);
  });
});

describe("a link from one open folder to another", () => {
  // As a click on it: the folder of the document first, and then the others.
  it("is a reference of the other folder while its own has no such file", async () => {
    disk = new Map([["/one/a.md", "[n](notes.md) [i](photo.png)"], ["/two/notes.md", ""], ["/three/notes.md", ""]]);
    const app = setup();
    const [two, three] = [root("/two", "notes.md", "photo.png"), root("/three", "notes.md", "photo.png")];
    await app.open(root("/one", "a.md"), two, three);
    const all = (path: string) => ["/one", "/two", "/three"].map((folder) => app.references(path, folder));
    expect(all("notes.md")).toEqual([[], ["/one: a.md"], []]);
    expect(all("photo.png")).toEqual([[], ["/one: a.md"], []]);
    // The other order of the folders, with nothing to read.
    reads = [];
    await app.open(three, two, root("/one", "a.md"));
    expect(all("notes.md")).toEqual([[], [], ["/one: a.md"]]);
    // Its own folder gets the file, and then loses it.
    disk.set("/one/notes.md", "");
    await app.open(three, two, root("/one", "a.md", "notes.md"));
    expect(all("notes.md")).toEqual([["a.md"], [], []]);
    await app.open(three, two, root("/one", "a.md"));
    expect(all("notes.md")).toEqual([[], [], ["/one: a.md"]]);
    expect(reads).toEqual(["/one/notes.md"]);
  });

  it("stays in its own folder when no tree lists the file", async () => {
    disk = new Map([["/one/a.md", "[n](.hidden/notes.md)"], ["/two/b.md", ""]]);
    const app = setup();
    await app.open(root("/one", "a.md"), root("/two", "b.md"));
    expect([app.references(".hidden/notes.md", "/one"), app.references(".hidden/notes.md", "/two")]).toEqual([["a.md"], []]);
  });

  it("that climbs out is of the folder it arrives in, and of none when no folder has it", async () => {
    disk = new Map([
      ["/work/one/a.md", "[t](../two/notes.md) [o](../notes.md)"], ["/work/one/sub/b.md", "[n](../notes.md)"],
      ["/work/one/notes.md", ""], ["/work/two/notes.md", ""],
    ]);
    const app = setup();
    await app.open(root("/work/one", "a.md", "sub/b.md", "notes.md"), root("/work/two", "notes.md"));
    expect(app.references("notes.md", "/work/one")).toEqual(["sub/b.md"]);
    expect(app.references("notes.md", "/work/two")).toEqual(["/work/one: a.md"]);
  });

  it("from a folder inside another one is told once, by the outer folder", async () => {
    disk = new Map([["/w/sub/a.md", "[t](../top.md)"], ["/w/top.md", "[a](sub/a.md)"]]);
    const app = setup();
    await app.open(root("/w", "sub/a.md", "top.md"), root("/w/sub", "a.md"));
    expect([app.references("top.md"), app.references("a.md", "/w/sub")]).toEqual([["sub/a.md"], []]);
    // The outer one does not list it: hidden, or left out by a .gitignore.
    await app.open(root("/w", "top.md"), root("/w/sub", "a.md"));
    expect(app.references("top.md")).toEqual(["/w/sub: a.md"]);
  });

  it("to the file itself, through the folder above, is no reference", async () => {
    disk = new Map([["/w/a.md", "[me](../w/a.md)"]]);
    const app = setup();
    await app.open(root("/w", "a.md"));
    expect(app.references("a.md")).toEqual([]);
  });

  it.each([["a drive", "D:/", "D:/sub"], ["a share", "//server/notes", "//server/notes/sub"]])("climbs from a folder to %s", async (_, top, sub) => {
    disk = new Map([[`${sub}/a.md`, "[t](../top.md)"], [`${top}/top.md`, ""]]);
    const app = setup();
    await app.open(root(top, "top.md"), root(sub, "a.md"));
    expect(app.references("top.md", top)).toEqual([`${sub}: a.md`]);
    // When it lists the document too, the link is told once.
    disk.set(`${top}/sub/a.md`, "[t](../top.md)");
    await app.open(root(top, "sub/a.md", "top.md"), root(sub, "a.md"));
    expect(app.references("top.md", top)).toEqual(["sub/a.md"]);
  });

  it("a link to a heading stays in the folder of the document", async () => {
    disk = new Map([["/one/a.adoc", "<<part>>"], ["/one/b.adoc", "[[part]]\ntext"], ["/two/a.adoc", "[[part]]\ntext"], ["/two/b.adoc", "x"]]);
    const app = setup();
    await app.open(root("/two", "a.adoc", "b.adoc"), root("/one", "a.adoc", "b.adoc"));
    expect(app.anchor("part", { rootId: "/one", path: "a.adoc" })).toBe("b.adoc");
    expect(app.anchor("part", { rootId: "/two", path: "b.adoc" })).toBe("a.adoc");
  });
});

describe("a folder that closes while another one is read", () => {
  it("leaves the lists at once, and the new one comes when it is read", async () => {
    disk = new Map([["/one/a.md", "[n](notes.md)"], ["/two/notes.md", ""], ["/two/b.md", "[n](notes.md)"], ["/three/c.md", ""]]);
    const app = setup();
    const two = root("/two", "b.md", "notes.md");
    await app.open(root("/one", "a.md"), two);
    expect(app.references("notes.md", "/two")).toEqual(["/one: a.md", "b.md"]);
    const slow = deferred();
    hold = () => slow.promise;
    await app.open(two, root("/three", "c.md"));
    expect(app.references("notes.md", "/two")).toEqual(["b.md"]);
    slow.answer("[n](notes.md)");
    await settle();
    expect(app.references("notes.md", "/two")).toEqual(["b.md", "/three: c.md"]);
  });
});

describe("a file changed by another program", () => {
  it("is read, alone, and its new text is followed", async () => {
    disk = new Map([["/w/a.md", ""], ["/w/b.md", ""], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "b.md", "notes.md"));
    reads = [];
    // The line ends of an old Mac: the editor, and so a save, has them as `\n`.
    disk.set("/w/a.md", "# Title\r\r[n](notes.md)\r");
    app.indices.changedOnDisk(["/w/a.md"]);
    await settle();
    expect(reads).toEqual(["/w/a.md"]);
    expect(app.references("notes.md")).toEqual(["a.md"]);
    expect(app.symbols()).toEqual(["a.md: Title"]);
  });

  it("gives nothing any more when it is gone", async () => {
    disk = new Map([["/w/a.md", "[n](notes.md)"], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md"));
    expect(app.references("notes.md")).toEqual(["a.md"]);
    disk.delete("/w/a.md");
    app.indices.changedOnDisk(["/w/a.md"]);
    await settle();
    expect(app.references("notes.md")).toEqual([]);
  });

  it("is read when only its folder is named, and the files of other folders are not", async () => {
    disk = new Map([["/w/docs/a.md", ""], ["/w/docs/b.md", ""], ["/w/docs2/c.md", ""], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "docs/a.md", "docs/b.md", "docs2/c.md", "notes.md"));
    reads = [];
    disk.set("/w/docs/b.md", "[n](../notes.md)");
    app.indices.changedOnDisk(["/w/docs"]);
    await settle();
    expect(reads).toEqual(["/w/docs/a.md", "/w/docs/b.md"]);
    expect(app.references("notes.md")).toEqual(["docs/b.md"]);
  });

  it("makes a click on an anchor wait for its text", async () => {
    disk = new Map([["/w/a.adoc", ""], ["/w/b.adoc", ""]]);
    const app = setup();
    await app.open(root("/w", "a.adoc", "b.adoc"));
    const from = { rootId: "/w", path: "b.adoc" };
    const slow = deferred();
    hold = () => slow.promise;
    app.indices.changedOnDisk(["/w/a.adoc"]);
    expect(app.anchor("new", from)).toBe("waits");
    const { pending } = app.indices.anchorState();
    slow.answer("[[new]]\ntext");
    await pending;
    expect(app.anchor("new", from)).toBe("a.adoc");
  });

  it("makes it wait for the last of two reads", async () => {
    disk = new Map([["/w/a.adoc", ""], ["/w/b.adoc", ""]]);
    const app = setup();
    await app.open(root("/w", "a.adoc", "b.adoc"));
    const from = { rootId: "/w", path: "b.adoc" };
    const answers = [deferred(), deferred()];
    let asked = 0;
    hold = () => answers[asked++]!.promise;
    app.indices.changedOnDisk(["/w/a.adoc"]);
    app.indices.changedOnDisk(["/w/a.adoc"]);
    answers[0]!.answer("[[first]]\ntext");
    await settle();
    expect(app.anchor("second", from)).toBe("waits");
    answers[1]!.answer("[[second]]\ntext");
    await settle();
    expect(app.anchor("second", from)).toBe("a.adoc");
  });
});

// The paths that name a file of each folder: the first is the one of the event.
describe.each([
  ["a folder", "/w", "/w/far.md"],
  ["a folder on Windows", "C:/notes", "C:/notes/far.md"],
  ["a drive", "D:/", "D:/far.md"],
  ["the root of the disk", "/", "/far.md"],
  ["a share", "//server/notes", "//server/notes/far.md"],
])("with %s open", (_, folder, event) => {
  async function opened() {
    // The app asks for the file with the folder, a slash and the path.
    const asked = `${folder}/far.md`;
    disk = new Map([[asked, ""], [`${folder}/notes.md`, ""]]);
    const app = setup();
    await app.open(root(folder, "far.md", "notes.md"));
    reads = [];
    return { app, asked };
  }

  it.each([["slashes", event], ["backslashes", event.replaceAll("/", "\\")]])("an event with %s reads its file, alone", async (_, path) => {
    const { app, asked } = await opened();
    disk.set(asked, "[n](notes.md)");
    app.indices.changedOnDisk([path]);
    await settle();
    expect(reads).toEqual([asked]);
    expect(app.references("notes.md", folder)).toEqual(["far.md"]);
  });

  it("an event that names the folder reads all of it", async () => {
    const { app, asked } = await opened();
    app.indices.changedOnDisk([folder]);
    await settle();
    expect(reads).toEqual([asked, `${folder}/notes.md`]);
  });

  it("a save is followed, and the event of a file of another folder is not", async () => {
    const { app, asked } = await opened();
    app.indices.saved(asked, "[n](notes.md)");
    expect(app.references("notes.md", folder)).toEqual(["far.md"]);
    app.indices.changedOnDisk(["E:/far.md", "/other/far.md", "//other/notes/far.md"]);
    await settle();
    expect(reads).toEqual([]);
  });
});

describe("all the files of a folder read again", () => {
  /** A folder with a file that changed, and nobody said so. */
  async function changed() {
    disk = new Map([["/w/a.md", "[x](x.md)"], ["/w/b.md", ""], ["/w/x.md", ""], ["/w/y.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "b.md", "x.md", "y.md"));
    disk.set("/w/a.md", "[y](y.md)");
    return { app, shown: () => [app.references("x.md"), app.references("y.md")] };
  }

  it("keeps the old references until the new text is there", async () => {
    const { app, shown } = await changed();
    const slow = deferred();
    hold = (path) => (path === "/w/b.md" ? slow.promise : undefined);
    app.indices.changedOnDisk(["/w"]);
    await settle();
    expect(shown()).toEqual([["a.md"], []]);
    slow.answer("");
    await settle();
    expect(shown()).toEqual([[], ["a.md"]]);
  });

  it("twice in a row, with another change between, ends with the text of the disk", async () => {
    const { app, shown } = await changed();
    const slow = deferred();
    hold = (path) => (path === "/w/a.md" ? slow.promise : undefined);
    app.indices.changedOnDisk(["/w"]);
    hold = undefined;
    disk.set("/w/a.md", "[x](x.md) [y](y.md)");
    app.indices.changedOnDisk(["/w"]);
    await settle();
    slow.answer("[y](y.md)");
    await settle();
    expect(shown()).toEqual([["a.md"], ["a.md"]]);
    expect(app.indices.anchorState().pending).toBeNull();
  });

  it("during the first read of the folder ends with the text of the disk", async () => {
    disk = new Map([["/w/a.md", "[x](x.md)"], ["/w/x.md", ""], ["/w/y.md", ""]]);
    const app = setup();
    const slow = deferred();
    hold = (path) => (path === "/w/a.md" ? slow.promise : undefined);
    await app.open(root("/w", "a.md", "x.md", "y.md"));
    hold = undefined;
    disk.set("/w/a.md", "[y](y.md)");
    app.indices.changedOnDisk(["/w"]);
    slow.answer("[x](x.md)");
    await settle();
    expect([app.references("x.md"), app.references("y.md")]).toEqual([[], ["a.md"]]);
  });
});

describe("the order of the reads and of the saves does not matter", () => {
  /** The folder is open, and the read of `a.md` did not answer yet. */
  async function whileReading() {
    disk = new Map([["/w/a.md", "old"], ["/w/b.md", ""], ["/w/x.md", ""], ["/w/y.md", ""]]);
    const app = setup();
    const slow = deferred();
    hold = (path) => (path === "/w/a.md" ? slow.promise : undefined);
    await app.open(root("/w", "a.md", "b.md", "x.md", "y.md"));
    return { app, slow };
  }

  it("a save of the file being read is not replaced by the older text", async () => {
    const { app, slow } = await whileReading();
    app.indices.saved("/w/a.md", "[y](y.md)");
    expect(app.references("y.md")).toEqual(["a.md"]);
    slow.answer("[x](x.md)");
    await settle();
    expect([app.references("x.md"), app.references("y.md")]).toEqual([[], ["a.md"]]);
  });

  it("nor by the failure of that read", async () => {
    const { app, slow } = await whileReading();
    app.indices.saved("/w/a.md", "[y](y.md)");
    slow.refuse("Permission denied (os error 13)");
    await settle();
    expect(app.references("y.md")).toEqual(["a.md"]);
  });

  it("a save of a file whose turn did not come stays, and the others are still read", async () => {
    const { app, slow } = await whileReading();
    disk.set("/w/b.md", "[y](y.md)");
    app.indices.saved("/w/b.md", "[y](y.md)");
    expect(app.references("y.md")).toEqual(["b.md"]);
    slow.answer("[x](x.md)");
    await settle();
    expect([app.references("x.md"), app.references("y.md")]).toEqual([["a.md"], ["b.md"]]);
  });

  it.each([["first", [0, 1]], ["last", [1, 0]]])("of two reads the newer one counts, when the older one ends %s", async (_, order) => {
    disk = new Map([["/w/a.md", ""], ["/w/x.md", ""], ["/w/y.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "x.md", "y.md"));
    const answers = [deferred(), deferred()];
    let asked = 0;
    hold = () => answers[asked++]!.promise;
    app.indices.changedOnDisk(["/w/a.md"]);
    app.indices.changedOnDisk(["/w/a.md"]);
    expect(asked).toBe(2);
    for (const which of order) {
      answers[which]!.answer(which === 0 ? "[x](x.md)" : "[y](y.md)");
      await settle();
    }
    expect([app.references("x.md"), app.references("y.md")]).toEqual([[], ["a.md"]]);
  });

  it("a folder closed during its read gives nothing, and no other file of it is read", async () => {
    const { app, slow } = await whileReading();
    expect(reads).toEqual(["/w/a.md"]);
    await app.open();
    expect(app.indices.anchorState().pending).toBeNull();
    slow.answer("[y](y.md)");
    await settle();
    expect([reads, app.references("y.md"), app.symbols()]).toEqual([["/w/a.md"], [], []]);
  });

  // Moved from anchor-navigation.test.ts, when the state left app.tsx.
  it("F8 invalida a montagem ao fechar a última raiz", async () => {
    const [app, answers] = [setup(), new Map<string, ReturnType<typeof deferred>>()];
    hold = (path) => {
      answers.set(path, deferred());
      return answers.get(path)!.promise;
    };
    const ids = () => [...app.indices.anchorState().index!.keys()];
    await app.open(root("/old", "target.adoc"));
    await app.open(root("/new", "target.adoc"));
    const newBuild = app.indices.anchorState().pending;
    answers.get("/new/target.adoc")!.answer("[[new-id]]\n== Novo");
    await newBuild;
    answers.get("/old/target.adoc")!.answer("[[old-id]]\n== Velho");
    await settle();
    expect(ids()).toEqual(["new-id"]);

    await app.open(root("/old", "target.adoc"));
    const pendingAtClose = app.indices.anchorState().pending;
    await app.open();
    expect(ids()).toEqual([]);
    answers.get("/old/target.adoc")!.answer("[[old-id]]\n== Velho");
    await pendingAtClose;
    expect(ids()).toEqual([]);
  });

  it("nor does it give its old text when it is open again by then", async () => {
    const { app, slow } = await whileReading();
    await app.open();
    hold = undefined;
    disk.set("/w/a.md", "[x](x.md)");
    await app.open(root("/w", "a.md", "b.md", "x.md", "y.md"));
    slow.answer("[y](y.md)");
    await settle();
    expect([app.references("x.md"), app.references("y.md")]).toEqual([["a.md"], []]);
  });
});

describe("the tree changed", () => {
  it("a file with another name is read once, and the others are not read again", async () => {
    disk = new Map([["/w/a.md", "[n](notes.md)"], ["/w/notes.md", ""], ["/w/z.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md", "z.md"));
    reads = [];
    disk = new Map([["/w/sub/b.md", "[n](../notes.md)"], ["/w/notes.md", ""], ["/w/z.md", ""]]);
    await app.open(root("/w", "notes.md", "sub/b.md", "z.md"));
    expect(reads).toEqual(["/w/sub/b.md"]);
    expect(app.references("notes.md")).toEqual(["sub/b.md"]);
  });

  it("a file that left takes its part away, with no read", async () => {
    disk = new Map([["/w/a.md", "[n](notes.md)\n# A"], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md"));
    reads = [];
    await app.open(root("/w", "notes.md"));
    expect([reads, app.references("notes.md"), app.symbols()]).toEqual([[], [], []]);
  });

  it("the same files again, as when a folder is collapsed, change nothing", async () => {
    disk = new Map([["/w/a.md", "[n](notes.md)"], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md"));
    const before = app.publications();
    reads = [];
    await app.open({ ...root("/w", "a.md", "notes.md"), collapsed: true });
    expect([reads, app.publications(), app.references("notes.md")]).toEqual([[], before, ["a.md"]]);
  });

  it("a second folder is read alone, and a tree that changes during a read does not start it again", async () => {
    disk = new Map([["/one/a.md", "[n](notes.md)"], ["/one/b.md", ""], ["/two/c.md", "[n](notes.md)"]]);
    const app = setup();
    const slow = deferred();
    hold = (path) => (path === "/one/a.md" ? slow.promise : undefined);
    await app.open(root("/one", "a.md", "b.md"));
    await app.open(root("/one", "a.md", "b.md"), root("/two", "c.md"));
    slow.answer("[n](notes.md)");
    await settle();
    expect(reads.sort()).toEqual(["/one/a.md", "/one/b.md", "/two/c.md"]);
    expect([app.references("notes.md", "/one"), app.references("notes.md", "/two")]).toEqual([["a.md"], ["c.md"]]);
  });

  it("a folder that is somewhere else now is read there", async () => {
    disk = new Map([["/old/a.md", "[x](x.md)"], ["/new/a.md", "[y](y.md)"]]);
    const app = setup();
    const tree = root("/old", "a.md");
    app.indices.setTree([tree], new Map([["/old", "/old"]]));
    await settle();
    app.indices.setTree([tree], new Map([["/old", "/new"]]));
    await settle();
    expect([app.references("x.md", "/old"), app.references("y.md", "/old")]).toEqual([[], ["a.md"]]);
  });

  it("a file that could not be read is tried again", async () => {
    disk = new Map([["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md"));
    disk.set("/w/a.md", "[n](notes.md)");
    await app.open(root("/w", "a.md", "notes.md", "new.md"));
    expect(app.references("notes.md")).toEqual(["a.md"]);
  });
});

describe("every save of the app tells the indices", () => {
  const ROOT = "/w";
  const watcher = { setTarget() {}, start: nothing, stop: nothing, destroy: nothing } as never;

  /** The real saves over the disk of the tests, with `a.md` open and edited. */
  async function edited(text: string, panes = 1) {
    disk = new Map([["/w/a.md", "old"], ["/w/notes.md", ""]]);
    const app = setup();
    await app.open(root(ROOT, "a.md", "notes.md"));
    const paneManager = createPaneManager();
    if (panes > 1) paneManager.splitFromActive();
    flush();
    const show = (pane: PaneStore, path: string, saved: string, now: string) => {
      pane.tabs.openTab(entry(path) as never, ROOT);
      pane.setSelectedRootId(ROOT);
      pane.setSelectedFile(entry(path));
      pane.setSavedContent(saved);
      pane.setEditorContent(now);
    };
    for (const pane of paneManager.panes()) show(pane, "a.md", "old", text);
    flush();
    let roots = pathsOf([root(ROOT)]);
    const folder = createFolder({
      rootPaths: () => roots,
      setRootPaths: () => {},
      state: { paneManager, editorContent: () => paneManager.activePane().editorContent() } as unknown as AppState,
      watcher,
      confirmDropText: async () => true,
      onWrote: app.indices.saved,
    });
    const target = (pane = paneManager.panes()[0]!) => {
      const tab = pane.tabs.getActiveTab()!;
      return { pane, tabId: tab.id, rootId: ROOT, path: "a.md" };
    };
    reads = [];
    return { app, folder, paneManager, target, close: () => { roots = new Map(); } };
  }

  it("Ctrl+S", async () => {
    const { app, folder } = await edited("[n](notes.md)");
    await folder.handleEditorSave();
    expect(disk.get("/w/a.md")).toBe("[n](notes.md)");
    expect(app.references("notes.md")).toEqual(["a.md"]);
    // The one read is of the save itself, which looks at the disk first.
    expect(reads).toEqual(["/w/a.md"]);
  });

  it("the autosave of a tab", async () => {
    const { app, folder, target } = await edited("[n](notes.md)");
    await folder.handleEditorSave(target());
    expect(app.references("notes.md")).toEqual(["a.md"]);
    expect(reads).toEqual(["/w/a.md"]);
  });

  it("\"Keep my text\"", async () => {
    const { app, folder, target } = await edited("[n](notes.md)");
    disk.set("/w/a.md", "of another program");
    await folder.keepText(target());
    expect(disk.get("/w/a.md")).toBe("[n](notes.md)");
    expect(app.references("notes.md")).toEqual(["a.md"]);
  });

  it("both panes with the same file: the last text that was written counts", async () => {
    const { app, folder, paneManager, target } = await edited("[n](notes.md)", 2);
    const [first, second] = paneManager.panes();
    await folder.saveTab(target(first), "answer");
    expect(app.references("notes.md")).toEqual(["a.md"]);
    second!.setEditorContent("no link");
    flush();
    await folder.saveTab(target(second), "answer");
    expect(disk.get("/w/a.md")).toBe("no link");
    expect(app.references("notes.md")).toEqual([]);
  });

  it("but not a write that was refused", async () => {
    const { app, folder } = await edited("[n](notes.md)");
    refuseWrites = true;
    const log = console.error;
    console.error = () => {};
    try {
      await folder.handleEditorSave();
    } finally {
      console.error = log;
    }
    expect([disk.get("/w/a.md"), app.references("notes.md")]).toEqual(["old", []]);
  });
});

// MRK-412: what the trees list is answered by the trees themselves, not by a
// copy kept here. A change of the list that touches no document still moves
// the links, and the same list again still publishes nothing.
describe("what the trees list", () => {
  const dir = (path: string, ...children: FSEntry[]): FSEntry =>
    ({ kind: "directory", name: path.split("/").pop()!, path, children });

  it("a file that is no document moves the links when it moves", async () => {
    disk = new Map([["/one/a.md", "[i](photo.png)"], ["/two/photo.png", ""], ["/three/photo.png", ""]]);
    const app = setup();
    await app.open(root("/one", "a.md"), root("/two", "photo.png"), root("/three", "photo.png"));
    expect(app.references("photo.png", "/two")).toEqual(["/one: a.md"]);
    // /two loses the photo, and no document of any list changed with it.
    await app.open(root("/one", "a.md"), root("/two"), root("/three", "photo.png"));
    expect([app.references("photo.png", "/two"), app.references("photo.png", "/three")]).toEqual([[], ["/one: a.md"]]);
    expect(reads).toEqual(["/one/a.md"]);
  });

  it("a document with many links goes through a folder with many files once, and not for each link", async () => {
    let reads = 0;
    const counted = (path: string): FSEntry => Object.defineProperty(entry(path), "path", { get: () => { reads += 1; return path; } });
    const names = Array.from({ length: 1_000 }, (_, i) => `photo-${i}.png`);
    disk = new Map([["/w/a.md", names.map((name) => `[x](sub/${name})`).join(" ")], ["/w/sub/b.md", names.map((name) => `[x](../sub/${name})`).join(" ")]]);
    const app = setup();
    const sub = dir("sub", entry("sub/b.md"), ...names.map((name) => counted(`sub/${name}`)));
    await app.open({ id: "/w", name: "w", collapsed: false, entries: [entry("a.md"), sub] } as WorkspaceRoot);
    expect(app.references("sub/photo-999.png")).toEqual(["a.md", "sub/b.md"]);
    // Ten times for each file is more than it takes; a walk for each link is a thousand.
    expect(reads).toBeLessThan(10 * names.length);
  });

  it("the same list again publishes nothing, also of files that are no documents", async () => {
    disk = new Map([["/one/a.md", "[i](photo.png)"], ["/two/photo.png", ""]]);
    const app = setup();
    await app.open(root("/one", "a.md"), root("/two", "photo.png"));
    const before = app.publications();
    reads = [];
    await app.open(root("/one", "a.md"), root("/two", "photo.png"));
    expect([app.publications(), reads]).toEqual([before, []]);
  });

  it("the directories of a read folder answer what its parent's tree lists", async () => {
    // The folder and its parent, with the directories a read folder really
    // has: the place of the source is answered from the tree of the other.
    disk = new Map([["/w/sub/a.md", "[t](../top.md)"], ["/w/top.md", "[a](sub/a.md)"]]);
    const app = setup();
    const outer = { id: "/w", name: "w", collapsed: false, entries: [entry("top.md"), dir("sub", entry("sub/a.md"))] } as WorkspaceRoot;
    await app.open(outer, root("/w/sub", "a.md"));
    expect([app.references("top.md"), app.references("a.md", "/w/sub")]).toEqual([["sub/a.md"], []]);
  });

  it("a link that reaches another folder points at the folder that has the file, not the first", async () => {
    // /one is the first folder and does not list the photo: the folder that
    // lists the path answers, and the source's own folder is only the
    // fallback for a file no folder lists — it can be hidden.
    disk = new Map([["/one/sub/a.md", "[p](photo.png)"], ["/three/sub/photo.png", ""]]);
    const app = setup();
    const outer = { id: "/one", name: "one", collapsed: false, entries: [dir("sub", entry("sub/a.md"))] } as WorkspaceRoot;
    const three = { id: "/three", name: "three", collapsed: false, entries: [dir("sub", entry("sub/photo.png"))] } as WorkspaceRoot;
    await app.open(outer, root("/two"), three);
    expect([app.references("sub/photo.png", "/three"), app.references("sub/photo.png", "/one")])
      .toEqual([["/one: sub/a.md"], []]);
  });
});

// MRK-412: the workspace index enumerates one folder, not the list of all of
// them.
describe("the supported files of one folder", () => {
  it("are the documents of that folder, in its order", () => {
    const a = root("/one", "b.md", "img.png", "a.adoc");
    const b = root("/two", "c.md");
    expect(supportedFilesOf([a, b], "/one")).toEqual([{ path: "b.md", mtime: 0 }, { path: "a.adoc", mtime: 0 }]);
  });

  it("of a folder that is not open are none, and no other folder is walked", () => {
    let walked = 0;
    const other = { id: "/two", name: "two", collapsed: false } as WorkspaceRoot;
    Object.defineProperty(other, "entries", { get: () => { walked += 1; return []; } });
    expect(supportedFilesOf([root("/one", "b.md"), other], "/nope")).toEqual([]);
    expect(supportedFilesOf([root("/one", "b.md"), other], "/one")).toEqual([{ path: "b.md", mtime: 0 }]);
    expect(walked).toBe(0);
  });
});

// A document of a folder the tree does not read (an ignored one) counts while a
// tab has it: it gives its part after the trees' documents, and the trees keep
// their cost when the tabs change.
describe("a document of a folder the tree does not read", () => {
  const tab = (rootId: string, path: string) => ({ rootId, path });

  /** `/w` with `ignored/` out of the tree, and the tab of a file of it. */
  async function ignored() {
    disk = new Map([
      ["/w/a.md", "# A"], ["/w/notes.md", ""], ["/w/ignored/guide.adoc", "= Guide\n\n[[gn]]\n\ninclude::../notes.md[]"],
    ]);
    const app = setup();
    await app.open(root("/w", "a.md", "notes.md"));
    return app;
  }

  it("gives its symbols, anchors, includes and links, after the ones of the tree", async () => {
    const app = await ignored();
    expect([app.symbols(), app.references("notes.md")]).toEqual([["a.md: A"], []]);
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    await settle();
    expect(app.symbols()).toEqual(["a.md: A", "ignored/guide.adoc: Guide"]);
    expect(app.references("notes.md")).toEqual(["ignored/guide.adoc"]);
    expect(app.anchor("gn", { rootId: "/w", path: "a.md" })).toBe("ignored/guide.adoc");
    expect(reads).toEqual(["/w/a.md", "/w/notes.md", "/w/ignored/guide.adoc"]);
  });

  it("leaves with the last tab, and the tree that starts to list it reads it no more than once", async () => {
    const app = await ignored();
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    await settle();
    reads = [];
    // The last tab closes: the part leaves, with no read.
    app.indices.setTabs([]);
    await settle();
    expect([app.symbols(), app.references("notes.md")]).toEqual([["a.md: A"], []]);
    // A tab again, and then the tree starts to list the file: in the lists once.
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    await settle();
    expect(reads).toEqual(["/w/ignored/guide.adoc"]);
    // The tree is set again and still does not list it: the tab's part stays,
    // with no read and nothing to publish.
    const keeping = app.publications();
    reads = [];
    await app.open(root("/w", "a.md", "notes.md"));
    expect([reads, app.publications(), app.symbols()]).toEqual([[], keeping, ["a.md: A", "ignored/guide.adoc: Guide"]]);
    reads = [];
    await app.open(root("/w", "a.md", "notes.md", "ignored/guide.adoc"));
    expect([reads, app.symbols()]).toEqual([[], ["a.md: A", "ignored/guide.adoc: Guide"]]);
    // The tab closes while the tree has it: the tree keeps it, and nothing
    // changes to publish.
    const before = app.publications();
    app.indices.setTabs([]);
    await settle();
    expect([app.publications(), app.symbols(), reads]).toEqual([before, ["a.md: A", "ignored/guide.adoc: Guide"], []]);
  });

  it("of a tree that lists it is in the lists once, in the place of the tree", async () => {
    disk = new Map([
      ["/w/a.md", "# A"], ["/w/z.md", "# Z"], ["/w/mid/guide.md", "# Guide"],
    ]);
    const app = setup();
    await app.open(root("/w", "a.md", "mid/guide.md", "z.md"));
    const before = app.publications();
    reads = [];
    app.indices.setTabs([tab("/w", "mid/guide.md")]);
    await settle();
    expect([app.symbols(), app.publications(), reads]).toEqual([["a.md: A", "mid/guide.md: Guide", "z.md: Z"], before, []]);
  });

  it("that a tab has points the links at its folder, and not at a file of the same path in another one", async () => {
    disk = new Map([
      ["/one/README.md", "[g](docs/guide.md)"], ["/two/secret.txt", ""], ["/three/docs/guide.md", ""],
    ]);
    const app = setup();
    await app.open(root("/one", "README.md"), root("/two"), root("/three", "docs/guide.md"));
    // No tab: the folder that lists the path answers.
    expect([app.references("docs/guide.md", "/two"), app.references("docs/guide.md", "/three")]).toEqual([[], ["/one: README.md"]]);
    // The tab of /two's hidden file now has it: the link points there.
    disk.set("/two/docs/guide.md", "# Guide");
    app.indices.setTabs([tab("/two", "docs/guide.md")]);
    await settle();
    expect([app.references("docs/guide.md", "/two"), app.references("docs/guide.md", "/three")]).toEqual([["/one: README.md"], []]);
    expect(app.symbols()).toContain("docs/guide.md: Guide");
    // The tab closes: the answer goes back to the folder that lists it.
    app.indices.setTabs([]);
    await settle();
    expect([app.references("docs/guide.md", "/two"), app.references("docs/guide.md", "/three")]).toEqual([[], ["/one: README.md"]]);
  });

  it("of a tab that opens, closes or moves costs nothing of the trees, and changes no document publishes nothing", async () => {
    let touched = 0;
    const counted = (path: string): FSEntry => Object.defineProperty(entry(path), "path", { get: () => { touched += 1; return path; } });
    const names = Array.from({ length: 1_000 }, (_, i) => `photo-${i}.png`);
    disk = new Map([["/w/a.md", "# A"], ["/w/ignored/guide.md", "# Guide"], ...names.map((n) => [`/w/${n}`, ""] as [string, string])]);
    const app = setup();
    // A fresh array of entries at every set: the cache that a look at a folder
    // builds on the first one is not made, so anything that walks the trees
    // here shows on the counters. No link in the tree's documents either.
    const big = () => ({ id: "/w", name: "w", collapsed: false, entries: [entry("a.md"), ...names.map(counted)] }) as WorkspaceRoot;
    await app.open(big());
    expect(app.symbols()).toEqual(["a.md: A"]);
    touched = 0;
    reads = [];
    app.indices.setTabs([tab("/w", "ignored/guide.md")]);
    await settle();
    expect([touched, reads]).toEqual([0, ["/w/ignored/guide.md"]]);
    // The tabs move, and one of them only activates: same documents, no publish.
    const before = app.publications();
    app.indices.setTabs([tab("/w", "ignored/guide.md"), tab("/scratch", "scratch://draft.md")]);
    await settle();
    expect([app.publications(), touched, reads.length]).toEqual([before, 0, 1]);
  });

  it("follows the saves and the changes of the disk that follow the tabs", async () => {
    const app = await ignored();
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    await settle();
    // A save of the app.
    app.indices.saved("/w/ignored/guide.adoc", "= Guide\n\nnothing");
    expect(app.references("notes.md")).toEqual([]);
    // A change that another program made, told by the file and by its folder.
    disk.set("/w/ignored/guide.adoc", "= New\n\ninclude::../notes.md[]");
    reads = [];
    app.indices.changedOnDisk(["/w/ignored"]);
    await settle();
    expect([reads, app.symbols(), app.references("notes.md")]).toEqual([["/w/ignored/guide.adoc"], ["a.md: A", "ignored/guide.adoc: New"], ["ignored/guide.adoc"]]);
  });

  it("counts also when its tab comes before the folder, as when the app starts", async () => {
    disk = new Map([["/w/a.md", "# A"], ["/w/ignored/guide.adoc", "= Guide"]]);
    const app = setup();
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    expect(reads).toEqual([]);
    await app.open(root("/w", "a.md"));
    expect(app.symbols()).toEqual(["a.md: A", "ignored/guide.adoc: Guide"]);
  });

  it("is not read again at each change of the tabs when it cannot be read", async () => {
    const app = await ignored();
    app.indices.setTabs([tab("/w", "ignored/gone.md")]);
    await settle();
    const before = [app.publications(), reads.length];
    app.indices.setTabs([tab("/w", "a.md"), tab("/w", "ignored/gone.md")]);
    await settle();
    expect([app.publications(), reads.length]).toEqual(before);
  });

  it("follows a rename, and is nothing as a scratch or of a folder that is not open", async () => {
    const app = await ignored();
    app.indices.setTabs([tab("/w", "ignored/guide.adoc")]);
    await settle();
    disk.set("/w/ignored/other.md", "# Other\n\n[n](../notes.md)");
    app.indices.setTabs([tab("/w", "ignored/other.md")]);
    await settle();
    expect([app.symbols(), app.references("notes.md")]).toEqual([["a.md: A", "ignored/other.md: Other"], ["ignored/other.md"]]);
    const before = app.publications();
    reads = [];
    app.indices.setTabs([tab("/w", "ignored/other.md"), tab("/gone", "x.md"), tab("/scratch", "scratch://draft.md"), tab("/w", "d.excalidraw")]);
    await settle();
    expect([app.publications(), reads]).toEqual([before, []]);
  });
});
