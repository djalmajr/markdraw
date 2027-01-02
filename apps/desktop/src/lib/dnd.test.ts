import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import * as m from "@markdraw/i18n";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";

// dnd.ts reaches the filesystem through ./fs.ts and failed opens through the
// toast store; both are replaced before the module loads so the drop path can
// be driven with fakes (same pattern as desktop-tab-actions.vtest.ts).
// Bun shares module mocks across test files, and other suites partially mock
// `@tauri-apps/api/core`; dnd.ts's `webviewWindow` import would fail to link
// against that mock ("SERIALIZE_TO_IPC_FN not found"), so the webview import
// is mocked here too — dnd.ts is the only importer, and the tests never call
// setupTauriDnd (its solid-js lifecycle is a stub in Bun's SSR build; the
// Linux wiring itself is tested through installHtml5DropIfSupported below).
// (Same reasoning as file-loader.test.ts's core mock.)
mock.module("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => {
    throw new Error("setupTauriDnd is not exercised by these tests");
  },
}));
let readTreeImpl: (path: string, includeHidden: boolean) => Promise<FSEntry[]> = async () => {
  throw new Error("not a directory");
};
const readTreeCalls: string[] = [];
const toastCalls: Array<{ title?: string; variant?: string }> = [];
mock.module("./fs.ts", () => ({
  readTree: (path: string, includeHidden: boolean) => {
    readTreeCalls.push(path);
    return readTreeImpl(path, includeHidden);
  },
  // save-failure.ts (the reason words of a refused drop, MRK-397) reads the
  // disk through this module; the drop tests never reach a real read.
  readFileContent: async (path: string) => {
    throw new Error(`no such file: ${path}`);
  },
}));
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: (props: { title?: string; variant?: string }) => {
    toastCalls.push(props);
  },
}));
const {
  parseUriListPaths,
  createHtml5DropHandlers,
  installHtml5Drop,
  installHtml5DropIfSupported,
  createDroppedPathOpener,
  usesHtml5Drop,
} = await import("./dnd.ts");

// --- fakes -----------------------------------------------------------------

/** Minimal DragEvent stand-in: the handlers only read `dataTransfer` and call
 * `preventDefault`/`stopPropagation`, so no DOM is needed (Bun's test runtime
 * has none). `files` stands in for `dataTransfer.files`. */
function dragEvent(types: string[], uriList = "", files?: Array<{ name: string }>) {
  const event = {
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
    dataTransfer: {
      types,
      files,
      getData: (type: string) => (type === "text/uri-list" ? uriList : ""),
    },
  };
  return event as unknown as DragEvent & { prevented: boolean; stopped: boolean };
}

let showAllFilesOn = false;

function fakeState() {
  const recentFiles: Array<{ entry: FSEntry; rootName: string; rootPath: string }> = [];
  const remove = (path: string, rootPath: string) => {
    const at = recentFiles.findIndex((file) => file.entry.path === path && file.rootPath === rootPath);
    if (at >= 0) recentFiles.splice(at, 1);
  };
  const overFlags: boolean[] = [];
  return {
    recentFiles,
    overFlags,
    showHiddenEntries: () => false,
    showAllFiles: () => showAllFilesOn,
    rootName: () => "root",
    pushRecentFile: (args: { entry: FSEntry; rootName: string; rootPath: string }) => {
      recentFiles.push(args);
    },
    handleRemoveRecentFile: remove,
    handleRecentFileFailed: (rootPath: string, path: string) => remove(path, rootPath),
    setDragOver: (over: boolean) => overFlags.push(over),
  };
}

