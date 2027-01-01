// MRK-48, MRK-79, MRK-174 and MRK-184 — each command of the tree does what its
// label says, with the mouse and with the keyboard. The tree runs mounted, over
// the real app state; the host is the double, and answers as the desktop does:
// it changes the disk and gives the workspace new entries.
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { AppProvider } from "../context/app-context.tsx";
import { createAppState } from "../composables/create-app-state.ts";
import { FileTree } from "./file-tree.tsx";
import { selectedCreatePlace } from "./file-tree-selection.ts";

/** The entries of a folder, from the paths on the disk: a folder ends in "/". */
function entriesOf(paths: string[], parent = ""): FSEntry[] {
  const inside = paths.filter((path) => path.startsWith(parent) && path !== parent).map((path) => path.slice(parent.length));
  const folders = [...new Set(inside.filter((path) => path.includes("/")).map((path) => path.split("/")[0]!))].sort();
  const files = inside.filter((path) => !path.includes("/")).sort();
  return [
    ...folders.map((name): FSEntry => ({
      name, path: parent + name, kind: "directory", children: entriesOf(paths, `${parent}${name}/`),
    })),
    ...files.map((name): FSEntry => ({ name, path: parent + name, kind: "file" })),
  ];
}

const ONE = ["diagramas/arquitetura.md", "media/raw/deep/sample.md", "partials/intro.md", "notes.md", "top.md"];
const TWO = ["other/a.md", "other/sub/b.md", "z.md"];

let platform = "Linux x86_64";
let restore: (() => void)[] = [];

beforeEach(() => {
  localStorage.clear();
  platform = "Linux x86_64";
  const define = (target: object, key: string, get: (this: HTMLElement) => unknown) => {
    const own = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, get });
    restore.push(() => {
      if (own) Object.defineProperty(target, key, own);
      else delete (target as Record<string, unknown>)[key];
    });
  };
  // happy-dom lays nothing out: a row is on the screen unless it is hidden.
  define(HTMLElement.prototype, "offsetParent", function () {
    return this === document.body || this.closest('[style*="display: none"]') ? null : document.body;
  });
  define(navigator, "platform", () => platform);
  // As in the app, a popup stays where it is written.
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.showPopover = proto.hidePopover = () => {};
  restore.push(() => {
    delete proto.showPopover;
    delete proto.hidePopover;
  });
});

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  toast.dismiss();
  flush();
  for (const undo of restore.splice(0)) undo();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    flush();
  }
}

