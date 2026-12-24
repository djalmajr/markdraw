// MRK-226 — New File and New Folder put their name field on the screen.
//
// The field is a row of the file tree, and the app shell takes the tree off the
// page while the sidebar is hidden. The command, its shortcut and the menus all
// ask for the field through `setCreatingAt` of the app state. These tests make
// the same call on the real state and read the mounted app shell; the keys and
// the palette themselves are in tests/e2e/tauri/create-with-hidden-sidebar.e2e.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

const file = (path: string): FSEntry => ({ name: path.split("/").pop()!, path, kind: "file" });
const dir = (path: string, children: FSEntry[]): FSEntry => ({
  name: path.split("/").pop()!,
  path,
  kind: "directory",
  children,
});

const DEEP = file("docs/guides/deep.md");
const root = (id: string, entries: FSEntry[]): WorkspaceRoot => ({
  id,
  name: id.slice(1),
  collapsed: false,
  entries,
});
const ONE = () => root("/one", [dir("docs", [dir("docs/guides", [DEEP])]), file("top.md")]);
const TWO = () => root("/two", [dir("docs", [dir("docs/guides", [DEEP])]), file("top.md")]);

let scrolled: string[] = [];

beforeEach(() => {
  localStorage.clear();
  scrolled = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    scrolled.push(this.dataset.path ?? "");
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function mountShell(roots: WorkspaceRoot[]) {
  let state!: ReturnType<typeof createAppState>;
  const onCreate = vi.fn();
  const { container } = render(() => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state}
        showToolbar
        showWindowControls={false}
        windowFrameToolbar
        hasRoot={state.roots().size > 0}
        showEditorTabs
        showNavButtons
        showSidebar={state.sidebarVisible() && state.roots().size > 0}
        toolbarFilePath={null}
        toolbarRootName=""
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onLoadFile={vi.fn()}
        onOpenFolder={vi.fn()}
        onCreate={onCreate}
      />
    );
  });
  for (const entry of roots) state.addRoot(entry);
  flush();
  return { container, state, onCreate };
}

type Shell = ReturnType<typeof mountShell>;

const fields = ({ container }: Shell) => [...container.querySelectorAll<HTMLInputElement>(".tree-create-input")];

/** The only name field: on the screen, and with the focus. */
async function openField(shell: Shell): Promise<HTMLInputElement> {
  await vi.waitFor(() => {
    flush();
    expect(fields(shell)).toHaveLength(1);
    expect(document.activeElement).toBe(fields(shell)[0]);
  });
  const [field] = fields(shell);
  expect(field!.closest('[style*="display: none"]'), "no hidden row around the field").toBeNull();
  return field!;
}

/** The folder row a field sits under, as `workspace:path`. */
function placeOf(field: HTMLElement): string {
  const workspace = field.closest(".workspace-root-block")!.querySelector(".workspace-root-name")!.textContent;
  const folder = field.closest(".tree-item-wrapper")?.querySelector<HTMLElement>(".tree-item")?.dataset.path ?? "";
  return `${workspace}:${folder}`;
}

function shownRows({ container }: Shell): string[] {
  return [...container.querySelectorAll<HTMLElement>(".tree-item[data-path]")]
    .filter((row) => !row.closest('[style*="display: none"]'))
    .map((row) => row.dataset.path!);
}

function hideSidebar(shell: Shell): void {
  shell.state.setSidebarVisible(false);
  flush();
  expect(shell.container.querySelector(".file-tree")).toBeNull();
}

function typeFilter({ container }: Shell, value: string): HTMLInputElement {
  const filter = container.querySelector<HTMLInputElement>(".file-tree-search")!;
  fireEvent.input(filter, { target: { value } });
  flush();
  return filter;
}

function chevron(shell: Shell, path: string): void {
  const row = shell.container.querySelector<HTMLElement>(`.tree-item[data-path="${path}"]`)!;
  fireEvent.click(row.querySelector(".tree-chevron")!);
  flush();
}

