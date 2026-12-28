// MRK-363: which canvas the assistant and Ctrl+I act on, with a drawing in both panes. The
// two callers in the mounted app are in
// packages/ui/src/composables/desktop-drawing-panes.vtest.ts.
import { describe, expect, it } from "bun:test";
import { createDrawingCanvases } from "./drawing-canvases.ts";

type Api = Parameters<ReturnType<typeof createDrawingCanvases>["add"]>[1];
const FILE = "/w/a.excalidraw";
const OTHER = "/w/b.excalidraw";

/** Two panes, with what each one shows, and the canvases that are open. */
function screen(...shows: (string | null)[]) {
  const now = { active: 0, shows };
  const canvases = createDrawingCanvases({ activePane: () => now.active, activePath: () => now.shows[now.active] ?? null });
  const canvas = (pane: number, more: Partial<Api> = {}): Api => ({
    pane: () => pane, problem: () => null, getScene: async () => ({ elements: [] }),
    applyMermaid: async ({ mode }) => ({ ok: true, mode, added: 1, removed: 0 }), ...more,
  });
  return { now, canvases, canvas };
}

describe("the canvas that the assistant acts on", () => {
  it.each([[0, 1], [1, 0]])("one file in both panes, pane %i in use: its canvas, whichever opened last", async (active, first) => {
    const { now, canvases, canvas } = screen(FILE, FILE);
    const apis = [canvas(0), canvas(1)];
    canvases.add(FILE, apis[first]!);
    canvases.add(FILE, apis[1 - first]!);
    now.active = active;
    expect(canvases.active()).toBe(apis[active]!);
    expect(await canvases.ready(FILE)).toBe(apis[active]!);
    now.active = 1 - active;
    expect(canvases.active()).toBe(apis[1 - active]!);
  });

  it.each([0, 1])("the canvas of pane %i ends: the other one stays, and that one is gone", async (closed) => {
    const { now, canvases, canvas } = screen(FILE, FILE);
    const apis = [canvas(0), canvas(1)];
    const ends = apis.map((api) => canvases.add(FILE, api));
    ends[closed]!();
    now.shows[closed] = null;
    now.active = 1 - closed;
    expect(canvases.active()).toBe(apis[1 - closed]!);
    expect(await canvases.ready(FILE, 0)).toBe(apis[1 - closed]!);
    now.active = closed;
    expect(canvases.active()).toBeNull();
    // Another tab is in use: the assistant still reaches the file by its name.
    expect(await canvases.ready(FILE, 0)).toBe(apis[1 - closed]!);
    ends[1 - closed]!();
    expect(await canvases.ready(FILE, 0)).toBeNull();
  });

  it("the active pane shows another drawing: that one is active, and a file is found by its name", async () => {
    const { canvases, canvas } = screen(OTHER, FILE);
    const [left, right] = [canvas(0), canvas(1)];
    canvases.add(OTHER, left);
    canvases.add(FILE, right);
    expect(canvases.active()).toBe(left);
    expect(await canvases.ready(FILE, 0)).toBe(right);
  });

  it("the active pane just opened the file: it waits for that canvas, not for the one of the other pane", async () => {
    const { now, canvases, canvas } = screen(FILE, FILE);
    now.active = 1;
    canvases.add(FILE, canvas(0));
    const found = canvases.ready(FILE, 2_000);
    let answers = false;
    const right = canvas(1, { getScene: async () => (answers ? { elements: [] } : null) });
    canvases.add(FILE, right);
    await new Promise((resolve) => setTimeout(resolve, 200));
    answers = true;
    expect(await found).toBe(right);
  });

  it("a file that could not be opened answers at once, with its reason", async () => {
    const { canvases, canvas } = screen(FILE);
    const broken = canvas(0, { problem: () => "not a drawing", getScene: async () => null });
    canvases.add(FILE, broken);
    expect(await canvases.ready(FILE)).toBe(broken);
  });

  it("a canvas that never answers: null after the limit", async () => {
    const { canvases, canvas } = screen(FILE);
    canvases.add(FILE, canvas(0, { getScene: async () => null }));
    expect(await canvases.ready(FILE, 200)).toBeNull();
  });
});