function mount(props: Record<string, unknown> = {}, disks: Record<string, string[]> = { one: ONE, two: TWO }) {
  let state!: ReturnType<typeof createAppState>;
  const disk = new Map(Object.entries(disks).map(([id, paths]) => [id, new Set(paths)]));
  const host = { answer: async (): Promise<void> => {} };
  const onDelete = vi.fn(async (_entry: FSEntry, _rootId: string) => {});
  const onSelect = vi.fn();
  /** Another program, or the host, changed the disk: the tree is read again. */
  const refresh = (id: string) => {
    state.updateRootEntries(id, entriesOf([...disk.get(id)!]));
    flush();
  };
  const { container } = render(() => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppProvider state={state}>
        <textarea aria-label="Editor" />
        <FileTree
          roots={state.rootsList()}
          selectedPath={state.selectedFile()?.path ?? null}
          selectedRootId={state.selectedRootId()}
          showAllDirs
          onSelect={onSelect}
          onDelete={onDelete}
          onToggleRootCollapsed={(id) => state.toggleRootCollapsed(id)}
          onRename={async (entry, id, name) => {
            await host.answer();
            const paths = disk.get(id)!;
            const to = entry.path.slice(0, entry.path.length - entry.name.length) + name;
            for (const path of [...paths]) {
              if (path !== entry.path && !path.startsWith(`${entry.path}/`)) continue;
              paths.delete(path);
              paths.add(to + path.slice(entry.path.length));
            }
            refresh(id);
          }}
          onCreate={async (parent, name, kind, id) => {
            await host.answer();
            const path = parent ? `${parent}/${name}` : name;
            // The host gives a file with no extension one.
            const ending = /\.[^/]*$/.test(name) ? "" : ".md";
            disk.get(id)!.add(kind === "folder" ? `${path}/` : path + ending);
            refresh(id);
          }}
          onMove={async (entry, folder, from, to = from) => {
            await host.answer();
            const source = disk.get(from)!;
            const target = folder ? `${folder}/${entry.name}` : entry.name;
            for (const path of [...source]) {
              if (path !== entry.path && !path.startsWith(`${entry.path}/`)) continue;
              source.delete(path);
              disk.get(to)!.add(target + path.slice(entry.path.length));
            }
            refresh(from);
            refresh(to);
          }}
          {...props}
        />
      </AppProvider>
    );
  });
  for (const [id, paths] of Object.entries(disks)) {
    state.addRoot({ id, name: id, collapsed: false, entries: entriesOf(paths) } satisfies WorkspaceRoot);
  }
  flush();
  const nav = container.querySelector<HTMLElement>("nav.file-tree")!;
  const block = (id: string) =>
    [...container.querySelectorAll<HTMLElement>(".workspace-root-block")].find(
      (el) => el.querySelector(".workspace-root-name")!.textContent === id,
    )!;
  const row = (path: string, id = "one") =>
    container.querySelector<HTMLElement>(`.tree-item[data-root-id="${id}"][data-path="${path}"]`)!;
  return {
    block, container, disk, host, nav, onDelete, onSelect, refresh, row, state,
    editor: container.querySelector<HTMLElement>("textarea")!,
    /** The folders of a workspace on the screen, each open or closed. */
    folders: (id: string) =>
      Object.fromEntries(
        [...container.querySelectorAll<HTMLElement>(`.tree-item.directory[data-root-id="${id}"]`)].map((el) => [
          el.dataset.path, el.dataset.expanded,
        ]),
      ),
    /** The row the tree shows as the current one, as `workspace/path`. */
    current: () => {
      const found = [...container.querySelectorAll<HTMLElement>(".tree-item.focused.selected")];
      expect(found.length).toBeLessThan(2);
      return found[0] && `${found[0].dataset.rootId}/${found[0].dataset.path}`;
    },
    click(path: string, id = "one") {
      fireEvent.click(row(path, id));
      flush();
    },
    chevron(path: string, id = "one") {
      fireEvent.click(row(path, id).querySelector(".tree-chevron")!);
      flush();
    },
  };
}
type Tree = ReturnType<typeof mount>;

const press = (key: string, init: KeyboardEventInit = {}) => {
  const kept = fireEvent.keyDown(document.activeElement!, { key, ...init });
  flush();
  return kept;
};

