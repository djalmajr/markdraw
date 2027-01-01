import { createSignal, flush } from "solid-js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { SHORTCUTS } from "@markdraw/core/keyboard-shortcuts.ts";
import { ANSWERS_BEHIND_THE_VIEWER } from "./palette-focus.tsx";
import { pressFrame } from "../lib/frame-press.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/** What changes the document, the tabs or the panes, or takes the keyboard to a panel. */
const DO_NOTHING_BEHIND_THE_VIEWER = new Set([
  "file.openFolder",
  "tab.new",
  "tab.close",
  "tab.reopen",
  "tab.next",
  "tab.prev",
  "view.splitEditor",
  "view.toggleReaderMode",
  "ai.inlineAction",
  "ai.openChat",
]);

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
        <div class="content-panels">
          <div class="content doc-body" role="document" aria-label="Empty pane" tabindex={-1} data-testid="document">
            text
            {options.names && (
              <>
                <div class="quick-open-backdrop"><button type="button">Called as a palette</button></div>
                <ul role="menu" aria-labelledby="opener"><li><button type="button">Called as a menu</button></li></ul>
              </>
            )}
          </div>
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

  it("the help takes the keyboard, and the backdrop gives it back or goes to the field pressed", async () => {
    const [open, setOpen] = createSignal(false);
    app();
    render(() => <ShortcutsHelp open={open()} onClose={() => setOpen(false)} />);
    opener().focus();
    setOpen(true);
    flush();
    // The keyboard is where the help is read, on the part that scrolls.
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".shortcuts-help-body")));
    // Tab goes round inside the help: its body is the only stop.
    const body = () => document.querySelector<HTMLElement>(".shortcuts-help-body")!;
    expect(fireEvent.keyDown(body(), { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(body());
    expect(fireEvent.keyDown(body(), { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(body());
    // A press on its title leaves the focus with nobody.
    body().blur();
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(body());
    expect(pressOver(screen.getByTestId("document"))).toBe(false);
    expect(document.querySelector(".shortcuts-help-backdrop")).toBeNull();
    expect(document.activeElement).toBe(opener());
    setOpen(true);
    flush();
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".shortcuts-help-body")));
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

describe("Tab inside an open palette", () => {
  it.each(["command", "quick"] as const)(
    "goes round even when the palette has only its field: %s",
    async (which) => {
      const { show } = app();
      await show(which);
      // The field is the only stop: the page behind is never reached, in either direction.
      expect(fireEvent.keyDown(field(), { key: "Tab" })).toBe(false);
      expect(document.activeElement).toBe(field());
      expect(fireEvent.keyDown(field(), { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(field());
    },
  );

  it("goes round the field and the button that joined it", async () => {
    const { show } = app();
    await show("quick");
    type("x");
    const clear = screen.getByRole("button", { name: "Clear search" });
    // Between the two stops the key is left to the browser.
    expect(fireEvent.keyDown(field(), { key: "Tab" })).toBe(true);
    clear.focus();
    expect(fireEvent.keyDown(clear, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(field());
    expect(fireEvent.keyDown(field(), { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(clear);
  });
});

describe("Tab with the focus on nothing, as after a press on an empty place of the palette", () => {
  const nowhere = () => (document.activeElement as HTMLElement | null)?.blur();

  it.each(["command", "quick"] as const)("goes to the field, and not to the page behind: %s", async (which) => {
    const { show } = app();
    for (const shiftKey of [false, true]) {
      await show(which);
      nowhere();
      expect(fireEvent.keyDown(document.body, { key: "Tab", shiftKey })).toBe(false);
      expect(document.activeElement).toBe(field());
    }
  });

  it("stays out of the way of a question that opened over the palette", async () => {
    const { show } = app();
    await show("quick");
    nowhere();
    const question = document.body.appendChild(document.createElement("div"));
    question.setAttribute("role", "alertdialog");
    try {
      expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(true);
      expect(document.activeElement).toBe(document.body);
    } finally {
      question.remove();
    }
  });
});

describe("a Tab that is not for the palette", () => {
  it.each([
    ["Ctrl+Tab", { ctrlKey: true }],
    ["Alt+Tab", { altKey: true }],
    ["Meta+Tab", { metaKey: true }],
    ["the Tab of an input method that composes", { isComposing: true }],
    ["the Tab of an input method that just ended, at keyCode 229", { keyCode: 229 }],
  ])("is left alone: %s", async (_what, init) => {
    const { show } = app();
    await show("quick");
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(field(), { key: "Tab", shiftKey, ...init })).toBe(true);
      expect(document.activeElement).toBe(field());
    }
  });
});

describe("the document that gets the keyboard names itself", () => {
  it("the area of a pane with no editor says the pane is empty", async () => {
    const { show } = app({ editor: false });
    (document.activeElement as HTMLElement | null)?.blur();
    await show("quick");
    press("Escape");
    const doc = screen.getByTestId("document");
    expect(document.activeElement).toBe(doc);
    expect(doc.getAttribute("role")).toBe("document");
    expect(doc.getAttribute("aria-label")).toBe("Empty pane");
  });
});

describe("the sign of the focus", () => {
  const css = readFileSync(join(import.meta.dirname, "../styles/index.css"), "utf8");
  /** In the app, the area that scrolls holds the article and is not the article. */
  function area(): HTMLElement {
    const target = screen.getByTestId("document");
    target.classList.remove("doc-body");
    return target;
  }
  /** The parts that the style draws the sign on now. */
  function shown(): string[] {
    const rules = Array.from(css.matchAll(/([^{}]*\[data-keyboard-focus\][^{}]*)\{[^}]*1px solid hsl\(var\(--ring\)\)/g), (rule) => rule[1]!);
    expect(rules).toHaveLength(2);
    return rules.flatMap((rule) => Array.from(document.querySelectorAll(rule.replaceAll("::after", "")), (el) => el.className));
  }

  it("a pane that gets the keyboard shows it after a key, also after a click, until the next click", () => {
    app({ editor: false });
    const target = area();
    const manager = { panes: () => [{ focusTarget: () => target }], setActivePane: () => {} } as unknown as PaneManager;
    fireEvent.pointerDown(target);
    focusPane(manager, 0);
    expect(document.activeElement).toBe(target);
    expect(shown()).toEqual([]);
    for (let again = 0; again < 2; again += 1) {
      fireEvent.keyDown(target, { key: "Control" });
      expect(shown()).toEqual([]);
      focusPane(manager, 0);
      expect(shown()).toEqual(["content-panels"]);
      fireEvent.pointerDown(target);
      expect(document.activeElement).toBe(target);
      expect(shown()).toEqual([]);
    }
  });

  it("a press inside a drawing or a page of HTML takes it away too", () => {
    app({ editor: false });
    const target = area();
    const manager = { panes: () => [{ focusTarget: () => target }], setActivePane: () => {} } as unknown as PaneManager;
    const frame = document.querySelector(".content-panels")!.appendChild(document.createElement("iframe"));
    fireEvent.keyDown(target, { key: "Control" });
    focusPane(manager, 0);
    expect(shown()).toEqual(["content-panels"]);
    pressFrame(frame);
    expect(shown()).toEqual([]);
    target.blur();
    focusPane(manager, 0);
    expect(shown()).toEqual([]);
  });

  it("is a layer that takes no click, and is not drawn on paper", () => {
    const sign = css.match(/\n@media screen \{\n([^]*?)\n\}\n/)?.[1];
    expect(sign?.match(/data-keyboard-focus/g)).toHaveLength(css.match(/data-keyboard-focus/g)!.length);
    const layer = sign!.match(/::after \{([^}]*)\}/)![1]!;
    for (const line of ["position: absolute;", "inset: 0;", "pointer-events: none;"]) expect(layer).toContain(line);
  });

  it("an empty pane shows it too, and not when the keyboard is elsewhere", () => {
    app({ editor: false });
    const target = document.querySelector<HTMLElement>(".content-panels")!;
    target.tabIndex = -1;
    const manager = { panes: () => [{ focusTarget: () => target }], setActivePane: () => {} } as unknown as PaneManager;
    fireEvent.keyDown(document.body, { key: "Control" });
    focusPane(manager, 0);
    expect(shown()).toEqual(["content-panels"]);
    opener().focus();
    expect(shown()).toEqual([]);
    focusPane(manager, 0);
    expect(shown()).toEqual(["content-panels"]);
    fireEvent.pointerDown(target);
    expect(document.activeElement).toBe(target);
    expect(shown()).toEqual([]);
  });

  it("the help shows it when a key opened it, and not when a click did", async () => {
    const [open, setOpen] = createSignal(false);
    app();
    render(() => <ShortcutsHelp open={open()} onClose={() => setOpen(false)} />);
    for (const key of [false, true]) {
      if (key) fireEvent.keyDown(opener(), { key: "/", ctrlKey: true });
      else fireEvent.pointerDown(opener());
      setOpen(true);
      flush();
      await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".shortcuts-help-body")));
      expect(shown()).toEqual(key ? [document.querySelector(".shortcuts-help-panel")!.className] : []);
      setOpen(false);
      flush();
    }
  });

  it("the document shows it when a key closed what was over it", async () => {
    const { show } = app({ editor: false });
    const target = area();
    (document.activeElement as HTMLElement | null)?.blur();
    await show("quick");
    press("Escape");
    expect(document.activeElement).toBe(target);
    expect(shown()).toEqual(["content-panels"]);
  });
});

describe("behind a viewer, the catalog takes a position", () => {
  // A command made tomorrow that is in neither list must show up here: it
  // would act behind a viewer without anyone having said it may.
  it.each(SHORTCUTS.map((s) => s.id))("%s answers or does nothing, never neither", (id) => {
    const answers = ANSWERS_BEHIND_THE_VIEWER.has(id);
    const nothing = DO_NOTHING_BEHIND_THE_VIEWER.has(id);
    expect(answers && nothing, `${id} in both lists`).toBe(false);
    expect(answers || nothing, `${id} in neither list`).toBe(true);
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

