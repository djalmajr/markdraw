import { beforeEach, describe, expect, it } from "bun:test";
import {
  type KeyEventLike,
  clearKeybinding,
  deadKeybinding,
  effectiveKeys,
  findShortcut,
  formatBinding,
  getStoredKeybindings,
  keybindingConflicts,
  keyToken,
  matchBinding,
  parseBinding,
  resetStoredKeybinding,
  setStoredKeybinding,
} from "./keybindings.ts";
import { SHORTCUTS } from "./keyboard-shortcuts.ts";
import { installLocalStorageMock } from "./test-utils.ts";

installLocalStorageMock();

function ev(over: Partial<KeyEventLike>): KeyEventLike {
  return { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "", ...over };
}

describe("parseBinding", () => {
  it("parses mac glyph tokens", () => {
    expect(parseBinding(["⌘", "⇧", "P"])).toEqual({ meta: true, ctrl: false, shift: true, alt: false, key: "p" });
  });
  it("parses Ctrl/Alt tokens as literal modifiers", () => {
    expect(parseBinding(["Ctrl", "Alt", "O"])).toEqual({ meta: false, ctrl: true, shift: false, alt: true, key: "o" });
  });
  it("treats the last non-modifier token as the key", () => {
    expect(parseBinding(["⌘", "Tab"]).key).toBe("tab");
  });
});

describe("matchBinding", () => {
  it("matches Cmd+P against ['⌘','P']", () => {
    expect(matchBinding(ev({ metaKey: true, key: "p" }), ["⌘", "P"])).toBe(true);
  });
  it("rejects Ctrl+P against ['⌘','P'] (meta mismatch)", () => {
    expect(matchBinding(ev({ ctrlKey: true, key: "p" }), ["⌘", "P"])).toBe(false);
  });
  it("requires shift to match exactly (⌘T ≠ ⌘⇧T)", () => {
    expect(matchBinding(ev({ metaKey: true, shiftKey: true, key: "t" }), ["⌘", "T"])).toBe(false);
    expect(matchBinding(ev({ metaKey: true, shiftKey: true, key: "t" }), ["⌘", "⇧", "T"])).toBe(true);
  });
  it("requires alt to match exactly", () => {
    expect(matchBinding(ev({ metaKey: true, key: "o" }), ["⌘", "⌥", "O"])).toBe(false);
    expect(matchBinding(ev({ metaKey: true, altKey: true, key: "o" }), ["⌘", "⌥", "O"])).toBe(true);
  });
  it("is case-insensitive on the key", () => {
    expect(matchBinding(ev({ metaKey: true, key: "L" }), ["⌘", "l"])).toBe(true);
  });
  it("matches literal Ctrl bindings (Ctrl+P, and ⌃Tab on macOS)", () => {
    expect(matchBinding(ev({ ctrlKey: true, key: "p" }), ["Ctrl", "P"])).toBe(true);
    expect(matchBinding(ev({ metaKey: true, key: "p" }), ["Ctrl", "P"])).toBe(false);
    // ⌃Tab to cycle tabs — uses real Ctrl even on macOS.
    expect(matchBinding(ev({ ctrlKey: true, key: "Tab", code: "Tab" }), ["⌃", "Tab"])).toBe(true);
  });
  it("returns false for an empty/modifier-only binding", () => {
    expect(matchBinding(ev({ metaKey: true, key: "Meta" }), ["⌘"])).toBe(false);
  });

  it("falls back to e.code for Option-composed keys (⌥O → key 'ø', code 'KeyO')", () => {
    expect(matchBinding(ev({ metaKey: true, altKey: true, key: "ø", code: "KeyO" }), ["⌘", "⌥", "O"])).toBe(true);
  });

  it("matches punctuation/digit codes (⌘\\ , ⌘1)", () => {
    expect(matchBinding(ev({ metaKey: true, key: "\\", code: "Backslash" }), ["⌘", "\\"])).toBe(true);
    expect(matchBinding(ev({ metaKey: true, key: "1", code: "Digit1" }), ["⌘", "1"])).toBe(true);
  });
});