describe("Expand All and Collapse All (MRK-48)", () => {
  async function openMenu(tree: Tree, id: string) {
    const button = tree.block(id).querySelector<HTMLElement>(".workspace-root-btn")!;
    fireEvent.click(button, { detail: 1 });
    flush();
    await screen.findByRole("menu");
  }
  async function closeMenu() {
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }
  /** What the command of the menu says now. */
  async function label(tree: Tree, id = "one") {
    await openMenu(tree, id);
    const text = screen.getAllByRole("menuitem").map((el) => el.textContent!.trim()).filter((name) => /(expand|collapse) all/i.test(name));
    await closeMenu();
    return text.join();
  }
  async function run(tree: Tree, name: string, id = "one") {
    await openMenu(tree, id);
    fireEvent.click(screen.getByRole("menuitem", { name }), { detail: 1 });
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }
  const ALL_OPEN = {
    diagramas: "true", media: "true", "media/raw": "true", "media/raw/deep": "true", partials: "true",
  };

  it("opens every folder at every level of the chosen workspace, and only then says Collapse All", async () => {
    const tree = mount();
    expect(await label(tree)).toBe("Expand All");
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual(ALL_OPEN);
    expect(tree.row("media/raw/deep/sample.md")).not.toBeNull();
    expect(tree.folders("two")).toEqual({ other: "false" });
    expect(await label(tree)).toBe("Collapse All");
    expect(await label(tree, "two")).toBe("Expand All");
  });

  it("closes every folder, and the folders inside stay closed when their parent opens", async () => {
    const tree = mount();
    await run(tree, "Expand All", "two");
    await run(tree, "Expand All");
    await run(tree, "Collapse All");
    expect(tree.folders("one")).toEqual({ diagramas: "false", media: "false", partials: "false" });
    expect(tree.folders("two")).toEqual({ other: "true", "other/sub": "true" });
    expect(await label(tree)).toBe("Expand All");
    tree.chevron("media");
    expect(tree.folders("one")).toEqual({ diagramas: "false", media: "true", "media/raw": "false", partials: "false" });
  });

  it("one folder closed by hand, or made by another program, brings Expand All back", async () => {
    const tree = mount();
    await run(tree, "Expand All");
    tree.chevron("partials");
    expect(await label(tree)).toBe("Expand All");
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual(ALL_OPEN);

    tree.disk.get("one")!.add("new/page.md");
    tree.refresh("one");
    expect(tree.folders("one")).toEqual({ ...ALL_OPEN, new: "false" });
    expect(await label(tree)).toBe("Expand All");
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual({ ...ALL_OPEN, new: "true" });

    tree.disk.get("one")!.delete("new/page.md");
    tree.refresh("one");
    expect(await label(tree)).toBe("Collapse All");
  });

  it("a folder the person closed stays closed when the tree is read again", async () => {
    const tree = mount();
    await run(tree, "Expand All");
    tree.chevron("media");
    tree.disk.get("one")!.add("media/new.md");
    tree.refresh("one");
    expect(tree.folders("one").media).toBe("false");
  });

  it("a folder the tree does not list does not keep the command on Expand All", async () => {
    const tree = mount({ showAllDirs: false }, { one: ["docs/a.md", "docs/b.md", "empty/"] });
    tree.chevron("docs");
    expect(await label(tree)).toBe("Collapse All");
  });

  it("opens the folders under a filter: they are open when the filter goes away", async () => {
    const tree = mount();
    const filter = tree.container.querySelector<HTMLInputElement>(".file-tree-search")!;
    fireEvent.input(filter, { target: { value: "intro" } });
    flush();
    await run(tree, "Expand All");
    fireEvent.input(filter, { target: { value: "" } });
    flush();
    expect(tree.folders("one")).toEqual(ALL_OPEN);
  });

  it("a workspace still loading says Expand All, and opens its folders once they are there", async () => {
    const tree = mount({}, { one: [] , two: TWO });
    await run(tree, "Expand All");
    expect(await label(tree)).toBe("Expand All");
    tree.disk.set("one", new Set(ONE));
    tree.refresh("one");
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual(ALL_OPEN);
  });

  it("opens a closed workspace with all its folders", async () => {
    const tree = mount();
    tree.state.toggleRootCollapsed("one");
    flush();
    expect(tree.folders("one")).toEqual({});
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual(ALL_OPEN);
    // Closed again, with its folders still open inside: none is on the screen.
    tree.state.toggleRootCollapsed("one");
    flush();
    expect(await label(tree)).toBe("Expand All");
    await run(tree, "Expand All");
    expect(tree.folders("one")).toEqual(ALL_OPEN);
  });

  it("opens a tree of 1000 files", async () => {
    // The whole tree is near the screen: far rows have no element (tree-rows.vtest.tsx).
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private readonly answer: (entries: { isIntersecting: boolean; target: Element }[]) => void) {}
      observe(target: Element) { queueMicrotask(() => { this.answer([{ isIntersecting: true, target }]); }); }
      unobserve() {}
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const many = Array.from({ length: 1000 }, (_, i) => `d${i % 10}/s${i % 50}/f${i}.md`);
    const tree = mount({}, { one: many });
    await openMenu(tree, "one");
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand All" }), { detail: 1 });
    // The folders, and then what is in them.
    for (let i = 0; i < 4; i += 1) { flush(); await Promise.resolve(); }
    flush();
    const open = Object.values(tree.folders("one"));
    expect(open).toEqual(Array(60).fill("true"));
    expect(tree.container.querySelectorAll(".tree-item.file")).toHaveLength(1000);
  }, 60_000);
});

