// The system asks the app to end (MRK-193, 335, 336): from the event to what the system
// hears, what is on the disk and what the person is asked. What the system does
// with each answer, and when the page says nothing, is in `system_quit.rs`.
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { createRoot, flush } from "solid-js";
import { isServer } from "@solidjs/web";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";

installLocalStorageMock();

/** Everything that happens outside the page, in order. */
let log: string[] = [];
let disk = new Map<string, string>();
/** Paths the disk refuses. */
let refused = new Set<string>();
let held: Promise<void> | undefined;
/** The system waits for an answer. */
let waits = true;
/** The command that answers the system fails. */
let broken = false;
let listeners: { event: string; handler: (event: { payload: number }) => void }[] = [];
/** The requests whose question is over. */
let overs: number[] = [];
/** What the system was told about unsaved text, before it asks anything. */
let told: (string | null)[] = [];
/** The system reads that (Windows). */
let isRead = true;
/** Holds the answer to it. */
let tellHeld: Promise<void> | undefined;

async function write(path: string, content: string) {
  await held;
  if (refused.has(path)) throw new Error("locked");
  disk.set(path, content);
  log.push(`write ${path}`);
}

mock.module("@tauri-apps/api/core", () => ({
  // bun shares module mocks across test files: keep every export a module
  // under test may import, or a later file fails to link.
  convertFileSrc: (path: string) => path,
  Resource: class {},
  Channel: class {},
  invoke: async (command: string, args: Record<string, string>) => {
    if (command === "read_file") return disk.get(args.path!);
    if (command === "write_file") return write(args.path!, args.content!);
    if (command === "system_quit_over") {
      overs.push(args.request as unknown as number);
      return;
    }
    if (command === "session_unsaved") {
      told.push(args.reason ?? null);
      await tellHeld;
      return isRead;
    }
    if (command !== "system_quit_answer") throw new Error(`unexpected ${command}`);
    if (broken) throw new Error("no command");
    log.push(`${args.said} ${args.request}`);
    return waits;
  },
}));
mock.module("@tauri-apps/api/event", () => ({
  emit: async () => {},
  listen: async (event: string, handler: (event: { payload: number }) => void) => {
    listeners.push({ event, handler });
    return () => { listeners = listeners.filter((other) => other.handler !== handler); };
  },
}));
mock.module("./fs.ts", () => ({
  readFileContent: async (path: string) => disk.get(path),
  readFileByPath: async () => null,
  readFilesRelative: async () => new Map(),
  writeFile: write,
  renameFile: async () => {},
  trashPath: async () => {},
  createFile: async () => {},
  createDir: async () => {},
  copyPath: async () => {},
  movePath: async () => {},
  readDirectory: async () => [],
  openFolderDialog: async () => null,
}));

const { createQuit } = await import("./quit.ts");
const { listenToSystemQuit, tellUnsaved } = await import("./system-quit.ts");
const { drawingFiles } = await import("../components/drawing-files.ts");
const { SCRATCH_ROOT_ID } = await import("./scratch.ts");
const { setLocale } = await import("@markdraw/i18n/runtime");

const NOTES = "/work/notes.md";
const DRAWING = "/work/one.excalidraw";
const scene = (id: string) => JSON.stringify({ elements: [{ id, type: "rectangle", x: 0, y: 0, width: 1, height: 1 }] });
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let question: PromiseWithResolvers<boolean>;
// Why each question was asked, kept apart from `log` so the existing word
// tables stay untouched (MRK-194).
let askReasons: string[];
let dialogOpen: boolean;
let installing: boolean;
let dispose: () => void;
let app: ReturnType<typeof start>;

