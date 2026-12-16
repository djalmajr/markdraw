import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ENTRY_PENDING_SOURCE,
  ENTRY_SETTLE_SOURCE,
  READER_SOURCE,
} from "../src/reader.ts";
import {
  FakeEl,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeAnimationLike,
  type FakeDomEnv,
} from "./fake-dom.ts";

/**
 * engi fix1: ui-sdk menus mount at computed opacity 0 with
 * `data-starting-style` (removed on the next animation frame, then
 * opacity transitions to 1). The observation must settle that entry
 * window instead of reading an open dropdown as empty (OR7/OR8),
 * while an element resting at opacity 0 with no running entry
 * transition stays hidden (the scroll-to-bottom case).
 * MRK-53(b): the host-root check also covers `document.documentElement`.
 */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>)[
    "__e2eTauriEntrySettle"
  ];
  env.restore();
});

interface ReaderTestNode {
  role?: string;
  name?: string;
  text?: string;
  children?: ReaderTestNode[];
}

function readNames(): string[] {
  const nodes = evalInFakeDom<{ nodes: ReaderTestNode[] }>(
    `${READER_SOURCE}({nodeCap: 800})`,
  ).nodes;
  const out: string[] = [];
  const walk = (ns: ReaderTestNode[] | undefined) => {
    for (const n of ns ?? []) {
      out.push(n.name ?? n.text ?? "");
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function menuItem(label: string): FakeEl {
  const btn = new FakeEl("button", env.log);
  btn.appendText(label);
  return btn;
}

const opacityTransitionToOne: FakeAnimationLike = {
  playState: "running",
  transitionProperty: "opacity",
  effect: {
    getKeyframes: () => [{ opacity: "0" }, { opacity: "1" }],
  },
};

const opacityAnimationToOne: FakeAnimationLike = {
  playState: "running",
  effect: {
    getKeyframes: () => [{ opacity: "0" }, { opacity: "1" }],
  },
};

describe("engi fix1: entry transitions are not read as hidden", () => {
  test("a data-starting-style subtree at opacity 0 stays visible (menu entry)", () => {
    const wrap = new FakeEl("div", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
    });
    wrap.append(menuItem("Font Regular"));
    env.document.body.append(wrap);
    expect(readNames()).toContain("Font Regular");
  });

  test("a leaf element itself carrying data-starting-style at opacity 0 stays visible", () => {
    const item = new FakeEl("button", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
    });
    item.appendText("Leaf Item");
    env.document.body.append(item);
    expect(readNames()).toContain("Leaf Item");
  });

  test("a data-starting-style entry inside a same-origin frame stays visible and counts as pending", () => {
    const guest = makeFakeFrameDocument(env.log, "Guest");
    const wrap = new FakeEl("div", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
      ownerDocument: guest,
    });
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest Menu Item");
    wrap.append(btn);
    guest.body.append(wrap);
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Guest" },
    });
    attachFrameDocument(frame, guest);
    env.document.body.append(frame);
    expect(readNames()).toContain("Guest Menu Item");
    expect(evalInFakeDom<number>(ENTRY_PENDING_SOURCE)).toBeGreaterThan(0);
  });

  test("an opacity-0 element with a running opacity transition toward 1 stays visible", () => {
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [opacityTransitionToOne],
    });
    wrap.append(menuItem("Tree Option"));
    env.document.body.append(wrap);
    expect(readNames()).toContain("Tree Option");
  });

  test("an opacity-0 element with a running opacity animation ending at 1 stays visible", () => {
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [opacityAnimationToOne],
    });
    wrap.append(menuItem("Waapi Item"));
    env.document.body.append(wrap);
    expect(readNames()).toContain("Waapi Item");
  });

  test("a CSSTransition-shaped opacity animation (transitionProperty only, no keyframes) toward the target stays visible", () => {
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [{ playState: "running", transitionProperty: "opacity" }],
    });
    wrap.append(menuItem("Transition Item"));
    env.document.body.append(wrap);
    expect(readNames()).toContain("Transition Item");
  });

  test("an element resting at opacity 0 with no running transition stays hidden", () => {
    const wrap = new FakeEl("div", env.log, { opacity: "0" });
    wrap.append(menuItem("Scroll To Bottom"));
    env.document.body.append(wrap);
    env.document.body.append(menuItem("Always Visible"));
    const names = readNames();
    expect(names).not.toContain("Scroll To Bottom");
    expect(names).toContain("Always Visible");
  });

  test("a transform-only transition on an opacity-0 element stays hidden", () => {
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [
        {
          playState: "running",
          transitionProperty: "transform",
          effect: {
            getKeyframes: () => [
              { transform: "scale(0.95)" },
              { transform: "scale(1)" },
            ],
          },
        },
      ],
    });
    wrap.append(menuItem("Transform Only"));
    env.document.body.append(wrap);
    expect(readNames()).not.toContain("Transform Only");
  });

  test("a running opacity animation ending at 0 on an opacity-0 element stays hidden", () => {
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [
        {
          playState: "running",
          effect: {
            getKeyframes: () => [{ opacity: "1" }, { opacity: "0" }],
          },
        },
      ],
    });
    wrap.append(menuItem("Fading Out"));
    env.document.body.append(wrap);
    expect(readNames()).not.toContain("Fading Out");
  });
});

