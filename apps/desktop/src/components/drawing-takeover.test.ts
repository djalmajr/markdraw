// MRK-311: what becomes of the changes of a drawing while the host writes its file,
// and how long an action waits for a save that does not end. The queue, the write of
// a generated drawing and the actions of the tree are the real ones; the disk is in
// memory. The mounted app is in packages/ui.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createDrawingFiles, drawingFiles } from "./drawing-files.ts";
import { writeGeneratedDrawing } from "./generate-drawing.ts";

// Bun cannot load the component; what the notice says is in the mounted tests.
const toasts: unknown[] = [];
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({ showToast: (toast: unknown) => { toasts.push(toast); } }));

const PATH = "/a/one.excalidraw";
const target = { absPath: PATH, rel: "one.excalidraw", root: "/a" };
const text = (...ids: string[]) => JSON.stringify({ type: "excalidraw", elements: ids.map((id) => ({ id, x: 0, y: 0, width: 1, height: 1 })) });
const generated = { elements: [{ id: "generated", x: 0, y: 0, width: 1, height: 1 }] };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let files: Map<string, string>;
/** Runs before a write touches the disk. */
let before: () => Promise<void> | void;
/** Runs before a read answers. */
let beforeRead: () => Promise<void> | void;
const page = globalThis as { window?: unknown };
const windowBefore = page.window;

const ids = (path = PATH) => {
  const content = files.get(path);
  return content === undefined ? null : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
};

beforeEach(() => {
  files = new Map([[PATH, text("one")]]);
  toasts.length = 0;
  before = () => {};
  beforeRead = () => {};
  page.window = { __TAURI_INTERNALS__: {
    invoke: async (command: string, { path, content }: { path: string; content?: string }) => {
      if (command === "write_file") {
        await before();
        files.set(path, content!);
        return;
      }
      await beforeRead();
      if (!files.has(path)) throw "No such file or directory (os error 2)";
      return files.get(path);
    },
  } };
});

afterEach(() => {
  drawingFiles.replaced(PATH);
  if (windowBefore === undefined) delete page.window;
  else page.window = windowBefore;
});

/** The write of the assistant, which the test ends. */
function generate() {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const result = writeGeneratedDrawing(target, generated, "append", {
    createFile: async () => { throw "exists"; },
    readFileByPath: async () => files.get(PATH) ?? null,
    writeFile: async (path, content) => {
      asked.resolve();
      await promise;
      files.set(path, content);
    },
  });
  return { asked: asked.promise, land: resolve, refuse: () => reject("No space left"), result };
}

describe("the assistant has the file", () => {
  test("it fails: the change made meanwhile was kept, and is saved without another one", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    const write = generate();
    await write.asked;
    expect(canvas.isTaken()).toBe(true);
    canvas.change(text("one", "during"));
    canvas.discard();
    await wait(500);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one"], true]);
    write.refuse();
    expect(await write.result).toMatchObject({ ok: false });
    expect(canvas.isTaken()).toBe(false);
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "during"], false]);
    canvas.close();
  });

  test("it wrote the file: the change made meanwhile is dropped", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    const write = generate();
    await write.asked;
    canvas.change(text("one", "during"));
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    await wait(500);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "generated"], false]);
    canvas.close();
  });

  test("a save that was reading the file when the assistant took it writes nothing, and is done after the failure", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    const reading = Promise.withResolvers<void>();
    beforeRead = () => reading.promise;
    canvas.change(text("one", "before"));
    await wait(450);
    const write = generate();
    await write.asked;
    reading.resolve();
    await wait(50);
    expect(ids()).toEqual(["one"]);
    write.refuse();
    await write.result;
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "before"], false]);
    canvas.close();
  });

  test("a save between its two tries does not try again while the assistant writes", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    let tries = 0;
    before = () => { tries += 1; if (tries === 1) throw "locked"; };
    canvas.change(text("one", "before"));
    await wait(450);
    expect(tries).toBe(1);
    const write = generate();
    await write.asked;
    await wait(500);
    expect([tries, ids()]).toEqual([1, ["one"]]);
    write.refuse();
    await write.result;
    await wait(50);
    expect([tries, ids()]).toEqual([2, ["one", "before"]]);
    canvas.close();
  });

  test("the start of the text of the assistant is not of somebody else, but only while the file has it", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    const write = generate();
    await write.asked;
    canvas.change(text("one", "during"));
    files.set(PATH, text("theirs"));
    write.refuse();
    await write.result;
    await wait(50);
    expect(drawingFiles.isHeld(PATH)).toBe(true);
    // Somebody else empties the file: that is a change of theirs too.
    files.set(PATH, "");
    await drawingFiles.saveFile(PATH);
    expect([files.get(PATH), drawingFiles.isHeld(PATH)]).toEqual(["", true]);
    canvas.close();
  });

  test("it waits for a rename that is running, and does not write in the middle of it", async () => {
    const renaming = Promise.withResolvers<void>();
    const rename = drawingFiles.relocate([{ from: PATH, to: "/a/new.excalidraw" }], () => renaming.promise);
    const write = generate();
    let isAsked = false;
    void write.asked.then(() => { isAsked = true; });
    await wait(50);
    expect(isAsked).toBe(false);
    renaming.resolve();
    await rename;
    await write.asked;
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
  });

  test("a disk that throws in the read gives the file back too", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    const result = writeGeneratedDrawing(target, generated, "append", {
      createFile: async () => {}, writeFile: async () => {}, readFileByPath: async () => { throw new Error("gone"); },
    });
    canvas.change(text("one", "during"));
    expect(await result).toMatchObject({ ok: false, error: expect.stringContaining("gone") });
    await wait(50);
    expect(ids()).toEqual(["one", "during"]);
    canvas.close();
  });
});

