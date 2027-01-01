// Configurable keybindings: parse the shortcut catalog's key tokens into a
// match-able shape, test them against a keyboard event, and persist per-user
// overrides. Pure + DOM-free (the event is passed in as a plain shape) so it
// stays unit-testable and `core` keeps no platform/DOM coupling.

import { SHORTCUTS, type Platform, type ShortcutDescriptor } from "./keyboard-shortcuts.ts";

const STORAGE_KEY = "markdraw-keybindings";

/** Normalized binding: LITERAL modifier flags + the bare key (lower-cased).
 *  Modifiers are literal (not a platform "mod" abstraction) because the catalog
 *  already stores platform-specific tokens — `⌘` on macOS, `Ctrl` elsewhere —
 *  and some shortcuts use real Ctrl on macOS too (e.g. ⌃Tab to cycle tabs). */
export interface ParsedBinding {
  meta: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  /** The non-modifier key, lower-cased ("p", "tab", "/", …). Empty when the
   *  binding is modifier-only or unset. */
  key: string;
}

/** Per-shortcut override; both platform variants stored so a binding set on one
 *  OS doesn't silently wipe the other. */
export interface KeybindingOverride {
  mac: string[];
  other: string[];
}

const META_TOKENS = new Set(["⌘", "cmd", "command", "meta"]);
const CTRL_TOKENS = new Set(["⌃", "ctrl", "control"]);
const SHIFT_TOKENS = new Set(["⇧", "shift"]);
const ALT_TOKENS = new Set(["⌥", "alt", "option", "opt"]);

/** Map a key-token array (e.g. `["⌘","⇧","P"]` or `["Ctrl","Shift","P"]`) to a
 *  normalized binding. The last non-modifier token is the bare key. */
export function parseBinding(keys: readonly string[]): ParsedBinding {
  let meta = false;
  let ctrl = false;
  let shift = false;
  let alt = false;
  let key = "";
  for (const token of keys) {
    const t = token.toLowerCase();
    if (META_TOKENS.has(token) || META_TOKENS.has(t)) meta = true;
    else if (CTRL_TOKENS.has(token) || CTRL_TOKENS.has(t)) ctrl = true;
    else if (SHIFT_TOKENS.has(token) || SHIFT_TOKENS.has(t)) shift = true;
    else if (ALT_TOKENS.has(token) || ALT_TOKENS.has(t)) alt = true;
    else key = t === "space" ? " " : t;
  }
  return { meta, ctrl, shift, alt, key };
}

/** The subset of a KeyboardEvent the matcher needs. `code` (physical key) is
 *  used as a fallback so Option-composed keys (macOS sends `e.key === "ø"` for
 *  ⌥O) and non-US layouts still match. */
export interface KeyEventLike {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  code?: string;
}

/** Map a physical `KeyboardEvent.code` to the bare key our tokens use. */
function codeToKey(code: string | undefined): string {
  if (!code) return "";
  if (code.startsWith("Key")) return code.slice(3).toLowerCase(); // KeyO → o
  if (code.startsWith("Digit")) return code.slice(5); // Digit1 → 1
  const punct: Record<string, string> = {
    Slash: "/",
    Backslash: "\\",
    Comma: ",",
    Period: ".",
    Semicolon: ";",
    Quote: "'",
    BracketLeft: "[",
    BracketRight: "]",
    Minus: "-",
    Equal: "=",
    Backquote: "`",
    Tab: "tab",
    Enter: "enter",
    Space: " ",
  };
  return punct[code] ?? "";
}

/** Whether the character says nothing of the shortcut, and the place of the key does.
 *  A letter from A to Z is the shortcut: on a French keyboard the Z is where others
 *  have the W. On Windows AltGr comes as Ctrl+Alt, and the "ó" of a Polish keyboard is
 *  text; a letter that is not Latin ("щ") is not what AltGr types. */
function countsPlace(e: KeyEventLike): boolean {
  if (e.key.length > 1) return true; // "Dead", "Enter"
  if (/^[a-z]$/i.test(e.key)) return false;
  return !(e.ctrlKey && e.altKey) || /^(?!\p{Script=Latin})\p{L}$/u.test(e.key);
}

/** The token that stands for a key that the person presses to choose a shortcut: the
 *  same press then finds it (`findShortcut`). It is what the key types, or the name of
 *  its place when the character is no name for it: "&" of the key 1 of a French
 *  keyboard, "?" of Shift and "/", "ø" of Option and O, "ы". */
export function keyToken(e: KeyEventLike): string {
  const place = codeToKey(e.code);
  const isPlain = /^[!-~]$/.test(e.key) && !e.shiftKey && !e.altKey && !/^\d$/.test(place);
  const key = place && countsPlace(e) && !isPlain ? place : e.key;
  if (key === " ") return "Space";
  const upper = key[0]!.toUpperCase() + key.slice(1);
  return upper.length === key.length ? upper : key; // "ß" would be "SS"
}

