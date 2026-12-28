// MRK-311: a stroke made while the assistant works on the drawing is saved when the
// assistant fails, and nothing waits without a limit for a save that does not end.
// The real `App` is mounted. The disk is in memory, and the test plays the page of
// the drawing: it calls `save` on the <z-frame> element, as the page does.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import type { FSEntry } from "@markdraw/core/types.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import { drawingFiles } from "../../../../apps/desktop/src/components/drawing-files.ts";
import type { createAppState } from "./create-app-state.ts";

vi.mock("../lib/dnd/index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

type Config = Parameters<typeof createAppState>[0];
type Move = (entry: FSEntry, folder: string, rootId: string) => Promise<void>;
const mounted: { config?: Config; move?: Move } = {};
vi.mock("./create-app-state.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./create-app-state.ts")>();
  return {
    ...original,
    createAppState: (config: Config) => {
      mounted.config = config;
      return original.createAppState(config);
    },
  };
});
// A drag needs a pointer that happy-dom does not have: the test calls the handler
// that the app gives to the tree.
vi.mock("../components/app-shell.tsx", async (importOriginal) => {
  const original = await importOriginal<typeof import("../components/app-shell.tsx")>();
  return {
    ...original,
    AppShell: (props: Parameters<typeof original.AppShell>[0]) => {
      mounted.move = props.onMove as Move;
      return original.AppShell(props);
    },
  };
});

const TIMEOUT = 60_000;
const WORKSPACE = "/workspace";
const DRAWING = `${WORKSPACE}/one.excalidraw`;
const TAB = `${WORKSPACE}::one.excalidraw`;
const MISSING = "No such file or directory (os error 2)";
const silent = (action: string) => `“one.excalidraw” could not be ${action}.The disk did not answer.`;

type Shapes = { id: string }[];
interface Guest extends HTMLElement {
  drawingData?: { elements: Shapes };
  save: (scene: { elements: Shapes }) => Promise<unknown>;
}
const box = (id: string) => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10 });
const change = (...ids: string[]) => ({ elements: ids.map(box) });
const content = (...ids: string[]) => JSON.stringify({ type: "excalidraw", elements: ids.map(box) });

let disk: Map<string, string>;
let commands: string[];
/** Runs before a command touches the disk: a test can delay it or make it fail. */
let before: (command: string, path: string, text?: string) => Promise<unknown> | void;
/** Runs right after a write is on the disk. */
let landed: () => void;
let callbacks: ((event: unknown) => void)[];
let listeners: Map<string, number>;
const releases: (() => void)[] = [];

