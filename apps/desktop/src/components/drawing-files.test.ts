// MRK-399: one drawing opened under two names that differ only by their capitals, on a
// Linux that tells capitals apart. Whether the two names are one file is then a question
// to the disk, and only to it: the answer decides whether the writes wait for each other.
// The queue here is the real one; the disk is in memory.
import { describe, expect, test } from "bun:test";
import { createDrawingFiles, createSceneMarks } from "./drawing-files.ts";
import { isSameScene, joinDrawings } from "./drawing-join.ts";
import type { Scene } from "./excalidraw-frame.tsx";

const UPPER = "/a/Plan.excalidraw";
const LOWER = "/a/plan.excalidraw";
const OTHER = "/a/other.excalidraw";
const text = (...ids: string[]) =>
  JSON.stringify({ type: "excalidraw", elements: ids.map((id) => ({ id, x: 0, y: 0, width: 1, height: 1 })) });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A disk in memory. With `oneFile`, names that differ only by capitals are one file, as
 * on an exFAT or SMB folder: the content lives under one key. `gate` holds the first
 * write of the upper name, so the writes of the two panes can be told apart.
 */
function setup(options: {
  oneFile: boolean;
  caseInsensitive?: boolean;
  real: (path: string) => Promise<string | null>;
  sameFile?: (a: string, b: string) => Promise<boolean>;
  gate?: boolean;
  names?: string[];
}) {
  const keyOf = (path: string) => (options.oneFile ? path.toLowerCase() : path);
  const disk = new Map((options.names ?? [UPPER, LOWER]).map((name) => [keyOf(name), text("one")]));
  const gate = Promise.withResolvers<void>();
  let gated = false;
  const queue = createDrawingFiles({
    read: async (path) => {
      const found = disk.get(keyOf(path));
      if (found === undefined) throw new Error(`no such file: ${path}`);
      return found;
    },
    write: async (path, content) => {
      if (options.gate && path === UPPER && !gated) {
        gated = true;
        await gate.promise;
      }
      disk.set(keyOf(path), content);
    },
    real: options.real,
    caseInsensitive: options.caseInsensitive,
    sameFile: options.sameFile,
  });
  const idsOf = (path: string) => {
    const content = disk.get(keyOf(path));
    return content === undefined
      ? null
      : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
  };
  return { queue, idsOf, openGate: gate.resolve };
}

/** The two panes of one drawing opened under both names, each with a stroke of its own. */
async function drawnTogether(queue: ReturnType<typeof setup>["queue"], second: string = LOWER) {
  const upper = queue.open(UPPER, () => {});
  const lower = queue.open(second, () => {});
  await Promise.all([upper.read(), lower.read()]);
  upper.change(text("one", "upper"));
  lower.change(text("one", "lower"));
  return { upper, lower };
}

