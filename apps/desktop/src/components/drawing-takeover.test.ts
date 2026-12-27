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
