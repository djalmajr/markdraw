import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { Command } from "@markdraw/core/command-palette.ts";
import { AboutDialog } from "./about-dialog.tsx";
import { CommandPalette } from "./command-palette.tsx";
import { FindInFiles } from "./find-in-files.tsx";
import { QuickOpen } from "./quick-open.tsx";
import { focusPane } from "./pane-focus.ts";
import type { PaneManager } from "../composables/create-pane-manager.ts";
import { ShortcutsHelp } from "./shortcuts-help.tsx";
import { UpdateAvailableDialog } from "./update-available-dialog.tsx";
import { SettingsDialog } from "./settings-dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

afterEach(cleanup);

const FILE = { rootId: "r", rootName: "root", path: "a.md", name: "a.md", parentDir: "" };

/** The overlays of the app over a window with a button, an editor and a document. */
function app(options: { editor?: boolean; names?: boolean; run?: () => void } = {}) {
  const [open, setOpen] = createSignal<"command" | "quick" | "find" | "about" | "settings" | null>(null);
  const [button, setButton] = createSignal(true);
  const commands: Command[] = [
    { id: "about", group: "Help", title: "About it", run: () => void setOpen("about") },
    { id: "settings", group: "Help", title: "Settings it", run: () => void setOpen("settings") },
    { id: "run", group: "Help", title: "Run it", run: () => options.run?.() },
  ];
  const close = () => void setOpen(null);
  const view = render(() => (
    <>
      {button() && <button type="button" id="opener">Opener</button>}
      <DropdownMenu>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setOpen("about")}>About Markdraw</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <input aria-label="Chat" />
      <div class="pane-view"><div class="cm-content" tabindex="0" data-testid="other-editor" /></div>
      <div class="pane-view pane-view-active">
        {options.editor !== false && <div class="cm-content" tabindex="0" data-testid="editor" />}
        <div class="doc-body" data-testid="document">
          text
          {options.names && (
            <>
              <div class="quick-open-backdrop"><button type="button">Called as a palette</button></div>
              <ul role="menu" aria-labelledby="opener"><li><button type="button">Called as a menu</button></li></ul>
            </>
          )}
        </div>
      </div>
      <CommandPalette open={open() === "command"} commands={commands} onClose={close} />
      <QuickOpen open={open() === "quick"} files={[FILE]} onSelect={close} onClose={close} />
      <FindInFiles
        open={open() === "find"}
        rootId="r"
        search={async () => [{ path: "a.md", line_number: 1, line_text: "x", column_start: 0, column_end: 1 }]}
        onSelect={close}
        onClose={close}
      />
      <AboutDialog open={open() === "about"} version="1.0.0" onClose={close} />
      {open() === "settings" && (
        <SettingsDialog
          open
          onClose={close}
          aiProviders={[]}
          selectedModel={null}
          indexingTier="lite"
          onTierChange={() => {}}
          onListModels={async () => []}
          onSaveProvider={() => {}}
        />
      )}
    </>
  ));
  const show = async (which: "command" | "quick" | "find") => {
    setOpen(which);
    flush();
    await waitFor(() => expect(field()).toBe(document.activeElement));
  };
  const openDialog = (which: "about" | "settings") => {
    setOpen(which);
    flush();
  };
  return { ...view, show, setButton, openDialog };
}
const field = () => document.querySelector(".quick-open-input") as HTMLInputElement;
const press = (key: string, target: Element = document.activeElement!) => {
  fireEvent.keyDown(target, { key });
  flush();
};
const opener = () => screen.getByRole("button", { name: "Opener" });
const type = (value: string) => {
  fireEvent.input(field(), { target: { value } });
  flush();
};

describe("the focus after a palette", () => {
  it.each(["command", "quick", "find"] as const)("Escape gives it back to the element that had it: %s", async (which) => {
    const { show } = app();
    opener().focus();
    await show(which);
    press("Escape");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener());
  });

  it("a choice gives it back too: a file and a match", async () => {
    const { show } = app();
    opener().focus();
    await show("quick");
    press("Enter");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener());
    await show("find");
    type("x");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    press("Enter");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener());
  });

  it("a command starts with the focus back where it was", async () => {
    const seen: (Element | null)[] = [];
    const { show } = app({ run: () => seen.push(document.activeElement) });
    opener().focus();
    await show("command");
    type("Run it");
    press("Enter");
    expect(seen).toEqual([opener()]);
    expect(document.activeElement).toBe(opener());
  });

  it("a command that moves the focus keeps it", async () => {
    const { show } = app({ run: () => screen.getByRole("textbox", { name: "Chat" }).focus() });
    opener().focus();
    await show("command");
    type("Run it");
    press("Enter");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Chat" }));
  });

  it("goes to the editor of the active pane when the element is gone", async () => {
    const { show, setButton } = app();
    opener().focus();
    await show("quick");
    setButton(false);
    flush();
    press("Escape");
    expect(document.activeElement).toBe(screen.getByTestId("editor"));
  });

  it("goes to the document when nothing had it and there is no editor", async () => {
    const { show } = app({ editor: false });
    (document.activeElement as HTMLElement | null)?.blur();
    await show("quick");
    press("Escape");
    expect(document.activeElement).toBe(screen.getByTestId("document"));
  });

  it("a palette opened over another one goes back to where the first one came from", async () => {
    const { show } = app();
    opener().focus();
    await show("quick");
    await show("command");
    press("Escape");
    expect(document.activeElement).toBe(opener());
  });
});