describe("two names of one drawing on a Linux that tells capitals apart", () => {
  test("with one file behind the two names the second write waits, and both strokes stay", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: true,
      real: async (path) => path,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        return a.toLowerCase() === b.toLowerCase();
      },
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(600);
    // The disk was asked, and said one file: the second write waits for the first,
    // which the gate still holds. Nothing reached the disk by the lower name.
    expect(asked).toEqual([[LOWER, UPPER]]);
    expect(idsOf(LOWER)).toEqual(["one"]);
    openGate();
    await wait(600);
    // The second write found the first on the disk, and joined with it:
    // both strokes are in the file, with no question.
    expect(idsOf(LOWER)).toEqual(["one", "upper", "lower"]);
    expect(idsOf(UPPER)).toEqual(["one", "upper", "lower"]);
    expect(queue.isHeld(LOWER)).toBe(false);
    expect(asked).toHaveLength(1);
    upper.close();
    lower.close();
  });

  test("in an ordinary folder the answer keeps the two drawings apart, and the second does not wait", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: false,
      real: async (path) => path,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        return false;
      },
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(600);
    // The disk was asked once and said two files: the second write went on its way
    // while the first was still held.
    expect(asked).toEqual([[LOWER, UPPER]]);
    expect(idsOf(LOWER)).toEqual(["one", "lower"]);
    expect(queue.isHeld(LOWER)).toBe(false);
    openGate();
    await wait(100);
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("names that differ by more than capitals are never a question to the disk", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: false,
      real: async (path) => path,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        return true;
      },
      gate: true,
      names: [UPPER, OTHER],
    });
    const { upper, lower } = await drawnTogether(queue, OTHER);
    await wait(600);
    expect(asked).toEqual([]);
    expect(idsOf(OTHER)).toEqual(["one", "lower"]);
    openGate();
    await wait(100);
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("when the disk does not tell where a name leads, there is no question to ask it", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: true,
      real: async () => null,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        return true;
      },
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(600);
    expect(asked).toEqual([]);
    expect(idsOf(LOWER)).toEqual(["one", "lower"]);
    openGate();
    await wait(100);
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("when the command fails, Linux keeps the answer of today", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: true,
      real: async (path) => path,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        throw new Error("the disk did not answer");
      },
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(600);
    // The failure answers at once, with no wait for a retry: the two names keep
    // the two writes of today.
    expect(asked).toEqual([[LOWER, UPPER]]);
    expect(idsOf(LOWER)).toEqual(["one", "lower"]);
    expect(queue.isHeld(LOWER)).toBe(false);
    openGate();
    await wait(100);
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    upper.close();
    lower.close();
  });

  test("a disk that does not answer is given only the time an action waits", async () => {
    const { queue, idsOf, openGate } = setup({
      oneFile: false,
      real: async (path) => path,
      sameFile: () => new Promise(() => {}),
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(800);
    // Both writes stand before the disk: the first on the gate, the second on the
    // question that does not answer.
    expect(idsOf(UPPER)).toEqual(["one"]);
    expect(idsOf(LOWER)).toEqual(["one"]);
    openGate();
    // Past the limit of the question: the answer of today, two writes that do not
    // wait for each other, without the wait of one more try.
    await wait(2400);
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    expect(idsOf(LOWER)).toEqual(["one", "lower"]);
    expect(queue.isHeld(LOWER)).toBe(false);
    expect(queue.isHeld(UPPER)).toBe(false);
    upper.close();
    lower.close();
  });

  test("Windows and macOS ask nothing of the disk and stay as they were", async () => {
    const asked: string[][] = [];
    const { queue, idsOf, openGate } = setup({
      oneFile: true,
      caseInsensitive: true,
      real: async (path) => path,
      sameFile: async (a, b) => {
        asked.push([a, b]);
        return true;
      },
      gate: true,
    });
    const { upper, lower } = await drawnTogether(queue);
    await wait(600);
    expect(asked).toEqual([]);
    expect(idsOf(LOWER)).toEqual(["one"]);
    openGate();
    await wait(600);
    // One file behind the two names: the second write joins with the first.
    expect(idsOf(UPPER)).toEqual(["one", "upper", "lower"]);
    expect(idsOf(LOWER)).toEqual(["one", "upper", "lower"]);
    expect(queue.isHeld(LOWER)).toBe(false);
    upper.close();
    lower.close();
  });
});

// One file by two names, through a link to its folder: `/l` is `/a`.
const MAIN = "/a/one.excalidraw";
const LINK = "/l/one.excalidraw";
const SECOND_FILE = "/a/two.excalidraw";
const realOf = (path: string) => (path === LINK ? MAIN : path);

function linkedDisk() {
  const disk = new Map([[MAIN, text("one")], [SECOND_FILE, text("one")]]);
  const queue = createDrawingFiles({
    read: async (path) => {
      const found = disk.get(realOf(path));
      if (found === undefined) throw new Error(`no such file: ${path}`);
      return found;
    },
    write: async (path, content) => { disk.set(realOf(path), content); },
    real: async (path) => realOf(path),
  });
  const idsOf = (path: string) => {
    const content = disk.get(realOf(path));
    return content === undefined ? null : (JSON.parse(content) as { elements: { id: string }[] }).elements.map(({ id }) => id);
  };
  return { disk, queue, idsOf };
}

