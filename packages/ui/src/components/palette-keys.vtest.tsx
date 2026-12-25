import { readFileSync } from "node:fs";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import type { Command } from "@markdraw/core/command-palette.ts";
import { CommandPalette } from "./command-palette.tsx";
import { commandKeys } from "./palette-keys.tsx";
import { SelectionPopover } from "./selection-popover.tsx";
import { SettingsDialog } from "./settings-dialog.tsx";
import { ShortcutsHelp } from "./shortcuts-help.tsx";

const forget = () => localStorage.removeItem("markdraw-keybindings");
beforeEach(forget);
afterEach(() => {
  cleanup();
  forget();
});

const COMMANDS: Command[] = [
  { id: "ai.openChat", group: "AI", title: "Chat it", shortcut: commandKeys("ai.openChat"), run: () => {} },
  { id: "help.shortcuts", group: "Help", title: "Help it", shortcut: commandKeys("help.shortcuts"), run: () => {} },
  { id: "tree.newFile", group: "File", title: "New it", shortcut: commandKeys("tree.newFile"), run: () => {} },
];

/** One window: what is mounted stays mounted while Settings records. */
function app() {
  const [open, setOpen] = createSignal<"help" | "palette" | "settings" | null>(null);
  const close = () => void setOpen(null);
  render(() => (
    <>
      <SelectionPopover info={{ left: 0, bottom: 0 }} onAddToChat={() => {}} />
      <ShortcutsHelp open={open() === "help"} platform="other" onClose={close} />
      <CommandPalette open={open() === "palette"} platform="other" commands={COMMANDS} onClose={close} />
      <SettingsDialog
        open={open() === "settings"}
        initialSection="keybindings"
        platform="other"
        onClose={close}
        aiProviders={[]}
        selectedModel={null}
        indexingTier="lite"
        onTierChange={() => {}}
        onListModels={async () => []}
        onSaveProvider={() => {}}
      />
    </>
  ));
  const show = (which: "help" | "palette" | "settings" | null) => {
    setOpen(which);
    flush();
  };
  const click = (name: string | RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
    flush();
  };
  return {
    show,
    record(command: string, letter: string) {
      click(new RegExp(`^${command} `));
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: letter, code: `Key${letter.toUpperCase()}`, ctrlKey: true, bubbles: true, cancelable: true,
      }));
      flush();
    },
    click,
    help(command: string) {
      show("help");
      const row = screen.getByText(command, { selector: ".shortcuts-help-desc" }).closest("li")!;
      return [...row.querySelectorAll("kbd")].map((key) => key.textContent).join("+");
    },
    palette(title: string) {
      show("palette");
      const row = screen.getByText(title).closest('[role="option"]')!;
      return row.querySelector(".command-palette-shortcut")?.textContent ?? null;
    },
    popover: () => document.querySelector(".selection-popover-kbd")?.textContent ?? null,
  };
}

describe("the keys in force", () => {
  it("the help and the palette show what was recorded, and nothing for a command that lost its keys", () => {
    const { click, help, palette, record, show } = app();
    expect(help("Open AI chat")).toBe("Ctrl+L");
    expect(palette("Chat it")).toBe("Ctrl+L");
    expect(palette("Help it")).toBe("Ctrl+/");

    show("settings");
    record("Show keyboard shortcuts", "l");
    click("Use here Show keyboard shortcuts");

    expect(help("Show keyboard shortcuts")).toBe("Ctrl+L");
    expect(help("Open AI chat")).toBe("");
    expect(palette("Help it")).toBe("Ctrl+L");
    expect(palette("Chat it")).toBeNull();

    show("settings");
    click("Reset to default Show keyboard shortcuts");
    expect(help("Show keyboard shortcuts")).toBe("Ctrl+/");
    expect(palette("Help it")).toBe("Ctrl+/");
  });

  it("shows the keys of a command that cannot be recorded", () => {
    expect(app().palette("New it")).toBe("Ctrl+N");
  });

  it("the hint on a selection follows a change while it is on the screen", () => {
    const { click, popover, record, show } = app();
    expect(popover()).toBe("Ctrl+I");
    show("settings");
    record("Add Selection to Chat", "j");
    expect(popover()).toBe("Ctrl+J");
    record("Show keyboard shortcuts", "j");
    click("Use here Show keyboard shortcuts");
    expect(popover()).toBeNull();
  });

  it("no command of the app writes its keys by hand", () => {
    const source = readFileSync("../../apps/desktop/src/app.tsx", "utf8");
    const shown = [...source.matchAll(/^\s+shortcut: (.*),$/gm)].map((line) => line[1]!);
    expect(shown.length).toBeGreaterThanOrEqual(16);
    expect(shown.filter((keys) => !/^commandKeys\("[\w.]+"\)$/.test(keys))).toEqual([]);
    for (const [, id] of source.matchAll(/commandKeys\("([\w.]+)"\)/g)) {
      expect(commandKeys(id!).other, id).not.toEqual([]);
    }
  });
});