describe("the switches of Tree options (MRK-79)", () => {
  const OPTIONS = [
    ["Respect .gitignore", "onToggleRespectGitignore", "respectGitignore"],
    ["Show Hidden", "onToggleShowHiddenEntries", "showHiddenEntries"],
    ["Show All Folders", "onToggleShowAllDirs", "showAllDirs"],
    ["Show All Files", "onToggleShowAllFiles", "showAllFiles"],
  ] as const;

  async function open(before: boolean) {
    const handlers = Object.fromEntries(OPTIONS.map(([, handler]) => [handler, vi.fn()]));
    const values = Object.fromEntries(OPTIONS.map(([, , value]) => [value, before]));
    mount({ ...handlers, ...values });
    fireEvent.click(screen.getByRole("button", { name: "Tree options" }), { detail: 1 });
    flush();
    await screen.findByRole("menu");
    const item = (name: string) => screen.getByRole("menuitemcheckbox", { name });
    /** The options asked to change, one name for each time. */
    const asked = () => OPTIONS.flatMap(([name, handler]) => handlers[handler]!.mock.calls.map(() => name));
    return { asked, item };
  }
  /** A press of the mouse: what it finds under the pointer gets every event. */
  function pressMouse(target: Element) {
    fireEvent.pointerMove(target, { pointerType: "mouse" });
    flush();
    fireEvent.pointerDown(target, { button: 0, pointerType: "mouse" });
    if (fireEvent.mouseDown(target, { button: 0 })) (target.closest("button, [tabindex]") as HTMLElement).focus();
    fireEvent.pointerUp(target, { button: 0, pointerType: "mouse" });
    fireEvent.mouseUp(target, { button: 0 });
    fireEvent.click(target, { detail: 1 });
    flush();
  }

  it.each(OPTIONS.flatMap(([name]) => [[name, true], [name, false]] as const))(
    "%s, when it is %s, changes once with a click on the switch, its thumb or the label, and says so", async (name, before) => {
      const { asked, item } = await open(before);
      expect(item(name).getAttribute("aria-checked")).toBe(String(before));
      const control = item(name).querySelector<HTMLElement>(".file-tree-switch")!;
      pressMouse(control);
      expect(asked()).toEqual([name]);
      pressMouse(control.querySelector("span")!);
      expect(asked()).toEqual([name, name]);
      pressMouse(item(name).querySelector("span")!);
      expect(asked()).toEqual([name, name, name]);
      expect(screen.getByRole("menu")).not.toBeNull();
    });

  it("after a click on the switch, Space and Enter change it once each", async () => {
    const { asked, item } = await open(false);
    pressMouse(item("Show Hidden").querySelector(".file-tree-switch")!);
    for (const key of [" ", "Enter"]) {
      press(key);
      fireEvent.keyUp(document.activeElement!, { key });
      flush();
    }
    expect(asked()).toEqual(["Show Hidden", "Show Hidden", "Show Hidden"]);
    expect(screen.getByRole("menu")).not.toBeNull();
  });

  it("the switch is only drawn: no control and no name without a state for a screen reader", async () => {
    const { item } = await open(true);
    const menu = screen.getByRole("menu");
    expect(menu.querySelector('[role="switch"], button, input')).toBeNull();
    expect(item("Show Hidden").querySelector(".file-tree-switch")!.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryAllByRole("menuitem")).toEqual([]);
    expect(screen.getAllByRole("menuitemcheckbox").map((el) => el.textContent!.trim())).toEqual(OPTIONS.map(([name]) => name));
  });

  it("an open menu says the new state of the option, and only of that one, after each change", async () => {
    const [hidden, setHidden] = createSignal(false);
    mount({
      onToggleShowAllDirs: () => {},
      onToggleShowHiddenEntries: () => setHidden((on) => !on),
      showAllDirs: false,
      get showHiddenEntries() { return hidden(); },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tree options" }), { detail: 1 });
    flush();
    await screen.findByRole("menu");
    const said = () => ["Show Hidden", "Show All Folders"].map((name) =>
      screen.getByRole("menuitemcheckbox", { name }).getAttribute("aria-checked"));
    expect(said()).toEqual(["false", "false"]);
    pressMouse(screen.getByRole("menuitemcheckbox", { name: "Show Hidden" }).querySelector(".file-tree-switch")!);
    expect(said()).toEqual(["true", "false"]);
    press(" ");
    expect(said()).toEqual(["false", "false"]);
  });
});

describe("the place of a new entry (MRK-174)", () => {
  it("is the folder selected in the tree, not the folder of the open document", () => {
    const tree = mount();
    tree.state.setSelectedRootId("one");
    tree.state.setSelectedFile({ name: "intro.md", path: "partials/intro.md", kind: "file" });
    flush();
    expect(tree.current()).toBe("one/partials/intro.md");
    expect(selectedCreatePlace()).toEqual({ rootId: "one", parentPath: "partials" });
    tree.click("media");
    expect(selectedCreatePlace()).toEqual({ rootId: "one", parentPath: "media" });
    tree.click("other", "two");
    expect(selectedCreatePlace()).toEqual({ rootId: "two", parentPath: "other" });
  });

  it("is beside the selected file, and follows the arrows", () => {
    const tree = mount();
    tree.chevron("media");
    tree.click("media");
    tree.nav.focus();
    press("ArrowDown");
    expect(tree.current()).toBe("one/media/raw");
    expect(selectedCreatePlace()).toEqual({ rootId: "one", parentPath: "media/raw" });
    press("End");
    expect(tree.current()).toBe("two/z.md");
    expect(selectedCreatePlace()).toEqual({ rootId: "two", parentPath: "" });
    tree.chevron("partials");
    tree.click("partials/intro.md");
    expect(selectedCreatePlace()).toEqual({ rootId: "one", parentPath: "partials" });
  });

  it("is the top of the workspace whose header is selected", () => {
    const tree = mount();
    tree.click("media");
    fireEvent.click(tree.block("two").querySelector(".workspace-root-header")!);
    flush();
    expect(selectedCreatePlace()).toEqual({ rootId: "two", parentPath: "" });
  });

  it("is the top of the workspace whose menu is open: the menu shows the keys of New File and New Folder", async () => {
    const tree = mount();
    tree.click("media");
    fireEvent.click(tree.block("two").querySelector(".workspace-root-btn")!, { detail: 1 });
    flush();
    const menu = await screen.findByRole("menu");
    expect(selectedCreatePlace()).toEqual({ rootId: "two", parentPath: "" });
    fireEvent.keyDown(menu, { key: "Escape" });
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(selectedCreatePlace()).toEqual({ rootId: "two", parentPath: "" });
  });

  it("stays at the row from before when the menu closes another workspace", async () => {
    const tree = mount({ onCloseRoot: (id: string) => tree.state.removeRoot(id) });
    tree.click("media");
    fireEvent.click(tree.block("two").querySelector(".workspace-root-btn")!, { detail: 1 });
    flush();
    await screen.findByRole("menu");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close Workspace" }), { detail: 1 });
    flush();
    await waitFor(() => expect(tree.state.roots().has("two")).toBe(false));
    expect(tree.current()).toBe("one/media");
    expect(selectedCreatePlace()).toEqual({ rootId: "one", parentPath: "media" });
  });

  it("is not told with nothing selected, with the selected entry gone, or without a tree", () => {
    const tree = mount();
    expect(selectedCreatePlace()).toBeNull();
    tree.click("media");
    tree.disk.get("one")!.delete("media/raw/deep/sample.md");
    tree.refresh("one");
    expect(selectedCreatePlace()).toBeNull();
    tree.click("partials");
    expect(selectedCreatePlace()).not.toBeNull();
    cleanup();
    expect(selectedCreatePlace()).toBeNull();
  });
});

describe("Delete on a row (MRK-174)", () => {
  function on(system: string) {
    const tree = mount();
    platform = system;
    tree.click("partials");
    tree.nav.focus();
    return { ...tree, asked: () => tree.onDelete.mock.calls.map(([entry, id]) => `${id}/${entry.path}`) };
  }

  it.each(["Linux x86_64", "Win32"])("%s: Delete, and Ctrl+Delete, ask to move the row to the Trash", (system) => {
    const { asked } = on(system);
    expect(press("Delete")).toBe(false);
    expect(asked()).toEqual(["one/partials"]);
    press("Delete", { ctrlKey: true });
    expect(asked()).toEqual(["one/partials", "one/partials"]);
  });

  it("macOS: ⌘⌫ asks, and Delete alone does nothing", () => {
    const { asked } = on("MacIntel");
    expect(press("Delete")).toBe(true);
    expect(asked()).toEqual([]);
    press("Backspace", { metaKey: true });
    expect(asked()).toEqual(["one/partials"]);
  });

  it.each(["Linux x86_64", "Win32", "MacIntel"])("%s: Backspace alone does nothing, nor Delete with Shift or Alt", (system) => {
    const { asked } = on(system);
    expect(press("Backspace")).toBe(true);
    expect(press("Delete", { shiftKey: true })).toBe(true);
    expect(press("Delete", { altKey: true })).toBe(true);
    expect(asked()).toEqual([]);
  });

  it("edits the text of the filter, of a rename and of a new entry", async () => {
    const tree = on("Linux x86_64");
    tree.container.querySelector<HTMLElement>(".file-tree-search")!.focus();
    expect(press("Delete")).toBe(true);
    tree.nav.focus();
    press("F2");
    await settle();
    expect(document.activeElement).toBe(tree.row("partials").querySelector(".tree-name"));
    expect(press("Delete")).toBe(true);
    press("Escape");
    await settle();
    tree.state.setCreatingAt({ parentPath: "", rootId: "one", kind: "file" });
    flush();
    await settle();
    expect(document.activeElement).toBe(tree.container.querySelector(".tree-create-input"));
    expect(press("Delete")).toBe(true);
    expect(tree.asked()).toEqual([]);
  });

  it("does nothing on the header of a workspace", () => {
    const tree = on("Linux x86_64");
    fireEvent.click(tree.block("one").querySelector(".workspace-root-header")!);
    flush();
    press("Delete");
    expect(tree.asked()).toEqual([]);
  });
});

describe("the focus after a name field (MRK-184)", () => {
  /** Opens the rename of a row by its menu, which leaves the mark where it was. */
  async function rename(tree: Tree, path: string) {
    fireEvent.contextMenu(tree.row(path));
    flush();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Rename/ }));
    flush();
    await settle();
    expect(document.activeElement).toBe(tree.row(path).querySelector(".tree-name"));
  }
  async function create(tree: Tree, parentPath: string, kind: "file" | "folder") {
    tree.state.setCreatingAt({ parentPath, rootId: "one", kind });
    flush();
    await settle();
    expect(document.activeElement).toBe(tree.container.querySelector(".tree-create-input"));
  }
  function type(name: string) {
    const field = document.activeElement as HTMLElement;
    if (field instanceof HTMLInputElement) field.value = name;
    else field.textContent = name;
    fireEvent.input(field);
    flush();
  }
  async function enter() {
    press("Enter");
    await settle();
  }
  function expectOn(tree: Tree, path: string) {
    expect(tree.current()).toBe(`one/${path}`);
    expect(document.activeElement).toBe(tree.nav);
  }

  it.each([
    ["a file that moves down", "notes.md", "zebra.md", "zebra.md", "ArrowUp", "one/top.md"],
    ["a file in a folder", "partials/intro.md", "begin.md", "partials/begin.md", "ArrowUp", "one/partials"],
    ["a folder", "partials", "aaa", "aaa", "ArrowDown", "one/diagramas"],
  ])("Enter: on the row with the new name, and the arrows go on from it: %s", async (_what, path, name, now, arrow, next) => {
    const tree = mount();
    if (path.includes("/")) tree.chevron(path.split("/")[0]!);
    tree.click("diagramas");
    await rename(tree, path);
    type(name);
    await enter();
    expectOn(tree, now);
    press(arrow);
    expect(tree.current()).toBe(next);
  });

  it("a refused name that is corrected: on the row with the corrected name", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tree = mount();
    await rename(tree, "notes.md");
    tree.host.answer = () => Promise.reject(new Error("destination already exists"));
    type("top.md");
    await enter();
    expect(document.activeElement).toBe(tree.row("notes.md").querySelector(".tree-name"));
    tree.host.answer = async () => {};
    type("free.md");
    await enter();
    expectOn(tree, "free.md");
    press("ArrowDown");
    expect(tree.current()).toBe("one/top.md");
  });

  it("Escape: on the row that keeps its name", async () => {
    const tree = mount();
    tree.click("diagramas");
    await rename(tree, "notes.md");
    type("half");
    press("Escape");
    await settle();
    expectOn(tree, "notes.md");
    press("ArrowDown");
    expect(tree.current()).toBe("one/top.md");
  });

  it.each([
    ["file", "fresh.md", "partials/fresh.md"],
    ["file", "fresh", "partials/fresh.md"],
    ["file", "sub/today.md", "partials/sub/today.md"],
    ["folder", "a.b", "partials/a.b"],
    ["folder", "one/two", "partials/one/two"],
  ] as const)("a new %s named %s: on its row", async (kind, name, path) => {
    const tree = mount();
    tree.click("diagramas");
    await create(tree, "partials", kind);
    type(name);
    await enter();
    expectOn(tree, path);
    press("ArrowUp");
    expect(tree.current()).toBe(`one/${path.slice(0, path.lastIndexOf("/"))}`);
  });

  it("a new entry given up: on the tree, where it was", async () => {
    const tree = mount();
    tree.click("diagramas");
    await create(tree, "", "file");
    type("half");
    press("Escape");
    await settle();
    expectOn(tree, "diagramas");
    press("ArrowDown");
    expect(tree.current()).toBe("one/media");
  });

  it.each(["rename", "create"] as const)("confirmed by a click elsewhere, the focus stays there: %s", async (what) => {
    const tree = mount();
    tree.click("diagramas");
    if (what === "rename") await rename(tree, "notes.md");
    else await create(tree, "", "file");
    type("away.md");
    tree.editor.focus();
    await settle();
    expect([...tree.disk.get("one")!]).toContain("away.md");
    expect(document.activeElement).toBe(tree.editor);
    expect(tree.current()).toBe("one/diagramas");
  });

  it("confirmed by a click elsewhere, the renamed row stays the current one if it was", async () => {
    const tree = mount();
    tree.click("notes.md");
    tree.nav.focus();
    press("F2");
    await settle();
    type("away.md");
    tree.editor.focus();
    await settle();
    expect(document.activeElement).toBe(tree.editor);
    expect(tree.current()).toBe("one/away.md");
  });

  it("leaving while the disk works keeps the focus where the person went", async () => {
    const tree = mount();
    const gate = Promise.withResolvers<void>();
    tree.host.answer = () => gate.promise;
    await rename(tree, "notes.md");
    type("late.md");
    press("Enter");
    tree.editor.focus();
    gate.resolve();
    await settle();
    expect(tree.row("late.md")).not.toBeNull();
    expect(document.activeElement).toBe(tree.editor);
  });

  it("the tree is read again while the disk works: still on the row with the new name", async () => {
    const tree = mount();
    const gate = Promise.withResolvers<void>();
    tree.host.answer = () => gate.promise;
    tree.chevron("partials");
    await rename(tree, "partials/intro.md");
    type("late.md");
    press("Enter");
    tree.disk.get("one")!.add("partials/other.md");
    tree.refresh("one");
    await settle();
    gate.resolve();
    await settle();
    expectOn(tree, "partials/late.md");
  });

  it("the row leaves before the disk answers, and the person goes elsewhere: the focus stays there", async () => {
    const tree = mount();
    const gate = Promise.withResolvers<void>();
    tree.host.answer = () => gate.promise;
    await rename(tree, "notes.md");
    type("late.md");
    press("Enter");
    // The new name is on the disk, and in the tree, before the answer.
    tree.disk.get("one")!.delete("notes.md");
    tree.disk.get("one")!.add("late.md");
    tree.refresh("one");
    await settle();
    expect(tree.row("notes.md")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    tree.editor.focus();
    gate.resolve();
    await settle();
    expect(tree.state.editingPath()).toBeNull();
    expect(document.activeElement).toBe(tree.editor);
  });

  it("confirmed because the window lost the focus: the tree has it when the person comes back", async () => {
    const tree = mount();
    tree.click("diagramas");
    await rename(tree, "notes.md");
    type("back.md");
    // The window sends a blur, and the name is still the active element.
    fireEvent.blur(document.activeElement!);
    expect(document.activeElement).toBe(tree.row("notes.md").querySelector(".tree-name"));
    await settle();
    expect(tree.row("notes.md")).toBeNull();
    expectOn(tree, "back.md");
  });

  it.each([
    ["rename", "zebra.md", "zebra.md"],
    ["create", "sub/today.md", "sub/today.md"],
  ])("the new row comes into view: %s", async (what, name, path) => {
    const tree = mount();
    if (what === "rename") await rename(tree, "notes.md");
    else await create(tree, "", "file");
    const seen: unknown[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement, how) {
      if (this.isConnected) seen.push([this.dataset.path, how]);
    });
    type(name);
    await enter();
    expect(seen).toEqual([[path, { block: "nearest" }]]);
  });
});

