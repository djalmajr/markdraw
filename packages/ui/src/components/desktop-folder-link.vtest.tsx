// MRK-344, MRK-346: a link to a folder, in a document or in a reply of the
// assistant, leads to its place in the tree, and only the person adds a folder to
// the open ones. MRK-70: "Go back" does not lead to the file that is open.
//
// The real `App`, mounted: only the system is simulated. Where a link really leads
// is proved on a disk, in apps/desktop/src-tauri/src/reply_link.rs, and what a
// scroll moves in tests/e2e/tauri/folder-link.e2e.ts.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setChatMessages, setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { toast } from "@ui-sdk/solid/toast";

const ONE = "/work/one";
const TWO = "/work/two";
const TIMEOUT = 60_000;

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

const FILES = [
  `${ONE}/README.md`, `${ONE}/docs/page.md`, `${ONE}/docs/deep/end.md`, `${ONE}/docs/Meus textos/a.md`,
  `${ONE}/ação/b.md`, `${ONE}/.private/key.md`, `${ONE}/data/only.bin`, `${ONE}/docs/book.adoc`, `${ONE}/.assets/a.png`,
  `${TWO}/README.md`, `${TWO}/more/deep/c.md`,
];
/** Links in the disk. */
const SYMLINKS: Record<string, string> = { [`${ONE}/shortcut`]: `${TWO}/more` };

let unmount: (() => void) | undefined;
/** The links that the document on the screen has. */
let links: string[];
/** Images of the document on the screen, for the dot-folder case (L3). */
let images: string[];
/** Calls to the confined byte read. */
let confined: { root: string; relativePath: string }[];
let scrolled: string[];
/** The lists of open folders that the assistant was given. */
let given: string[][];
/** The files that were read. */
let opened: string[];

const isFolder = (path: string) => FILES.some((file) => file.startsWith(`${path}/`));
function real(path: string): string {
  const plain = decodeURI(new URL(`file://${encodeURI(path)}`).pathname).replace(/(.)\/+$/, "$1");
  const from = Object.keys(SYMLINKS).find((link) => plain === link || plain.startsWith(`${link}/`));
  return from ? SYMLINKS[from]! + plain.slice(from.length) : plain;
}

function readDir(root: string, hidden: boolean, parent = ""): FSEntry[] {
  const start = `${root}/${parent}`;
  const names = FILES.filter((path) => path.startsWith(start)).map((path) => path.slice(start.length))
    .filter((name) => hidden || !name.startsWith("."));
  if (names.length === 0 && !parent) throw "Not a directory (os error 20)";
  const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
  return [
    ...[...folders].map((name): FSEntry => ({ kind: "directory", name, path: parent + name, children: readDir(root, hidden, `${parent}${name}/`) })),
    ...names.filter((name) => !name.includes("/")).map((name): FSEntry => ({ kind: "file", name, path: parent + name })),
  ];
}

/** The answer of `reply_link_destination`. */
function destination(roots: string[], base: number | null, all: string[]) {
  const found = all.map((link) => {
    const path = real(link.startsWith("/") ? link : `${roots[base!]}/${link}`);
    const inside = (root: number) => path === roots[root] || path.startsWith(`${roots[root]}/`);
    const order = [...(base === null ? [] : [base]), ...roots.map((_, i) => i).sort((a, b) => roots[b]!.length - roots[a]!.length)];
    const root = order.find(inside);
    const folder = isFolder(path);
    return {
      path, folder: folder || !/\.\w+$/.test(path), exists: folder || FILES.includes(path), looked: true,
      inside: root !== undefined, spelled: root === base && !link.startsWith("/") ? link : null,
      place: root === undefined ? { root: base ?? 0, path: `../..${path}` } : { root, path: path.slice(roots[root]!.length + 1) },
    };
  });
  return found.find((one) => one.exists) ?? found[0] ?? null;
}