function openerDeps(overrides: {
  addRoot?: (path: string, opts?: { tell?: boolean }) => Promise<boolean>;
  openFile?: (entry: FSEntry, rootId: string, pinned?: boolean, pushHistory?: boolean) => Promise<void>;
}) {
  const addRootCalls: string[] = [];
  // What each `addRoot` call passed for `tell` (undefined = no options): the
  // file branch answers for the file and asks for no folder notice.
  const addRootTell: Array<boolean | undefined> = [];
  const openFileCalls: Array<{ entry: FSEntry; rootId: string; pinned?: boolean; pushHistory?: boolean }> = [];
  // The pre-MRK-113 dependency: loading into the active tab's buffer without
  // opening a tab. Kept as a sentinel — the opener must never call it.
  const loadedFiles: FSEntry[] = [];
  const state = fakeState();
  const deps = {
    addRoot:
      overrides.addRoot ??
      (async (path: string, opts?: { tell?: boolean }) => {
        addRootCalls.push(path);
        addRootTell.push(opts?.tell);
        return true;
      }),
    openFile:
      overrides.openFile ??
      (async (entry: FSEntry, rootId: string, pinned?: boolean, pushHistory?: boolean) => {
        openFileCalls.push({ entry, rootId, pinned, pushHistory });
      }),
    loadFileContent: async (entry: FSEntry) => {
      loadedFiles.push(entry);
    },
    state: state as unknown as AppState,
  };
  return { addRootCalls, addRootTell, openFileCalls, loadedFiles, state, deps };
}

beforeEach(() => {
  readTreeCalls.length = 0;
  toastCalls.length = 0;
  showAllFilesOn = false;
  readTreeImpl = async () => {
    throw new Error("not a directory");
  };
});

// --- 1. URI-list parsing ----------------------------------------------------

describe("parseUriListPaths", () => {
  it("parses a single folder URI", () => {
    expect(parseUriListPaths("file:///home/u/notes\n")).toEqual(["/home/u/notes"]);
  });

  it("keeps every entry in order; the caller opens the first", () => {
    expect(parseUriListPaths("file:///first\nfile:///second\n")).toEqual(["/first", "/second"]);
  });

  it("percent-decodes spaces and accents", () => {
    expect(parseUriListPaths("file:///home/u/My%20Docs/caf%C3%A9.md")).toEqual([
      "/home/u/My Docs/café.md",
    ]);
  });

  it("accepts the file://localhost/ form", () => {
    expect(parseUriListPaths("file://localhost/home/u/x")).toEqual(["/home/u/x"]);
  });

  it("skips comment lines (CRLF too) and blank lines", () => {
    expect(parseUriListPaths("# a comment\r\n\r\nfile:///a\n#another\r\n")).toEqual(["/a"]);
  });

  it("ignores non-file URIs", () => {
    expect(parseUriListPaths("https://example.com/x\nfile:///a\nftp://h/p")).toEqual(["/a"]);
  });

  it("skips hostile entries instead of guessing: bad escapes, foreign hosts, empty", () => {
    expect(parseUriListPaths("file:///a%ZZ")).toEqual([]);
    expect(parseUriListPaths("file://server/share")).toEqual([]);
    expect(parseUriListPaths("")).toEqual([]);
    expect(parseUriListPaths("file:///ok\nfile:///bad%ZZ")).toEqual(["/ok"]);
  });
});

describe("usesHtml5Drop", () => {
  it("is on for Linux webviews only", () => {
    expect(usesHtml5Drop("Linux x86_64")).toBe(true);
    expect(usesHtml5Drop("MacIntel")).toBe(false);
    expect(usesHtml5Drop("Windows NT")).toBe(false);
  });
});

// --- 2. HTML5 drop path -----------------------------------------------------

