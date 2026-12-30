// A document whose extension is in capital letters is the same document (MRK-81
// review, F1), and the word count is never the one of the file before (F2, F5).
//
// The real `App`, mounted, with the real worker of the converters: only the
// system is simulated.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { setOpenRoots } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";

const ONE = "/one";
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let disk: Map<string, string>;
let startup: string[];
let sent: { path: string; tried: boolean }[];
let kept: unknown[];
let hold: ((command: string, args: Record<string, unknown>) => Promise<unknown> | undefined) | undefined;
let unmount: (() => void) | undefined;

type Reply = { id: number; html: string | null; error: string | null };
let convert: (data: { id: number }) => Promise<Reply>;

/** The worker module takes its handler and answers through its `self`. */
beforeAll(async () => {
  const replies = new Map<number, Reply>();
  const own = {
    onmessage: undefined as ((event: { data: unknown }) => Promise<void>) | undefined,
    postMessage: (reply: Reply) => { replies.set(reply.id, reply); },
  };
  const page = globalThis.self;
  const run = async (work: () => Promise<unknown>) => {
    vi.stubGlobal("self", new Proxy(page, {
      get: (target, name) => (name in own ? own[name as keyof typeof own] : Reflect.get(target, name)),
      set: (target, name, value) => Reflect.set(name in own ? own : target, name, value),
    }));
    await work();
  };
  await run(() => import("@markdraw/core/convert-worker.ts"));
  convert = async (data) => {
    await run(() => own.onmessage!({ data }));
    return replies.get(data.id)!;
  };
});

function system(command: string, args: Record<string, unknown>): unknown {
  const path = args?.path as string;
  switch (command) {
    case "unsaved_text_read": return { page: 1, cameBack: kept.length > 0, tabs: kept };
    case "unsaved_text_replace": return true;
    case "read_dir": {
      const names = [...disk.keys()].filter((file) => file.startsWith(`${path}/`)).map((file) => file.slice(path.length + 1));
      if (names.length === 0) throw MISSING;
      return names.map((name): FSEntry => ({ kind: "file", name, path: name }));
    }
    case "read_file":
      if (!disk.has(path)) throw MISSING;
      return disk.get(path);
    case "read_files_relative":
      return Object.fromEntries((args.paths as string[]).flatMap((name) => {
        const text = disk.get(`${args.root}/${name}`);
        return text === undefined ? [] : [[name, text]];
      }));
    case "write_file":
      disk.set(path, args.content as string);
      return;
    case "get_startup_args": return startup;
    case "files_sent_to_open": return sent;
    case "ai_mcp_list_servers":
    case "mcp_discover":
    case "skills_discover": return [];
    case "plugin:event|listen": return 1;
    case "plugin:window|is_visible": return true;
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  disk = new Map();
  startup = [];
  sent = [];
  kept = [];
  hold = undefined;
  setOpenRoots([{ id: ONE, path: ONE }]);
  localStorage.setItem("markdraw-file-tree-show-all-files", "false");
  invoke.mockImplementation(async (command, args) => (await hold?.(command, args)) ?? system(command, args));
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage(data: { id: number }) {
      void convert(data).then((reply) => this.onmessage?.({ data: reply }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    unmount?.();
    cleanup();
    await wait(0);
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
    vi.restoreAllMocks();
  }
});

async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 16; i++) {
    await vi.advanceTimersByTimeAsync(0);
    flush();
  }
}
async function mount(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) disk.set(`${ONE}/${name}`, text);
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await wait(100);
}
const row = (name: string) => document.querySelector<HTMLElement>(`.tree-item[data-path="${name}"]`);
/** The names that the tree shows; a file it leaves out is a row that is not drawn. */
const listed = () => Array.from(document.querySelectorAll<HTMLElement>(".tree-item[data-path]"))
  .filter((el) => !el.closest('[style*="display: none"]')).map((el) => el.querySelector(".tree-name")!.textContent?.trim());
async function openFromTree(name: string) {
  fireEvent.click(row(name)!.querySelector(".tree-name")!);
  await wait(400);
}
async function toMode(mode: string) {
  const el = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
    .find((tab) => (tab.getAttribute("aria-label") ?? tab.textContent)?.trim() === mode)!;
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await wait(50);
}
const article = () => document.querySelector("article.doc-body")!;
const headings = () => Array.from(article().querySelectorAll("h1, h2"), (el) => el.textContent?.trim());
const words = () => document.querySelector(".status-words")?.textContent;
const activeTab = () => document.querySelector(".tab-bar-item-active .tab-bar-item-name")?.textContent;
const editor = () => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;