const createObjectURLBefore = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:markdraw/dot-image" });
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  links = [];
  images = [];
  confined = [];
  scrolled = [];
  given = [];
  opened = [];
  localStorage.setItem("markdraw-file-tree-show-hidden", "false");
  const invoke = async (command: string, args: Record<string, never>) => {
    switch (command) {
      case "reply_link_destination": return destination(args["roots"]!, args["base"]!, args["links"]!);
      case "read_file_bytes_confined":
        confined.push({ root: args["root"]!, relativePath: args["relativePath"]! });
        return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      case "read_dir": return readDir(real(args["path"]!), args["includeHiddenEntries"]!);
      case "read_file":
        opened.push(args["path"]!.includes("..") ? real(args["path"]!) : args["path"]!);
        if (!FILES.includes(real(args["path"]!))) throw "No such file or directory (os error 2)";
        return `text of ${args["path"]}`;
      case "mcp_set_roots":
        given.push((args["roots"] as { path: string }[]).map((root) => root.path));
        return;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id }: { id: number }) {
      const html = `<h2 id="part">Part</h2>${links.map((href) => `<p><a href="${href}">${href}</a></p>`).join("")}`;
      queueMicrotask(() => this.onmessage?.({ data: { id, html: html + images.map((src) => `<img src="${src}">`).join(""), error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".tree-item, .workspace-root-header")) scrolled.push(rowName(this));
  });
});

afterEach(async () => {
  try {
    toast.dismiss();
    await settle(400);
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    if (createObjectURLBefore) Object.defineProperty(URL, "createObjectURL", createObjectURLBefore);
    else delete (URL as unknown as Record<string, unknown>).createObjectURL;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flush();
  }
}

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));
/** A row of the tree, by the name of its open folder and its path in it. */
function rowName(row: HTMLElement): string {
  const folder = row.closest(".workspace-root-block")!.querySelector(".workspace-root-name")!.textContent;
  return `${folder}:${row.dataset.path ?? ""}`;
}
/** The current row of the tree: a file, a folder, or an open folder itself. */
const current = () => all(".tree-item.focused, .workspace-root-header.workspace-root-active").map(rowName);
const expanded = () => all('.tree-item[data-expanded="true"]').map(rowName);
const folders = () => all(".workspace-root-name").map((name) => name.textContent);
const question = () => document.querySelector<HTMLElement>("[role='alertdialog']");
const answer = async (name: string) => {
  fireEvent.click(all("button", question()!).find((one) => one.textContent!.trim() === name)!);
  await settle(400);
};
const paneAt = (pane: number) => document.querySelector<HTMLElement>(`[data-pane-index="${pane}"]`)!;
/** In a notice on the screen: the text for a screen reader stays after it. */
const noticed = (text: string) => all(".font-semibold").some((title) => title.textContent!.includes(text));
/** The open documents and what they show: a link to a folder changes none of it. */
const documents = () => ({
  folders: folders(),
  tabs: all(".tab-bar-item-name").map((tab) => tab.textContent!.trim()),
  text: all("[data-pane-index]").map((pane) => all(".content p", pane).map((line) => line.textContent)),
});

interface Tab { path: string; root?: string }
async function mount(roots: string[], panes: Tab[], reply: string[] = []) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: Math.max(panes.length, 1), activePaneIndex: 0 }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  panes.forEach(({ path, root = ONE }, pane) => {
    const id = `${root}::${path}`;
    setTabSession(
      { tabs: [{ id, filePath: path, rootId: root, fileName: path.split("/").pop()!, isPinned: true, editorMode: "preview" }], activeTabId: id },
      `markdraw-tab-session-pane-${pane}`,
    );
  });
  if (reply.length > 0) {
    setChatSessionsIndex({
      sessions: [{ id: "old", title: "old", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }], activeId: "old",
    });
    const content = reply.map((href) => `[${href}](${href})`).join("\n\n");
    setChatMessages("old", [{ role: "user", content: "go" }, { role: "assistant", content }]);
  }
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  if (reply.length > 0 && !document.querySelector(".ai-markdown a")) {
    fireEvent.keyDown(document.body, { key: "l", ctrlKey: true });
    await settle(400);
  }
  scrolled = [];
  given = [];
  opened = [];
}

const linkIn = (place: ParentNode, href: string) => {
  const found = all("a", place).find((one) => one.textContent === href);
  expect(found, `the link ${href} is on the screen`).toBeDefined();
  return found!;
};
async function follow(href: string, place: ParentNode = paneAt(0)) {
  fireEvent.mouseDown(linkIn(place, href));
  await settle();
  fireEvent.click(linkIn(place, href));
  await settle(400);
}
async function toggleSidebar() {
  fireEvent.click(document.querySelector('[aria-label="Toggle sidebar"]')!);
  await settle(400);
}
const reply = () => document.querySelector(".ai-markdown")!;
const rowOf = (name: string) => all(".tree-item").find((row) => rowName(row) === name)!;