describe("findShortcut, by the layout of the keyboard (MRK-430)", () => {
  beforeEach(() => localStorage.clear());
  const find = (key: string, code: string, over: Partial<KeyEventLike> = { ctrlKey: true }) =>
    findShortcut(ev({ code, key, ...over }), over.metaKey ? "mac" : "other")?.id;

  it.each([
    ["French: undo", "z", "KeyW", undefined],
    ["French: close", "w", "KeyZ", "tab.close"],
    ["Dvorak: copy", "c", "KeyI", undefined],
    ["Dvorak: redo", "y", "KeyT", undefined],
    ["Dvorak: settings", ",", "KeyW", "app.settings"],
    ["Dvorak: chat", "l", "KeyP", "ai.openChat"],
    ["Dvorak: save", "s", "Semicolon", "file.save"],
    ["Colemak: R", "r", "KeyS", undefined],
  ])("%s: the letter rules", (_, key, code, id) => {
    expect(find(key, code)).toBe(id);
  });

  it.each([
    ["Russian: save", "ы", "KeyS", "file.save"],
    ["Greek: close", "ς", "KeyW", "tab.close"],
    ["Hebrew: close", "'", "KeyW", "tab.close"],
    ["French: first pane", "&", "Digit1", "view.focusFirstPane"],
    ["a key that says nothing", "Unidentified", "KeyP", "nav.quickOpen"],
  ])("%s: the place of the key helps", (_, key, code, id) => {
    expect(find(key, code)).toBe(id);
  });

  it("AltGr types a character, and Ctrl+Alt of a keyboard that is not Latin is a shortcut", () => {
    const both = { altKey: true, ctrlKey: true };
    expect(find("ó", "KeyO", both)).toBeUndefined();
    expect(find("Ó", "KeyO", { ...both, shiftKey: true })).toBeUndefined();
    expect(find("o", "KeyO", both)).toBe("nav.workspaceSymbols");
    expect(find("щ", "KeyO", both)).toBe("nav.workspaceSymbols");
    setStoredKeybinding("tab.close", { mac: ["⌘", "⌥", "Q"], other: ["Ctrl", "Alt", "Q"] });
    expect(find("@", "KeyQ", both)).toBeUndefined();
  });

  it("Option changes the letter on a Mac", () => {
    expect(find("ø", "KeyO", { altKey: true, metaKey: true })).toBe("nav.workspaceSymbols");
  });

  it("looks only among the commands that run, with the keys of the person", () => {
    const press = ev({ ctrlKey: true, key: "p", code: "KeyP" });
    expect(findShortcut(press, "other", (id) => id !== "nav.quickOpen")).toBeUndefined();
    setStoredKeybinding("nav.quickOpen", { mac: ["⌘", "B"], other: ["Ctrl", "B"] });
    setStoredKeybinding("tab.close", { mac: ["⌘", "P"], other: ["Ctrl", "P"] });
    expect(findShortcut(press, "other")?.id).toBe("tab.close");
  });
});

describe("keyToken, the key of a shortcut that the person records (MRK-430)", () => {
  beforeEach(() => localStorage.clear());
  const ctrl = { ctrlKey: true };
  const ctrlAlt = { altKey: true, ctrlKey: true };
  const option = { altKey: true, metaKey: true };

  it.each<[string, string, string, Partial<KeyEventLike>, string]>([
    ["US", "u", "KeyU", ctrl, "U"],
    ["US, with Shift", "U", "KeyU", { ...ctrl, shiftKey: true }, "U"],
    ["US, Shift and a sign", "?", "Slash", { ...ctrl, shiftKey: true }, "/"],
    ["US, Shift and a number", "!", "Digit1", { ...ctrl, shiftKey: true }, "1"],
    ["US, Ctrl+Alt and a number", "1", "Digit1", ctrlAlt, "1"],
    ["Dvorak, a letter in the place of U", "g", "KeyU", ctrl, "G"],
    ["Dvorak, a sign in the place of W", ",", "KeyW", ctrl, ","],
    ["Dvorak, a letter in the place of a sign", "s", "Semicolon", ctrl, "S"],
    ["French, the key 1", "&", "Digit1", ctrl, "1"],
    ["French, the key 2", "é", "Digit2", ctrl, "2"],
    ["French, a letter", "z", "KeyW", ctrl, "Z"],
    ["ABNT2, a sign in the place of another", ";", "Slash", ctrl, ";"],
    ["Russian", "ы", "KeyS", ctrl, "S"],
    ["Russian, Ctrl+Alt", "щ", "KeyO", ctrlAlt, "O"],
    ["Polish, AltGr on Windows", "ó", "KeyO", ctrlAlt, "Ó"],
    ["German, AltGr on Windows", "@", "KeyQ", ctrlAlt, "@"],
    ["German, a letter with no capital of one letter", "ß", "Minus", ctrlAlt, "ß"],
    ["Mac, Option", "ø", "KeyO", option, "O"],
    ["Mac of Germany, Option", "@", "KeyL", option, "L"],
    ["a dead key", "Dead", "KeyE", option, "E"],
    ["a dead key, with AltGr on Windows", "Dead", "KeyE", ctrlAlt, "E"],
    ["the space", " ", "Space", ctrl, "Space"],
    ["Enter", "Enter", "Enter", ctrl, "Enter"],
    ["an arrow", "ArrowUp", "ArrowUp", ctrl, "ArrowUp"],
    ["the numbers on the side", "5", "Numpad5", ctrl, "5"],
  ])("%s: %s", (_, key, code, held, token) => {
    const press = ev({ code, key, ...held });
    expect(keyToken(press)).toBe(token);
    // The same press runs the command, once the others of the same keys have none.
    const keys = [held.metaKey && "⌘", held.ctrlKey && "Ctrl", held.altKey && "Alt", held.shiftKey && "Shift", token].filter((each) => !!each) as string[];
    const platform = held.metaKey ? "mac" : "other";
    for (const other of keybindingConflicts("nav.quickOpen", keys, platform, press)) clearKeybinding(other.id, platform);
    setStoredKeybinding("nav.quickOpen", { mac: keys, other: keys });
    expect(findShortcut(press, platform)?.id).toBe("nav.quickOpen");
  });

  it("the place of a key that types a sign is not taken: nothing stops the shortcut", () => {
    // Dvorak: the "," is where others have the W of "Close Tab", which is fixed.
    const press = ev({ ctrlKey: true, key: ",", code: "KeyW" });
    expect(keybindingConflicts("nav.quickOpen", ["Ctrl", ","], "other", press).map(({ id }) => id)).toEqual(["app.settings"]);
  });
});