describe("createHtml5DropHandlers", () => {
  it("leaves a drag of an image of the preview alone in all four handlers, even with Files listed", () => {
    const opened: string[] = [];
    const failed: string[] = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      onDropFailed: (name) => failed.push(name ?? ""),
      setDragOver: (v) => over.push(v),
    });
    // Chromium lists Files for an image of the page; the preview's type
    // says this drag is the editor's, not a file to open.
    const types = ["application/x-markdraw-preview-image", "Files", "text/uri-list"];
    const enter = dragEvent(types, "file:///home/u/foto.png\n", [{ name: "foto.png" }]);
    const overEvent = dragEvent(types);
    const leave = dragEvent(types);
    const drop = dragEvent(types, "file:///home/u/foto.png\n", [{ name: "foto.png" }]);
    handlers.dragenter(enter);
    handlers.dragover(overEvent);
    handlers.dragleave(leave);
    handlers.drop(drop);
    for (const event of [enter, overEvent, leave, drop]) {
      expect(event.prevented).toBe(false);
      expect(event.stopped).toBe(false);
    }
    expect(opened).toEqual([]);
    expect(failed).toEqual([]);
    expect(over).toEqual([]);
  });

  it("handles a file drag: prevents default, stops it at the window and opens the decoded first path", () => {
    const opened: string[] = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      onDropFailed: () => {},
      setDragOver: (v) => over.push(v),
    });

    const enter = dragEvent(["Files", "text/uri-list"], "file:///home/u/My%20Docs\n");
    handlers.dragenter(enter);
    const overEvent = dragEvent(["Files", "text/uri-list"]);
    handlers.dragover(overEvent);
    const drop = dragEvent(["Files", "text/uri-list"], "file:///home/u/My%20Docs\n");
    handlers.drop(drop);

    expect(enter.prevented).toBe(true);
    expect(overEvent.prevented).toBe(true);
    expect(drop.prevented).toBe(true);
    // File drags are stopped so CodeMirror and the rest of the page never see them.
    expect(enter.stopped).toBe(true);
    expect(overEvent.stopped).toBe(true);
    expect(drop.stopped).toBe(true);
    expect(over).toEqual([true, false]);
    expect(opened).toEqual(["/home/u/My Docs"]);
  });

  it("handles a uri-list-only drag (no Files entry)", () => {
    const opened: string[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      onDropFailed: () => {},
      setDragOver: () => {},
    });
    const drop = dragEvent(["text/uri-list"], "file:///x\n");
    handlers.drop(drop);
    expect(drop.prevented).toBe(true);
    // A decodable file:// entry makes this a file drop even without Files:
    // stopped like any other file drag.
    expect(drop.stopped).toBe(true);
    expect(opened).toEqual(["/x"]);
  });

  it("leaves a non-file drag (text) alone: no preventDefault, no stop, no open", () => {
    const opened: string[] = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      onDropFailed: () => {},
      setDragOver: (v) => over.push(v),
    });

    const enter = dragEvent(["text/plain"], "some text");
    handlers.dragenter(enter);
    const overEvent = dragEvent(["text/plain"]);
    handlers.dragover(overEvent);
    const drop = dragEvent(["text/plain"], "some text");
    handlers.drop(drop);

    expect(enter.prevented).toBe(false);
    expect(overEvent.prevented).toBe(false);
    expect(drop.prevented).toBe(false);
    expect(enter.stopped).toBe(false);
    expect(overEvent.stopped).toBe(false);
    expect(drop.stopped).toBe(false);
    expect(over).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("keeps the highlight on across nested enter/leave and resets on drop", () => {
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: () => {},
      setDragOver: (v) => over.push(v),
    });
    const fileDrag = () => dragEvent(["Files"], "file:///x\n");

    // window -> nested element -> back out of the nested element
    handlers.dragenter(fileDrag());
    handlers.dragenter(fileDrag());
    handlers.dragleave(fileDrag());
    expect(over).toEqual([true]); // still highlighted: no flicker off
    handlers.dragleave(fileDrag());
    expect(over).toEqual([true, false]);

    // a drop mid-nesting clears the counter, so the next pair starts fresh
    handlers.dragenter(fileDrag());
    handlers.dragenter(fileDrag());
    handlers.drop(fileDrag());
    expect(over).toEqual([true, false, true, false]);
    handlers.dragenter(fileDrag());
    handlers.dragleave(fileDrag());
    expect(over).toEqual([true, false, true, false, true, false]);
  });

  it("keeps the highlight on across a drag that crosses where an inert frame sits", () => {
    // With `.app.drag-over iframe { pointer-events: none }` (index.css) the
    // frame takes no drag events at all: crossing where it sits produces no
    // enter/leave pair for it, so the counter never dips and the highlight
    // does not flicker off mid-drag.
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: () => {},
      setDragOver: (v) => over.push(v),
    });
    const fileDrag = () => dragEvent(["Files"], "file:///x\n");

    handlers.dragenter(fileDrag()); // into the window
    handlers.dragenter(fileDrag()); // onto an element above the frame
    // ...the pointer crosses the (inert) frame: no events fire at all...
    handlers.dragleave(fileDrag()); // back out of the element
    handlers.dragleave(fileDrag()); // out of the window
    expect(over).toEqual([true, false]);
  });
});