describe("a link of a document to a folder inside the open ones", () => {
  it.each([
    ["docs/deep/", "one:docs/deep", ["one:docs", "one:docs/deep"]],
    ["docs/deep", "one:docs/deep", ["one:docs", "one:docs/deep"]],
    ["docs/Meus%20textos/", "one:docs/Meus textos", ["one:docs", "one:docs/Meus textos"]],
    ["a%C3%A7%C3%A3o/", "one:ação", ["one:ação"]],
    ["ação/", "one:ação", ["one:ação"]],
  ])("%s: selects, expands and scrolls to it, and nothing else changes", async (href, row, open) => {
    links = [href];
    await mount([ONE], [{ path: "README.md" }]);
    const before = documents();
    await follow(href);
    expect(documents()).toEqual(before);
    expect([current(), expanded(), scrolled]).toEqual([[row], open, [row]]);
    expect([given, question()]).toEqual([[], null]);
  }, TIMEOUT);

  it.each([
    ["Ctrl click", (el: HTMLElement) => fireEvent.click(el, { ctrlKey: true })],
    ["the middle button", (el: HTMLElement) => fireEvent(el, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }))],
  ])("%s does the same", async (_, go) => {
    links = ["docs/deep/"];
    await mount([ONE], [{ path: "README.md" }]);
    const before = documents();
    go(linkIn(paneAt(0), "docs/deep/"));
    await settle(400);
    expect([documents(), current()]).toEqual([before, ["one:docs/deep"]]);
  }, TIMEOUT);

  it("the open folder itself: `./` at its top and `../` from a folder in it", async () => {
    links = ["./", "../"];
    await mount([ONE], [{ path: "docs/book.adoc" }]);
    const before = documents();
    await follow("../");
    expect([documents(), current(), scrolled]).toEqual([before, ["one:"], ["one:"]]);
    await follow("./");
    expect([documents(), current()]).toEqual([before, ["one:docs"]]);
  }, TIMEOUT);

  it("the side bar shows itself, and a closed open folder opens in the tree", async () => {
    links = ["docs/deep/", "./"];
    await mount([ONE], [{ path: "README.md" }]);
    fireEvent.click(all(".workspace-root-header .tree-chevron")[0]!);
    await settle();
    expect(rowOf("one:docs")).toBeUndefined();
    await toggleSidebar();
    expect(document.querySelector(".file-tree")).toBeNull();
    await follow("docs/deep/");
    expect([current(), expanded(), scrolled.at(-1)]).toEqual([["one:docs/deep"], ["one:docs", "one:docs/deep"], "one:docs/deep"]);

    // The one request is not followed again when the person comes back to the tree.
    fireEvent.click(rowOf("one:README.md"));
    await settle(400);
    await toggleSidebar();
    await toggleSidebar();
    expect(current()).toEqual(["one:README.md"]);
  }, TIMEOUT);

  it("reader mode, which hides the side bar, ends", async () => {
    localStorage.setItem("markdraw-reader-mode", "true");
    links = ["docs/"];
    await mount([ONE], [{ path: "README.md" }]);
    expect(document.querySelector(".app.reader-mode")).not.toBeNull();
    await follow("docs/");
    expect([document.querySelector(".app.reader-mode"), current()]).toEqual([null, ["one:docs"]]);
  }, TIMEOUT);

  it("a filter that hides the folder is cleared", async () => {
    links = ["docs/deep/"];
    await mount([ONE], [{ path: "README.md" }]);
    const filter = document.querySelector<HTMLInputElement>(".file-tree-search")!;
    fireEvent.input(filter, { target: { value: "README" } });
    await settle();
    await follow("docs/deep/");
    expect([filter.value, current(), scrolled]).toEqual(["", ["one:docs/deep"], ["one:docs/deep"]]);
  }, TIMEOUT);

  it("each pane: the link is of its own document", async () => {
    links = ["more/", "docs/"];
    await mount([ONE, TWO], [{ path: "README.md" }, { path: "README.md", root: TWO }]);
    const before = documents();
    await follow("more/", paneAt(1));
    expect([documents(), current()]).toEqual([before, ["two:more"]]);
    await follow("docs/", paneAt(0));
    expect([documents(), current()]).toEqual([before, ["one:docs"]]);
  }, TIMEOUT);

  it("an open folder inside another: the one of the document", async () => {
    links = ["docs/deep/", `file://${ONE}/docs/deep`];
    await mount([ONE, `${ONE}/docs`], [{ path: "README.md" }]);
    for (const href of links) {
      fireEvent.click(rowOf("one:README.md"));
      await settle(400);
      await follow(href);
      expect(current(), href).toEqual(["one:docs/deep"]);
    }
  }, TIMEOUT);

  it("a folder that is not there is not found", async () => {
    links = ["nothing/"];
    await mount([ONE], [{ path: "README.md" }]);
    const before = documents();
    await follow("nothing/");
    expect(noticed("File not found")).toBe(true);
    expect([documents(), question(), current()]).toEqual([before, null, ["one:README.md"]]);
  }, TIMEOUT);
});

