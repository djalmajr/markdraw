import { beforeEach, describe, expect, it, mock } from "bun:test";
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
// setupTauriDnd. (Same reasoning as file-loader.test.ts's core mock.)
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
}));
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: (props: { title?: string; variant?: string }) => {
    toastCalls.push(props);
  },
}));
const { parseUriListPaths, createHtml5DropHandlers, createDroppedPathOpener, usesHtml5Drop } =
  await import("./dnd.ts");

// --- fakes -----------------------------------------------------------------

/** Minimal DragEvent stand-in: the handlers only read `dataTransfer` and call
 * `preventDefault`, so no DOM is needed (Bun's test runtime has none). */
function dragEvent(types: string[], uriList = "") {
  const event = {
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    dataTransfer: {
      types,
      getData: (type: string) => (type === "text/uri-list" ? uriList : ""),
    },
  };
  return event as unknown as DragEvent & { prevented: boolean };
}

function fakeState() {
  const recentFiles: Array<{ entry: FSEntry; rootPath: string }> = [];
  return {
    recentFiles,
    showHiddenEntries: () => false,
    rootName: () => "root",
    pushRecentFile: (args: { entry: FSEntry; rootName: string; rootPath: string }) => {
      recentFiles.push({ entry: args.entry, rootPath: args.rootPath });
    },
  };
}

function openerDeps(overrides: {
  addRoot?: (path: string) => Promise<boolean>;
  loadFileContent?: (entry: FSEntry) => Promise<void>;
}) {
  const addRootCalls: string[] = [];
  const loadedFiles: FSEntry[] = [];
  const state = fakeState();
  const deps = {
    addRoot:
      overrides.addRoot ??
      (async (path: string) => {
        addRootCalls.push(path);
        return true;
      }),
    loadFileContent:
      overrides.loadFileContent ??
      (async (entry: FSEntry) => {
        loadedFiles.push(entry);
      }),
    state: state as unknown as AppState,
  };
  return { addRootCalls, loadedFiles, state, deps };
}

beforeEach(() => {
  readTreeCalls.length = 0;
  toastCalls.length = 0;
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
  it("handles a file drag: prevents default and opens the decoded first path", () => {
    const opened: string[] = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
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
    expect(over).toEqual([true, false]);
    expect(opened).toEqual(["/home/u/My Docs"]);
  });

  it("handles a uri-list-only drag (no Files entry)", () => {
    const opened: string[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
      setDragOver: () => {},
    });
    const drop = dragEvent(["text/uri-list"], "file:///x\n");
    handlers.drop(drop);
    expect(drop.prevented).toBe(true);
    expect(opened).toEqual(["/x"]);
  });

  it("leaves a non-file drag (text) alone: no preventDefault, no open", () => {
    const opened: string[] = [];
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: (path) => opened.push(path),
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
    expect(over).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("keeps the highlight on across nested enter/leave and resets on drop", () => {
    const over: boolean[] = [];
    const handlers = createHtml5DropHandlers({
      onDropPath: () => {},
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

  it("toasts the item's name when addRoot rejects the folder", async () => {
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
    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.title).toBe(m.dnd_open_failed({ name: "notes" }));
    expect(toastCalls[0]?.variant).toBe("error");
  });

  it("opens a supported file's parent folder and loads the file", async () => {
    readTreeImpl = async () => {
      throw new Error("not a directory");
    };
    const { addRootCalls, loadedFiles, state, deps } = openerDeps({});
    await createDroppedPathOpener(deps)("/home/u/My Docs/readme.md");
    expect(addRootCalls).toEqual(["/home/u/My Docs"]);
    expect(loadedFiles).toEqual([{ name: "readme.md", kind: "file", path: "readme.md" }]);
    expect(state.recentFiles).toEqual([
      { entry: { name: "readme.md", kind: "file", path: "readme.md" }, rootPath: "/home/u/My Docs" },
    ]);
    expect(toastCalls).toEqual([]);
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