const pass = async (ms = 0) => {
  for (let left = ms; left > 0; left -= 50) {
    await vi.advanceTimersByTimeAsync(Math.min(50, left));
    flush();
  }
  for (let i = 0; i < 12; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flush();
  }
};
/** Longer than the write delay and its second try. */
const written = () => pass(1_500);
const onDisk = (path = DRAWING) => {
  const text = disk.get(path);
  return text === undefined ? null : (JSON.parse(text) as { elements: Shapes }).elements.map(({ id }) => id);
};
const guest = (pane = 0) => document.querySelector(`[data-pane-index="${pane}"] z-frame`) as unknown as Guest;
const shapes = (pane = 0) => guest(pane).drawingData!.elements.map(({ id }) => id);
const waiting = () => drawingFiles.unsavedChanges().map(({ path }) => path);
const dialog = () => document.querySelector('[role="alertdialog"]')?.textContent ?? null;
const toasts = () => Array.from(document.querySelectorAll('[data-slot="toast"]'), (el) => el.textContent).join("|");
const press = async (label: string) => {
  Array.from(document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')).find((el) => el.textContent?.trim() === label)!.click();
  await pass();
};
const treeRow = (name = "one.excalidraw") => Array.from(document.querySelectorAll<HTMLElement>(".tree-name"))
  .find((el) => el.textContent === name)!.closest<HTMLElement>(".tree-item")!;
const closeTab = async () => {
  document.querySelector<HTMLElement>(`[data-tab-id="${TAB}"] .tab-bar-item-close`)!.click();
  await pass();
};
const isTabOpen = () => document.querySelector(`[data-tab-id="${TAB}"]`) !== null;

/** Holds the next `command` on the drawing until the test opens it. */
function gate(command: string, then: () => unknown = () => {}) {
  const { promise, resolve } = Promise.withResolvers<void>();
  releases.push(resolve);
  let used = false;
  const gated = { asked: false, open: resolve };
  const previous = before;
  before = (asked, path, text) => {
    if (used || asked !== command || path !== DRAWING) return previous(asked, path, text);
    used = true;
    gated.asked = true;
    return promise.then(then);
  };
  return gated;
}

async function answer(command: string, args: Record<string, string>): Promise<unknown> {
  const at = (relative: string | undefined) => `${args.root}/${relative}`;
  const path = args.path ?? at(args.relativePath ?? args.oldRelative ?? args.relative);
  if (/^(write|rename|trash|create)_/.test(command)) commands.push(`${command} ${path}`);
  if (/^(read_file|write|rename|trash|create)/.test(command)) await before(command, path, args.content);
  const move = (from: string, to: string) => {
    if (!disk.has(from)) throw MISSING;
    disk.set(to, disk.get(from)!);
    disk.delete(from);
  };
  switch (command) {
    case "read_dir": return [
      { kind: "directory", name: "sub", path: "sub", children: [...disk.keys()].filter((name) => name.startsWith(`${WORKSPACE}/sub/`))
        .map((name): FSEntry => ({ kind: "file", name: name.slice(name.lastIndexOf("/") + 1), path: name.slice(WORKSPACE.length + 1) })) },
      ...[...disk.keys()].map((name) => name.slice(WORKSPACE.length + 1)).filter((name) => !name.includes("/"))
        .map((name): FSEntry => ({ kind: "file", name, path: name })),
    ];
    case "read_file":
    case "read_file_relative":
      if (path === WORKSPACE) throw "Is a directory (os error 21)";
      if (!disk.has(path)) throw MISSING;
      return disk.get(path);
    case "write_file":
      disk.set(path, args.content!);
      landed();
      return;
    case "create_file":
      if (disk.has(path)) throw "File exists (os error 17)";
      disk.set(path, "");
      return;
    case "rename_file": return move(path, at(args.newRelative));
    case "trash_path": disk.delete(path); return;
    case "plugin:event|listen": listeners.set(args.event!, Number(args.handler)); return 1;
    case "get_startup_args":
    case "ai_mcp_list_servers":
    case "mcp_discover":
    case "skills_discover": return [];
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  disk = new Map([[DRAWING, content("one")], [`${WORKSPACE}/alpha.md`, "# content"]]);
  commands = [];
  callbacks = [];
  listeners = new Map();
  before = () => {};
  landed = () => {};
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: answer,
    transformCallback: (callback: (event: unknown) => void) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage = null;
    postMessage() {}
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    before = () => {};
    for (const release of releases.splice(0)) release();
    document.querySelector<HTMLElement>('[role="alertdialog"] button')?.click();
    await pass(200);
    cleanup();
    toast.dismiss();
    await pass(6_000);
    for (const path of waiting()) drawingFiles.replaced(path);
    vi.clearAllTimers();
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

/** The app with the drawing open in one pane, or in two. */
async function mount(panes: 1 | 2 = 1) {
  const tab = (filePath: string) => ({
    id: `${WORKSPACE}::${filePath}`, filePath, rootId: WORKSPACE, fileName: filePath, isPinned: true, editorMode: "edit" as const,
  });
  const session = { tabs: [tab("one.excalidraw"), tab("alpha.md")], activeTabId: TAB };
  setOpenRoots([{ id: WORKSPACE, path: WORKSPACE }]);
  setTabSession(session, "markdraw-tab-session-pane-0");
  if (panes === 2) {
    localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: 2, activePaneIndex: 0 }));
    setTabSession(session, "markdraw-tab-session-pane-1");
  }
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  render(() => createComponent(App, {}));
  await pass(50);
  for (let pane = 0; pane < panes; pane += 1) {
    expect(shapes(pane)).toEqual(["one"]);
    Object.assign(guest(pane), { getScene: async () => ({ elements: guest(pane)?.drawingData?.elements ?? [] }) });
  }
}

const SPEC = { nodes: [{ id: "a", lane: "left", title: "Generated" }], edges: [] };
/** The assistant asks for a diagram in the drawing. */
async function generate(mode: "append" | "replace-all" = "append", spec: object = SPEC, signal?: AbortSignal, path = "one.excalidraw") {
  const tool = (await mounted.config!.getAITools!()).find(({ name }) => name === "app__excalidraw_generate")!;
  const call: { result?: { ok: boolean; error?: string } } = {};
  void tool.execute({ spec, path, mode }, { signal }).then((value) => { call.result = value as never; });
  return call;
}
const refuse = () => { throw "No space left on device (os error 28)"; };