describe("the assistant compares the file, once, when it has it", () => {
  /** The disk of a generation: what it reads and writes, in order. */
  function disk(read: () => Promise<string | null> = async () => files.get(PATH) ?? null) {
    const calls: string[] = [];
    return {
      calls,
      createFile: async () => {
        calls.push("create");
        if (files.has(PATH)) throw "File exists (os error 17)";
        files.set(PATH, "");
      },
      readFileByPath: async () => { calls.push("read"); return read(); },
      writeFile: async (path: string, content: string) => { calls.push("write"); files.set(path, content); },
    };
  }
  const canvasWith = async (...shapes: string[]) => {
    let reloads = 0;
    const canvas = drawingFiles.open(PATH, () => {}, () => { reloads += 1; });
    await canvas.read();
    if (shapes.length > 0) canvas.change(text(...shapes));
    return { canvas, reloads: () => reloads };
  };

  test.each(["append", "replace-all"] as const)("%s: a change of the person over another text is held at once, and nothing is written", async (mode) => {
    const { canvas } = await canvasWith("one", "mine");
    files.set(PATH, text("theirs"));
    const host = disk();
    const result = await writeGeneratedDrawing(target, generated, mode, host);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("has not chosen") });
    // With the answer, not after another read.
    expect([drawingFiles.isHeld(PATH), host.calls, ids()]).toEqual([true, ["read"], ["theirs"]]);
    canvas.close();
  });

  test.each(["append", "replace-all"] as const)("%s: a change over the text that the file still has goes with the diagram", async (mode) => {
    const { canvas } = await canvasWith("one", "mine");
    const host = disk();
    expect(await writeGeneratedDrawing(target, generated, mode, host)).toMatchObject({ ok: true, created: false });
    expect([ids(), host.calls]).toEqual([mode === "append" ? ["one", "mine", "generated"] : ["generated"], ["read", "write"]]);
    canvas.close();
  });

  test("a held change whose file has the old text again goes with the diagram, and is saved if that fails", async () => {
    const { canvas } = await canvasWith("one", "mine");
    files.set(PATH, text("theirs"));
    await drawingFiles.saveFile(PATH);
    expect(drawingFiles.isHeld(PATH)).toBe(true);
    files.set(PATH, text("one"));
    const failing = { ...disk(), writeFile: async () => { throw "No space left"; } };
    expect(await writeGeneratedDrawing(target, generated, "append", failing)).toMatchObject({ ok: false, error: expect.stringContaining("No space") });
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "mine"], false]);
    canvas.close();
  });

  test("a change that the disk refused goes with the diagram", async () => {
    const { canvas } = await canvasWith("one", "mine");
    before = () => { throw "No space left"; };
    await wait(1_000);
    expect(drawingFiles.unsavedChanges()).toMatchObject([{ path: PATH, isNew: false }]);
    expect(await writeGeneratedDrawing(target, generated, "append", disk())).toMatchObject({ ok: true });
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "mine", "generated"], false]);
    canvas.close();
  });

  test("the file disappeared: the diagram makes it again, with the change", async () => {
    const { canvas } = await canvasWith("one", "mine");
    files.delete(PATH);
    const host = disk();
    expect(await writeGeneratedDrawing(target, generated, "append", host)).toMatchObject({ ok: true, created: true });
    expect([ids(), host.calls]).toEqual([["one", "mine", "generated"], ["read", "create", "write"]]);
    canvas.close();
  });

  test("the file is there and cannot be read: nothing is written, also with a change in memory", async () => {
    const { canvas } = await canvasWith("one", "mine");
    const host = disk(async () => null);
    expect(await writeGeneratedDrawing(target, generated, "append", host)).toMatchObject({ ok: false, error: expect.stringContaining("File exists") });
    expect([ids(), host.calls]).toEqual([["one"], ["read", "create"]]);
    canvas.close();
  });

  test.each(["append", "replace-all"] as const)("%s: a file that is not a drawing stays, and a change over it is held", async (mode) => {
    const { canvas } = await canvasWith();
    files.set(PATH, "{ not a drawing");
    const host = disk();
    expect(await writeGeneratedDrawing(target, generated, mode, host)).toMatchObject({ ok: false });
    canvas.change(text("one", "mine"));
    expect(await writeGeneratedDrawing(target, generated, mode, host)).toMatchObject({ ok: false, error: expect.stringContaining("has not chosen") });
    expect([files.get(PATH), host.calls, drawingFiles.isHeld(PATH)]).toEqual(["{ not a drawing", ["read", "read"], true]);
    canvas.close();
  });

  test("replace-all waits until every canvas has shown a text of somebody else; the text of the assistant is not one", async () => {
    const { canvas, reloads } = await canvasWith();
    files.set(PATH, text("theirs"));
    const host = disk();
    expect(await writeGeneratedDrawing(target, generated, "replace-all", host)).toMatchObject({ ok: false, error: expect.stringContaining("the canvas now shows the change") });
    expect([ids(), reloads()]).toEqual([["theirs"], 1]);
    await canvas.read();
    expect(await writeGeneratedDrawing(target, generated, "replace-all", host)).toMatchObject({ ok: true });
    // The canvas did not read the diagram yet.
    expect(await writeGeneratedDrawing(target, generated, "replace-all", host)).toMatchObject({ ok: true });
    expect([ids(), reloads()]).toEqual([["generated"], 1]);
    canvas.close();
  });

  test("replace-all waits for the second canvas when only the first one shows the text of somebody else", async () => {
    const [first, second] = [await canvasWith(), await canvasWith()];
    files.set(PATH, text("theirs"));
    await first.canvas.read();
    expect(await writeGeneratedDrawing(target, generated, "replace-all", disk())).toMatchObject({ ok: false, error: expect.stringContaining("the canvas now shows the change") });
    expect([ids(), first.reloads(), second.reloads()]).toEqual([["theirs"], 0, 1]);
    first.canvas.close();
    second.canvas.close();
  });

  test("replace-all after one that stopped in the middle of its write goes on", async () => {
    const { canvas } = await canvasWith();
    const cut = { ...disk(), writeFile: async (path: string, content: string) => { files.set(path, content.slice(0, 20)); throw "No space left"; } };
    expect(await writeGeneratedDrawing(target, generated, "replace-all", cut)).toMatchObject({ ok: false });
    files.set(PATH, "");
    expect(await writeGeneratedDrawing(target, generated, "replace-all", disk())).toMatchObject({ ok: true });
    canvas.close();
  });

  test("a save of the person that lands while the assistant waits is not a text of somebody else", async () => {
    const landing = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    before = () => { asked.resolve(); return landing.promise; };
    const { canvas } = await canvasWith("one", "mine");
    await asked.promise;
    const result = writeGeneratedDrawing(target, generated, "replace-all", disk());
    landing.resolve();
    expect(await result).toMatchObject({ ok: true });
    canvas.close();
  });

  test("a disk that does not answer the read in time: nothing is written, also when it answers later", async () => {
    const reading = Promise.withResolvers<string>();
    const { canvas } = await canvasWith();
    const host = disk(() => reading.promise);
    const started = Date.now();
    expect(await writeGeneratedDrawing(target, generated, "append", host)).toMatchObject({ ok: false, error: expect.stringContaining("did not answer in time") });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(toasts).toHaveLength(1);
    reading.resolve(text("one"));
    await wait(50);
    expect([host.calls, ids(), canvas.isTaken()]).toEqual([["read"], ["one"], false]);
    canvas.close();
  });

  test("Keep mine that was reading the file does not write while the assistant has it, and is done if it fails", async () => {
    const { canvas } = await canvasWith("one", "mine");
    files.set(PATH, text("theirs"));
    await drawingFiles.saveFile(PATH);
    const reading = Promise.withResolvers<void>();
    beforeRead = () => reading.promise;
    void drawingFiles.keep(PATH);
    await wait(10);
    const write = generate();
    await write.asked;
    reading.resolve();
    await wait(50);
    expect(ids()).toEqual(["theirs"]);
    write.refuse();
    await write.result;
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH)]).toEqual([["one", "mine"], false]);
    canvas.close();
  });

  test("two writes that are on their way, one of a change that was given up, are both waited for", async () => {
    const landings = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let started = 0;
    before = () => landings[started++]!.promise;
    const { canvas } = await canvasWith("one", "first");
    await wait(450);
    drawingFiles.replaced(PATH);
    canvas.change(text("one", "second"));
    await wait(450);
    expect(started).toBe(2);
    const host = disk();
    const result = writeGeneratedDrawing(target, generated, "append", host);
    landings[0]!.resolve();
    await wait(50);
    expect(host.calls).toEqual([]);
    landings[1]!.resolve();
    expect(await result).toMatchObject({ ok: true });
    expect(ids()).toEqual(["one", "second", "generated"]);
    canvas.close();
  });
});