// --- 3. link drags carry text/uri-list without Files (round-2 F1) -----------

describe("createHtml5DropHandlers — link drags carry text/uri-list without Files", () => {
  // A browser or in-app link/image drag lists text/uri-list next to
  // text/plain and no Files, with a non-file URI. The payload is unreadable
  // on enter/over, so the highlight stays on there, but the event must not be
  // stopped — and on drop the payload belongs to the page: CodeMirror owns
  // the link and inserts it. The vtest pins the same path against a real
  // EditorView.

  const LINK_URI = "https://example.com/a";
  const linkDrag = () => dragEvent(["text/uri-list", "text/plain"], LINK_URI, []);

  it("does not stop a uri-list-only drag on enter or over, but still prevents default and highlights", () => {
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: () => {},
      setDragOver: (v) => over.push(v),
    });
    const enter = linkDrag();
    handlers.dragenter(enter);
    const overEvent = linkDrag();
    handlers.dragover(overEvent);
    expect(enter.prevented).toBe(true);
    expect(overEvent.prevented).toBe(true);
    // Not stopped: the page may still see the drag; only the drop decides.
    expect(enter.stopped).toBe(false);
    expect(overEvent.stopped).toBe(false);
    expect(over).toEqual([true]);
  });

  it("lets a link-only drop through: no preventDefault, no stop, no open, no failure, highlight reset", () => {
    const opened: string[] = [];
    const failed: Array<string | undefined> = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      onDropFailed: (name) => failed.push(name),
      setDragOver: (v) => over.push(v),
    });
    // The enter of the same drag turned the highlight on (uri-list alone
    // looked file-ish there); the drop must turn it back off.
    handlers.dragenter(linkDrag());
    const drop = linkDrag();
    handlers.drop(drop);
    expect(drop.prevented).toBe(false);
    expect(drop.stopped).toBe(false);
    expect(opened).toEqual([]);
    expect(failed).toEqual([]);
    expect(over).toEqual([true, false]);
  });

  it("keeps a pure text drop untouched: no highlight write, no stop, no report", () => {
    // The pass-through reset must not fire setDragOver for a drag that never
    // highlighted (depth 0): the text-drag test above pins `over` to [].
    const failed: Array<string | undefined> = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: (name) => failed.push(name),
      setDragOver: (v) => over.push(v),
    });
    const drop = dragEvent(["text/plain"], "", []);
    handlers.drop(drop);
    expect(drop.prevented).toBe(false);
    expect(drop.stopped).toBe(false);
    expect(failed).toEqual([]);
    expect(over).toEqual([]);
  });
});

// --- 4. drops without a usable path (F3) ------------------------------------

describe("createHtml5DropHandlers — file drop without a usable path", () => {
  function failingHandlers(failed: Array<string | undefined>) {
    return createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: (name) => failed.push(name),
      setDragOver: () => {},
    });
  }

  it("reports the failure with the first dropped file's name when no URI decodes to a path", () => {
    const failed: Array<string | undefined> = [];
    const handlers = failingHandlers(failed);
    // A non-UTF-8 name: decodeURIComponent throws, the entry is skipped, and
    // the drop would otherwise be a silent no-op.
    const drop = dragEvent(["Files", "text/uri-list"], "file:///tmp/%FF.md", [{ name: "café.md" }]);
    handlers.drop(drop);
    expect(drop.prevented).toBe(true);
    expect(drop.stopped).toBe(true);
    expect(failed).toEqual(["café.md"]);
  });

  it("reports the failure without a name when the platform lists no files", () => {
    const failed: Array<string | undefined> = [];
    const handlers = failingHandlers(failed);
    const drop = dragEvent(["Files"], "");
    handlers.drop(drop);
    expect(drop.prevented).toBe(true);
    // Length first: Bun's toEqual considers [] and [undefined] equal, so
    // toEqual([undefined]) alone would not catch a dropped report.
    expect(failed).toHaveLength(1);
    expect(failed[0]).toBeUndefined();
  });
});