describe("a folder that the tree does not show", () => {
  const NOTICE = "The folder “.private” is hidden in the list.";
  it("a link of a document tells it, and changes nothing", async () => {
    links = [".private/"];
    await mount([ONE], [{ path: "README.md" }]);
    await toggleSidebar();
    const before = documents();
    await follow(".private/");
    expect(noticed(NOTICE)).toBe(true);
    expect([documents(), given, document.querySelector(".file-tree")]).toEqual([before, [], null]);
  }, TIMEOUT);

  it("a link of a reply too, and the assistant does not get the folder", async () => {
    await mount([ONE], [{ path: "README.md" }], [".private/"]);
    const before = documents();
    await follow(".private/", reply());
    expect(noticed(NOTICE)).toBe(true);
    expect([documents(), given, current()]).toEqual([before, [], ["one:README.md"]]);
  }, TIMEOUT);

  it("with hidden folders shown, it is a folder as the others", async () => {
    localStorage.setItem("markdraw-file-tree-show-hidden", "true");
    links = [".private/"];
    await mount([ONE], [{ path: "README.md" }]);
    await follow(".private/");
    expect([noticed("is hidden in the list"), current()]).toEqual([false, ["one:.private"]]);
  }, TIMEOUT);

  it("a folder that the options of the tree leave out is told too", async () => {
    localStorage.setItem("markdraw-file-tree-show-all-dirs", "false");
    localStorage.setItem("markdraw-file-tree-show-all-files", "false");
    links = ["data/", "docs/"];
    await mount([ONE], [{ path: "README.md" }]);
    await follow("data/");
    expect([noticed("The folder “data” is hidden in the list."), current()]).toEqual([true, ["one:README.md"]]);
    await follow("docs/");
    expect(current()).toEqual(["one:docs"]);
  }, TIMEOUT);
});

describe("a link of a reply to a folder inside the open ones", () => {
  it.each([["docs/deep/", "one:docs/deep"], [`${ONE}/docs/deep`, "one:docs/deep"], ["./", "one:"], [ONE, "one:"]])(
    "%s leads to its place in the tree", async (href, row) => {
      await mount([ONE], [{ path: "README.md" }], [href]);
      const before = documents();
      await follow(href, reply());
      expect([documents(), given, question()]).toEqual([before, [], null]);
      expect([current(), scrolled]).toEqual([[row], [row]]);
    }, TIMEOUT);

  it("with no document open", async () => {
    await mount([ONE], [], [`${ONE}/docs/deep`]);
    await follow(`${ONE}/docs/deep`, reply());
    expect([folders(), given, current()]).toEqual([["one"], [], ["one:docs/deep"]]);
  }, TIMEOUT);
});

describe("a link of a document to a folder outside", () => {
  // By a link in the disk, by its whole path, and by the folders above.
  it.each([
    ["shortcut/", "README.md"], [`file://${TWO}/more`, "README.md"], [`${TWO}/more`, "README.md"],
    ["../two/more", "README.md"], ["../../two/more/", "docs/book.adoc"],
  ])("%s in %s asks with the real path, and joins the open folders only after Open", async (href, path) => {
    links = [href];
    await mount([ONE], [{ path }]);
    const before = [documents(), current()];
    await follow(href);
    expect(question()?.textContent).toContain("Open a folder outside your folders?");
    expect(question()!.textContent).toContain(
      `This link leads to this folder:\n${TWO}/more\nIt joins your open folders, and the assistant can then read everything in it.`,
    );
    await answer("Cancel");
    expect([documents(), current(), given]).toEqual([...before, []]);

    await follow(href);
    await answer("Open");
    // Whole: in the tree, and for the assistant.
    expect(documents()).toEqual({ ...documents(), tabs: [path.split("/").pop()], folders: ["one", "more"] });
    expect(given.at(-1)).toEqual([ONE, `${TWO}/more`]);
  }, TIMEOUT);
});