describe("formatBinding", () => {
  it("joins with a space on mac and + elsewhere", () => {
    expect(formatBinding(["⌘", "P"], "mac")).toBe("⌘ P");
    expect(formatBinding(["Ctrl", "P"], "other")).toBe("Ctrl+P");
  });
});

describe("persistence + effectiveKeys", () => {
  beforeEach(() => {
    installLocalStorageMock();
    localStorage.clear();
  });

  it("falls back to the catalog default when there is no override", () => {
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "L"]);
    expect(effectiveKeys("ai.openChat", "other")).toEqual(["Ctrl", "L"]);
  });

  it("round-trips an override and applies it via effectiveKeys", () => {
    setStoredKeybinding("ai.openChat", { mac: ["⌘", "J"], other: ["Ctrl", "J"] });
    expect(getStoredKeybindings()["ai.openChat"]).toEqual({ mac: ["⌘", "J"], other: ["Ctrl", "J"] });
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "J"]);
  });

  it("reset reverts to the default", () => {
    setStoredKeybinding("ai.openChat", { mac: ["⌘", "J"], other: ["Ctrl", "J"] });
    resetStoredKeybinding("ai.openChat");
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "L"]);
  });

  it("ignores malformed stored entries", () => {
    localStorage.setItem("markdraw-keybindings", JSON.stringify({ "ai.openChat": { mac: "nope" } }));
    expect(getStoredKeybindings()).toEqual({});
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "L"]);
  });

  it("returns [] for an unknown shortcut id", () => {
    expect(effectiveKeys("does.not.exist", "mac")).toEqual([]);
  });
});