describe("the open folders when a folder gets a new path", () => {
  const SAME = ["docs/in/a.md", "docs/off/b.md", "target/t.md", "z.md"];
  async function rename(tree: Tree, path: string, name: string) {
    tree.click(path);
    tree.nav.focus();
    press("F2");
    await settle();
    (document.activeElement as HTMLElement).textContent = name;
    fireEvent.input(document.activeElement!);
    press("Enter");
    await settle();
  }
  async function move(tree: Tree, path: string, target: string, id = "one") {
    tree.click(path);
    tree.nav.focus();
    press("x", { ctrlKey: true });
    tree.click(target, id);
    press("v", { ctrlKey: true });
    await settle();
  }
  /** `docs` and `docs/in` open, `docs/off` closed. */
  function opened() {
    const tree = mount({}, { one: SAME, two: SAME });
    tree.chevron("docs");
    tree.chevron("docs/in");
    return tree;
  }

  it("a rename keeps it open, and the ones inside as they were, in its workspace only", async () => {
    const tree = opened();
    tree.chevron("docs", "two");
    await rename(tree, "docs", "papers");
    expect(tree.folders("one")).toEqual({ papers: "true", "papers/in": "true", "papers/off": "false", target: "false" });
    expect(tree.folders("two")).toEqual({ docs: "true", "docs/in": "false", "docs/off": "false", target: "false" });
  });

  it("a closed one stays closed, also under a name that was open before", async () => {
    const tree = opened();
    for (const path of ["docs/in/a.md", "docs/off/b.md"]) tree.disk.get("one")!.delete(path);
    tree.refresh("one");
    await rename(tree, "target", "docs");
    expect(tree.folders("one")).toEqual({ docs: "false" });
  });

  it("the old name does not come back open", async () => {
    const tree = opened();
    await rename(tree, "docs", "papers");
    tree.disk.get("one")!.add("docs/new.md");
    tree.refresh("one");
    expect(tree.folders("one").docs).toBe("false");
  });

  it("a rename that fails leaves the folders as they are", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tree = opened();
    tree.host.answer = () => Promise.reject(new Error("destination already exists"));
    await rename(tree, "docs", "target");
    press("Escape");
    await settle();
    expect(tree.folders("one")).toEqual({ docs: "true", "docs/in": "true", "docs/off": "false", target: "false" });
  });

  it("a move keeps it open, and the ones inside as they were", async () => {
    const tree = opened();
    await move(tree, "docs", "target");
    expect(tree.folders("one")).toEqual({
      target: "true", "target/docs": "true", "target/docs/in": "true", "target/docs/off": "false",
    });
  });

  it("a move to another workspace with the same folder keeps both as they were", async () => {
    const tree = opened();
    await move(tree, "docs", "target", "two");
    expect(tree.folders("one")).toEqual({ target: "false" });
    expect(tree.folders("two")).toEqual({
      docs: "false", target: "true", "target/docs": "true", "target/docs/in": "true", "target/docs/off": "false",
    });
  });

  it.each(["the menu", "Ctrl+V"])("pasted at the top of another workspace, by %s on its header, it stays open", async (how) => {
    const tree = mount({}, { one: ["up/docs/in/a.md", "up/docs/off/b.md", "z.md"], two: ["z.md"] });
    for (const path of ["up", "up/docs", "up/docs/in"]) tree.chevron(path);
    tree.click("up/docs");
    tree.nav.focus();
    press("x", { ctrlKey: true });
    if (how === "Ctrl+V") {
      fireEvent.click(tree.block("two").querySelector(".workspace-root-header")!);
      flush();
      press("v", { ctrlKey: true });
    } else {
      fireEvent.click(tree.block("two").querySelector(".workspace-root-btn")!, { detail: 1 });
      flush();
      await screen.findByRole("menu");
      fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }), { detail: 1 });
    }
    await settle();
    expect(tree.folders("one")).toEqual({});
    expect(tree.folders("two")).toEqual({ docs: "true", "docs/in": "true", "docs/off": "false" });
  });
});