/** True when the event matches the binding EXACTLY — every modifier (meta, ctrl,
 *  shift, alt) must equal the binding so ⌘T ≠ ⌘⇧T and Cmd+L ≠ Ctrl+L. Pass the
 *  platform-appropriate key array (see `effectiveKeys`). The place of the key
 *  can count too (`countsPlace`). */
export function matchBinding(e: KeyEventLike, keys: readonly string[]): boolean {
  const b = parseBinding(keys);
  if (!b.key) return false;
  if (b.meta !== e.metaKey || b.ctrl !== e.ctrlKey || b.shift !== e.shiftKey || b.alt !== e.altKey) {
    return false;
  }
  return e.key.toLowerCase() === b.key || (countsPlace(e) && codeToKey(e.code) === b.key);
}

/** The press with no place of its key, only the character. */
const typed = ({ altKey, ctrlKey, key, metaKey, shiftKey }: KeyEventLike): KeyEventLike =>
  ({ altKey, ctrlKey, key, metaKey, shiftKey });

/** The shortcut of a key press, among the ones that `runs` accepts: the one of the
 *  character that the key types or, with none, the one of its place. */
export function findShortcut(
  e: KeyEventLike,
  platform: Platform,
  runs: (id: string) => boolean = () => true,
): ShortcutDescriptor | undefined {
  const overrides = getStoredKeybindings();
  const matching = (event: KeyEventLike) =>
    SHORTCUTS.find((s) => runs(s.id) && matchBinding(event, effectiveKeys(s.id, platform, overrides)));
  return matching(typed(e)) ?? matching(e);
}

/** Render key tokens for display, joined with the platform separator. */
export function formatBinding(keys: readonly string[], platform: Platform): string {
  return keys.join(platform === "mac" ? " " : "+");
}

// ── Persistence ─────────────────────────────────────────────────────────────