describe("the assistant takes the file after the disk refused twice", () => {
  const NEW = "/a/new.excalidraw";
  const told: string[] = [];
  /** The last change of the person: refused twice, kept, and told. */
  async function failedChange(refuseForever = false) {
    const canvas = drawingFiles.open(PATH, (_path, message) => { told.push(message); });
    await canvas.read();
    let left = 2;
    before = () => {
      if (refuseForever || left-- > 0) throw "No space left";
    };
    canvas.change(text("one", "mine"));
    await wait(1_000);
    expect([ids(), drawingFiles.isUnsaved(PATH), told.length > 0]).toEqual([["one"], true, true]);
    return canvas;
  }
  afterEach(() => { told.length = 0; });

  test("closing the tab (trySave) while it writes: the assistant is in the file, in one file", async () => {
    const canvas = await failedChange();
    const write = generate();
    await write.asked;
    const saving = drawingFiles.trySave(PATH, 2_000, true);
    await wait(50);
    expect(ids()).toEqual(["one"]);
    write.land();
    expect(await saving).toBeUndefined();
    expect(await write.result).toMatchObject({ ok: true });
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one", "mine", "generated"], false, [PATH]]);
    canvas.close();
  });

  test("closing the tab (trySave) while it fails: the change is still kept, and told", async () => {
    const canvas = await failedChange(true);
    const write = generate();
    await write.asked;
    const saving = drawingFiles.trySave(PATH, 2_000, true);
    write.refuse();
    expect(await write.result).toMatchObject({ ok: false });
    expect(await saving).toBe("No space left");
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one"], true, [PATH]]);
    canvas.close();
  });

  test("closing the tab does not spin reads while the assistant writes", async () => {
    const canvas = await failedChange();
    const write = generate();
    await write.asked;
    let reads = 0;
    beforeRead = () => { reads += 1; };
    const saving = drawingFiles.trySave(PATH, 2_000, true);
    await wait(300);
    expect(reads).toBeLessThanOrEqual(1);
    write.land();
    expect(await saving).toBeUndefined();
    expect(await write.result).toMatchObject({ ok: true });
    await wait(50);
    expect(ids()).toEqual(["one", "mine", "generated"]);
    canvas.close();
  });

  test("closing the app (saveAll) while it writes: the assistant is in the file, in one file", async () => {
    const canvas = await failedChange();
    const write = generate();
    await write.asked;
    void drawingFiles.saveAll(2_000);
    await wait(50);
    expect(ids()).toEqual(["one"]);
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    await wait(100);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one", "mine", "generated"], false, [PATH]]);
    canvas.close();
  });

  test("closing the app (saveAll) while it fails: the change is still kept, and told", async () => {
    const canvas = await failedChange(true);
    const write = generate();
    await write.asked;
    const saving = drawingFiles.saveAll(2_000);
    write.refuse();
    expect(await write.result).toMatchObject({ ok: false });
    await saving;
    await wait(50);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one"], true, [PATH]]);
    canvas.close();
  });

  test("Ctrl+S (saveFile) while it writes: the assistant is in the file, in one file", async () => {
    const canvas = await failedChange();
    const write = generate();
    await write.asked;
    void drawingFiles.saveFile(PATH);
    await wait(50);
    expect(ids()).toEqual(["one"]);
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    await wait(100);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one", "mine", "generated"], false, [PATH]]);
    canvas.close();
  });

  test("Ctrl+S (saveFile) while it fails: the change is still kept, and told", async () => {
    const canvas = await failedChange(true);
    const write = generate();
    await write.asked;
    void drawingFiles.saveFile(PATH);
    write.refuse();
    expect(await write.result).toMatchObject({ ok: false });
    await wait(600);
    expect([ids(), drawingFiles.isUnsaved(PATH), [...files.keys()]]).toEqual([["one"], true, [PATH]]);
    canvas.close();
  });

  test("renaming (relocate) while it writes: the assistant is in the new name only", async () => {
    const canvas = await failedChange();
    const write = generate();
    await write.asked;
    const renaming = drawingFiles.relocate([{ from: PATH, to: NEW }], async () => {
      files.set(NEW, files.get(PATH)!);
      files.delete(PATH);
    });
    await wait(50);
    expect([ids(PATH), ids(NEW), [...files.keys()]]).toEqual([["one"], null, [PATH]]);
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    await renaming;
    await wait(50);
    expect([ids(PATH), ids(NEW), drawingFiles.isUnsaved(NEW), [...files.keys()]]).toEqual([null, ["one", "mine", "generated"], false, [NEW]]);
    canvas.close();
  });

  test("renaming (relocate) while it fails: the change is kept under the new name only", async () => {
    const canvas = await failedChange(true);
    const write = generate();
    await write.asked;
    const renaming = drawingFiles.relocate([{ from: PATH, to: NEW }], async () => {
      files.set(NEW, files.get(PATH)!);
      files.delete(PATH);
    });
    write.refuse();
    expect(await write.result).toMatchObject({ ok: false });
    await renaming;
    await wait(600);
    expect([ids(PATH), ids(NEW), drawingFiles.isUnsaved(NEW), [...files.keys()]]).toEqual([null, ["one"], true, [NEW]]);
    canvas.close();
  });
});