/** A canvas that records what it was given. */
function fakeCanvas() {
  const given: string[] = [];
  return {
    given,
    canvas: {
      ask: async () => "settled" as const,
      follow: (scene: Scene) => { given.push((scene.elements ?? []).map((shape) => (shape as { id: string }).id).join(",")); },
    },
  };
}

describe("one drawing by two names (MRK-433, MRK-374)", () => {
  test("D1: takeOver covers the other name, and lets a different file go after the answer", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), link.read(), other.read()]);
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    // The other name waits for the turn: nothing is written under it.
    link.change(text("one", "by-link"));
    await wait(600);
    expect([idsOf(MAIN), queue.isUnsaved(LINK), link.isTaken()]).toEqual([["one"], true, true]);
    // A different file is let go once the disk answered: it writes at once.
    other.change(text("one", "by-other"));
    await wait(600);
    expect(idsOf(SECOND_FILE)).toEqual(["one", "by-other"]);
    // The host sees the stroke drawn under the other name.
    const found = await host.look(async () => text("one"), false);
    expect(found).not.toBe("ours");
    if (typeof found === "object" && found !== null && "text" in found) {
      expect(JSON.parse(found.text as string).elements.map((shape: { id: string }) => shape.id)).toEqual(["one", "by-link"]);
    }
    host.end({ wrote: false });
    await wait(600);
    expect([idsOf(MAIN), queue.isUnsaved(LINK)]).toEqual([["one", "by-link"], false]);
    main.close(); link.close(); other.close();
  });

  test("D1: holdQuiet covers the other name, and lets a different file go", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), link.read(), other.read()]);
    const hold = await queue.holdQuiet(MAIN);
    expect(hold).toBeDefined();
    link.change(text("one", "by-link"));
    other.change(text("one", "by-other"));
    await wait(600);
    expect([idsOf(MAIN), idsOf(SECOND_FILE), link.isTaken()]).toEqual([["one"], ["one", "by-other"], true]);
    hold!.end();
    await wait(600);
    expect(idsOf(MAIN)).toEqual(["one", "by-link"]);
    main.close(); link.close(); other.close();
  });

  test("D1: two turns on the two names go one after the other", async () => {
    const { queue } = linkedDisk();
    const first = queue.takeOver(MAIN);
    const second = queue.takeOver(LINK);
    let secondReady = false;
    void second.ready.then((value) => { secondReady = value; });
    await wait(100);
    expect(secondReady).toBe(false);
    first.end({ wrote: false });
    expect(await second.ready).toBe(true);
    second.end({ wrote: false });
    await wait(50);
  });

  test("D2: an erased shape stays erased when the other pane draws", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("a"));
    link.change(text("one", "b"));
    await wait(600);
    expect([...idsOf(MAIN)!].sort()).toEqual(["a", "b"]);
    expect(queue.isHeld(LINK)).toBe(false);
    main.close(); link.close();
  });

  test("D2: a text of another program is still a question, not a join", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    disk.set(MAIN, text("theirs"));
    link.change(text("one", "b"));
    await wait(600);
    expect([idsOf(MAIN), queue.isHeld(LINK)]).toEqual([["theirs"], true]);
    main.close(); link.close();
  });

  test("D2: closing a pane joins its stroke with the one already on the disk", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    link.change(text("one", "b"));
    link.close();
    await wait(600);
    expect([[...idsOf(MAIN)!].sort(), queue.isHeld(LINK)]).toEqual([["a", "b", "one"], false]);
    main.close();
  });

  test("D2: saving all at exit joins both strokes", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    link.change(text("one", "b"));
    await queue.saveAll(2_000);
    expect([[...idsOf(MAIN)!].sort(), queue.isUnsaved(LINK)]).toEqual([["a", "b", "one"], false]);
    main.close(); link.close();
  });

  test("D3: after a write by one name, the canvas of the other name follows it", async () => {
    const { queue } = linkedDisk();
    const mainCanvas = fakeCanvas();
    const linkCanvas = fakeCanvas();
    const main = queue.open(MAIN, () => {}, () => {}, mainCanvas.canvas);
    const link = queue.open(LINK, () => {}, () => {}, linkCanvas.canvas);
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    expect(linkCanvas.given).toContain("one,a");
    link.change(text("one", "a", "b"));
    await wait(600);
    expect(mainCanvas.given).toContain("one,a,b");
    main.close(); link.close();
  });

  test("D4: two different files with the same content never follow each other", async () => {
    const { queue, idsOf } = linkedDisk();
    const mainCanvas = fakeCanvas();
    const otherCanvas = fakeCanvas();
    const main = queue.open(MAIN, () => {}, () => {}, mainCanvas.canvas);
    const other = queue.open(SECOND_FILE, () => {}, () => {}, otherCanvas.canvas);
    await Promise.all([main.read(), other.read()]);
    main.change(text("one", "a"));
    await wait(600);
    expect([idsOf(MAIN), idsOf(SECOND_FILE), mainCanvas.given, otherCanvas.given]).toEqual([["one", "a"], ["one"], [], []]);
    other.change(text("one", "b"));
    await wait(600);
    expect([idsOf(MAIN), idsOf(SECOND_FILE), mainCanvas.given]).toEqual([["one", "a"], ["one", "b"], []]);
    main.close(); other.close();
  });

  test("D5: when the disk cannot tell, a turn covers only its own name", async () => {
    const disk = new Map([[MAIN, text("one")]]);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(realOf(path))!,
      write: async (path, content) => { disk.set(realOf(path), content); },
      real: () => new Promise<string | null>(() => {}),
    });
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    const host = queue.takeOver(MAIN);
    // Identity does not answer in time: the other name is not claimed.
    await wait(2_300);
    expect(link.isTaken()).toBe(false);
    host.end({ wrote: false });
    main.close(); link.close();
  });

  test("random sequences of strokes, turns, renames and failures lose no stroke", async () => {
    // Seeds side by side, each with its own queue and disk: the wall time is
    // one sequence, not the sum. A failure names its seed.
    async function one(seed: number): Promise<void> {
      let state = seed;
      const next = () => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
      };
      const disk = new Map([[MAIN, text("one")], [SECOND_FILE, text("one")]]);
      let failOnce = false;
      let current = MAIN;
      const queue = createDrawingFiles({
        read: async (path) => {
          const found = disk.get(path === LINK ? current : path);
          if (found === undefined) throw new Error(`no such file: ${path}`);
          return found;
        },
        write: async (path, content) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("disk refused once");
          }
          disk.set(path === LINK ? current : path, content);
        },
        real: async (path) => (path === LINK ? current : path),
      });
      const canvases = [queue.open(MAIN, () => {}), queue.open(LINK, () => {})];
      await Promise.all(canvases.map((canvas) => canvas.read()));
      const drawn = new Set<string>(["one"]);
      const third = queue.open(SECOND_FILE, () => {});
      await third.read();
      for (let round = 0; round < 3; round++) {
        const pick = next();
        if (pick < 0.5) {
          const id = `s${seed}-${round}`;
          drawn.add(id);
          if (next() < 0.25) failOnce = true;
          canvases[Math.floor(next() * 2)]!.change(text(...drawn));
        } else if (pick < 0.7) {
          const host = queue.takeOver(next() < 0.5 ? current : LINK);
          await host.ready;
          host.end({ wrote: false });
        } else if (pick < 0.85) {
          const hold = await queue.holdQuiet(next() < 0.5 ? current : LINK);
          hold?.end();
        } else {
          const from = current;
          const renamed = `${from.slice(0, from.lastIndexOf("/"))}/renamed-${seed}-${round}.excalidraw`;
          await queue.relocate([{ from, to: renamed }], async () => {
            disk.set(renamed, disk.get(from)!);
            disk.delete(from);
          });
          current = renamed;
        }
        await wait(450);
        // A third drawing, another file, keeps its own stroke.
        third.change(text("one", `third-${seed}`));
        await wait(450);
      }
      await queue.saveAll(2_000);
      const onDisk = disk.get(current);
      expect(onDisk === undefined ? null : new Set((JSON.parse(onDisk) as { elements: { id: string }[] }).elements.map(({ id }) => id)), `seed ${seed}`).toEqual(drawn);
      expect(disk.get(SECOND_FILE) === undefined ? null : (JSON.parse(disk.get(SECOND_FILE)!) as { elements: { id: string }[] }).elements.map(({ id }) => id), `seed ${seed}`).toContain(`third-${seed}`);
      for (const canvas of canvases) canvas.close();
      third.close();
    }
    await Promise.all([1, 2, 3, 4, 5, 6].map((seed) => one(seed * 7919 + 13)));
  }, 30_000);
});