export function getStoredKeybindings(): Record<string, KeybindingOverride> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, KeybindingOverride> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as { mac?: unknown; other?: unknown };
      if (Array.isArray(v?.mac) && Array.isArray(v?.other)) {
        out[id] = { mac: v.mac.map(String), other: v.other.map(String) };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setStoredKeybinding(id: string, keys: KeybindingOverride): void {
  const all = getStoredKeybindings();
  all[id] = { mac: [...keys.mac], other: [...keys.other] };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

/** Remove an override (revert to the catalog default). */
export function resetStoredKeybinding(id: string): void {
  const all = getStoredKeybindings();
  if (!(id in all)) return;
  delete all[id];
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

/** Effective key tokens for a shortcut id on a platform: the user override if
 *  set, else the catalog default, else `[]` for an unknown id. */
export function effectiveKeys(
  id: string,
  platform: Platform,
  overrides: Record<string, KeybindingOverride> = getStoredKeybindings(),
): readonly string[] {
  const override = overrides[id];
  if (override) return platform === "mac" ? override.mac : override.other;
  const def = SHORTCUTS.find((s) => s.id === id) ?? FIXED_SHORTCUTS.find((s) => s.id === id);
  if (!def) return [];
  return platform === "mac" ? def.keys.mac : def.keys.other;
}

// ── Conflicts ───────────────────────────────────────────────────────────────

/** A key of the native menu that is the same on every system but for ⌘/Ctrl. */
const menuKeys = (key: string) => ({ mac: ["⌘", key], other: ["Ctrl", key] });

/** Combinations the app answers to outside the remappable catalog: the native
 *  menu (`apps/desktop/src/lib/menu.ts`), which takes its keys before the page
 *  sees them, Save, the new entries and the Trash of the tree, and the second key
 *  of the reader mode. No other command can take them. */
export const FIXED_SHORTCUTS: readonly (Pick<ShortcutDescriptor, "id" | "descriptionKey" | "keys"> & {
  /** The command of the catalog that these keys run too. */
  alsoRuns?: string;
  /** The menu shows the item disabled on Linux, and GTK gives its key to the page. */
  freeOnLinux?: boolean;
})[] = [
  ...SHORTCUTS.filter((s) => s.id === "file.openFolder" || s.id === "file.save"),
  { id: "tree.newFile", descriptionKey: "tree_new_file", keys: { mac: ["⌘", "N"], other: ["Ctrl", "N"] } },
  {
    id: "tree.newFolder",
    descriptionKey: "tree_new_folder",
    keys: { mac: ["⌘", "⇧", "N"], other: ["Ctrl", "Shift", "N"] },
  },
  { id: "tree.moveToTrash", descriptionKey: "tree_move_to_trash", keys: { mac: ["⌘", "Backspace"], other: ["Delete"] } },
  { id: "tree.moveToTrash.Ctrl", descriptionKey: "tree_move_to_trash", keys: { mac: [], other: ["Ctrl", "Delete"] } },
  {
    id: "view.toggleReaderMode.F11",
    descriptionKey: "shortcut_view_reader_mode",
    keys: { mac: ["F11"], other: ["F11"] },
    alsoRuns: "view.toggleReaderMode",
  },
  { id: "menu.closeTab", descriptionKey: "shortcut_tab_close", keys: menuKeys("W"), alsoRuns: "tab.close" },
  { id: "menu.find", descriptionKey: "preview_find", keys: menuKeys("F") },
  { id: "menu.undo", descriptionKey: "editor_undo", keys: menuKeys("Z") },
  { id: "menu.redo", descriptionKey: "editor_redo", keys: { mac: ["⌘", "⇧", "Z"], other: ["Ctrl", "Y"] } },
  { id: "menu.cut", descriptionKey: "tree_cut", keys: menuKeys("X") },
  { id: "menu.copy", descriptionKey: "tree_copy", keys: menuKeys("C") },
  { id: "menu.paste", descriptionKey: "tree_paste", keys: menuKeys("V") },
  { id: "menu.selectAll", descriptionKey: "shortcut_menu_select_all", keys: menuKeys("A") },
  { id: "menu.hide", descriptionKey: "shortcut_menu_hide", keys: menuKeys("H"), freeOnLinux: true },
  {
    id: "menu.hideOthers",
    descriptionKey: "shortcut_menu_hide_others",
    keys: { mac: ["⌘", "⌥", "H"], other: ["Ctrl", "Alt", "H"] },
    freeOnLinux: true,
  },
  // On macOS "Close Window" shares ⌘W with "Close Tab".
  {
    id: "menu.closeWindow",
    descriptionKey: "shortcut_menu_close_window",
    keys: { mac: [], other: ["Alt", "F4"] },
    freeOnLinux: true,
  },
  { id: "menu.quit", descriptionKey: "quit_confirm", keys: { mac: ["⌘", "Q"], other: [] } },
];

export interface KeybindingConflict {
  id: string;
  descriptionKey: string;
  /** The command cannot lose its keys. */
  fixed: boolean;
}

function sameBinding(a: readonly string[], b: readonly string[]): boolean {
  const x = parseBinding(a);
  const y = parseBinding(b);
  return x.key !== "" && x.key === y.key
    && x.meta === y.meta && x.ctrl === y.ctrl && x.shift === y.shift && x.alt === y.alt;
}

/** The other commands that answer to `keys`. Pass the recorded `event` too: the
 *  command of the character that it types comes before the one of its place. */
export function keybindingConflicts(
  id: string,
  keys: readonly string[],
  platform: Platform,
  event?: KeyEventLike,
): KeybindingConflict[] {
  const overrides = getStoredKeybindings();
  const fixedIds = new Set(FIXED_SHORTCUTS.map((s) => s.id));
  const onLinux = typeof navigator !== "undefined" && /Linux/.test(navigator.platform);
  const uses = (other: readonly string[]) =>
    sameBinding(keys, other) || (!!event && matchBinding(typed(event), other));
  return [
    ...FIXED_SHORTCUTS.filter((s) => s.alsoRuns !== id && !(onLinux && s.freeOnLinux) && uses(platform === "mac" ? s.keys.mac : s.keys.other)),
    ...SHORTCUTS.filter((s) => !fixedIds.has(s.id) && uses(effectiveKeys(s.id, platform, overrides))),
  ]
    .filter((s) => s.id !== id)
    .map((s) => ({ id: s.id, descriptionKey: s.descriptionKey, fixed: fixedIds.has(s.id) }));
}

/** The commands that leave `id` without an answer to its own keys, stored by an
 *  older version: a fixed one, or one that comes before it in the catalog. */
export function deadKeybinding(id: string, platform: Platform): KeybindingConflict[] {
  const keys = effectiveKeys(id, platform);
  const own = FIXED_SHORTCUTS.some(
    (s) => s.alsoRuns === id && sameBinding(keys, platform === "mac" ? s.keys.mac : s.keys.other),
  );
  if (own) return [];
  const usedBy = keybindingConflicts(id, keys, platform);
  const before = SHORTCUTS.slice(0, SHORTCUTS.findIndex((s) => s.id === id));
  return usedBy.some((c) => c.fixed || before.some((s) => s.id === c.id)) ? usedBy : [];
}

/** Leave a command without keys on this platform; the other one keeps its. */
export function clearKeybinding(id: string, platform: Platform): void {
  const overrides = getStoredKeybindings();
  setStoredKeybinding(id, {
    mac: platform === "mac" ? [] : [...effectiveKeys(id, "mac", overrides)],
    other: platform === "other" ? [] : [...effectiveKeys(id, "other", overrides)],
  });
}