describe("a stroke, and an assistant that fails", () => {
  it.each(["append", "replace-all"] as const)("made while the assistant writes: saved without another gesture (%s)", async (mode) => {
    await mount();
    const write = gate("write_file", refuse);
    const call = await generate(mode);
    await pass(50);
    expect(write.asked).toBe(true);
    await guest().save(change("one", "during"));
    await written();
    // Not over the text that the assistant may still write, and not forgotten.
    expect([onDisk(), waiting(), commands.length]).toEqual([["one"], [DRAWING], 1]);
    write.open();
    await pass(50);
    expect(call.result).toMatchObject({ ok: false });
    await written();
    expect([onDisk(), waiting(), dialog()]).toEqual([["one", "during"], [], null]);
  }, TIMEOUT);

  it("made after the last save, while the assistant looks at the file", async () => {
    await mount();
    // The assistant looks at the file before it replaces it.
    const look = gate("read_file_relative");
    const write = gate("write_file", refuse);
    const call = await generate("replace-all");
    await pass(50);
    expect(look.asked).toBe(true);
    await guest().save(change("one", "before"));
    look.open();
    await pass(50);
    expect(write.asked).toBe(true);
    write.open();
    await pass(50);
    expect(call.result).toMatchObject({ ok: false });
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "before"], []]);
  }, TIMEOUT);

  it("made before and after: the last one stays", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await guest().save(change("one", "before"));
    // The save of the stroke is the first write, and it fails once: it is tried again.
    const call = await generate();
    await pass(50);
    expect(write.asked).toBe(true);
    const second = gate("write_file");
    write.open();
    await pass(500);
    expect(second.asked).toBe(true);
    const third = gate("write_file", refuse);
    second.open();
    await pass(50);
    expect([third.asked, onDisk()]).toEqual([true, ["one", "before"]]);
    third.open();
    await pass(50);
    expect(call.result).toMatchObject({ ok: false });
    await guest().save(change("one", "before", "after"));
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "before", "after"], []]);
  }, TIMEOUT);

  it("the generation fails before it takes the file", async () => {
    await mount();
    await guest().save(change("one", "drawn"));
    const call = await generate("append", { nodes: [], edges: [{ from: "x", to: "y" }] });
    await pass();
    expect(call.result).toMatchObject({ ok: false });
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "drawn"], []]);
  }, TIMEOUT);

  it("the generation fails after it took the file, before it writes", async () => {
    await mount();
    const read = gate("read_file_relative", () => { disk.set(DRAWING, "{ not a drawing"); });
    const call = await generate();
    await pass(50);
    expect(read.asked).toBe(true);
    await guest().save(change("one", "during"));
    read.open();
    await pass(50);
    expect(call.result).toMatchObject({ ok: false });
    // Somebody else broke the file meanwhile: the person chooses.
    await written();
    expect([disk.get(DRAWING), waiting(), drawingFiles.isHeld(DRAWING)]).toEqual(["{ not a drawing", [DRAWING], true]);
    disk.set(DRAWING, content("one"));
    await drawingFiles.saveFile(DRAWING);
    expect(onDisk()).toEqual(["one", "during"]);
  }, TIMEOUT);

  it.each([["its start", 20], ["no text", 0]])("the write of the assistant stops in the middle, and the file has %s", async (_what, length) => {
    await mount();
    let text = "";
    const write = gate("write_file", () => { disk.set(DRAWING, text.slice(0, length)); refuse(); });
    const previous = before;
    before = (command, path, sent) => { if (command === "write_file" && !text) text = sent!; return previous(command, path, sent); };
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    write.open();
    await written();
    expect(text.length).toBeGreaterThan(20);
    expect([onDisk(), waiting(), drawingFiles.isHeld(DRAWING)]).toEqual([["one", "during"], [], false]);
  }, TIMEOUT);

  it("the person stops the answer while the assistant writes", async () => {
    await mount();
    const write = gate("write_file", refuse);
    const stop = new AbortController();
    await generate("append", SPEC, stop.signal);
    await pass(50);
    await guest().save(change("one", "during"));
    stop.abort();
    await pass(50);
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("three generations at once write one at a time", async () => {
    await mount();
    let inside = 0;
    let most = 0;
    before = async (command) => {
      if (command !== "write_file") return;
      most = Math.max(most, (inside += 1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      inside -= 1;
    };
    const calls = [await generate(), await generate(), await generate()];
    await pass(6_000);
    expect([most, ...calls.map(({ result }) => result?.ok)]).toEqual([1, true, true, true]);
  }, TIMEOUT);

  it("two generations at once, both fail", async () => {
    await mount();
    const [first, second] = [gate("write_file", refuse), gate("write_file", refuse)];
    const calls = [await generate(), await generate()];
    await pass(50);
    // One at a time.
    expect([first.asked, second.asked].filter(Boolean)).toHaveLength(1);
    await guest().save(change("one", "a"));
    first.open();
    second.open();
    await pass(50);
    await guest().save(change("one", "a", "b"));
    await written();
    expect(calls.map(({ result }) => result?.ok)).toEqual([false, false]);
    expect([onDisk(), waiting()]).toEqual([["one", "a", "b"], []]);
  }, TIMEOUT);

  it("one generation fails and the next one adds below the stroke", async () => {
    await mount();
    const write = gate("write_file", refuse);
    const first = await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    write.open();
    await pass(50);
    const second = await generate();
    await pass(3_000);
    expect([first.result?.ok, second.result?.ok]).toEqual([false, true]);
    expect(onDisk()!.slice(0, 2)).toEqual(["one", "during"]);
    expect(onDisk()!.length).toBeGreaterThan(2);
    expect([shapes(), waiting()]).toEqual([onDisk(), []]);
  }, TIMEOUT);

  it("the tab of the drawing is not the visible one", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    document.querySelector<HTMLElement>(`[data-tab-id="${WORKSPACE}::alpha.md"] .tab-bar-item`)!.click();
    await written();
    expect([guest(), onDisk(), waiting()]).toEqual([null, ["one"], [DRAWING]]);
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("back in the tab while the assistant writes: the stroke is on the screen", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    document.querySelector<HTMLElement>(`[data-tab-id="${WORKSPACE}::alpha.md"] .tab-bar-item`)!.click();
    await pass(100);
    document.querySelector<HTMLElement>(`[data-tab-id="${TAB}"] .tab-bar-item`)!.click();
    await pass(100);
    expect([shapes(), waiting()]).toEqual([["one", "during"], [DRAWING]]);
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("two panes with the same drawing: the stroke of either one is saved", async () => {
    await mount(2);
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest(1).save(change("one", "right"));
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "right"], []]);
  }, TIMEOUT);

  it("the file changed on the disk meanwhile: nothing is replaced, and the person is asked", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    disk.set(DRAWING, content("theirs"));
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["theirs"], [DRAWING]]);
    expect(document.body.textContent).toContain("Keep mine");
  }, TIMEOUT);

  it("a held change that the person drops while the assistant writes does not come back when it fails", async () => {
    await mount();
    await guest().save(change("one", "mine"));
    disk.set(DRAWING, content("theirs"));
    await written();
    // The other program takes its change back between the save and the look of the assistant.
    let write = { asked: false, open: () => {} };
    before = (command) => {
      if (command !== "read_file_relative") return;
      before = () => {};
      disk.set(DRAWING, content("one"));
      write = gate("write_file", refuse);
    };
    await generate();
    await pass(50);
    expect(write.asked).toBe(true);
    Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Use the one on disk")!.click();
    await pass(50);
    await press("Drop the changes");
    await pass(200);
    write.open();
    await pass(8_000);
    expect([onDisk(), waiting()]).toEqual([["one"], []]);
  }, TIMEOUT);

  it("the file was deleted meanwhile: the stroke makes it again", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    disk.delete(DRAWING);
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("the file was gone before: the assistant makes a blank one and fails, and the stroke goes to it", async () => {
    await mount();
    disk.delete(DRAWING);
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    expect([write.asked, disk.get(DRAWING)]).toEqual([true, ""]);
    await guest().save(change("one", "during"));
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("the close of the tab asks while the assistant writes, and Save and close waits for it", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    await closeTab();
    await pass(2_100);
    expect(dialog()).toContain("one.excalidraw");
    await press("Cancel");
    expect([isTabOpen(), onDisk(), waiting()]).toEqual([true, ["one"], [DRAWING]]);
    await closeTab();
    await pass(2_100);
    await press("Save and close");
    write.open();
    await written();
    expect([isTabOpen(), onDisk(), waiting()]).toEqual([false, ["one", "during"], []]);
  }, TIMEOUT);

  it("Discard while the assistant writes gives the stroke up, and nothing brings it back", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    await closeTab();
    await pass(2_100);
    await press("Discard");
    write.open();
    await pass(8_000);
    expect([isTabOpen(), onDisk(), waiting()]).toEqual([false, ["one"], []]);
  }, TIMEOUT);

  it("the exit of the app asks while the assistant writes", async () => {
    await mount();
    const write = gate("write_file", refuse);
    await generate();
    await pass(50);
    await guest().save(change("one", "during"));
    callbacks[listeners.get("tauri://close-requested")! - 1]!({ event: "tauri://close-requested", id: 1, payload: null });
    await pass(4_500);
    expect(dialog()).toContain("one.excalidraw");
    await press("Cancel");
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "during"], []]);
  }, TIMEOUT);

  it("an assistant that writes the file still drops the strokes made meanwhile", async () => {
    await mount();
    const write = gate("write_file");
    const call = await generate("replace-all");
    await pass(50);
    expect(write.asked).toBe(true);
    await guest().save(change("one", "during"));
    write.open();
    await pass(3_000);
    expect(call.result).toMatchObject({ ok: true });
    const generated = onDisk()!;
    expect(generated).not.toContain("during");
    expect(generated.length).toBeGreaterThan(0);
    expect([shapes(), waiting()]).toEqual([generated, []]);
    // The next stroke is saved as always.
    const { files } = guest().drawingData as unknown as { files: object };
    await guest().save({ ...change(...generated, "next"), files } as never);
    await written();
    expect([onDisk(), waiting()]).toEqual([[...generated, "next"], []]);
  }, TIMEOUT);
});