const ADOC = "= Top\n\nThree words here.\n\n== Part\n";
const MD = "# Top\n\nThree words here.\n\n## Part\n";

describe("a document with its extension in capital letters", () => {
  it.each([
    ["guide.adoc", ADOC, "\n== More\n"],
    ["GUIDE.ADOC", ADOC, "\n== More\n"],
    ["Guide.Adoc", ADOC, "\n== More\n"],
    ["X.ADOC.TXT", ADOC, "\n== More\n"],
    ["note.md", MD, "\n## More\n"],
    ["NOTE.MD", MD, "\n## More\n"],
  ])("%s is in the tree, opens converted, is counted, and an edit reaches the preview and the disk", async (name, text, more) => {
    await mount({ [name]: text, "photo.png": "" });
    expect(listed()).toEqual([name]);
    await openFromTree(name);
    expect(activeTab()).toBe(name);
    expect(headings()).toEqual(["Top", "Part"]);
    expect(words()).toBe("5 words");
    await toMode("Edit & Preview");
    editor().dispatch({ changes: { from: editor().state.doc.length, insert: more } });
    await wait(3_000);
    expect(headings()).toEqual(["Top", "Part", "More"]);
    expect(words()).toBe("6 words");
    expect(disk.get(`${ONE}/${name}`)).toBe(text + more);
    expect([...disk.keys()]).toEqual([`${ONE}/${name}`, `${ONE}/photo.png`]);
  }, TIMEOUT);

  it("opens from the command line", async () => {
    startup = [`${ONE}/GUIDE.ADOC`];
    await mount({ "GUIDE.ADOC": ADOC });
    await wait(400);
    expect(activeTab()).toBe("GUIDE.ADOC");
    expect(headings()).toEqual(["Top", "Part"]);
  }, TIMEOUT);

  it("opens when the system sends it", async () => {
    sent = [{ path: `${ONE}/NOTE.MD`, tried: false }];
    await mount({ "NOTE.MD": MD });
    await wait(400);
    expect(activeTab()).toBe("NOTE.MD");
    expect(headings()).toEqual(["Top", "Part"]);
  }, TIMEOUT);

  it.each([
    ["index.adoc", "xref:GUIDE.ADOC[go]", "GUIDE.ADOC", "capitals"],
    ["index.adoc", "xref:guide.adoc[go]", "guide.adoc", "small"],
    ["index.adoc", "<<GUIDE.ADOC,go>>", "GUIDE.ADOC", "capitals"],
    ["index.md", "[go](GUIDE.ADOC)", "GUIDE.ADOC", "capitals"],
    ["index.md", "[go](guide.adoc)", "guide.adoc", "small"],
    ["index.md", "[go](PAGE.HTML)", "PAGE.HTML", undefined],
  ])("a link in %s, %s, opens %s and no other file", async (from, link, target, text) => {
    await mount({ [from]: link, "GUIDE.ADOC": "capitals", "guide.adoc": "small", "PAGE.HTML": "<p>page</p>" });
    await openFromTree(from);
    fireEvent.click(article().querySelector("a")!);
    await wait(400);
    expect(activeTab()).toBe(target);
    if (text) expect(article().textContent?.trim()).toBe(text);
  }, TIMEOUT);

  it.each(["PART.ADOC", "part.adoc"])("%s, included, has its own include and its link read", async (name) => {
    await mount({
      "index.adoc": `include::${name}[]`, [name]: "include::inner.adoc[]\n\n<<GUIDE.ADOC#there,go>>",
      "inner.adoc": "inner text", "GUIDE.ADOC": "[[there]]capitals", "guide.adoc": "small",
    });
    await openFromTree("index.adoc");
    expect(article().textContent?.replace(/\s+/g, " ").trim()).toBe("inner text go");
    fireEvent.click(article().querySelector("a")!);
    await wait(400);
    expect(activeTab()).toBe("GUIDE.ADOC");
    expect(article().textContent?.trim()).toBe("capitals");
  }, TIMEOUT);

  it("a drawing without a file, BOARD.EXCALIDRAW, comes back as a drawing", async () => {
    kept = [{
      key: "draft",
      place: {
        kind: "draft", pane: 0, index: 0, active: true, mode: "preview", tabId: "__scratch__::scratch://BOARD.EXCALIDRAW",
        rootId: "__scratch__", rootPath: "", path: "scratch://BOARD.EXCALIDRAW", name: "BOARD.EXCALIDRAW", held: false,
      },
      content: { text: '{"type":"excalidraw","elements":[{"id":"box"}]}', base: "" },
    }];
    await mount({ "a.md": "a" });
    await wait(400);
    const guest = document.querySelector("z-frame") as unknown as { drawingData?: { elements: { id: string }[] } };
    expect(guest.drawingData?.elements.map(({ id }) => id)).toEqual(["box"]);
  }, TIMEOUT);
});

