// MRK-217 and MRK-231 — a refused name stays in its field, with the reason.
//
// New File, New Folder and Rename run in the mounted app shell over the real app
// state. The double is the host: it answers with the sentences the backend and
// the systems write (apps/desktop/src-tauri/src/lib.rs `create_file_impl`,
// `create_dir_impl`, `rename_file_impl`). happy-dom does not lay out: the room of
// the reason and the click under it are in
// tests/e2e/tauri/refused-name-stays-in-field.e2e.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import { switchLocale } from "@markdraw/i18n/solid";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

const file = (path: string): FSEntry => ({ name: path.split("/").pop()!, path, kind: "file" });
const dir = (path: string, children: FSEntry[]): FSEntry => ({ ...file(path), kind: "directory", children });
const docs = (...names: string[]) => dir("docs", ["page.md", ...names].map((name) => file(`docs/${name}`)));
const root = (id: string, entries: FSEntry[]): WorkspaceRoot => ({ id, name: id.slice(1), collapsed: false, entries });

let consoleError: ReturnType<typeof vi.spyOn>;
let escaped: unknown[];
const onEscaped = (event: Event) => {
  escaped.push(event);
  event.preventDefault();
};

beforeEach(() => {
  localStorage.clear();
  escaped = [];
  window.addEventListener("error", onEscaped);
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  // The tree that leaves with a name in its field says so: after that, dismiss.
  cleanup();
  await Promise.resolve();
  toast.dismiss();
  flush();
  switchLocale("en");
  flush();
  window.removeEventListener("error", onEscaped);
  consoleError.mockRestore();
  localStorage.clear();
  expect(escaped).toEqual([]);
});

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    flush();
  }
}

function mountShell() {
  let state!: ReturnType<typeof createAppState>;
  /** What the disk is asked: `folder/name`. Its answer is `disk`. */
  const asked: string[] = [];
  const host = { answer: (): void | Promise<void> => {} };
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
        showFileTreeItemMenu
        showSidebar={state.sidebarVisible() && state.roots().size > 0}
        toolbarFilePath={null}
        toolbarRootName=""
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onLoadFile={vi.fn()}
        onOpenFolder={vi.fn()}
        onCreate={(parentPath, name, kind, rootId) => {
          asked.push(`${kind} ${rootId}/${parentPath}/${name}`);
          return host.answer();
        }}
        onRename={async (entry, rootId, name) => {
          asked.push(`rename ${rootId}/${entry.path} ${name}`);
          await host.answer();
        }}
      />
    );
  });
  state.addRoot(root("/one", [docs(), file("top.md")]));
  state.addRoot(root("/two", [file("other.md")]));
  flush();
  const row = (path: string) => container.querySelector<HTMLElement>(`.tree-item[data-root-id="/one"][data-path="${path}"]`);
  return { asked, container, host, row, state };
}
type Shell = ReturnType<typeof mountShell>;

/** The three uses of the field, all inside `docs` of the first workspace. */
interface Use {
  what: string;
  exists: string;
  asked: (name: string) => string;
  open: (shell: Shell) => void;
  invalid: (name: string) => string;
  selector: string;
}
const create = (kind: "file" | "folder", exists: string): Use => ({
  what: `new ${kind}`,
  exists,
  asked: (name) => `${kind} /one/docs/${name}`,
  open: (shell) => shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind }),
  invalid: (name) => `“${name}” is not a valid path. Between each / use a name other than “..” and without \\ : * ? " < > |`,
  selector: ".tree-create-input",
});
const USES: Use[] = [
  create("file", "file already exists"),
  create("folder", "directory already exists"),
  {
    what: "rename",
    exists: "destination already exists",
    asked: (name) => `rename /one/docs/page.md ${name}`,
    open: (shell) => {
      if (!shell.row("docs/page.md")) {
        fireEvent.click(shell.row("docs")!.querySelector(".tree-chevron")!);
        flush();
      }
      fireEvent.contextMenu(shell.row("docs/page.md")!);
      flush();
      fireEvent.click(screen.getByRole("menuitem", { name: /^Rename/ }));
      flush();
    },
    invalid: (name) => `“${name}” is not a valid name. Use a name other than “..” and without / \\ : * ? " < > |`,
    selector: ".tree-name-editing",
  },
];

const VALID = "good.md";