function start() {
  return createRoot((end) => {
    dispose = end;
    const manager = createPaneManager();
    const pane = manager.activePane();
    const quit = createQuit({
      chats: { flush: async () => {} },
      panes: manager.panes,
      activePane: manager.activePane,
      scratchHasContent: (owner, tab) =>
        (owner.tabs.activeTabId() === tab.id ? owner.editorContent() : tab.editorContent) !== "",
      rootPathOf: (rootId) => rootId,
      rootNameOf: (rootId) => rootId,
      disk: {
        read: async (path) => ({ text: disk.get(path)!, raw: disk.get(path)! }),
        isOurs: () => true, wrote: () => {}, holdBack: () => {}, settled: async () => {}, asking: () => () => {},
      },
      ask: ({ drafts, files }, reason) => {
        askReasons.push(reason);
        log.push(`ask ${drafts ? "drafts " : ""}${files.map(({ path }) => path).join()}`.trim());
        return question.promise;
      },
      isDialogOpen: () => dialogOpen,
      showWindow: async () => { log.push("show"); },
      isInstalling: () => installing,
      exit: async (code) => { log.push(`exit ${code}`); },
    });
    tellUnsaved(quit.isUnsaved);
    /** A document on the screen with `text` over the `saved` one. */
    const type = (rootId: string, name: string, text: string, saved: string) => {
      const entry = { kind: "file" as const, name, path: name };
      pane.tabs.openTab(entry, rootId);
      pane.setSelectedFile(entry);
      pane.setSelectedRootId(rootId);
      pane.setSavedContent(saved);
      pane.setEditorContent(text);
      flush();
    };
    return { ...quit, type, manager };
  });
}

/** The system asks, as `mac_quit.rs` does. */
const systemSends = (name: string, request: number) => {
  for (const { event, handler } of listeners) if (event === name) handler({ payload: request });
};
const systemAsks = (request: number) => systemSends("system-quit", request);
/** The system ends the app after this, as `linux_quit.rs` and `win_quit.rs` do. */
const systemEnds = (request: number) => systemSends("system-end", request);
/** Longer than the wait for the page of a drawing. */
const settled = () => pause(300);

beforeEach(async () => {
  log = [];
  askReasons = [];
  disk = new Map([[NOTES, "old"], [DRAWING, scene("one")]]);
  refused = new Set();
  held = undefined;
  waits = true;
  broken = false;
  listeners = [];
  overs = [];
  told = [];
  isRead = true;
  tellHeld = undefined;
  setLocale("en", { reload: false });
  question = Promise.withResolvers();
  dialogOpen = false;
  installing = false;
  localStorage.clear();
  app = start();
  listenToSystemQuit(app);
  await pause();
});
afterEach(async () => {
  question.resolve(false);
  await settled();
  for (const { path } of drawingFiles.unsavedChanges()) drawingFiles.replaced(path);
  dispose();
});

