import { Show, createMemo } from "solid-js";
import {
  commandShortcutLabel,
  filterCommands,
  getRecentCommandIds,
  recordCommandUse,
  type Command,
  type CommandGroup,
} from "@markdraw/core/command-palette.ts";
import { detectPlatform } from "@markdraw/core/keyboard-shortcuts.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { Palette } from "./palette.tsx";

/** `Command.group` is an identifier (it also orders the rows); this is its text,
 *  shown in the row and searched with the query. */
const GROUP_TITLES: Record<CommandGroup, () => string> = {
  File: m.shortcuts_section_file,
  View: m.command_group_view,
  AI: m.shortcuts_section_ai,
  Theme: m.menu_theme,
  Workspace: m.command_group_workspace,
  Help: m.shortcuts_section_help,
  Language: m.menu_language,
};

export interface CommandPaletteProps {
  open: boolean;
  commands: readonly Command[];
  /** Override the auto-detected platform. Test-only. */
  platform?: "mac" | "other";
  onClose: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const platform = createMemo(() => {
    if (props.platform) return props.platform;
    return detectPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
  });

  return (
    <Palette<Command>
      open={props.open}
      items={props.commands}
      filter={(query, items) => filterCommands(query, items, getRecentCommandIds(), (group) => (useLocale(), GROUP_TITLES[group]()))}
      getKey={(c) => c.id}
      placeholder={(useLocale(), m.find_command_placeholder())}
      ariaLabel={(useLocale(), m.find_command_placeholder())}
      emptyItemsMessage={(useLocale(), m.command_palette_empty())}
      emptyResultsMessage={(useLocale(), m.command_palette_no_results())}
      renderRow={(command) => <Row command={command} platform={platform()} />}
      onSelect={(command) => {
        // Close BEFORE running so command side-effects (e.g. opening a
        // dialog of their own) don't fight with the palette's focus
        // restore on close.
        props.onClose();
        recordCommandUse(command.id);
        void command.run();
      }}
      onClose={props.onClose}
    />
  );
}

function Row(props: { command: Command; platform: "mac" | "other" }) {
  const label = () => commandShortcutLabel(props.command.shortcut, props.platform);
  return (
    <>
      <div class="quick-open-row-name">{props.command.title}</div>
      <div class="quick-open-row-meta">
        <span class="quick-open-row-root">{(useLocale(), GROUP_TITLES[props.command.group]())}</span>
        <Show when={label().length > 0}>
          <span class="quick-open-row-sep">·</span>
          <span class="command-palette-shortcut">{label()}</span>
        </Show>
      </div>
    </>
  );
}