describe.each(USES)("the name field of a $what", (use) => {
  let shell: Shell;

  const field = () => shell.container.querySelector<HTMLElement>(use.selector);
  const text = () => {
    const el = field();
    return el instanceof HTMLInputElement ? el.value : el?.textContent;
  };
  /** The reason a screen reader ties to the field, null with none. */
  const reason = () => {
    const el = field()!;
    const id = el.getAttribute("aria-describedby");
    expect(el.getAttribute("aria-invalid")).toBe(id ? "true" : null);
    if (!id) return null;
    const note = document.getElementById(id)!;
    expect(note.getAttribute("role")).toBe("alert");
    return note.textContent;
  };
  const notices = () =>
    [...document.querySelectorAll('[data-slot="toast-title"]')].map((el) => el.textContent);
  const errors = (message: string) => () => Promise.reject(new Error(message));

  function type(value: string) {
    const el = field()!;
    if (el instanceof HTMLInputElement) el.value = value;
    else el.textContent = value;
    fireEvent.input(el);
    flush();
  }
  async function press(key: string) {
    fireEvent.keyDown(field()!, { key });
    flush();
    await settle();
  }
  /** Types a name and has the disk refuse it as an existing one. */
  async function refuseExisting() {
    shell.host.answer = errors(use.exists);
    type("taken.md");
    await press("Enter");
    expect(reason()).toBe("“taken.md” already exists here. Type another name.");
  }
  /** A disk that answers when told to. */
  function slowDisk() {
    const gate = Promise.withResolvers<void>();
    shell.host.answer = () => gate.promise;
    return gate;
  }

  beforeEach(async () => {
    shell = mountShell();
    use.open(shell);
    await settle();
    expect(document.activeElement).toBe(field());
  });

  it("takes a name the disk accepts, and closes without a word", async () => {
    type(VALID);
    await press("Enter");
    expect(shell.asked).toEqual([use.asked(VALID)]);
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it.each([
    ["exists", use.exists, "“x.md” already exists here. Type another name."],
    ["exists since the check", "File exists (os error 17)", "“x.md” already exists here. Type another name."],
    ["no permission", "Permission denied (os error 13)", "The system did not allow “x.md” here. Check the permissions of the folder."],
    ["too long", "File name too long (os error 36)", "“x.md” is too long. Type a shorter name."],
    ["refused by the system", "Argumento inválido (os error 22)", "The system does not accept the name “x.md”. Type another name."],
    ["gone", "The file was renamed, moved or deleted before it was saved", "“x.md” is no longer in its place, or is a different file. Nothing was changed."],
    ["another failure", "No space left on device (os error 28)", "“x.md” could not be saved. Check the disk and try again."],
  ])("disk, %s: stays open with the text, the focus and the reason", async (_what, message, expected) => {
    shell.host.answer = errors(message);
    type("x.md");
    await press("Enter");
    expect(shell.asked).toEqual([use.asked("x.md")]);
    expect(text()).toBe("x.md");
    expect(document.activeElement).toBe(field());
    expect(reason()).toBe(expected);
    expect(notices()).toEqual([]);
  });

  it.each([
    "../x.md", "sub/../x.md", "sub/./x.md", "sub/..", "sub//x.md", "/x.md", "sub\\x.md", "sub/a\\x.md", "..",
    "a:b.md", "a*.md", "what?.md", 'a"b.md', "a<b.md", "a>b.md", "a|b.md", "sub/a:b.md",
  ])("%s is refused before the disk is asked", async (name) => {
    type(name);
    await press("Enter");
    expect(shell.asked).toEqual([]);
    expect(text()).toBe(name);
    expect(document.activeElement).toBe(field());
    expect(reason()).toBe(use.invalid(name));
  });

  it("a very long name shows its start and its end in the reason, and stays whole in the field", async () => {
    const name = `${"a".repeat(300)}-end.md`;
    shell.host.answer = errors("File name too long (os error 63)");
    type(name);
    await press("Enter");
    expect(reason()).toBe(`“${"a".repeat(30)}…${"a".repeat(9)}-end.md” is too long. Type a shorter name.`);
    expect(text()).toBe(name);
  });

  it("typing takes the reason away, and the new name is asked for", async () => {
    await refuseExisting();
    type(VALID);
    expect(reason()).toBeNull();
    expect(shell.container.querySelector(".tree-name-refusal")).toBeNull();
    shell.host.answer = () => {};
    await press("Enter");
    expect(shell.asked).toEqual([use.asked("taken.md"), use.asked(VALID)]);
    expect(field()).toBeNull();
  });

  it("a corrected name is asked for by leaving the field", async () => {
    await refuseExisting();
    shell.host.answer = () => {};
    type(VALID);
    field()!.blur();
    await settle();
    expect(shell.asked).toEqual([use.asked("taken.md"), use.asked(VALID)]);
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("Enter on the refused name asks the disk again: it can have changed", async () => {
    await refuseExisting();
    shell.host.answer = () => {};
    await press("Enter");
    expect(shell.asked).toEqual([use.asked("taken.md"), use.asked("taken.md")]);
    expect(field()).toBeNull();
  });

  it("Escape after a refusal closes the field without a message", async () => {
    await refuseExisting();
    await press("Escape");
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
    expect(shell.asked).toHaveLength(1);
  });

  it("an empty name cancels", async () => {
    type("   ");
    await press("Enter");
    expect(field()).toBeNull();
    expect(shell.asked).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it("leaving a refused name keeps it with its reason, gives the focus away and does not ask again", async () => {
    await refuseExisting();
    const filter = shell.container.querySelector<HTMLInputElement>(".file-tree-search")!;
    for (let i = 0; i < 2; i += 1) {
      filter.focus();
      await settle();
      expect(document.activeElement).toBe(filter);
      expect(text()).toBe("taken.md");
      expect(reason()).toContain("already exists");
      field()!.focus();
    }
    expect(shell.asked).toHaveLength(1);
    await press("Escape");
    expect(field()).toBeNull();
  });

  it("leaving with an invalid name keeps it: the reason comes once the press ends", async () => {
    type("a:b.md");
    const other = shell.row("top.md")!;
    fireEvent.pointerDown(other);
    field()!.blur();
    await settle();
    expect(field()!.getAttribute("aria-invalid")).toBe("true");
    expect(shell.container.querySelector(".tree-name-refusal")).toBeNull();
    fireEvent.pointerUp(other);
    await settle();
    expect(reason()).toBe(use.invalid("a:b.md"));
    expect(document.activeElement).not.toBe(field());
    expect(shell.asked).toEqual([]);
  });

  it("a second Enter, and a blur, do not ask twice while the disk works", async () => {
    const disk = slowDisk();
    type(VALID);
    fireEvent.keyDown(field()!, { key: "Enter" });
    fireEvent.keyDown(field()!, { key: "Enter" });
    await press("Enter");
    field()!.blur();
    await settle();
    expect(text()).toBe(VALID);
    disk.resolve();
    await settle();
    expect(shell.asked).toEqual([use.asked(VALID)]);
    expect(field()).toBeNull();
  });

  const readOnly = () => {
    const el = field()!;
    return el instanceof HTMLInputElement ? el.readOnly : el.getAttribute("aria-readonly") === "true";
  };

  it("the name does not change while the disk works, and a late refusal is about the name on the screen", async () => {
    const disk = slowDisk();
    expect(readOnly()).toBe(false);
    type("taken.md");
    await press("Enter");
    expect(readOnly()).toBe(true);
    type("fresh.md");
    expect(text()).toBe("taken.md");
    disk.reject(new Error(use.exists));
    await settle();
    expect([text(), reason()]).toEqual(["taken.md", "“taken.md” already exists here. Type another name."]);
    expect(document.activeElement).toBe(field());
    // The field takes text again, and leaving it asks for the newer name.
    expect(readOnly()).toBe(false);
    shell.host.answer = () => {};
    type("fresh.md");
    expect([text(), reason()]).toEqual(["fresh.md", null]);
    field()!.blur();
    await settle();
    expect(shell.asked).toEqual([use.asked("taken.md"), use.asked("fresh.md")]);
  });

  it("the name does not change while the disk works, so a late success loses no text", async () => {
    const disk = slowDisk();
    type("one.md");
    await press("Enter");
    type("two.md");
    expect(text()).toBe("one.md");
    disk.resolve();
    await settle();
    expect(shell.asked).toEqual([use.asked("one.md")]);
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("Escape while the disk works closes the field, and a late refusal says nothing", async () => {
    const disk = slowDisk();
    type("x.md");
    await press("Enter");
    await press("Escape");
    expect(field()).toBeNull();
    disk.reject(new Error(use.exists));
    await settle();
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("the workspace closes while the disk works: a late refusal is a notice", async () => {
    const disk = slowDisk();
    type("x.md");
    await press("Enter");
    shell.state.removeRoot("/one");
    await settle();
    expect(field()).toBeNull();
    expect(notices()).toEqual([]);
    disk.reject(new Error("Permission denied (os error 13)"));
    await settle();
    expect(notices()).toEqual(["The system did not allow “x.md” here. Check the permissions of the folder."]);
  });

  it("the workspace closes while the disk works: a late success is silent", async () => {
    const disk = slowDisk();
    type("x.md");
    await press("Enter");
    shell.state.removeRoot("/one");
    await settle();
    disk.resolve();
    await settle();
    expect(notices()).toEqual([]);
  });

  const DROPPED = "“taken.md” was not saved: the name field closed.";
  it.each<[string, (state: Shell["state"]) => void]>([
    ["the workspace closes", (state) => state.removeRoot("/one")],
    ["the only workspace closes", (state) => { state.removeRoot("/two"); state.removeRoot("/one"); }],
    ["the sidebar hides", (state) => state.setSidebarVisible(false)],
    ["the folder is deleted outside", (state) => state.updateRootEntries("/one", [file("top.md")])],
  ])("%s with a refused name in the field: the request ends and the name is told", async (_what, change) => {
    await refuseExisting();
    change(shell.state);
    await settle();
    expect(field()).toBeNull();
    expect(shell.state.creatingAt()).toBeNull();
    expect(shell.state.editingPath()).toBeNull();
    expect(notices()).toEqual([DROPPED]);
    shell.state.addRoot(root("/one", [docs(), file("top.md")]));
    shell.state.setSidebarVisible(true);
    await settle();
    expect(shell.row("top.md")).not.toBeNull();
    expect(field()).toBeNull();
  });

  it("a request untouched by the person ends in silence", async () => {
    shell.state.removeRoot("/one");
    await settle();
    expect(shell.state.creatingAt()).toBeNull();
    expect(shell.state.editingPath()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("the tree is read again: the text, the reason and the focus stay", async () => {
    await refuseExisting();
    const before = field();
    shell.state.updateRootEntries("/one", [docs("new.md"), file("top.md")]);
    await settle();
    expect(shell.row("docs/new.md")).not.toBeNull();
    expect(field()).toBe(before);
    expect(text()).toBe("taken.md");
    expect(reason()).toContain("already exists");
    expect(document.activeElement).toBe(field());
    expect(shell.asked).toHaveLength(1);
  });

  it("the tree is read again after the person left: the focus stays where it is", async () => {
    await refuseExisting();
    const filter = shell.container.querySelector<HTMLInputElement>(".file-tree-search")!;
    filter.focus();
    await settle();
    shell.state.updateRootEntries("/one", [docs("new.md"), file("top.md")]);
    await settle();
    expect(text()).toBe("taken.md");
    expect(document.activeElement).toBe(filter);
  });

  it("the filter changes: the text and the reason stay", async () => {
    await refuseExisting();
    const filter = shell.container.querySelector<HTMLInputElement>(".file-tree-search")!;
    for (const value of ["top", ""]) {
      fireEvent.input(filter, { target: { value } });
      await settle();
      expect(text()).toBe("taken.md");
      expect(reason()).toContain("already exists");
    }
  });

  it("the reason follows the language", async () => {
    await refuseExisting();
    switchLocale("pt-BR");
    flush();
    expect(reason()).toBe("“taken.md” já existe aqui. Digite outro nome.");
    switchLocale("es");
    flush();
    expect(reason()).toBe("“taken.md” ya existe aquí. Escribe otro nombre.");
    expect(text()).toBe("taken.md");
  });

  it.each([true, false])("a name that differs only in case is for the disk to judge (accepted: %s)", async (accepted) => {
    shell.host.answer = accepted ? () => {} : errors(use.exists);
    type("PAGE.md");
    await press("Enter");
    expect(shell.asked).toEqual([use.asked("PAGE.md")]);
    if (accepted) expect(field()).toBeNull();
    else expect(reason()).toBe("“PAGE.md” already exists here. Type another name.");
  });
});

describe.each(USES.slice(0, 2))("a path in the name field of a $what", (use) => {
  async function enter(shell: Shell, path: string) {
    const field = shell.container.querySelector<HTMLInputElement>(use.selector)!;
    fireEvent.input(field, { target: { value: path } });
    fireEvent.keyDown(field, { key: "Enter" });
    await settle();
  }
  const shown = (shell: Shell) => ({
    text: shell.container.querySelector<HTMLInputElement>(use.selector)?.value,
    reason: shell.container.querySelector(".tree-name-refusal")?.textContent,
  });

  it.each(["notes/today.md", "a/b/c.md", "notes/"])("%s goes to the disk whole, and the field closes", async (path) => {
    const shell = mountShell();
    use.open(shell);
    await settle();
    await enter(shell, path);
    expect(shell.asked).toEqual([use.asked(path)]);
    expect(shown(shell)).toEqual({ text: undefined, reason: undefined });
  });

  it.each([
    [use.exists, "“page.md/x.md” already exists here. Type another name."],
    ["File exists (os error 17)", "A name in “page.md/x.md” already belongs to a file. Type another path."],
    ["Not a directory (os error 20)", "A name in “page.md/x.md” already belongs to a file. Type another path."],
    ["destination escapes workspace root", "“page.md/x.md” leads to a folder outside this workspace. Type another path."],
    ["Permission denied (os error 13)", "The system did not allow “page.md/x.md” here. Check the permissions of the folder."],
  ])("refused by the disk with %s: the whole path stays, with the focus", async (message, reason) => {
    const shell = mountShell();
    use.open(shell);
    await settle();
    shell.host.answer = () => Promise.reject(new Error(message));
    await enter(shell, "page.md/x.md");
    expect(shown(shell)).toEqual({ text: "page.md/x.md", reason });
    expect(document.activeElement).toBe(shell.container.querySelector(use.selector));
  });

  it("the reasons of a path follow the language", async () => {
    const shell = mountShell();
    use.open(shell);
    await settle();
    await enter(shell, "a//b");
    const said = (locale: "pt-BR" | "es") => {
      switchLocale(locale);
      flush();
      return shown(shell).reason;
    };
    expect(said("pt-BR")).toBe("“a//b” não é um caminho válido. Entre cada / use um nome diferente de “..” e sem \\ : * ? \" < > |");
    expect(said("es")).toBe("“a//b” no es una ruta válida. Entre cada / usa un nombre distinto de “..” y sin \\ : * ? \" < > |");
    shell.host.answer = () => Promise.reject(new Error("Not a directory (os error 20)"));
    await enter(shell, "a/b");
    expect(said("pt-BR")).toBe("Um nome em “a/b” já pertence a um arquivo. Digite outro caminho.");
    expect(said("es")).toBe("Un nombre en “a/b” ya pertenece a un archivo. Escribe otra ruta.");
  });
});

describe("a second request while the first is on the disk", () => {
  it.each(["file", "folder"] as const)("the first new %s, once created, leaves the second field open", async (kind) => {
    const shell = mountShell();
    const disk = Promise.withResolvers<void>();
    shell.host.answer = () => disk.promise;
    const field = () => shell.container.querySelector<HTMLInputElement>(".tree-create-input");
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind });
    await settle();
    fireEvent.input(field()!, { target: { value: "first" } });
    fireEvent.keyDown(field()!, { key: "Enter" });
    await settle();
    shell.state.setCreatingAt({ parentPath: "", rootId: "/one", kind });
    await settle();
    fireEvent.input(field()!, { target: { value: "second" } });
    disk.resolve();
    await settle();
    expect(field()?.value).toBe("second");
    expect(document.activeElement).toBe(field());
    expect(shell.asked).toEqual([`${kind} /one/docs/first`]);
  });
});

describe("a rename in the shell", () => {
  const rename = USES[2]!;
  const field = (shell: Shell) => shell.container.querySelector<HTMLElement>(rename.selector);

  async function renameTo(shell: Shell, name: string) {
    rename.open(shell);
    await settle();
    field(shell)!.textContent = name;
    fireEvent.input(field(shell)!);
    fireEvent.keyDown(field(shell)!, { key: "Enter" });
    await settle();
  }

  it("F2 again on the refused row keeps the text and the reason, and takes the focus back", async () => {
    const shell = mountShell();
    shell.host.answer = () => Promise.reject(new Error("destination already exists"));
    await renameTo(shell, "taken.md");
    const nav = shell.container.querySelector<HTMLElement>("nav.file-tree")!;
    nav.focus();
    await settle();
    const press = (key: string) => {
      fireEvent.keyDown(nav, { key });
      flush();
    };
    const marked = () => nav.querySelector<HTMLElement>(".tree-item.focused")?.dataset.path;
    press("Home");
    for (let i = 0; i < 6 && marked() !== "docs/page.md"; i += 1) press("ArrowDown");
    expect(marked()).toBe("docs/page.md");
    press("F2");
    await settle();
    expect(field(shell)?.textContent).toBe("taken.md");
    expect(document.activeElement).toBe(field(shell));
    expect(shell.container.querySelector(".tree-name-refusal")!.textContent).toContain("“taken.md” already exists");
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(0);
  });

  it("text that would change the name is stopped only while the disk works", async () => {
    const shell = mountShell();
    const disk = Promise.withResolvers<void>();
    shell.host.answer = () => disk.promise;
    const typing = () => {
      const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, data: "x" });
      field(shell)!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    rename.open(shell);
    await settle();
    expect(typing()).toBe(false);
    field(shell)!.textContent = "taken.md";
    fireEvent.keyDown(field(shell)!, { key: "Enter" });
    await settle();
    expect(typing()).toBe(true);
    disk.reject(new Error("destination already exists"));
    await settle();
    expect(typing()).toBe(false);
  });
});

describe("a path in a rename", () => {
  it.each(["sub/x.md", "sub/"])("%s is refused: it would move the file", async (path) => {
    const rename = USES[2]!;
    const shell = mountShell();
    rename.open(shell);
    await settle();
    const field = shell.container.querySelector<HTMLElement>(rename.selector)!;
    field.textContent = path;
    fireEvent.input(field);
    fireEvent.keyDown(field, { key: "Enter" });
    await settle();
    expect(shell.asked).toEqual([]);
    expect(field.textContent).toBe(path);
    expect(document.activeElement).toBe(field);
    expect(shell.container.querySelector(".tree-name-refusal")!.textContent).toBe(rename.invalid(path));
  });
});

describe("a request for a new entry that loses its place", () => {
  const fields = (shell: Shell) => shell.container.querySelectorAll(".tree-create-input");
  const notices = () =>
    [...document.querySelectorAll('[data-slot="toast-title"]')].map((el) => el.textContent);

  async function openWith(name: string) {
    const shell = mountShell();
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind: "file" });
    await settle();
    fireEvent.input(fields(shell)[0]!, { target: { value: name } });
    flush();
    return shell;
  }

  it.each<[string, (shell: Shell) => void, (shell: Shell) => void]>([
    ["the sidebar hides", ({ state }) => state.setSidebarVisible(false), ({ state }) => state.setSidebarVisible(true)],
    ["reader mode starts", ({ state }) => state.setReaderMode(true), ({ state }) => state.setReaderMode(false)],
    ["its workspace is collapsed", ({ state }) => state.toggleRootCollapsed("/one"), ({ state }) => state.toggleRootCollapsed("/one")],
    [
      "its folder is closed",
      (shell) => { fireEvent.click(shell.row("docs")!.querySelector(".tree-chevron")!); },
      (shell) => { fireEvent.click(shell.row("docs")!.querySelector(".tree-chevron")!); },
    ],
  ])("%s: it ends, the typed name is told, and it does not come back", async (_what, away, back) => {
    const shell = await openWith("idea.md");
    away(shell);
    await settle();
    expect(shell.state.creatingAt()).toBeNull();
    expect(notices()).toEqual(["“idea.md” was not saved: the name field closed."]);
    back(shell);
    await settle();
    expect(fields(shell)).toHaveLength(0);
    expect(shell.asked).toEqual([]);
  });

  it("another request takes the place of a refused one: a new empty field, and the old name is told", async () => {
    const shell = await openWith("a:b.md");
    fireEvent.keyDown(fields(shell)[0]!, { key: "Enter" });
    await settle();
    shell.state.setCreatingAt({ parentPath: "docs", rootId: "/one", kind: "folder" });
    await settle();
    expect(fields(shell)).toHaveLength(1);
    const field = fields(shell)[0] as HTMLInputElement;
    expect([field.value, field.placeholder]).toEqual(["", "folder"]);
    expect(document.activeElement).toBe(field);
    expect(shell.container.querySelector(".tree-name-refusal")).toBeNull();
    expect(notices()).toEqual(["“a:b.md” was not saved: the name field closed."]);
  });
});