describe("the system asks the app to end", () => {
  it("a clean app is ready, and the system ends it", async () => {
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", "ready 1"]);
  });

  it("writes the last text before it is ready", async () => {
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", `write ${NOTES}`, "ready 1"]);
    expect(disk.get(NOTES)).toBe("new");
  });

  it("writes the last stroke before it is ready", async () => {
    const drawing = drawingFiles.open(DRAWING, () => {});
    await drawing.read();
    drawing.change(scene("two"));
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", `write ${DRAWING}`, "ready 1"]);
    expect(disk.get(DRAWING)).toContain("two");
  });

  it("a draft keeps the app: the system hears it before the question, also with the window hidden", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", "keep 1", "show", "ask drafts"]);
    question.resolve(false);
    await settled();
    // Cancel: nobody ends the app, and the system hears nothing more.
    expect(log).toEqual(["working 1", "keep 1", "show", "ask drafts"]);
  });

  it("Quit in the question ends the app by itself, once", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    question.resolve(true);
    await settled();
    expect(log).toEqual(["working 1", "keep 1", "show", "ask drafts", "exit 0"]);
  });

  it("asks about a file that the disk refuses", async () => {
    refused.add(NOTES);
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", "keep 1", "show", `ask ${NOTES}`]);
  });

  it("asks about a drawing that the disk refuses", async () => {
    refused.add(DRAWING);
    const drawing = drawingFiles.open(DRAWING, () => {});
    await drawing.read();
    drawing.change(scene("two"));
    systemAsks(1);
    // A refused write is tried again.
    await pause(1_000);
    expect(log).toEqual(["working 1", "keep 1", "show", `ask ${DRAWING}`]);
  });

  it("asks nothing over another dialog, and the app stays", async () => {
    dialogOpen = true;
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", "keep 1", "show"]);
  });

  it("a second request while the question is open shows it again, and opens no other", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    log = [];
    systemAsks(2);
    await settled();
    expect(log).toEqual(["keep 2", "show"]);
  });

  it("the app stays while an update is being installed", async () => {
    installing = true;
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    expect(log).toEqual(["keep 1"]);
  });

  it("an install that starts during the writes keeps the app", async () => {
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await pause(20);
    installing = true;
    gate.resolve();
    await settled();
    expect(log).toEqual(["working 1", `write ${NOTES}`, "keep 1"]);
  });

  it("ends the app by itself when the system no longer waits", async () => {
    waits = false;
    systemAsks(1);
    await settled();
    expect(log).toEqual(["working 1", "ready 1", "exit 0"]);
  });

  it("ends the app by itself when the system cannot be answered", async () => {
    broken = true;
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    expect(log).toEqual([`write ${NOTES}`, "exit 0"]);
  });

  it("a question that fails stops the update before the download", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    question.promise.catch(() => {});
    question.reject(new Error("no question"));
    await app.update(async () => { log.push("download"); });
    expect(log).toEqual(["show", "ask drafts"]);
  });

  it("the update asks with the update's reason (MRK-194)", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    void app.update(async () => { log.push("download"); });
    await settled();
    question.resolve(true);
    await settled();
    expect(askReasons).toEqual(["update"]);
  });

  it("a Quit asks with the quit's reason (MRK-194)", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    void app.quit();
    await settled();
    question.resolve(true);
    await settled();
    expect(askReasons).toEqual(["quit"]);
  });

  it("a Quit of the app that already runs answers the system, and nothing ends twice", async () => {
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    app.type("/work", "notes.md", "new", "old");
    void app.quit();
    await pause(20);
    systemAsks(1);
    gate.resolve();
    await settled();
    expect(log).toEqual(["working 1", `write ${NOTES}`, "ready 1"]);
  });

  it("during the writes before an update the app ends, and nothing is downloaded", async () => {
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    app.type("/work", "notes.md", "new", "old");
    void app.update(async () => { log.push("download"); });
    await pause(20);
    systemAsks(1);
    gate.resolve();
    await settled();
    expect(log).toEqual(["working 1", `write ${NOTES}`, "ready 1"]);
  });

  it("a Quit of the app itself tells the system nothing", async () => {
    await app.quit();
    expect(log).toEqual(["exit 0"]);
  });

  it("a write that hangs is asked about after two seconds", async () => {
    held = new Promise(() => {});
    app.type("/work", "notes.md", "new", "old");
    const before = performance.now();
    systemAsks(1);
    while (!log.includes("keep 1") && performance.now() - before < 4_000) await pause(20);
    expect(performance.now() - before).toBeLessThan(2_500);
    await pause(20);
    expect(log).toEqual(["working 1", "keep 1", "show", `ask ${NOTES}`]);
  });
});

describe("the reason on the screen of the system", () => {
  it("goes away when there was nothing to ask", async () => {
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    expect(overs).toEqual([1]);
  });

  for (const answer of [false, true]) {
    it(`stays until the person answers ${answer ? "Quit" : "Cancel"}, for each request`, async () => {
      app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
      systemAsks(1);
      await settled();
      systemAsks(2);
      await settled();
      expect(overs).toEqual([]);
      question.resolve(answer);
      await settled();
      expect(overs.toSorted()).toEqual([1, 2]);
    });
  }

  it("a second shut down, after a cancelled one, asks again", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    question.resolve(false);
    await settled();
    question = Promise.withResolvers();
    log = [];
    systemAsks(2);
    await settled();
    expect(log).toEqual(["working 2", "keep 2", "show", "ask drafts"]);
    expect(overs).toEqual([1]);
  });

  it("waits for a Quit of the app that already runs", async () => {
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    app.type("/work", "notes.md", "new", "old");
    void app.quit();
    await pause(20);
    systemAsks(1);
    await pause(20);
    expect(overs).toEqual([]);
    gate.resolve();
    await settled();
    expect(overs).toEqual([1]);
  });
});