// --- 5. install/dispose wiring (F4) -----------------------------------------

describe("installHtml5Drop", () => {
  /** Records add/removeEventListener calls: no DOM in Bun's test runtime. */
  function fakeTarget() {
    const added: Array<{ type: string; fn: unknown; capture: unknown }> = [];
    const removed: Array<{ type: string; fn: unknown; capture: unknown }> = [];
    return {
      added,
      removed,
      addEventListener(type: string, fn: unknown, capture?: unknown) {
        added.push({ type, fn, capture });
      },
      removeEventListener(type: string, fn: unknown, capture?: unknown) {
        removed.push({ type, fn, capture });
      },
    };
  }

  it("registers the four drag listeners in the capture phase and removes exactly them on dispose", () => {
    const target = fakeTarget();
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
      onDropFailed: () => {},
      setDragOver: () => {},
    });
    const dispose = installHtml5Drop(target as unknown as EventTarget, handlers);

    expect(target.added.map((entry) => entry.type)).toEqual(["dragenter", "dragover", "dragleave", "drop"]);
    expect(target.added.map((entry) => entry.fn)).toEqual([
      handlers.dragenter,
      handlers.dragover,
      handlers.dragleave,
      handlers.drop,
    ]);
    // Capture is what lets the window stop a file drag before CodeMirror sees it.
    for (const entry of target.added) expect(entry.capture).toBe(true);
    expect(target.removed).toEqual([]);

    dispose();
    expect(target.removed.map((entry) => entry.type)).toEqual(["dragenter", "dragover", "dragleave", "drop"]);
    expect(target.removed.map((entry) => entry.fn)).toEqual(target.added.map((entry) => entry.fn));
    for (const entry of target.removed) expect(entry.capture).toBe(true);
  });
});

// --- 6. the Linux wiring end to end (F1/F3/F4) ------------------------------

describe("installHtml5DropIfSupported", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalNavigator = globalThis.navigator;

  function installFakeWindow() {
    const added: Array<{ type: string; fn: (event: DragEvent) => void; capture: unknown }> = [];
    const removed: Array<{ type: string; fn: unknown; capture: unknown }> = [];
    const fakeWindow = {
      added,
      removed,
      addEventListener(type: string, fn: (event: DragEvent) => void, capture?: unknown) {
        added.push({ type, fn, capture });
      },
      removeEventListener(type: string, fn: unknown, capture?: unknown) {
        removed.push({ type, fn, capture });
      },
    };
    (globalThis as { window?: unknown }).window = fakeWindow;
    return fakeWindow;
  }

  function setPlatform(platform: string) {
    Object.defineProperty(globalThis, "navigator", {
      value: { platform },
      configurable: true,
      writable: true,
    });
  }

  afterAll(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      configurable: true,
      writable: true,
    });
  });

  it("on Linux installs the four capture listeners, opens drops, toasts pathless ones, and removes them on dispose", () => {
    setPlatform("Linux x86_64");
    const win = installFakeWindow();
    const state = fakeState();
    const opened: string[] = [];
    const dispose = installHtml5DropIfSupported(
      async (path) => {
        opened.push(path);
      },
      state.setDragOver,
    );

    expect(typeof dispose).toBe("function");
    expect(win.added.map((entry) => entry.type)).toEqual(["dragenter", "dragover", "dragleave", "drop"]);
    for (const entry of win.added) expect(entry.capture).toBe(true);

    const dropListener = win.added.find((entry) => entry.type === "drop")!.fn;

    // A usable path opens as before.
    dropListener(dragEvent(["Files", "text/uri-list"], "file:///home/u/notes\n"));
    expect(opened).toEqual(["/home/u/notes"]);
    expect(state.overFlags).toEqual([false]); // the drop clears the highlight

    // A file drop whose uri-list yields no path: the toast names the file.
    dropListener(dragEvent(["Files"], "", [{ name: "café.md" }]));
    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.title).toBe(m.dnd_open_failed({ name: "café.md" }));
    expect(toastCalls[0]?.variant).toBe("error");

    // No usable path and no files listed: the generic key, still one toast per drop.
    dropListener(dragEvent(["Files"], ""));
    expect(toastCalls).toHaveLength(2);
    expect(toastCalls[1]?.title).toBe(m.dnd_open_failed_generic());

    dispose!();
    expect(win.removed.map((entry) => entry.type)).toEqual(["dragenter", "dragover", "dragleave", "drop"]);
    expect(win.removed.map((entry) => entry.fn)).toEqual(win.added.map((entry) => entry.fn));
    for (const entry of win.removed) expect(entry.capture).toBe(true);
  });

  it("installs nothing off Linux", () => {
    setPlatform("MacIntel");
    const win = installFakeWindow();
    const dispose = installHtml5DropIfSupported(
      async () => {},
      () => {},
    );

    expect(dispose).toBeUndefined();
    expect(win.added).toEqual([]);
    expect(win.removed).toEqual([]);
  });
});