describe("engi fix1: entry pending probe and bounded settle", () => {
  function pendingCount(): number {
    return evalInFakeDom<number>(ENTRY_PENDING_SOURCE);
  }

  interface SettleSlot {
    done?: boolean;
    pending?: number;
    timedOut?: boolean;
    error?: string;
  }

  function settleSlot(): SettleSlot | null {
    return (
      ((globalThis as unknown as Record<string, unknown>)[
        "__e2eTauriEntrySettle"
      ] as SettleSlot | undefined) ?? null
    );
  }

  async function waitForSettle(timeoutMs = 2_000): Promise<SettleSlot> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const slot = settleSlot();
      if (slot?.done === true) return slot;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return settleSlot() ?? {};
  }

  test("the pending probe counts data-starting-style entry, and only entry", () => {
    expect(pendingCount()).toBe(0);
    const wrap = new FakeEl("div", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
    });
    wrap.append(menuItem("Pending Item"));
    env.document.body.append(wrap);
    expect(pendingCount()).toBeGreaterThan(0);
    wrap.removeAttribute("data-starting-style");
    wrap.opacity = "1";
    expect(pendingCount()).toBe(0);
  });

  test("the pending probe counts a running opacity transition at opacity 0, not a resting one", () => {
    const fading = new FakeEl("div", env.log, {
      opacity: "0",
      animations: [opacityTransitionToOne],
    });
    fading.append(menuItem("Fading Item"));
    env.document.body.append(fading);
    expect(pendingCount()).toBeGreaterThan(0);
    fading.animations = [];
    expect(pendingCount()).toBe(0);
  });

  test("settle waits for the entry (starting-style removed, opacity landed) before reporting done", async () => {
    const wrap = new FakeEl("div", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
    });
    wrap.append(menuItem("Settled Item"));
    env.document.body.append(wrap);
    // Presence removes the attribute on the next frame and the
    // transition then lands at opacity 1.
    setTimeout(() => {
      wrap.removeAttribute("data-starting-style");
      wrap.opacity = "1";
    }, 40);
    expect(evalInFakeDom<string>(ENTRY_SETTLE_SOURCE)).toBe("started");
    expect(settleSlot()?.done).not.toBe(true);
    const slot = await waitForSettle();
    expect(slot.done).toBe(true);
    expect(slot.timedOut).toBe(false);
    expect(slot.pending).toBe(0);
    expect(readNames()).toContain("Settled Item");
  });

  test("settle is bounded: a never-ending entry reports timedOut instead of hanging", async () => {
    const wrap = new FakeEl("div", env.log, {
      attrs: { "data-starting-style": "" },
      opacity: "0",
    });
    wrap.append(menuItem("Stuck Item"));
    env.document.body.append(wrap);
    const startedAt = Date.now();
    expect(evalInFakeDom<string>(ENTRY_SETTLE_SOURCE)).toBe("started");
    const slot = await waitForSettle();
    expect(slot.done).toBe(true);
    expect(slot.timedOut).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });
});

describe("MRK-53(b): the host-root check covers documentElement", () => {
  test("opacity 0 on the host documentElement empties the tree", () => {
    env.document.body.append(menuItem("RootBtn"));
    env.document.documentElement.opacity = "0";
    expect(readNames()).not.toContain("RootBtn");
  });

  test("display:none on the host documentElement empties the tree", () => {
    env.document.body.append(menuItem("RootBtn"));
    env.document.documentElement.display = "none";
    expect(readNames()).not.toContain("RootBtn");
  });
});