describe("one drawing by two names, moved while two strokes wait", () => {
  const LINK = "/l/one.excalidraw";
  const NEW = "/a/new.excalidraw";
  const real = (path: string) => (path === LINK ? PATH : path);

  function twoNames() {
    const disk = new Map([[PATH, text("one")]]);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(real(path))!,
      write: async (path, content) => { disk.set(real(path), content); },
      real: async (path) => real(path),
    });
    return { disk, queue };
  }
  const idsOf = (disk: Map<string, string>, path: string) => {
    const content = disk.get(path);
    return content === undefined ? null : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
  };

  test("a saved stroke and a held stroke, drawn on during the move: Keep mine writes all", async () => {
    const { disk, queue } = twoNames();
    const left = queue.open(PATH, () => {});
    const right = queue.open(LINK, () => {});
    await Promise.all([left.read(), right.read()]);
    left.change(text("one", "a"));
    await wait(600);
    expect(idsOf(disk, PATH)).toEqual(["one", "a"]);
    right.change(text("one", "b"));
    await wait(600);
    // The second stroke joins with the first on the disk, with no question.
    expect([idsOf(disk, PATH), queue.isHeld(LINK)]).toEqual([["one", "a", "b"], false]);
    await queue.relocate([{ from: PATH, to: NEW }, { from: LINK, to: NEW }], async () => {
      disk.set(NEW, disk.get(PATH)!);
      disk.delete(PATH);
      left.change(text("one", "a", "c"));
      right.change(text("one", "a", "b", "d"));
    });
    // The joined changes were written while the move ended, with no question.
    await wait(100);
    expect(queue.unsavedChanges()).toEqual([]);
    expect([[...idsOf(disk, NEW)!.sort()], queue.isUnsaved(NEW), [...disk.keys()]]).toEqual([["a", "b", "c", "d", "one"], false, [NEW]]);
    left.close();
    right.close();
  });

  test("the background and the picture that another program changed stay changed", async () => {
    const { disk, queue } = twoNames();
    const drawing = (background: string, pictures: string[], ...ids: string[]) => JSON.stringify({
      ...JSON.parse(text(...ids)),
      appState: { viewBackgroundColor: background },
      files: Object.fromEntries(pictures.map((id) => [id, { id }])),
    });
    disk.set(PATH, drawing("#ffffff", ["p1"], "one"));
    const left = queue.open(PATH, () => {});
    const right = queue.open(LINK, () => {});
    await left.read();
    disk.set(PATH, drawing("#000000", [], "one"));
    await right.read();
    await queue.relocate([{ from: PATH, to: NEW }, { from: LINK, to: NEW }], async () => {
      disk.set(NEW, disk.get(PATH)!);
      disk.delete(PATH);
      left.change(drawing("#ffffff", ["p1"], "one", "a"));
      right.change(drawing("#000000", [], "one", "b"));
    });
    const [waiting] = queue.unsavedChanges();
    const scene = JSON.parse(waiting!.scene);
    expect(scene.elements.map(({ id }: { id: string }) => id).sort()).toEqual(["a", "b", "one"]);
    expect([scene.appState.viewBackgroundColor, Object.keys(scene.files ?? {})]).toEqual(["#000000", []]);
    left.close();
    right.close();
  });

  test("a shape both bases had, erased in one pane during the move, stays erased", async () => {
    const { disk, queue } = twoNames();
    const left = queue.open(PATH, () => {});
    const right = queue.open(LINK, () => {});
    await Promise.all([left.read(), right.read()]);
    left.change(text("one", "a"));
    await wait(600);
    right.change(text("one", "b"));
    await wait(600);
    // Joined with the first stroke, with no question.
    expect([idsOf(disk, PATH), queue.isHeld(LINK)]).toEqual([["one", "a", "b"], false]);
    await queue.relocate([{ from: PATH, to: NEW }, { from: LINK, to: NEW }], async () => {
      disk.set(NEW, disk.get(PATH)!);
      disk.delete(PATH);
      left.change(text("a", "c"));
      right.change(text("one", "a", "b", "d"));
    });
    await queue.keep(NEW);
    await wait(100);
    expect([...idsOf(disk, NEW)!.sort()]).toEqual(["a", "b", "c", "d"]);
    left.close();
    right.close();
  });
});