describe("a save that does not end", () => {
  const asked = (command: string) => commands.filter((one) => one.startsWith(command));

  /** The drawing with a stroke whose write hangs. */
  async function hanging() {
    await mount();
    const write = gate("write_file");
    await guest().save(change("one", "slow"));
    await pass(450);
    expect(write.asked).toBe(true);
    return write;
  }
  const rename = async () => {
    treeRow().dispatchEvent(new Event("tree-rename"));
    await pass();
    const label = treeRow().querySelector<HTMLElement>(".tree-name")!;
    label.textContent = "new.excalidraw";
    label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await pass();
  };
  const trash = async () => {
    treeRow().dispatchEvent(new Event("tree-trash"));
    await pass();
    await press("Move to Trash");
  };
  const move = async () => {
    mounted.move!({ kind: "file", name: "one.excalidraw", path: "one.excalidraw" }, "sub", WORKSPACE).catch(() => {});
    await pass();
  };

  it("a generation gives up after the limit, and writes nothing then or later", async () => {
    const write = await hanging();
    const call = await generate();
    await pass(1_000);
    expect(call.result).toBeUndefined();
    await pass(4_000);
    expect(call.result).toMatchObject({ ok: false, error: expect.stringContaining("did not answer") });
    expect([asked("write_file").length, waiting()]).toEqual([1, [DRAWING]]);
    expect(toasts()).toContain(silent("saved"));
    write.open();
    await written();
    expect([onDisk(), waiting(), asked("write_file").length]).toEqual([["one", "slow"], [], 1]);
  }, TIMEOUT);

  it("a person who goes on drawing over a slow disk that answers is not told that it did not", async () => {
    await mount();
    before = (command) => /^(read_file|write_file)/.test(command) ? new Promise((resolve) => setTimeout(resolve, 700)) : undefined;
    const drawn = ["one", "s1"];
    await guest().save(change(...drawn));
    await pass(450);
    const call = await generate("append");
    for (let i = 2; i < 12 && !call.result; i += 1) {
      drawn.push(`s${i}`);
      await guest().save(change(...drawn));
      await pass(700);
    }
    expect([call.result?.ok, toasts()]).toEqual([true, ""]);
    expect(onDisk()).toEqual(expect.arrayContaining(["one", "s1", "s2", "el-1"]));
  }, TIMEOUT);

  it("a rename gives up after the limit, and the field says it", async () => {
    const write = await hanging();
    await rename();
    await pass(1_500);
    expect(document.body.textContent).not.toContain("could not be saved");
    await pass(600);
    expect(document.body.textContent).toContain("“new.excalidraw” could not be saved. Check the disk and try again.");
    write.open();
    await written();
    // The answer that comes later renames nothing.
    expect([asked("rename_file"), onDisk(), [...disk.keys()].length, waiting()]).toEqual([[], ["one", "slow"], 2, []]);
    // The field is still open with the name: the same Enter works now.
    document.querySelector(".tree-item [contenteditable]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await pass(500);
    expect([onDisk(), onDisk(`${WORKSPACE}/new.excalidraw`)]).toEqual([null, ["one", "slow"]]);
  }, TIMEOUT);

  it("a move gives up after the limit, and a notice says it", async () => {
    const write = await hanging();
    await move();
    await pass(1_900);
    expect(toasts()).toBe("");
    await pass(200);
    expect(toasts()).toContain(silent("moved"));
    write.open();
    await written();
    expect([asked("rename_file"), onDisk(), waiting()]).toEqual([[], ["one", "slow"], []]);
    // The disk answers again.
    await move();
    await pass(500);
    expect([onDisk(), onDisk(`${WORKSPACE}/sub/one.excalidraw`)]).toEqual([null, ["one", "slow"]]);
  }, TIMEOUT);

  it("the Trash gives up after the limit: a notice says it, and the drawing and its tab stay", async () => {
    const write = await hanging();
    await trash();
    await pass(1_900);
    expect(toasts()).toBe("");
    await pass(200);
    expect(toasts()).toContain(silent("deleted"));
    expect([asked("trash_path"), isTabOpen()]).toEqual([[], true]);
    write.open();
    await written();
    expect([asked("trash_path"), onDisk(), waiting(), isTabOpen()]).toEqual([[], ["one", "slow"], [], true]);
  }, TIMEOUT);

  it("a save that ends before the limit is waited for, and the drawing goes to the Trash", async () => {
    const write = await hanging();
    await trash();
    await pass(1_000);
    expect(asked("trash_path")).toEqual([]);
    write.open();
    await written();
    expect([asked("trash_path").length, onDisk(), toasts(), isTabOpen()]).toEqual([1, null, "", false]);
  }, TIMEOUT);

  it("the change was given up while its write hangs: the Trash still does not go over it", async () => {
    await hanging();
    await closeTab();
    await pass(2_100);
    await press("Discard");
    expect([isTabOpen(), waiting()]).toEqual([false, []]);
    await trash();
    await pass(2_100);
    expect([asked("trash_path"), onDisk()]).toEqual([[], ["one"]]);
    expect(toasts()).toContain(silent("deleted"));
  }, TIMEOUT);

  it("the Trash does not go over an assistant that still writes", async () => {
    await mount();
    const write = gate("write_file");
    const call = await generate();
    await pass(50);
    expect(write.asked).toBe(true);
    await trash();
    await pass(2_100);
    expect([asked("trash_path"), onDisk()]).toEqual([[], ["one"]]);
    expect(toasts()).toContain(silent("deleted"));
    write.open();
    await pass(3_000);
    expect(call.result).toMatchObject({ ok: true });
    expect(onDisk()!.length).toBeGreaterThan(1);
  }, TIMEOUT);

  it("the canvas closes while a generation waits: the stroke is saved when the disk answers", async () => {
    const write = await hanging();
    const call = await generate();
    await pass(500);
    document.querySelector<HTMLElement>(`[data-tab-id="${WORKSPACE}::alpha.md"] .tab-bar-item`)!.click();
    await pass(5_000);
    expect([call.result?.ok, guest(), waiting()]).toEqual([false, null, [DRAWING]]);
    write.open();
    await written();
    expect([onDisk(), waiting()]).toEqual([["one", "slow"], []]);
  }, TIMEOUT);
});

// The disk is asked once more when the assistant has the file. Each order runs with
// every delay, over a disk that somebody else changes and over one that nobody does.
describe("no order lets the assistant write over the text of somebody else", () => {
  const DELAYS = [0, 1_000, 3_000, 6_000];
  const MOVED = `${WORKSPACE}/sub/one.excalidraw`;
  type Mode = "append" | "replace-all";
  interface Row { read: number; write: number; move: number; mode: Mode; strokes: 1 | 2; isOutside: boolean }
  interface Order {
    panes?: 2;
    /** The action of the tree is what takes long, not the write. */
    moves?: true;
    /** The assistant waits for a read and a write or move, one after the other. */
    adds?: true;
    /** No change of the person is there when the assistant looks. */
    noStroke?: true;
    /** The name the assistant aims at. */
    path?: string;
    /** The last stroke may go: an assistant that wrote after it was drawn drops it. */
    run: (row: Row, theirs: () => void) => Promise<Awaited<ReturnType<typeof generate>>>;
  }
  const later = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const ask = (mode: Mode, path?: string) => generate(mode, SPEC, undefined, path);
  const stroke = (pane = 0) => guest(pane).save(change("one", "mine"));
  const move = async () => {
    mounted.move!({ kind: "file", name: "one.excalidraw", path: "one.excalidraw" }, "sub", WORKSPACE).catch(() => {});
    await pass(50);
  };
  const refuseFirst = (command: string) => {
    const previous = before;
    let isFirst = true;
    before = async (asked, path, text) => {
      const refuses = isFirst && asked === command;
      if (refuses) isFirst = false;
      await previous(asked, path, text);
      if (refuses) refuse();
    };
  };

  const ORDERS: Record<string, Order> = {
    "a stroke, the change, the assistant": {
      run: async ({ mode }, theirs) => {
        await stroke();
        await pass(100);
        theirs();
        return ask(mode);
      },
    },
    "the save is running, the change": {
      run: async ({ mode }, theirs) => {
        await stroke();
        await pass(450);
        // Not over a write that is on its way: that one is a save, not the assistant.
        if (!commands.some((command) => command.startsWith("write_file"))) theirs();
        else if (onDisk()!.includes("mine")) theirs();
        else landed = () => { landed = () => {}; theirs(); };
        await guest().save(change("one", "mine", "next"));
        return ask(mode);
      },
    },
    "a stroke and the change while the assistant looks at the file": {
      run: async ({ mode }, theirs) => {
        const previous = before;
        before = (command, path, text) => {
          if (command === "read_file_relative") {
            before = previous;
            void stroke();
            theirs();
          }
          return previous(command, path, text);
        };
        return ask(mode);
      },
    },
    "a held change": {
      run: async ({ mode }, theirs) => {
        await stroke();
        theirs();
        await pass(8_000);
        return ask(mode);
      },
    },
    "a move that fails, a stroke, the change": {
      moves: true, adds: true,
      run: async ({ mode }, theirs) => {
        refuseFirst("rename_file");
        await move();
        await stroke();
        theirs();
        return ask(mode);
      },
    },
    "a move that succeeds, a stroke, the change, the assistant at the new name": {
      moves: true, adds: true, path: MOVED,
      run: async ({ mode }, theirs) => {
        await move();
        await stroke();
        theirs();
        return ask(mode, "sub/one.excalidraw");
      },
    },
    "a rename that fails, a stroke, the change": {
      moves: true, adds: true,
      run: async ({ mode }, theirs) => {
        refuseFirst("rename_file");
        treeRow().dispatchEvent(new Event("tree-rename"));
        await pass();
        const label = treeRow().querySelector<HTMLElement>(".tree-name")!;
        label.textContent = "new.excalidraw";
        label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await pass();
        await stroke();
        theirs();
        return ask(mode);
      },
    },
    "a generation that fails, a stroke, the change, another one": {
      run: async ({ mode }, theirs) => {
        refuseFirst("write_file");
        await ask(mode);
        await pass(50);
        await stroke();
        theirs();
        return ask(mode);
      },
    },
    "a generation that writes, the change, another one": {
      noStroke: true, adds: true,
      run: async ({ mode }, theirs) => {
        landed = () => { landed = () => {}; theirs(); };
        // Both at once: the second one waits for the first.
        return (await Promise.all([ask(mode), ask(mode)]))[1];
      },
    },
    "a stroke that is not saved, a move that succeeds, the change, the assistant at the new name": {
      moves: true, adds: true, noStroke: true, path: MOVED,
      run: async ({ mode }, theirs) => {
        await stroke();
        await move();
        theirs();
        return ask(mode, "sub/one.excalidraw");
      },
    },
    "a move that succeeds, the change, the assistant at the new name, and no stroke": {
      moves: true, adds: true, noStroke: true, path: MOVED,
      run: async ({ mode }, theirs) => {
        const call = Promise.all([move(), ask(mode, "sub/one.excalidraw")]);
        theirs();
        return (await call)[1];
      },
    },
    "the change, and no stroke": {
      noStroke: true,
      run: async ({ mode }, theirs) => {
        theirs();
        return ask(mode);
      },
    },
    "a stroke in the other pane, the change": {
      panes: 2,
      run: async ({ mode }, theirs) => {
        await stroke(1);
        await pass(100);
        theirs();
        return ask(mode);
      },
    },
    "a stroke, the canvas closes, the change": {
      run: async ({ mode }, theirs) => {
        await stroke();
        theirs();
        document.querySelector<HTMLElement>(`[data-tab-id="${WORKSPACE}::alpha.md"] .tab-bar-item`)!.click();
        await pass(50);
        return ask(mode);
      },
    },
  };

  // Every order with every pair of delays. The mode and the strokes take turns, and all
  // four pairs of them meet every delay: each row mounts the app, and all of them at
  // once are more than the memory of one test process.
  const rows = Object.entries(ORDERS).flatMap(([name, order]) => DELAYS.flatMap((read, i) => DELAYS.flatMap((slow, j) => {
    const isEven = (i + j) % 2 === 0;
    const row = (mode: Mode, strokes: 1 | 2, isOutside: boolean) => [
      name,
      `read ${read / 1_000} s, ${order.moves ? "move" : "write"} ${slow / 1_000} s, ${mode}, strokes ${strokes}, ${isOutside ? "changed outside" : "not changed"}`,
      order,
      { read, write: order.moves ? 0 : slow, move: order.moves ? slow : 0, mode, strokes, isOutside },
    ] as const;
    const changed = [row("append", isEven ? 1 : 2, true), row("replace-all", isEven ? 2 : 1, true)];
    // The control, where one of the two is slow.
    return i * j === 0 ? [...changed, row(isEven ? "append" : "replace-all", i + j > 1 ? 2 : 1, false)] : changed;
  })));

  it.each(rows)("%s: %s", async (_name, _delays, order, row) => {
    await mount(order.panes);
    const path = order.path ?? DRAWING;
    let writing = 0;
    let most = 0;
    before = async (command) => {
      if (command.startsWith("read_file")) return later(row.read);
      if (command === "rename_file") return later(row.move);
      if (command !== "write_file") return;
      most = Math.max(most, (writing += 1));
      await later(row.write).finally(() => { writing -= 1; });
    };
    let isTheirs = false;
    const call = await order.run(row, () => {
      if (!row.isOutside) return;
      isTheirs = true;
      disk.set(disk.has(DRAWING) ? DRAWING : MOVED, content("one", "theirs"));
    });
    if (row.strokes === 2) {
      await pass(200);
      // Over what the canvas shows: an assistant that ended already left its diagram.
      await guest()?.save(change(...(call.result && (call.result.ok || order.noStroke) ? shapes() : ["one", "mine"]), "last"));
    }
    for (let left = 60; left > 0 && !call.result; left -= 1) await pass(500);
    const answered = call.result;
    const heldThen = drawingFiles.isHeld(path);
    await pass(25_000);

    const { ok, error } = answered!;
    expect(most).toBeLessThanOrEqual(1);
    // Within the 2 seconds that the assistant waits.
    const isFast = order.adds ? row.read + row.write + row.move <= 1_000 : Math.max(row.read, row.write) <= 1_000;
    if (isTheirs) {
      // Under the old name if the move gave up.
      expect([DRAWING, MOVED].flatMap((name) => onDisk(name) ?? [])).toContain("theirs");
      // `append` keeps it by itself, if no stroke waits.
      if (row.mode === "append" && isFast && row.strokes === 1 && waiting().length === 0) expect(ok).toBe(true);
      if (!order.noStroke || row.mode === "replace-all") expect(ok).toBe(false);
      if (!order.noStroke) {
        // Nothing of the person is lost, and they are asked.
        expect(drawingFiles.unsavedChanges().find((one) => one.path === path)?.scene).toContain('"mine"');
        expect(drawingFiles.isHeld(path)).toBe(true);
        if (guest()) expect(document.body.textContent).toContain("Keep mine");
        if (error!.includes("has not chosen")) expect(heldThen).toBe(true);
        if (isFast) expect(error).toContain("has not chosen");
      }
      return;
    }
    if (isFast) expect(answered).toMatchObject({ ok: true });
    expect(waiting()).toEqual([]);
    if (ok) expect(onDisk(path)!.some((id) => !["one", "mine", "next", "last"].includes(id))).toBe(true);
    if (!order.noStroke && (row.mode === "append" || !ok)) expect(onDisk(path)).toContain("mine");
  }, TIMEOUT);
});