describe("the word count while a file is read, and when it cannot be", () => {
  it.each(["beta.md", "beta.adoc", "beta.txt", "beta.html"])("%s, gone from the disk, has no number of the file before", async (name) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem("markdraw-file-tree-show-all-files", "true");
    await mount({ "alpha.md": "two words", [name]: "never read" });
    await openFromTree("alpha.md");
    expect(words()).toBe("2 words");
    disk.delete(`${ONE}/${name}`);
    await openFromTree(name);
    expect(activeTab()).toBe(name);
    expect(words()).toBeUndefined();
    await openFromTree("alpha.md");
    expect(words()).toBe("2 words");
  }, TIMEOUT);

  it.each(["data.txt", "page.html"])("%s has no number until it is read, and then its own", async (name) => {
    localStorage.setItem("markdraw-file-tree-show-all-files", "true");
    await mount({ "alpha.md": "two words", [name]: "now three words" });
    await openFromTree("alpha.md");
    expect(words()).toBe("2 words");
    let read!: () => void;
    hold = (command, args) => (command === "read_file" && args.path === `${ONE}/${name}`
      ? new Promise((resolve) => { read = () => resolve(undefined); })
      : undefined);
    await openFromTree(name);
    expect(activeTab()).toBe(name);
    expect(words()).toBeUndefined();
    read();
    await wait(400);
    expect(words()).toBe("3 words");
  }, TIMEOUT);
});

describe("what the command line names", () => {
  const TWO = "/two";
  // A notice of a test before can still be on the screen.
  const notices = () => Array.from(document.querySelectorAll('[data-slot="toast"]'), (el) => el.textContent)
    .filter((text) => text?.startsWith("Markdraw "));

  it("opens one file at a time, in order, and a file that is sent then waits behind them", async () => {
    const handlers: ((message: unknown) => void)[] = [];
    Object.assign((globalThis as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__, {
      transformCallback: (callback: (message: unknown) => void) => handlers.push(callback) - 1,
    });
    startup = ["a.md", "b.md"].map((name) => `${ONE}/${name}`);
    let read!: () => void;
    hold = (command, args) => (command === "read_file" && args.path === startup[0]
      ? new Promise((resolve) => { read = () => resolve(undefined); })
      : undefined);
    await mount({ "a.md": "a", "b.md": "b", "c.md": "c" });
    const listener = invoke.mock.calls.find(([command, args]) => command === "plugin:event|listen" && args.event === "open-file")![1];
    handlers[listener.handler as number]!({ event: "open-file", id: 1, payload: `${ONE}/c.md` });
    await wait(1_500);
    // Rust hears of a file one second after it is open.
    const opened = () => invoke.mock.calls.filter(([command]) => command === "file_opened").map(([, { path }]) => path);
    expect(opened()).toEqual([]);
    read();
    await wait(1_500);
    expect(opened()).toEqual(["a.md", "b.md", "c.md"].map((name) => `${ONE}/${name}`));
    expect(activeTab()).toBe("c.md");
    expect(notices()).toEqual([]);
  }, TIMEOUT);

  it.each([TWO, `${TWO}/`])("opens the folder %s as a workspace", async (path) => {
    startup = [path];
    disk.set(`${TWO}/inside.md`, "inside");
    await mount({ "a.md": "a" });
    await wait(1_000);
    expect(listed()).toEqual(expect.arrayContaining(["a.md", "inside.md"]));
    expect(document.querySelectorAll(".tab-bar-item")).toHaveLength(0);
    expect(notices()).toEqual([]);
  }, TIMEOUT);

  it("says in one notice why each file does not open", async () => {
    startup = [`${ONE}/photo.png`, `${ONE}/gone.md`];
    await mount({ "a.md": "a", "photo.png": "" });
    await wait(1_000);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("Markdraw could not open 2 files");
    expect(notices()[0]).toContain("Markdraw does not open this type of file: photo.png");
    expect(notices()[0]).toContain("Markdraw cannot open “gone.md”: the file is not there.");
  }, TIMEOUT);
});