describe("amendment E1 to E12: what to correct before the review", () => {
  test("E1: two holdQuiet calls at once do not wait for each other; the second waits only for the first", async () => {
    const { queue } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    let first: Awaited<ReturnType<typeof queue.holdQuiet>> | undefined;
    let second: Awaited<ReturnType<typeof queue.holdQuiet>> | undefined;
    const p1 = queue.holdQuiet(MAIN).then((hold) => { first = hold; return hold; });
    const p2 = queue.holdQuiet(MAIN).then((hold) => { second = hold; return hold; });
    await wait(100);
    expect(first).toBeDefined();
    expect(second).toBeUndefined();
    first!.end();
    expect(await p2).toBeDefined();
    await p1;
    second!.end();
    main.close(); link.close();
  });

  test("E2: a turn on another file does not wait for a long turn on this one, in takeOver or holdQuiet", async () => {
    const { queue } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), other.read()]);
    const a = queue.takeOver(MAIN);
    let bReady = false;
    const b = queue.takeOver(SECOND_FILE);
    void b.ready.then((value) => { bReady = value; });
    await wait(100);
    expect(bReady).toBe(true);
    expect(await b.ready).toBe(true);
    b.end({ wrote: false });
    a.end({ wrote: false });
    const holdA = await queue.holdQuiet(MAIN);
    const holdB = await queue.holdQuiet(SECOND_FILE);
    expect(holdB).toBeDefined();
    holdB!.end();
    holdA!.end();
    main.close(); other.close();
  });

  test("E3: a maybe name let go by the disk gets its change back without ending the turn", async () => {
    const disk = new Map([[MAIN, text("one")], [SECOND_FILE, text("one")]]);
    let hangRead = false;
    const gate = Promise.withResolvers<void>();
    const queue = createDrawingFiles({
      read: async (path) => {
        if (hangRead && path === SECOND_FILE) await gate.promise;
        return disk.get(path)!;
      },
      write: async (path, content) => { disk.set(path, content); },
      real: () => new Promise<string | null>(() => {}),
    });
    const main = queue.open(MAIN, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), other.read()]);
    // The write starts, and stands between its read and its write.
    hangRead = true;
    other.change(text("one", "b"));
    await wait(600);
    const host = queue.takeOver(MAIN);
    gate.resolve();
    // The write gives up for the maybe turn; when the disk answers that
    // this name is another file, the change is handed back and saved.
    await wait(3_000);
    expect([disk.get(SECOND_FILE), queue.isUnsaved(SECOND_FILE)]).toEqual([text("one", "b"), false]);
    expect(other.isTaken()).toBe(false);
    host.end({ wrote: false });
    main.close(); other.close();
  });

  test("E4: isTaken and discard answer at once for a maybe name, not for the host's own", async () => {
    const disk = new Map([[MAIN, text("one")], [SECOND_FILE, text("one")]]);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(path)!,
      write: async (path, content) => { disk.set(path, content); },
      real: () => new Promise<string | null>(() => {}),
    });
    const main = queue.open(MAIN, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), other.read()]);
    const host = queue.takeOver(MAIN);
    await wait(100);
    expect([main.isTaken(), other.isTaken()]).toEqual([true, false]);
    other.change(text("one", "b"));
    other.discard();
    await wait(600);
    expect([disk.get(SECOND_FILE), queue.isUnsaved(SECOND_FILE)]).toEqual([text("one"), false]);
    host.end({ wrote: false });
    main.close(); other.close();
  });

  test("E5: known is what the canvases showed when the turn was asked, not what they read after", async () => {
    const { disk, queue } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    await main.read();
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    disk.set(MAIN, text("theirs"));
    await main.read();
    expect(await host.look(async () => text("theirs"), true)).toBe("unseen");
    host.end({ wrote: false });
    main.close();
  });

  test("E6a: an older text put back by another program is held, not joined", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "x"));
    await wait(600);
    main.change(text("one", "x", "y"));
    await wait(600);
    disk.set(MAIN, text("one", "x"));
    link.change(text("one", "b"));
    await wait(600);
    expect([idsOf(MAIN), queue.isHeld(LINK)]).toEqual([["one", "x"], true]);
    main.close(); link.close();
  });

  test("E6b: a copy of one drawing over another is held, not joined", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const other = queue.open(SECOND_FILE, () => {});
    await Promise.all([main.read(), other.read()]);
    main.change(text("one", "a"));
    await wait(600);
    disk.set(SECOND_FILE, text("one", "a"));
    other.change(text("one", "b"));
    await wait(600);
    expect([idsOf(SECOND_FILE), queue.isHeld(SECOND_FILE)]).toEqual([["one", "a"], true]);
    main.close(); other.close();
  });

  test("E7: written texts stay when a name is closed, so the other name still joins", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    main.close();
    link.change(text("one", "b"));
    await wait(600);
    expect([[...idsOf(MAIN)!.sort()], queue.isHeld(LINK)]).toEqual([["a", "b", "one"], false]);
    link.close();
  });

  test("E8: unsavedOf joins both changes into the text the file has, keeping what the pages did not tell", async () => {
    const initial = JSON.stringify({ type: "excalidraw", source: "somebody else", elements: [{ id: "one" }], appState: { viewBackgroundColor: "#123456", keep: 1 }, files: {} });
    const disk = new Map([[MAIN, initial]]);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(path === LINK ? MAIN : path)!,
      write: async (path, content) => { disk.set(path === LINK ? MAIN : path, content); },
      real: async (path) => (path === LINK ? MAIN : path),
      into: (base, scene) => {
        const b = JSON.parse(base) as Record<string, unknown>;
        const s = JSON.parse(scene) as Record<string, unknown>;
        return JSON.stringify({ ...s, source: b.source, appState: { ...(s.appState as object), ...(b.appState as object) }, files: b.files });
      },
    });
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    link.change(text("one", "b"));
    await wait(100);
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    const found = await host.look(async () => initial, false);
    expect(found).toMatchObject({ isMissing: false });
    if (typeof found === "object" && found !== null && "text" in found) {
      const parsed = JSON.parse(found.text as string) as { source: unknown; appState: Record<string, unknown>; elements: { id: string }[] };
      expect(parsed.source).toBe("somebody else");
      expect(parsed.appState.keep).toBe(1);
      expect(parsed.elements.map(({ id }) => id).sort()).toEqual(["a", "b", "one"]);
    }
    host.end({ wrote: false });
    main.close(); link.close();
  });

  test("E9: look joins a change that would be held, instead of answering held", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    link.change(text("one", "b"));
    await wait(100);
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    const found = await host.look(async () => disk.get(MAIN)!, false);
    expect(found).toMatchObject({ isMissing: false });
    if (typeof found === "object" && found !== null && "text" in found) {
      expect(JSON.parse(found.text as string).elements.map((shape: { id: string }) => shape.id).sort()).toEqual(["a", "b", "one"]);
      disk.set(MAIN, found.text as string);
      host.end({ wrote: true, tried: found.text as string });
    }
    await wait(100);
    expect([idsOf(MAIN), queue.isHeld(LINK), queue.isUnsaved(LINK)]).toEqual([["one", "a", "b"], false, false]);
    main.close(); link.close();
  });

  test("E10: end applies at once when the names are settled", async () => {
    const { queue } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    await main.read();
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    host.end({ wrote: true, tried: text("one") });
    expect(main.isTaken()).toBe(false);
    main.close();
  });

  test("E12: a stroke of the other name waits for holdQuiet, then lands, or is asked about when the disk changed", async () => {
    {
      const { queue, idsOf } = linkedDisk();
      const main = queue.open(MAIN, () => {});
      const link = queue.open(LINK, () => {});
      await Promise.all([main.read(), link.read()]);
      const hold = await queue.holdQuiet(MAIN);
      link.change(text("one", "b"));
      await wait(600);
      expect(idsOf(MAIN)).toEqual(["one"]);
      hold!.end();
      await wait(600);
      expect([idsOf(MAIN), queue.isHeld(LINK)]).toEqual([["one", "b"], false]);
      main.close(); link.close();
    }
    {
      const { disk, queue, idsOf } = linkedDisk();
      const main = queue.open(MAIN, () => {});
      const link = queue.open(LINK, () => {});
      await Promise.all([main.read(), link.read()]);
      const hold = await queue.holdQuiet(MAIN);
      disk.set(MAIN, text("edited"));
      link.change(text("one", "b"));
      hold!.end();
      await wait(600);
      expect([idsOf(MAIN), queue.isHeld(LINK)]).toEqual([["edited"], true]);
      main.close(); link.close();
    }
  });

  test("boundary: one name only asks the disk nothing", async () => {
    let realCalls = 0;
    let sameFileCalls = 0;
    const disk = new Map([[MAIN, text("one")]]);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(path)!,
      write: async (path, content) => { disk.set(path, content); },
      real: async () => { realCalls += 1; return MAIN; },
      sameFile: async () => { sameFileCalls += 1; return false; },
    });
    const main = queue.open(MAIN, () => {});
    await main.read();
    main.change(text("one", "a"));
    await wait(600);
    const host = queue.takeOver(MAIN);
    expect(await host.ready).toBe(true);
    await host.look(async () => disk.get(MAIN)!, false);
    host.end({ wrote: false });
    expect([realCalls, sameFileCalls]).toEqual([0, 0]);
    main.close();
  });

  test("an older text of the other name, put back by another program, is not the newest one: the person is asked", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "x"));
    await wait(600);
    await link.read();
    link.change(text("one", "x", "y"));
    await wait(600);
    expect(idsOf(MAIN)).toEqual(["one", "x", "y"]);
    // As a checkout does. It is the last text that the first name wrote.
    disk.set(MAIN, text("one", "x"));
    link.change(text("one", "x", "y", "z"));
    await wait(600);
    expect([idsOf(MAIN), queue.isHeld(LINK)]).toEqual([["one", "x"], true]);
    expect(queue.heldChanges().map(({ scene }) => JSON.parse(scene).elements.map(({ id }: { id: string }) => id))).toEqual([["one", "x", "y", "z"]]);
    main.close(); link.close();
  });

  test("what the host wrote by one name does not hide a newer text of another program from a turn by the other name", async () => {
    const { disk, queue } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    const first = queue.takeOver(LINK);
    await first.ready;
    await first.look(async () => disk.get(MAIN)!, true);
    disk.set(MAIN, text("host"));
    first.end({ wrote: true, tried: text("host") });
    disk.set(MAIN, text("theirs"));
    const second = queue.takeOver(MAIN);
    await second.ready;
    expect(await second.look(async () => disk.get(MAIN)!, true)).toBe("unseen");
    second.end({ wrote: false });
    main.close(); link.close();
  });

  test("a rename that fails leaves what was written under its name: the other name still joins", async () => {
    const { queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    main.change(text("one", "a"));
    await wait(600);
    await expect(queue.relocate([{ from: MAIN, to: "/elsewhere/new.excalidraw" }], async () => { throw new Error("refused"); })).rejects.toThrow("refused");
    link.change(text("one", "b"));
    await wait(600);
    expect([idsOf(MAIN)!.sort(), queue.isHeld(LINK)]).toEqual([["a", "b", "one"], false]);
    main.close(); link.close();
  });

  test.each([["its own name", MAIN], ["the other name", LINK]])("a write by %s that was reading the file when holdQuiet began is saved at its end", async (_, drawn) => {
    const disk = new Map([[MAIN, text("one")]]);
    const gate = Promise.withResolvers<void>();
    let isSlow = false;
    const queue = createDrawingFiles({
      read: async () => {
        if (isSlow) await gate.promise;
        return disk.get(MAIN)!;
      },
      write: async (_path, content) => { disk.set(MAIN, content); },
      real: async () => MAIN,
    });
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    isSlow = true;
    (drawn === MAIN ? main : link).change(text("one", "b"));
    await wait(600);
    const hold = await queue.holdQuiet(MAIN);
    gate.resolve();
    await wait(50);
    expect(disk.get(MAIN)).toBe(text("one"));
    hold!.end();
    await wait(100);
    expect([disk.get(MAIN), queue.isUnsaved(drawn)]).toEqual([text("one", "b"), false]);
    main.close(); link.close();
  });

  test("a link that leads to another file by now is not in the turn", async () => {
    let target = MAIN;
    const disk = new Map([[MAIN, text("one")], [SECOND_FILE, text("one")]]);
    const at = (path: string) => (path === LINK ? target : path);
    const queue = createDrawingFiles({
      read: async (path) => disk.get(at(path))!,
      write: async (path, content) => { disk.set(at(path), content); },
      real: async (path) => at(path),
    });
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    const first = queue.takeOver(MAIN);
    await first.ready;
    expect(link.isTaken()).toBe(true);
    first.end({ wrote: false });
    target = SECOND_FILE;
    const second = queue.takeOver(MAIN);
    await second.ready;
    expect(link.isTaken()).toBe(false);
    second.end({ wrote: false });
    main.close(); link.close();
  });

  test("a stroke of the other name, drawn after the host looked, joins with what the host wrote", async () => {
    const { disk, queue, idsOf } = linkedDisk();
    const main = queue.open(MAIN, () => {});
    const link = queue.open(LINK, () => {});
    await Promise.all([main.read(), link.read()]);
    const host = queue.takeOver(MAIN);
    await host.ready;
    await host.look(async () => disk.get(MAIN)!, false);
    link.change(text("one", "b"));
    disk.set(MAIN, text("one", "host"));
    host.end({ wrote: true, tried: text("one", "host") });
    await wait(700);
    expect([idsOf(MAIN)!.sort(), queue.isHeld(LINK)]).toEqual([["b", "host", "one"], false]);
    main.close(); link.close();
  });
});