// --- the open logic behind both drop paths ----------------------------------

describe("createDroppedPathOpener", () => {
  it("opens a readable folder as a root — even an empty one", async () => {
    readTreeImpl = async () => [];
    const { addRootCalls, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/empty-notes");
    expect(readTreeCalls).toEqual(["/home/u/empty-notes"]);
    expect(addRootCalls).toEqual(["/home/u/empty-notes"]);
    expect(toastCalls).toEqual([]);
  });

  it("tells nothing on top of the folder's own notice when addRoot does not open it (MRK-397)", async () => {
    readTreeImpl = async () => [{ name: "a", kind: "file", path: "a" }];
    const attempted: string[] = [];
    const { deps } = openerDeps({
      addRoot: async (path) => {
        attempted.push(path);
        return false;
      },
    });
    await createDroppedPathOpener(deps)("/home/u/notes");
    expect(attempted).toEqual(["/home/u/notes"]);
    // The generic "could not open" toast is gone: the folder the person chose
    // is opened by folder.ts, which tells its name and the reason, once. The
    // loose toast here would be the second notice of one drop.
    expect(toastCalls).toEqual([]);
  });

  it("drops a folder the disk will not let it read as a folder, and adds it — its reason is told by folder.ts (MRK-397)", async () => {
    readTreeImpl = async () => {
      throw new Error("Permission denied (os error 13)");
    };
    const { addRootCalls, openFileCalls, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/locked");
    // The probe refused for permission is no "file": the name says nothing
    // against it, so the path opens as the folder it is, and the workspace
    // notice names it with the reason.
    expect(addRootCalls).toEqual(["/home/u/locked"]);
    expect(openFileCalls).toEqual([]);
    expect(toastCalls).toEqual([]);
  });

  // MRK-397: a file behind a folder that cannot be entered is refused for
  // permission just like the folder itself. The name is what tells the two
  // apart: one the tree lists as a file goes on as a file, under its own name,
  // and is never called a folder.
  it("drops a file of a type that the tree hides as a file, when its folder cannot be entered", async () => {
    readTreeImpl = async () => {
      throw new Error("Permission denied (os error 13)");
    };
    const { addRootCalls, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/photo.png");
    expect(addRootCalls).toEqual([]);
    expect(toastCalls.map((toast) => toast.title)).toEqual([m.dnd_open_failed({ name: "photo.png" })]);
  });

  it("with Show All Files on, a folder the disk refuses for permission is still a folder", async () => {
    readTreeImpl = async () => {
      throw new Error("Permission denied (os error 13)");
    };
    const { addRootCalls, openFileCalls, deps } = openerDeps({});
    showAllFilesOn = true;
    await createDroppedPathOpener(deps)("/home/u/locked");
    expect(addRootCalls).toEqual(["/home/u/locked"]);
    expect(openFileCalls).toEqual([]);
  });

  it("drops a name the tree lists as a file as a file, even when the disk refuses it for permission", async () => {
    readTreeImpl = async () => {
      throw new Error("Permission denied (os error 13)");
    };
    const { addRootCalls, openFileCalls, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/notes.md");
    // Not the folder branch: the parent opens (answering for the file, with
    // no folder notice of its own) and the file opens by name.
    expect(addRootCalls).toEqual(["/home/u"]);
    expect(openFileCalls).toEqual([
      { entry: { name: "notes.md", kind: "file", path: "notes.md" }, rootId: "/home/u", pinned: false, pushHistory: true },
    ]);
    expect(toastCalls).toEqual([]);
  });

  // MRK-397: the file branch answers for the file — its own toast says
  // the file could not open. The folder of it must add no notice of its own,
  // or one drop is told twice.
  it("asks the parent folder of a dropped file for no notice of its own", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const { addRootTell, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/notes/readme.md");
    expect(addRootTell).toEqual([false]);
  });

  it("keeps the notice when the drop itself is the folder", async () => {
    readTreeImpl = async () => [];
    const { addRootTell, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/empty-notes");
    // A folder dropped by itself: its notice is the one notice of the action.
    expect(addRootTell).toEqual([undefined]);
  });

  it("opens a supported file's parent folder and opens the file in its own tab", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const { addRootCalls, openFileCalls, state, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/My Docs/readme.md");
    expect(addRootCalls).toEqual(["/home/u/My Docs"]);
    // The file opens through openFile the way a tree click does — own tab,
    // preview slot (unpinned), history pushed — not into the active tab's
    // buffer (MRK-113).
    expect(openFileCalls).toEqual([
      { entry: { name: "readme.md", kind: "file", path: "readme.md" }, rootId: "/home/u/My Docs", pinned: false, pushHistory: true },
    ]);
    expect(state.recentFiles).toEqual([
      { entry: { name: "readme.md", kind: "file", path: "readme.md" }, rootName: "My Docs", rootPath: "/home/u/My Docs" },
    ]);
    expect(toastCalls).toEqual([]);
  });

  // MRK-113: with notes.md open in Edit mode, dropping guide.adoc from the
  // same folder showed guide's text in the editor while the tab and the
  // status bar still said notes.md — the file branch loaded into the active
  // tab's buffer and never opened a tab for the file. This test fails on the
  // pre-fix code (openFile never called; the direct load fired) and passes
  // after the fix.
  it("opens a dropped file through openFile with the parent root id, never through the old direct load (MRK-113)", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const { addRootCalls, openFileCalls, loadedFiles, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/notes/guide.adoc");
    expect(addRootCalls).toEqual(["/home/u/notes"]);
    expect(openFileCalls).toEqual([
      { entry: { name: "guide.adoc", kind: "file", path: "guide.adoc" }, rootId: "/home/u/notes", pinned: false, pushHistory: true },
    ]);
    // The mutant this kills: the file branch still loading into the active
    // tab (the pre-fix `loadFileContent(entry, true, false, parentDir)`) —
    // that path opens no tab, so the tab and the status bar keep naming the
    // previously open file while its content is already replaced.
    expect(loadedFiles).toEqual([]);
  });

  // MRK-234: the place in the list is the one of the drop, whatever has to wait.
  // Mutation captured: recording after the open; keeping a file that did not open.
  it("records the dropped file as recent at the drop, and takes out one that does not open", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const events: string[] = [];
    const { state, deps } = openerDeps({
      openFile: async (entry) => {
        events.push(`open:${entry.path}:recent=${state.recentFiles.length}`);
        if (entry.path === "broken.md") throw new Error("open failed");
      },
    });
    const addRoot = deps.addRoot;
    deps.addRoot = async (path) => path !== "/home/u/gone" && addRoot(path);
    const open = createDroppedPathOpener(deps);
    const drops = ["/home/u/notes/guide.adoc", "/home/u/notes/broken.md", "/home/u/gone/lost.md", "/home/u/photo.png", "/home/u/notes/last.md"].map(open);
    // Nothing was waited for yet.
    expect(state.recentFiles.map((r) => r.entry.path)).toEqual(["guide.adoc", "broken.md", "lost.md", "last.md"]);
    await Promise.all(drops);
    expect(events).toEqual(["open:guide.adoc:recent=4", "open:broken.md:recent=4", "open:last.md:recent=2"]);
    expect(state.recentFiles.map((r) => r.entry.path)).toEqual(["guide.adoc", "last.md"]);
    expect(toastCalls).toHaveLength(3);
  });

  it("a folder with the name of a document is not a recent file", async () => {
    readTreeImpl = async () => [];
    const { addRootCalls, state, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/notes.md");
    expect(addRootCalls).toEqual(["/home/u/notes.md"]);
    expect(state.recentFiles).toEqual([]);
  });

  it("opens a dropped .html and a dropped .excalidraw, as the tree does", async () => {
    for (const name of ["page.html", "sketch.excalidraw"]) {
      const { addRootCalls, openFileCalls, state, deps } = openerDeps({});
      await createDroppedPathOpener(deps)(`/home/u/notes/${name}`);
      expect(addRootCalls).toEqual(["/home/u/notes"]);
      expect(openFileCalls).toEqual([
        { entry: { name, kind: "file", path: name }, rootId: "/home/u/notes", pinned: false, pushHistory: true },
      ]);
      expect(state.recentFiles.map((file) => file.entry.path)).toEqual([name]);
    }
    expect(toastCalls).toEqual([]);
  });

  it("opens a dropped .txt only when Show All Files is on", async () => {
    const refused = openerDeps({});
    await createDroppedPathOpener(refused.deps)("/home/u/notes/plain.txt");
    expect(refused.addRootCalls).toEqual([]);
    expect(toastCalls).toHaveLength(1);
    showAllFilesOn = true;
    const opened = openerDeps({});
    await createDroppedPathOpener(opened.deps)("/home/u/notes/plain.txt");
    expect(opened.openFileCalls).toHaveLength(1);
    expect(toastCalls).toHaveLength(1);
  });

  it("toasts an unsupported file without opening anything", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const { addRootCalls, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/photo.png");
    expect(addRootCalls).toEqual([]);
    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.title).toBe(m.dnd_open_failed({ name: "photo.png" }));
  });

  it("toasts the dropped file when its parent folder cannot be opened", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const attempted: string[] = [];
    const { deps } = openerDeps({
      addRoot: async (path) => {
        attempted.push(path);
        return false;
      },
    });
    await createDroppedPathOpener(deps)("/home/u/readme.md");
    expect(attempted).toEqual(["/home/u"]);
    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.title).toBe(m.dnd_open_failed({ name: "readme.md" }));
  });

  it("queues a second drop behind the first instead of interleaving", async () => {
    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    readTreeImpl = async (path) => {
      if (path === "/first") await gate;
      return [];
    };
    const { addRootCalls, deps } = openerDeps({});
    const opener = createDroppedPathOpener(deps);

    const first = opener("/first");
    const second = opener("/second");
    // Let the chain start: the first drop is still probing behind the gate.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readTreeCalls).toEqual(["/first"]);
    expect(addRootCalls).toEqual([]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(readTreeCalls).toEqual(["/first", "/second"]);
    expect(addRootCalls).toEqual(["/first", "/second"]);
  });

  it("toasts an unexpected failure and keeps the queue alive", async () => {
    readTreeImpl = async () => [];
    const addRootCalls: string[] = [];
    const { deps } = openerDeps({
      addRoot: async (path) => {
        if (path === "/boom") throw new Error("registry exploded");
        addRootCalls.push(path);
        return true;
      },
    });
    const opener = createDroppedPathOpener(deps);
    await opener("/boom");
    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.title).toBe(m.dnd_open_failed({ name: "boom" }));
    await opener("/ok");
    expect(addRootCalls).toEqual(["/ok"]);
    expect(toastCalls).toHaveLength(1);
  });
});