describe("a link of a document to a file outside", () => {
  it.each([["../../two/README.md", "docs/page.md"], ["../two/README.md", "README.md"], [`file://${TWO}/README.md`, "README.md"]])(
    "%s in %s asks, and opens that file only after Open", async (href, path) => {
      links = [href];
      await mount([ONE], [{ path }]);
      const before = documents();
      await follow(href);
      expect(question()?.textContent).toContain("Open a file outside your folders?");
      expect(question()!.textContent).toContain(
        `This link leads to this file:\n${TWO}/README.md\nOnce it is open, it can go to your AI provider with your next message.`,
      );
      await answer("Cancel");
      expect([documents(), opened]).toEqual([before, []]);
      await follow(href);
      await answer("Open");
      expect(opened).toContain(`${TWO}/README.md`);
      expect(documents().tabs).toHaveLength(2);
      expect([folders(), given]).toEqual([["one"], []]);
    }, TIMEOUT);

  it("that is in another open folder opens there with one click", async () => {
    links = ["../two/more/deep/c.md", "../two/more/"];
    await mount([ONE, TWO], [{ path: "README.md" }]);
    await follow("../two/more/");
    expect([question(), current(), folders()]).toEqual([null, ["two:more"], ["one", "two"]]);
    await follow("../two/more/deep/c.md");
    expect([question(), current(), folders()]).toEqual([null, ["two:more/deep/c.md"], ["one", "two"]]);
  }, TIMEOUT);

  it("by a link in the disk opens with one click", async () => {
    links = ["shortcut/deep/c.md"];
    await mount([ONE], [{ path: "README.md" }]);
    await follow("shortcut/deep/c.md");
    expect([question(), folders(), given]).toEqual([null, ["one"], []]);
    expect(opened).toContain(`${ONE}/shortcut/deep/c.md`);
  }, TIMEOUT);
});

describe("Go back (MRK-70)", () => {
  const back = () => all("button").find((one) => /go back/i.test(one.getAttribute("aria-label") ?? one.title))!;
  const fromTree = (name: string) => fireEvent.click(rowOf(name));
  const fromQuickOpen = async () => {
    fireEvent.keyDown(document.body, { key: "p", ctrlKey: true });
    await settle(50);
    fireEvent.mouseDown(all('[role="option"]').find((one) => one.textContent!.includes("README.md"))!, { button: 0 });
  };
  it.each([
    ["the tree", () => fromTree("one:README.md")],
    ["Quick Open", fromQuickOpen],
  ])("does not stop at the file that is open, asked for again in %s", async (_, again) => {
    await mount([ONE], []);
    fireEvent.click(rowOf("one:docs").querySelector(".tree-chevron")!);
    await settle();
    fromTree("one:docs/page.md");
    await settle(400);
    fromTree("one:README.md");
    await settle(400);
    await again();
    await settle(400);
    expect(all(".tree-item.selected").map(rowName)).toEqual(["one:README.md"]);
    fireEvent.click(back());
    await settle(400);
    expect(all(".tree-item.selected").map(rowName)).toEqual(["one:docs/page.md"]);
  }, TIMEOUT);
});

describe("an image of a dot folder (L3)", () => {
  it("shows from a blob read through the confined command, never from asset:", async () => {
    images = [".assets/a.png"];
    await mount([ONE], [{ path: "README.md" }]);
    await settle(400);
    expect(all(".doc-body img").map((img) => img.getAttribute("src"))).toEqual(["blob:markdraw/dot-image"]);
    expect(confined).toEqual([{ root: ONE, relativePath: ".assets/a.png" }]);
  }, TIMEOUT);

  it("cannot be read any more when its folder closes", async () => {
    const gone = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    images = [".assets/a.png"];
    await mount([ONE, TWO], [{ path: "README.md" }]);
    await settle(400);
    expect(all(".doc-body img").map((img) => img.getAttribute("src"))).toEqual(["blob:markdraw/dot-image"]);
    const close = async (folder: string) => {
      const block = all(".workspace-root-block").find((one) => one.querySelector(".workspace-root-name")!.textContent === folder.split("/").pop())!;
      fireEvent.click(all("button", block).find((one) => /Workspace actions/.test(one.getAttribute("aria-label") ?? ""))!, { detail: 0 });
      await settle(400);
      fireEvent.click(all('[role="menuitem"]').find((one) => one.textContent!.includes("Close Workspace"))!, { detail: 1 });
      await settle(400);
    };
    await close(TWO);
    expect(gone.mock.calls).toEqual([]);
    await close(ONE);
    expect(gone.mock.calls).toEqual([["blob:markdraw/dot-image"]]);
  }, TIMEOUT);
});