describe("two files whose names differ only by capitals", () => {
  const UPPER = "/a/Plan.excalidraw";
  const LOWER = "/a/plan.excalidraw";
  /** One file behind both names (`oneFile`) when the disk is case-insensitive. */
  function twoFiles(real: (path: string) => Promise<string | null>, oneFile: boolean, caseInsensitive?: boolean) {
    const keyOf = (path: string) => (oneFile ? path.toLowerCase() : path);
    const disk = new Map([[keyOf(UPPER), text("one")], [keyOf(LOWER), text("one")]]);
    const gate = Promise.withResolvers<void>();
    let gated = false;
    const queue = createDrawingFiles({
      read: async (path) => disk.get(keyOf(path))!,
      write: async (path, content) => {
        if (path === UPPER && !gated) { gated = true; await gate.promise; }
        disk.set(keyOf(path), content);
      },
      real,
      caseInsensitive,
    });
    return { disk, queue, openGate: gate.resolve };
  }
  const idsOf = (disk: Map<string, string>, path: string, oneFile = false) =>
    (JSON.parse(disk.get(oneFile ? path.toLowerCase() : path)!) as { elements: { id: string }[] }).elements.map(({ id }) => id);

  async function drawnTogether(queue: ReturnType<typeof createDrawingFiles>) {
    const upper = queue.open(UPPER, () => {});
    const lower = queue.open(LOWER, () => {});
    await Promise.all([upper.read(), lower.read()]);
    upper.change(text("one", "upper"));
    lower.change(text("one", "lower"));
    await wait(600);
    return { upper, lower };
  }

  test("on a case-sensitive disk (Linux) the second does not wait for the first", async () => {
    const { disk, queue, openGate } = twoFiles(async (path) => path, false);
    const { upper, lower } = await drawnTogether(queue);
    expect([idsOf(disk, UPPER), idsOf(disk, LOWER), queue.isHeld(UPPER), queue.isHeld(LOWER)]).toEqual([["one"], ["one", "lower"], false, false]);
    openGate();
    await wait(100);
    expect(idsOf(disk, UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("when the disk does not tell where a name leads, Linux still keeps them apart", async () => {
    const { disk, queue, openGate } = twoFiles(async () => null, false);
    const { upper, lower } = await drawnTogether(queue);
    expect(idsOf(disk, LOWER)).toEqual(["one", "lower"]);
    openGate();
    await wait(100);
    expect(idsOf(disk, UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("on a case-insensitive disk (Windows, macOS) the two names are one file", async () => {
    const { disk, queue, openGate } = twoFiles(async (path) => path, true, true);
    const { upper, lower } = await drawnTogether(queue);
    // The second waits for the first, and then finds its text gone.
    expect([idsOf(disk, LOWER, true), queue.isHeld(LOWER)]).toEqual([["one"], false]);
    openGate();
    await wait(600);
    expect([idsOf(disk, UPPER, true), idsOf(disk, LOWER, true), queue.isHeld(UPPER), queue.isHeld(LOWER)]).toEqual([["one", "upper", "lower"], ["one", "upper", "lower"], false, false]);
    upper.close();
    lower.close();
  });
});

describe("a save that does not end", () => {
  /** A drawing whose write waits for `land`. */
  async function hanging() {
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    before = () => { asked.resolve(); return promise; };
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    canvas.change(text("one", "slow"));
    await asked.promise;
    return { canvas, land: resolve };
  }

  test("the assistant writes nothing, also when the save lands later", async () => {
    const { canvas, land } = await hanging();
    let writes = 0;
    const result = await writeGeneratedDrawing(target, generated, "append", {
      createFile: async () => { writes += 1; }, writeFile: async () => { writes += 1; }, readFileByPath: async () => text("one"),
    });
    expect(toasts).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("did not answer in time") });
    land();
    await wait(50);
    expect([writes, ids(), drawingFiles.isUnsaved(PATH)]).toEqual([0, ["one", "slow"], false]);
    canvas.close();
  });

  test("a rename does not run, also when the save lands later, and runs when asked again", async () => {
    const { canvas, land } = await hanging();
    const NEW = "/a/new.excalidraw";
    let runs = 0;
    const rename = () => drawingFiles.relocate([{ from: PATH, to: NEW }], async () => {
      runs += 1;
      files.set(NEW, files.get(PATH)!);
      files.delete(PATH);
    });
    expect(await rename().catch((error: Error) => error.message)).toBe("The disk did not answer");
    land();
    await wait(50);
    expect([runs, ids(), ids(NEW)]).toEqual([0, ["one", "slow"], null]);
    await rename();
    expect([runs, ids(), ids(NEW)]).toEqual([1, null, ["one", "slow"]]);
    canvas.close();
    drawingFiles.replaced(NEW);
  });

  test("a folder that cannot move names the drawing that does not answer, not one that waits for the person", async () => {
    const disk = new Map([["/f/a", "a"], ["/f/b", "b"]]);
    const reading = Promise.withResolvers<void>();
    let isSlow = false;
    const drawings = createDrawingFiles({
      read: async (path) => {
        if (isSlow && path === "/f/b") await reading.promise;
        return disk.get(path)!;
      },
      write: async (path, content) => { disk.set(path, content); },
    });
    const [first, second] = [drawings.open("/f/a", () => {}), drawings.open("/f/b", () => {})];
    await Promise.all([first.read(), second.read()]);
    disk.set("/f/a", "theirs");
    first.change("mine");
    await wait(450);
    expect(drawings.isHeld("/f/a")).toBe(true);
    isSlow = true;
    second.change("slow");
    await wait(450);
    const refusal = await drawings.relocate([{ from: "/f", to: "/g" }], async () => {}).catch((error: { path?: string }) => error);
    expect(refusal).toMatchObject({ path: "/f/b" });
    reading.resolve();
    await wait(50);
  });

  test("a write of a change that was given up still counts", async () => {
    const landing = Promise.withResolvers<void>();
    const drawings = createDrawingFiles({ read: async () => "old", write: () => landing.promise });
    const canvas = drawings.open("/f", () => {});
    await canvas.read();
    canvas.change("mine");
    await wait(450);
    drawings.replaced("/f");
    expect(drawings.isUnsaved("/f")).toBe(false);
    let runs = 0;
    const trash = () => drawings.relocate([{ from: "/f", to: null }], async () => { runs += 1; });
    expect(await trash().catch((error: Error) => error.message)).toBe("The disk did not answer");
    landing.resolve();
    await trash();
    expect(runs).toBe(1);
  });
});

// MRK-328 — what becomes of an edit of the file's TEXT, by the
// assistant, while a diagram is being generated in the same file. The queue,
// the write of a generated drawing and the tool are the real ones; the disk
// is in memory. The tool writes through the fs bridge, as the app wires it.
import { buildInProcessTools, type InProcessToolDeps } from "../lib/ai-tools.ts";
import { withOpenDrawings } from "./drawing-files.ts";
import * as m from "@markdraw/i18n";
import type { FSEntry } from "@markdraw/core/types.ts";

/** The assistant's edit tool, wired as the app wires it: through the queue of
 *  the drawing files. `parkRead` stops the reading of the file, so a test can
 *  start a generation while the edit stands between its turn and its write;
 *  `failWrite` makes the edit's write throw. */
function assistantEditor(opts: { parkRead?: () => Promise<void>; failWrite?: boolean } = {}) {
  const deps: InProcessToolDeps = {
    fs: {
      createDir: async () => {},
      createFile: async () => {
        throw "exists";
      },
      readFileRelative: async (root, relative) => {
        if (opts.parkRead) await opts.parkRead();
        return files.get(`${root}/${relative}`) ?? null;
      },
      writeFileAbs: async (path, content) => {
        if (opts.failWrite) throw "No space left";
        files.set(path, content);
      },
    },
    getActiveDoc: () => "",
    getActiveDocPath: () => null,
    getWorkspaceRoots: () => ["/a"],
    proposeEdit: async () => ({ ok: true, message: "noop" }),
    applyExcalidrawMermaid: async (input) => ({ ok: true, mode: input.mode, added: 0, removed: 0 }),
    holdDrawingWrite: drawingFiles.holdQuiet,
  };
  return buildInProcessTools(deps).find((tool) => tool.name === "app__edit_file")!;
}

/** Opens the edit's reading until the test says so. */
function gate() {
  let open = false;
  return {
    wait: async () => {
      while (!open) await wait(5);
    },
    open: () => {
      open = true;
    },
  };
}

describe("the assistant edits the file while a diagram is generated", () => {
  test("the edit waits for the generation, and the file ends with both (MRK-328)", async () => {
    const write = generate();
    await write.asked; // the generation is between the read of the file and its write
    const edited = assistantEditor().execute({ find: '"id":"one"', path: "one.excalidraw", replace: '"id":"kept"' });
    await wait(50);
    // The edit has not written: without waiting, this text would land under
    // the generation and be lost when it writes (today's defect).
    expect(ids()).toEqual(["one"]);

    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    expect(await edited).toEqual({ path: "one.excalidraw", replacements: 1, status: "edited" });
    // The generated diagram and the edit of its text are both there.
    expect(ids()).toEqual(["kept", "generated"]);
  });

  test("the edit that starts first holds the file: a generation begun meanwhile waits, and both stay", async () => {
    const read = gate();
    const edited = assistantEditor({ parkRead: read.wait }).execute({
      find: '"id":"one"',
      path: "one.excalidraw",
      replace: '"id":"kept"',
    });
    await wait(20); // the edit has its turn and stands before the reading
    const write = generate();
    let asked = false;
    write.asked.then(() => {
      asked = true;
    });
    await wait(50);
    // The generation waits for the edit's turn: it has not reached even its
    // write. Without the hold it would read the file as it was BEFORE the
    // edit and write over it: the same loss, in the other order.
    expect(asked).toBe(false);

    read.open();
    expect(await edited).toEqual({ path: "one.excalidraw", replacements: 1, status: "edited" });
    await write.asked;
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    // The generation read the file after the edit wrote: both are there.
    expect(ids()).toEqual(["kept", "generated"]);
  });

  test("a generation that does not end refuses the edit with a reason the assistant can read, and nothing is written (MRK-328)", async () => {
    const write = generate();
    await write.asked;
    const started = Date.now();
    const res = (await assistantEditor().execute({
      find: '"id":"one"',
      path: "one.excalidraw",
      replace: '"id":"kept"',
    })) as { status: string; message?: string };
    // The wait for the file is the one every action on it gives a write.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(res.status).toBe("error");
    expect(res.message).toContain("retry the same call");
    expect(ids()).toEqual(["one"]);
    write.refuse();
    await write.result;
  });

  test("an edit whose write throws gives the file back: the generation begun meanwhile goes through", async () => {
    const edited = assistantEditor({ failWrite: true }).execute({
      find: '"id":"one"',
      path: "one.excalidraw",
      replace: '"id":"kept"',
    });
    await expect(edited).rejects.toBe("No space left");
    // The turn was given back on the way out: a generation now needs no wait.
    const started = Date.now();
    const write = generate();
    write.land();
    expect(await write.result).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(1_900);
    expect(ids()).toEqual(["one", "generated"]);
  });

  test("a fallback-located drawing is held on the file that is written, not on the path that was asked", async () => {
    // The model asks with the root name still on the path; the read lands on
    // the file itself, and that is the file that must be quiet.
    const write = generate();
    await write.asked; // parked on /a/one.excalidraw — the WRITTEN file
    const started = Date.now();
    const res = (await assistantEditor().execute({
      find: '"id":"one"',
      path: "a/one.excalidraw",
      replace: '"id":"kept"',
    })) as { status: string; message?: string };
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(res.status).toBe("error");
    expect(res.message).toContain("retry the same call");
    expect(ids()).toEqual(["one"]);
    write.refuse();
    await write.result;
  });

  test("an open canvas keeps its change over the assistant's edit, as it does with any disk write", async () => {
    const canvas = drawingFiles.open(PATH, () => {});
    await canvas.read();
    try {
      const read = gate();
      const edited = assistantEditor({ parkRead: read.wait }).execute({
        find: '"id":"one"',
        path: "one.excalidraw",
        replace: '"id":"kept"',
      });
      await wait(20);
      canvas.change(text("one", "stroke")); // drawn while the edit holds the file
      expect(drawingFiles.isUnsaved(PATH)).toBe(true);
      read.open();
      expect(await edited).toEqual({ path: "one.excalidraw", replacements: 1, status: "edited" });
      // The edit wrote first. The canvas' change waited for the edit's turn,
      // then found the file holding the assistant's text — a write it never
      // saw — and is held for the person to choose: what an open canvas does
      // with any disk change today. Nothing is written over, nothing lost.
      await wait(500); // past the write delay the canvas gives a drawn change
      expect(ids()).toEqual(["kept"]);
      expect(drawingFiles.heldChanges().map((held) => held.path)).toEqual([PATH]);
      // The person keeps their drawing: it goes over the file as it stands.
      await drawingFiles.keep(PATH);
      expect(ids()).toEqual(["one", "stroke"]);
      expect(drawingFiles.isUnsaved(PATH)).toBe(false);
    } finally {
      canvas.discard();
      canvas.close();
    }
  });
});

// MRK-328 — the notices of the tree already tell a refused delete
// with name and reason; these pin that they do, once, for a whole folder even
// when it holds several drawings.
describe("a refused tree action names the entry and the reason", () => {
  test("a folder with open drawings whose delete the system refuses gives one notice", async () => {
    files.set("/a/two.excalidraw", text("two"));
    const one = drawingFiles.open(PATH, () => {});
    const two = drawingFiles.open("/a/two.excalidraw", () => {});
    await one.read();
    await two.read();
    one.change(text("one", "stroke"));
    const tree = withOpenDrawings({
      folder: {
        handleRename: async () => {},
        handleMove: async () => {},
        handleDelete: async () => {
          // Rust commands reject with the system's text, as a string.
          throw "Permission denied (os error 13)";
        },
      },
    });
    const entry = { kind: "directory", name: "a", path: "/a" } as FSEntry;
    let refused = false;
    try {
      await tree.delete(entry, "/a");
    } catch {
      refused = true; // the same refusal goes back to the tree, as before
    }
    expect(refused).toBe(true);

    // One notice for the whole folder: its name, and the reason from the
    // kind of the system's answer.
    expect(toasts).toHaveLength(1);
    const notice = toasts[0] as { title: string; description: string };
    expect(notice.title).toBe(m.tree_delete_failed({ name: "a" }));
    expect(notice.description).toBe(m.save_failed_no_permission());
    one.discard();
    one.close();
    two.close();
  });

  test("a move or a delete whose file is not in its place says so, and not that a save failed", async () => {
    const gone = "The file was renamed, moved or deleted before it was saved";
    for (const action of ["move", "delete"] as const) {
      toasts.length = 0;
      const tree = withOpenDrawings({
        folder: {
          handleRename: async () => {},
          handleMove: async () => { throw gone; },
          handleDelete: async () => { throw gone; },
        },
      });
      const entry = { kind: "file", name: "a.md", path: "a.md" } as FSEntry;
      await expect(action === "move" ? tree.move(entry, "", "/a") : tree.delete(entry, "/a")).rejects.toBe(gone);
      expect(toasts).toHaveLength(1);
      const notice = toasts[0] as { title: string; description: string };
      expect(notice.title).toBe(action === "move" ? m.tree_move_failed({ name: "a.md" }) : m.tree_delete_failed({ name: "a.md" }));
      expect(notice.description).toBe(m.entry_gone({ name: "a.md" }));
    }
  });
});