describe("conflicts", () => {
  beforeEach(() => {
    installLocalStorageMock();
    localStorage.clear();
  });
  const ids = (...args: Parameters<typeof keybindingConflicts>) =>
    keybindingConflicts(...args).map((c) => `${c.id}${c.fixed ? " fixed" : ""}`);

  it("names the other command, never the command itself", () => {
    expect(ids("help.shortcuts", ["Ctrl", "L"], "other")).toEqual(["ai.openChat"]);
    expect(ids("ai.openChat", ["Ctrl", "L"], "other")).toEqual([]);
    expect(ids("ai.openChat", ["Ctrl", "J"], "other")).toEqual([]);
  });

  it("compares every modifier", () => {
    expect(ids("ai.openChat", ["Ctrl", "Shift", "P"], "other")).toEqual(["nav.commandPalette"]);
    expect(ids("ai.openChat", ["Ctrl", "P"], "other")).toEqual(["nav.quickOpen"]);
    expect(ids("ai.openChat", ["Ctrl", "Alt", "P"], "other")).toEqual([]);
    expect(ids("ai.openChat", ["⌃", "P"], "mac")).toEqual([]);
  });

  it("marks what cannot change hands", () => {
    expect(ids("ai.openChat", ["Ctrl", "S"], "other")).toEqual(["file.save fixed"]);
    expect(ids("ai.openChat", ["⌘", "O"], "mac")).toEqual(["file.openFolder fixed"]);
    expect(ids("ai.openChat", ["Ctrl", "N"], "other")).toEqual(["tree.newFile fixed"]);
    expect(ids("ai.openChat", ["Ctrl", "Shift", "N"], "other")).toEqual(["tree.newFolder fixed"]);
    expect(ids("ai.openChat", ["Delete"], "other")).toEqual(["tree.moveToTrash fixed"]);
    expect(ids("ai.openChat", ["Ctrl", "Delete"], "other")).toEqual(["tree.moveToTrash.Ctrl fixed"]);
    expect(ids("ai.openChat", ["⌘", "Backspace"], "mac")).toEqual(["tree.moveToTrash fixed"]);
    expect(ids("ai.openChat", ["Delete"], "mac")).toEqual([]);
    expect(ids("ai.openChat", ["Backspace"], "other")).toEqual([]);
    // Settings lists the catalog to change it: the Trash is not there.
    expect(SHORTCUTS.filter((s) => s.descriptionKey === "tree_move_to_trash")).toEqual([]);
  });

  it("F11 is the second key of the reader mode, and only that command can take it", () => {
    expect(ids("ai.openChat", ["F11"], "other")).toEqual(["view.toggleReaderMode.F11 fixed"]);
    expect(ids("ai.openChat", ["F11"], "mac")).toEqual(["view.toggleReaderMode.F11 fixed"]);
    expect(ids("view.toggleReaderMode", ["F11"], "other")).toEqual([]);
    expect(ids("ai.openChat", ["Shift", "F11"], "other")).toEqual([]);
    expect(ids("ai.openChat", ["Ctrl", "."], "other")).toEqual(["view.toggleReaderMode"]);
  });

  it("the command of a menu key keeps it: Ctrl+W is of Close Tab", () => {
    expect(ids("ai.openChat", ["Ctrl", "W"], "other")).toEqual(["menu.closeTab fixed", "tab.close"]);
    expect(ids("tab.close", ["Ctrl", "W"], "other")).toEqual([]);
    expect(ids("nav.findInFiles", ["Ctrl", "F"], "other")).toEqual(["menu.find fixed"]);
    expect(ids("ai.openChat", ["⌘", "Q"], "mac")).toEqual(["menu.quit fixed"]);
    expect(ids("ai.openChat", ["Ctrl", "Q"], "other")).toEqual([]);
  });

  it("names what leaves a stored combination without an answer", () => {
    const dead = (id: string) => deadKeybinding(id, "other").map((c) => c.id);
    for (const [key, by] of [["N", "tree.newFile"], ["F", "menu.find"], ["S", "file.save"]] as const) {
      setStoredKeybinding("ai.openChat", { mac: ["⌘", key], other: ["Ctrl", key] });
      expect(dead("ai.openChat"), key).toEqual([by]);
    }
    setStoredKeybinding("ai.openChat", { mac: ["F11"], other: ["F11"] });
    expect(dead("ai.openChat")).toEqual(["view.toggleReaderMode.F11"]);
    setStoredKeybinding("ai.openChat", { mac: ["⌘", "J"], other: ["Ctrl", "J"] });
    expect(dead("ai.openChat")).toEqual([]);
    expect(dead("tab.close")).toEqual([]);
  });

  it("Close Tab is not told dead by an old command on Ctrl+W: the menu still runs it", () => {
    setStoredKeybinding("tab.new", { mac: ["⌘", "W"], other: ["Ctrl", "W"] });
    expect(deadKeybinding("tab.close", "other")).toEqual([]);
    expect(deadKeybinding("tab.new", "other").map((c) => c.id)).toEqual(["menu.closeTab", "tab.close"]);
  });

  it("finds the command that answers to the same key press by another token", () => {
    setStoredKeybinding("tab.new", { mac: ["⌘", ";"], other: ["Ctrl", ";"] });
    // ABNT2: the key next to the right Shift types ";" and is `Slash`.
    const press = ev({ ctrlKey: true, key: ";", code: "Slash" });
    expect(ids("ai.openChat", ["Ctrl", "/"], "other", press)).toEqual(["tab.new", "help.shortcuts"]);
    expect(ids("ai.openChat", ["Ctrl", "/"], "other")).toEqual(["help.shortcuts"]);
  });

  it("clears the keys of one platform only", () => {
    clearKeybinding("ai.openChat", "other");
    expect(effectiveKeys("ai.openChat", "other")).toEqual([]);
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "L"]);
    expect(ids("help.shortcuts", ["Ctrl", "L"], "other")).toEqual([]);
  });

  it("two commands without keys do not conflict", () => {
    clearKeybinding("ai.openChat", "other");
    expect(ids("help.shortcuts", [], "other")).toEqual([]);
  });

  it("a recorded Space answers to the space bar", () => {
    expect(matchBinding(ev({ ctrlKey: true, key: " ", code: "Space" }), ["Ctrl", "Space"])).toBe(true);
    expect(matchBinding(ev({ ctrlKey: true, key: "s", code: "KeyS" }), ["Ctrl", "Space"])).toBe(false);
  });
});
