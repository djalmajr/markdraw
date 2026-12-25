import { createSignal } from "solid-js";
import { effectiveKeys } from "@markdraw/core/keybindings.ts";
import type { Platform } from "@markdraw/core/keyboard-shortcuts.ts";

const [version, setVersion] = createSignal(0);

/** Call after a change to the stored keybindings: storage tells nobody. */
export function keybindingsChanged(): void {
  setVersion((v) => v + 1);
}

/** The keys that run a command now, followed by whoever shows them. */
export function keysInForce(id: string, platform: Platform): readonly string[] {
  version();
  return effectiveKeys(id, platform);
}

/** The `shortcut` of a command of the palette: read when shown, because the
 *  catalog of commands outlives a change of the keys. */
export function commandKeys(id: string): { mac: readonly string[]; other: readonly string[] } {
  return {
    get mac() {
      return keysInForce(id, "mac");
    },
    get other() {
      return keysInForce(id, "other");
    },
  };
}