describe("the name field of a new entry with the sidebar hidden", () => {
  for (const [kind, placeholder] of [["file", "name.md"], ["folder", "folder"]] as const) {
    it(`a new ${kind} shows the sidebar and focuses the field in the chosen folder`, async () => {
      const shell = mountShell([ONE(), TWO()]);
      hideSidebar(shell);
      shell.state.setCreatingAt({ parentPath: "docs/guides", rootId: "/two", kind });
      const field = await openField(shell);
      expect(field.placeholder).toBe(placeholder);
      expect(placeOf(field)).toBe("two:docs/guides");
      expect(shell.state.sidebarVisible()).toBe(true);
    });
  }

  it("the sidebar stays after Escape, and nothing is created", async () => {
    const shell = mountShell([ONE(), TWO()]);
    hideSidebar(shell);
    shell.state.setCreatingAt({ parentPath: "", rootId: "/two", kind: "file" });
    const field = await openField(shell);
    expect(placeOf(field)).toBe("two:");
    fireEvent.keyDown(field, { key: "Escape" });
    flush();
    expect(fields(shell)).toHaveLength(0);
    expect(shell.container.querySelector(".file-tree")).not.toBeNull();
    expect(shell.onCreate).not.toHaveBeenCalled();
  });

  it("the sidebar stays after the field loses the focus, and the typed name is created once", async () => {
    const shell = mountShell([ONE(), TWO()]);
    hideSidebar(shell);
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/two", kind: "file" });
    const field = await openField(shell);
    fireEvent.keyDown(field, { key: "i" });
    field.value = "idea.md";
    field.blur();
    flush();
    expect(fields(shell)).toHaveLength(0);
    expect(shell.container.querySelector(".file-tree")).not.toBeNull();
    expect(shell.onCreate.mock.calls).toEqual([["docs", "idea.md", "file", "/two"]]);
  });

  it("closing the field does not show a sidebar hidden meanwhile", async () => {
    const shell = mountShell([ONE()]);
    shell.state.setCreatingAt({ parentPath: "", rootId: "/one", kind: "file" });
    await openField(shell);
    hideSidebar(shell);
    shell.state.setCreatingAt(null);
    flush();
    expect(shell.container.querySelector(".file-tree")).toBeNull();
  });

  it("the tree does not scroll to the open file while the field is open", async () => {
    const shell = mountShell([ONE()]);
    shell.state.setSelectedRootId("/one");
    shell.state.setSelectedFile(DEEP);
    flush();
    await vi.waitFor(() => expect(scrolled).toContain(DEEP.path));
    hideSidebar(shell);
    scrolled = [];
    shell.state.setCreatingAt({ parentPath: "docs/guides", rootId: "/one", kind: "file" });
    await openField(shell);
    expect(scrolled).not.toContain(DEEP.path);
  });

  it("reader mode keeps the sidebar as it was", () => {
    const shell = mountShell([ONE()]);
    hideSidebar(shell);
    shell.state.setReaderMode(true);
    flush();
    shell.state.setCreatingAt({ parentPath: "", rootId: "/one", kind: "file" });
    flush();
    expect(shell.state.sidebarVisible()).toBe(false);
    expect(shell.state.readerMode()).toBe(true);
  });
});

describe("the name field of a new entry where the tree hides its place", () => {
  it("opens the folder and the folders above it, in that workspace only", async () => {
    const shell = mountShell([ONE(), TWO()]);
    expect(shownRows(shell)).toEqual(["docs", "top.md", "docs", "top.md"]);
    shell.state.setCreatingAt({ parentPath: "docs/guides", rootId: "/two", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("two:docs/guides");
    expect(shownRows(shell)).toEqual(["docs", "top.md", "docs", "docs/guides", DEEP.path, "top.md"]);
  });

  it("opens a folder above the open file that was closed by hand", async () => {
    const shell = mountShell([ONE()]);
    shell.state.setSelectedRootId("/one");
    shell.state.setSelectedFile(DEEP);
    flush();
    chevron(shell, "docs");
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
    shell.state.setCreatingAt({ parentPath: "docs/guides", rootId: "/one", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("one:docs/guides");
  });

  it("opens a collapsed workspace and leaves the other one collapsed", async () => {
    const shell = mountShell([ONE(), TWO()]);
    shell.state.toggleRootCollapsed("/one");
    shell.state.toggleRootCollapsed("/two");
    flush();
    expect(shownRows(shell)).toEqual([]);
    shell.state.setCreatingAt({ parentPath: "", rootId: "/two", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("two:");
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
  });

  it("a filter that leaves the folder out shows it while the field is open, and keeps its text", async () => {
    const shell = mountShell([ONE(), TWO()]);
    const filter = typeFilter(shell, "top");
    expect(shownRows(shell)).toEqual(["top.md", "top.md"]);
    shell.state.setCreatingAt({ parentPath: "docs/guides", rootId: "/two", kind: "file" });
    const field = await openField(shell);
    expect(placeOf(field)).toBe("two:docs/guides");
    expect(shownRows(shell)).toEqual(["top.md", "docs", "docs/guides", "top.md"]);
    expect(filter.value).toBe("top");
    fireEvent.keyDown(field, { key: "Escape" });
    flush();
    expect(shownRows(shell)).toEqual(["top.md", "top.md"]);
  });

  it("a filter that matches nothing gives way to the field, and comes back after it", async () => {
    const shell = mountShell([ONE()]);
    typeFilter(shell, "no-such-name");
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
    shell.state.setCreatingAt({ parentPath: "", rootId: "/one", kind: "file" });
    const field = await openField(shell);
    expect(placeOf(field)).toBe("one:");
    fireEvent.keyDown(field, { key: "Escape" });
    flush();
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
  });

  it("a folder the tree leaves out for its file types shows while the field is open", async () => {
    const shell = mountShell([root("/one", [dir("media", [file("media/photo.png")]), file("top.md")])]);
    shell.state.setShowAllDirs(false);
    shell.state.setShowAllFiles(false);
    flush();
    expect(shownRows(shell)).toEqual(["top.md"]);
    shell.state.setCreatingAt({ parentPath: "media", rootId: "/one", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("one:media");
    expect(shownRows(shell)).toEqual(["media", "top.md"]);
  });

  it("a workspace with no files gets the field too", async () => {
    const shell = mountShell([root("/empty", [])]);
    hideSidebar(shell);
    shell.state.setCreatingAt({ parentPath: "", rootId: "/empty", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("empty:");
  });
});