describe("the system ends the app whatever it says", () => {
  it("a clean app is ready", async () => {
    systemEnds(1);
    await settled();
    expect(log).toEqual(["ready 1"]);
  });

  it("writes the text of both panes and the drawing, and asks nothing", async () => {
    disk.set("/work/other.md", "old");
    app.type("/work", "notes.md", "new", "old");
    app.manager.splitFromActive();
    flush();
    const right = app.manager.panes()[1]!;
    const entry = { kind: "file" as const, name: "other.md", path: "other.md" };
    right.tabs.openTab(entry, "/work");
    right.setSelectedFile(entry);
    right.setSelectedRootId("/work");
    right.setSavedContent("old");
    right.setEditorContent("right");
    flush();
    const drawing = drawingFiles.open(DRAWING, () => {});
    await drawing.read();
    drawing.change(scene("two"));
    systemEnds(1);
    await settled();
    expect(log.at(-1)).toBe("ready 1");
    expect(log.slice(0, -1).toSorted()).toEqual([`write ${NOTES}`, `write ${DRAWING}`, "write /work/other.md"].toSorted());
    expect([disk.get(NOTES), disk.get("/work/other.md")]).toEqual(["new", "right"]);
    expect(disk.get(DRAWING)).toContain("two");
  });

  it("a draft is neither written nor asked about", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    const before = new Map(disk);
    systemEnds(1);
    await settled();
    expect(log).toEqual(["ready 1"]);
    expect(disk).toEqual(before);
  });

  it("does not wait for a question that is open", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    systemAsks(1);
    await settled();
    app.type("/work", "notes.md", "new", "old");
    log = [];
    systemEnds(2);
    await settled();
    expect(log).toEqual([`write ${NOTES}`, "ready 2"]);
  });

  it("leaves alone a text that the person accepted to lose", async () => {
    refused.add(NOTES);
    app.type("/work", "notes.md", "new", "old");
    systemAsks(1);
    await settled();
    question.resolve(true);
    await settled();
    refused.clear();
    log = [];
    systemEnds(2);
    await settled();
    expect(log).toEqual(["ready 2"]);
    expect(disk.get(NOTES)).toBe("old");
  });

  it("lets an update that is being installed have all the time", async () => {
    installing = true;
    app.type("/work", "notes.md", "new", "old");
    systemEnds(1);
    await settled();
    expect(log).toEqual([`write ${NOTES}`]);
  });
});

const KNOWS = "the system knows about unsaved text before it asks";
// `bun test` loads the Solid of the server, where no effect runs. As in
// folder.test.ts, these run again with the one of the browser.
it.skipIf(!isServer)(KNOWS, async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, "test", "--conditions", "browser", "./src/lib/system-quit.test.ts", "-t", KNOWS],
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(out).toContain("6 pass");
  expect(code, out).toBe(0);
}, 30_000);

describe.skipIf(isServer)(KNOWS, () => {
  const REASON = "There is text or a drawing that is not saved.";

  it("hears first that a page that opens has nothing unsaved", () => {
    expect(told).toEqual([null]);
  });

  it("hears about a key in the same turn, and once until it is saved", async () => {
    app.type("/work", "notes.md", "old", "old");
    const pane = app.manager.activePane();
    pane.setEditorContent("old and");
    // No timer, not even of zero: only what the page does before it lets go.
    await Promise.resolve();
    await Promise.resolve();
    expect(told).toEqual([null, REASON]);
    pane.setEditorContent("old and new");
    await pause();
    expect(told).toEqual([null, REASON]);
    pane.setSavedContent("old and new");
    await pause();
    expect(told).toEqual([null, REASON, null]);
  });

  it("hears about a stroke in the same turn", async () => {
    const drawing = drawingFiles.open(DRAWING, () => {});
    await drawing.read();
    let turnIsOver = false;
    setTimeout(() => { turnIsOver = true; });
    drawing.change(scene("two"));
    for (let i = 0; i < 20 && told.length < 2; i++) await Promise.resolve();
    expect([told, turnIsOver]).toEqual([[null, REASON], false]);
  });

  it("hears about a draft, in the language of the app, and not about an empty one", async () => {
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "", "");
    await pause();
    expect(told).toEqual([null]);
    setLocale("pt-BR", { reload: false });
    app.type(SCRATCH_ROOT_ID, "Untitled-1.md", "only here", "");
    await pause();
    expect(told).toEqual([null, "Há texto ou desenho que não foi salvo."]);
  });

  it("an answer that is late never leaves an older state behind", async () => {
    const gate = Promise.withResolvers<void>();
    tellHeld = gate.promise;
    app.type("/work", "notes.md", "new", "old");
    await pause();
    app.manager.activePane().setSavedContent("new");
    await pause();
    // The second one waits for the first.
    expect(told).toEqual([null, REASON]);
    gate.resolve();
    await pause();
    expect(told).toEqual([null, REASON, null]);
  });

  it("tells nothing more where the system does not read it", async () => {
    dispose();
    told = [];
    isRead = false;
    app = start();
    await pause();
    app.type("/work", "notes.md", "new", "old");
    await pause();
    expect(told).toEqual([null]);
  });
});
