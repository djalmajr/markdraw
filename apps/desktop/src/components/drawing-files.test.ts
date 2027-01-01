// MRK-399: one drawing opened under two names that differ only by their capitals, on a
// Linux that tells capitals apart. Whether the two names are one file is then a question
// to the disk, and only to it: the answer decides whether the writes wait for each other.
// The queue here is the real one; the disk is in memory.
import { describe, expect, test } from "bun:test";
import { createDrawingFiles } from "./drawing-files.ts";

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
    // The first stroke is on the disk. The second write found it there and waits for
    // the person, as every other clash does.
    expect(idsOf(LOWER)).toEqual(["one", "upper"]);
    expect(queue.isHeld(LOWER)).toBe(true);
    // The person uses the one on disk and draws the stroke again over the file: both stay.
    expect(await queue.useDisk(LOWER, async () => true)).toBe(null);
    await lower.read();
    lower.change(text("one", "upper", "lower"));
    await wait(600);
    expect(idsOf(UPPER)).toEqual(["one", "upper", "lower"]);
    expect(idsOf(LOWER)).toEqual(["one", "upper", "lower"]);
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
    expect(idsOf(UPPER)).toEqual(["one", "upper"]);
    expect(queue.isHeld(LOWER)).toBe(true);
    upper.close();
    lower.close();
  });
});
