// MRK-226 — New File and New Folder put their name field on the screen.
//
// The field is a row of the file tree, and the app shell takes the tree off the
// page while the sidebar is hidden. The command, its shortcut and the menus all
// ask for the field through `setCreatingAt` of the app state. These tests make
// the same call on the real state and read the mounted app shell; the keys and
// the palette themselves are in tests/e2e/tauri/create-with-hidden-sidebar.e2e.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { toast } from "@ui-sdk/solid/toast";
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
  toast.dismiss();
  flush();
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

/** Waits for a notice of the app shell with this text. */
async function notice(text: string): Promise<void> {
  await vi.waitFor(() => {
    flush();
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  });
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
    await vi.waitFor(() => {
      flush();
      expect(fields(shell)).toHaveLength(0);
    });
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

  it("reader mode keeps the sidebar as it was, ends the request and says why", async () => {
    const shell = mountShell([ONE()]);
    hideSidebar(shell);
    shell.state.setReaderMode(true);
    flush();
    shell.state.setCreatingAt({ parentPath: "", rootId: "/one", kind: "file" });
    flush();
    expect(shell.state.sidebarVisible()).toBe(false);
    expect(shell.state.readerMode()).toBe(true);
    expect(shell.state.creatingAt()).toBeNull();
    await notice("Reader mode hides the file tree. Leave reader mode to create a file or folder.");
    // Leaving reader mode does not bring the old request back.
    shell.state.setReaderMode(false);
    shell.state.setSidebarVisible(true);
    flush();
    expect(fields(shell)).toHaveLength(0);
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

  it("New File of a collapsed workspace's own menu opens it", async () => {
    const shell = mountShell([ONE()]);
    shell.state.toggleRootCollapsed("/one");
    flush();
    const press = (el: HTMLElement) => {
      fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
      flush();
      fireEvent.click(el);
      flush();
    };
    // The button is made again when its menu is ready, one turn after the page.
    await Promise.resolve();
    flush();
    press(shell.container.querySelector<HTMLElement>(".workspace-root-btn")!);
    press(screen.getByRole("menuitem", { name: "New File" }));
    expect(placeOf(await openField(shell))).toBe("one:");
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

// Review F1 of MRK-226. A request can outlive its field, or never get one: the
// document of a folder the tree does not list still names that folder. What the
// person does on the tree must keep working, as with no request at all.
describe("the tree while a new entry was asked for", () => {
    function workspaceChevron(shell: Shell, name: string): void {
    const header = [...shell.container.querySelectorAll<HTMLElement>(".workspace-root-header")]
      .find((el) => el.querySelector(".workspace-root-name")!.textContent === name)!;
    fireEvent.click(header.querySelector(".tree-chevron")!);
    flush();
  }

  const collapsed = ({ state }: Shell, id: string) => state.rootsList().find((r) => r.id === id)!.collapsed;

  function openFile(shell: Shell, rootId: string, entry: FSEntry): void {
    scrolled = [];
    shell.state.setSelectedRootId(rootId);
    shell.state.setSelectedFile(entry);
    flush();
  }

  /** Asks for a field in a folder the tree does not list. */
  function askUnlisted(shell: Shell): void {
    shell.state.setCreatingAt({ parentPath: ".notes/private", rootId: "/one", kind: "file" });
    flush();
    flush();
    expect(fields(shell)).toHaveLength(0);
    expect(shell.state.creatingAt()).toBeNull();
  }

  const NOT_LISTED =
    "“.notes/private” is not listed in the file tree. Show it in the tree or select another folder, then try again.";

  it("folder not listed: the person reads why, and the request does not open when the folder appears", async () => {
    const shell = mountShell([ONE()]);
    askUnlisted(shell);
    await notice(NOT_LISTED);
    shell.state.updateRootEntries("/one", [
      dir(".notes", [dir(".notes/private", [file(".notes/private/a.md")])]),
      ...ONE().entries,
    ]);
    flush();
    expect(fields(shell)).toHaveLength(0);
  });

  it("folder not listed: a collapsed workspace is left alone, and one the person collapses stays collapsed", () => {
    const shell = mountShell([ONE(), TWO()]);
    workspaceChevron(shell, "one");
    askUnlisted(shell);
    expect(collapsed(shell, "/one")).toBe(true);
    workspaceChevron(shell, "one");
    expect(collapsed(shell, "/one")).toBe(false);
    workspaceChevron(shell, "one");
    expect(collapsed(shell, "/one")).toBe(true);
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
  });

  it("folder not listed: the tree scrolls to another file that opens", async () => {
    const shell = mountShell([ONE()]);
    askUnlisted(shell);
    openFile(shell, "/one", DEEP);
    await vi.waitFor(() => expect(scrolled).toContain(DEEP.path));
  });

  it("folder not listed: a filter with no match shows the empty message", () => {
    const shell = mountShell([ONE()]);
    askUnlisted(shell);
    typeFilter(shell, "no-such-name");
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
    expect(shownRows(shell)).toEqual([]);
  });

  it("folder partly listed: nothing opens and no row is added", () => {
    const shell = mountShell([ONE()]);
    shell.state.setCreatingAt({ parentPath: "docs/.private", rootId: "/one", kind: "file" });
    flush();
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
    typeFilter(shell, "top");
    expect(shownRows(shell)).toEqual(["top.md"]);
  });

  it("workspace closed: the request ends, and the tree scrolls to a file of another workspace", async () => {
    const shell = mountShell([ONE(), TWO()]);
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/two", kind: "file" });
    await openField(shell);
    shell.state.removeRoot("/two");
    flush();
    expect(shell.state.creatingAt()).toBeNull();
    openFile(shell, "/one", DEEP);
    await vi.waitFor(() => expect(scrolled).toContain(DEEP.path));

    // The folder opened again does not bring the field back.
    shell.state.addRoot(TWO());
    flush();
    expect(fields(shell)).toHaveLength(0);
  });

  it("another workspace closed: the field stays", async () => {
    const shell = mountShell([ONE(), TWO()]);
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/two", kind: "file" });
    await openField(shell);
    shell.state.removeRoot("/one");
    flush();
    expect(placeOf(await openField(shell))).toBe("two:docs");
  });

  for (const parentPath of ["", "docs"]) {
    it(`workspace closed: a blur of the leaving field creates nothing (in "${parentPath}")`, async () => {
      const shell = mountShell([ONE(), TWO()]);
      shell.state.setCreatingAt({ parentPath, rootId: "/two", kind: "file" });
      const field = await openField(shell);
      fireEvent.keyDown(field, { key: "i" });
      field.value = "idea.md";
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
      window.addEventListener("error", onError);
      try {
        shell.state.removeRoot("/two");
        flush();
        // Some engines send the blur of a focused field that leaves the page.
        field.dispatchEvent(new FocusEvent("blur"));
        flush();
      } finally {
        window.removeEventListener("error", onError);
      }
      expect(errors).toEqual([]);
      expect(shell.onCreate).not.toHaveBeenCalled();
    });
  }

  it("field untouched: the workspace the person collapses stays collapsed, and the next request opens it", async () => {
    const shell = mountShell([ONE()]);
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind: "file" });
    await openField(shell);
    workspaceChevron(shell, "one");
    expect(collapsed(shell, "/one")).toBe(true);
    expect(fields(shell)).toHaveLength(0);
    // With no field on the screen, a filter with no match says so.
    const filter = typeFilter(shell, "no-such-name");
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
    fireEvent.input(filter, { target: { value: "" } });
    flush();

    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind: "file" });
    expect(placeOf(await openField(shell))).toBe("one:docs");
  });

  it("field untouched: the folder the person closes stays closed, also after the sidebar comes back", async () => {
    const shell = mountShell([ONE()]);
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind: "file" });
    await openField(shell);
    chevron(shell, "docs");
    expect(fields(shell)).toHaveLength(0);
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
    hideSidebar(shell);
    shell.state.setSidebarVisible(true);
    flush();
    expect(shownRows(shell)).toEqual(["docs", "top.md"]);
    openFile(shell, "/one", file("top.md"));
    await vi.waitFor(() => expect(scrolled).toContain("top.md"));
  });

  it("field untouched: closing a folder that only the field kept in the list brings the empty message back", async () => {
    const shell = mountShell([root("/one", [dir("media", [file("media/photo.png")])])]);
    shell.state.setShowAllDirs(false);
    shell.state.setShowAllFiles(false);
    flush();
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
    shell.state.setCreatingAt({ parentPath: "media", rootId: "/one", kind: "file" });
    await openField(shell);
    expect(shell.container.querySelector(".file-tree-empty")).toBeNull();
    chevron(shell, "media");
    expect(shell.container.querySelector(".file-tree-empty")).not.toBeNull();
    expect(shownRows(shell)).toEqual([]);
  });
});
