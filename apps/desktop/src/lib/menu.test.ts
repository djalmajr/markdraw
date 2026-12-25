import { afterEach, describe, expect, it, mock } from "bun:test";
import { keybindingConflicts } from "@markdraw/core/keybindings.ts";
import type { Platform } from "@markdraw/core/keyboard-shortcuts.ts";

/** Every item the menu creates, by its accelerator or its predefined name. */
const accelerators: string[] = [];
const predefined: string[] = [];
mock.module("@tauri-apps/api/menu", () => ({
  Menu: { new: async () => ({ setAsAppMenu: async () => {} }) },
  MenuItem: {
    new: async (item: { accelerator?: string }) => {
      if (item.accelerator) accelerators.push(item.accelerator);
    },
  },
  PredefinedMenuItem: { new: async ({ item }: { item: string }) => void predefined.push(item) },
  Submenu: { new: async () => ({}) },
}));
mock.module("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0" }));
const { setupAppMenu } = await import("./menu.ts");

/** The keys the system gives to the items without an accelerator of ours
 *  (muda 0.22.3, `PredefinedMenuItemType::accelerator`): macOS, then the others. */
const SYSTEM_KEYS: Record<string, [string, string] | null> = {
  Separator: null,
  ShowAll: null,
  Hide: ["⌘ H", "Ctrl H"],
  HideOthers: ["⌘ ⌥ H", "Ctrl Alt H"],
  CloseWindow: ["⌘ W", "Alt F4"],
  Undo: ["⌘ Z", "Ctrl Z"],
  Redo: ["⌘ ⇧ Z", "Ctrl Y"],
  Cut: ["⌘ X", "Ctrl X"],
  Copy: ["⌘ C", "Ctrl C"],
  Paste: ["⌘ V", "Ctrl V"],
  SelectAll: ["⌘ A", "Ctrl A"],
};

/** Shown disabled by muda on Linux (`is_supported`): GTK gives their keys to
 *  the page (`gtk_menu_item_can_activate_accel` asks for a sensitive item). */
const DISABLED_ON_LINUX = ["Hide", "HideOthers", "CloseWindow"];

const realPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
afterEach(() => {
  if (realPlatform) Object.defineProperty(navigator, "platform", realPlatform);
  else Reflect.deleteProperty(navigator, "platform");
  accelerators.length = 0;
  predefined.length = 0;
});

describe("the keys of the native menu", () => {
  it.each([["MacIntel", "mac", 9], ["Win32", "other", 9], ["Linux x86_64", "other", 6]] as [string, Platform, number][])(
    "no command can take one of them: %s",
    async (name, platform, fromSystem) => {
      Object.defineProperty(navigator, "platform", { configurable: true, value: name });
      const nothing = () => {};
      await setupAppMenu({
        onOpenFolder: nothing,
        exportPdfState: { handleExportPdf: async () => {} },
        onCheckForUpdates: nothing,
        onCloseTab: nothing,
        onEditorMode: nothing,
        onToggleSidebar: nothing,
        onToggleToc: nothing,
        onThemeChange: nothing,
        onFind: nothing,
        onQuit: nothing,
      });
      const mod = platform === "mac" ? "⌘" : "Ctrl";
      const ours = accelerators.map((keys) => keys.replace("CmdOrCtrl", mod).split("+"));
      expect(ours.length).toBeGreaterThanOrEqual(3);
      for (const item of predefined) expect(SYSTEM_KEYS, item).toHaveProperty(item);
      const keysOf = (items: string[]) => items
        .flatMap((item) => (SYSTEM_KEYS[item] ? [SYSTEM_KEYS[item][platform === "mac" ? 0 : 1].split(" ")] : []));
      const free = name.startsWith("Linux") ? DISABLED_ON_LINUX : [];
      const system = keysOf(predefined.filter((item) => !free.includes(item)));
      expect(system).toHaveLength(fromSystem);
      for (const keys of keysOf(free)) {
        expect(keybindingConflicts("ai.openChat", keys, platform), keys.join("+")).toEqual([]);
      }
      for (const keys of [...ours, ...system]) {
        const conflicts = keybindingConflicts("ai.openChat", keys, platform);
        expect(conflicts.some((c) => c.fixed), keys.join("+")).toBe(true);
      }
    },
  );
});