describe("the settings of a drawing (MRK-309)", () => {
  const drawing = (appState: Record<string, unknown>, ...ids: string[]) =>
    JSON.stringify({ type: "excalidraw", elements: ids.map((id) => ({ id })), appState, files: {} });
  const told = { viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false };

  test("what the page fills in is no choice of the person: the grid of the other program stays", () => {
    for (const before of [{}, { gridSize: null }, { gridSize: "20" }]) {
      const theirs = drawing({ gridSize: 40, gridModeEnabled: true }, "a", "theirs");
      const { scene } = joinDrawings(drawing(before, "a"), drawing(told, "a", "mine"), theirs);
      expect(JSON.parse(scene).appState).toEqual({ ...told, gridSize: 40, gridModeEnabled: true });
      const chosen = joinDrawings(drawing(before, "a"), drawing({ ...told, gridSize: 10 }, "a"), theirs);
      expect(JSON.parse(chosen.scene).appState.gridSize).toBe(10);
    }
  });

  test("a file with no grid, or one that no canvas can have, shows the same as the default one", () => {
    for (const other of [{}, { gridSize: null }, { gridStep: "5" }, { gridModeEnabled: 1 }]) {
      expect(isSameScene(drawing(told, "a"), drawing(other, "a"))).toBe(true);
    }
    for (const other of [{ gridSize: 40 }, { gridStep: 8 }, { gridModeEnabled: true }]) {
      expect(isSameScene(drawing(told, "a"), drawing(other, "a"))).toBe(false);
    }
  });

  test("a grid that the person chose before the page took the new scene is no repeat", () => {
    const marks = createSceneMarks<string>();
    const first = marks.give({ elements: [] }, "first").files;
    const read = (appState: Record<string, unknown>) => marks.read({ elements: [], appState, files: first });
    expect(read(told).of).toBe("last");
    marks.give({ elements: [] }, "second");
    expect(read(told).of).toBe("repeat");
    expect(read({ ...told, gridModeEnabled: true })).toMatchObject({ of: "older", board: "first" });
    expect(read({ ...told, gridModeEnabled: true }).of).toBe("repeat");
  });
});