describe("with a document that has the names of the app", () => {
  it.each(["Called as a palette", "Called as a menu"])("a palette goes back to the button that had the focus: %s", async (name) => {
    const { show } = app({ names: true });
    const button = screen.getByRole("button", { name });
    button.focus();
    await show("quick");
    press("Escape");
    expect(document.activeElement).toBe(button);
  });

  it("a palette that closes leaves the focus where the person put it meanwhile", async () => {
    const { show } = app({ names: true });
    opener().focus();
    await show("quick");
    const input = field();
    screen.getByRole("button", { name: "Called as a palette" }).focus();
    press("Escape", input);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Called as a palette" }));
  });
});

describe("a press outside a palette", () => {
  const under = Object.getOwnPropertyDescriptor(Document.prototype, "elementsFromPoint");
  afterEach(() => {
    if (under) Object.defineProperty(document, "elementsFromPoint", under);
    else Reflect.deleteProperty(document, "elementsFromPoint");
  });
  /** Presses the backdrop over `below`; false when the browser may not move the focus. */
  function pressOver(below: Element): boolean {
    const backdrop = document.querySelector(".quick-open-backdrop, .shortcuts-help-backdrop")!;
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [backdrop, below, document.body] });
    const kept = fireEvent.mouseDown(backdrop, { button: 0 });
    flush();
    return kept;
  }

  it.each(["command", "quick", "find"] as const)("goes back to where Escape goes: %s", async (which) => {
    const { show } = app();
    opener().focus();
    await show(which);
    expect(pressOver(screen.getByTestId("document"))).toBe(false);
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener());
  });

  it.each(["command", "quick", "find"] as const)("goes to the field that was pressed: %s", async (which) => {
    const { show } = app();
    opener().focus();
    await show(which);
    pressOver(screen.getByRole("textbox", { name: "Chat" }));
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Chat" }));
  });

  it("the help keeps the focus where it was, or gives it to the field that was pressed", () => {
    const [open, setOpen] = createSignal(true);
    app();
    render(() => <ShortcutsHelp open={open()} onClose={() => setOpen(false)} />);
    opener().focus();
    expect(pressOver(screen.getByTestId("document"))).toBe(false);
    expect(document.querySelector(".shortcuts-help-backdrop")).toBeNull();
    expect(document.activeElement).toBe(opener());
    setOpen(true);
    flush();
    pressOver(screen.getByRole("textbox", { name: "Chat" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Chat" }));
  });
});

describe("the focus after a dialog", () => {
  const closeDialog = async () => {
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    press("Escape");
  };

  it.each(["About it", "Settings it"])("opened by a command: %s", async (command) => {
    const { show } = app();
    opener().focus();
    await show("command");
    type(command);
    press("Enter");
    await closeDialog();
    await waitFor(() => expect(document.activeElement).toBe(opener()));
  });

  it("About opened by a menu goes back to the button of the menu", async () => {
    app();
    const trigger = screen.getByRole("button", { name: "Menu" });
    trigger.focus();
    fireEvent.click(trigger);
    flush();
    const item = await screen.findByRole("menuitem", { name: "About Markdraw" });
    item.focus();
    fireEvent.click(item);
    flush();
    await closeDialog();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("About goes to the editor when nothing had the focus", async () => {
    const { show } = app();
    (document.activeElement as HTMLElement | null)?.blur();
    await show("command");
    type("About it");
    press("Enter");
    await closeDialog();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("editor")));
  });
});

describe("the focus after the notice of an update", () => {
  it.each([true, false])("a pane was asked for: %s", async (asked) => {
    const [open, setOpen] = createSignal(false);
    app();
    render(() => (
      <UpdateAvailableDialog open={open()} version="2" currentVersion="1" onInstall={() => {}} onDismiss={() => setOpen(false)} />
    ));
    opener().focus();
    setOpen(true);
    flush();
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    const other = screen.getByTestId("other-editor");
    const panes = [{ focusTarget: () => other }];
    if (asked) focusPane({ panes: () => panes, setActivePane: () => {} } as unknown as PaneManager, 0);
    expect(dialog.contains(document.activeElement)).toBe(true);
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(asked ? other : opener()));
  });
});

describe("the focus after a dialog that no control of the page opened", () => {
  it.each(["about", "settings"] as const)("goes to the editor: %s", async (which) => {
    const { openDialog } = app();
    (document.activeElement as HTMLElement | null)?.blur();
    openDialog(which);
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    press("Escape");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("editor")));
  });
});

describe("Clear search", () => {
  it.each(["quick", "find"] as const)("answers to the keyboard and the field keeps the focus: %s", async (which) => {
    const { show } = app();
    await show(which);
    type("zzz");
    const clear = screen.getByRole("button", { name: "Clear search" });
    clear.focus();
    for (const key of ["Enter", " "]) expect(fireEvent.keyDown(clear, { key })).toBe(true);
    // What the browser sends for both keys.
    fireEvent.click(clear, { detail: 0 });
    flush();
    expect(field().value).toBe("");
    expect(document.activeElement).toBe(field());
  });
});

