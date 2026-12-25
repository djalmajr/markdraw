import IconTextWrap from "~icons/lucide/text-wrap";
import IconIndentIncrease from "~icons/lucide/indent-increase";
import IconListOrdered from "~icons/lucide/list-ordered";
import IconPilcrow from "~icons/lucide/pilcrow";
import IconRedo2 from "~icons/lucide/redo-2";
import IconSearch from "~icons/lucide/search";
import IconArrowUpDown from "~icons/lucide/arrow-up-down";
import IconUndo2 from "~icons/lucide/undo-2";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { Toggle } from "./ui/toggle.tsx";
import { Separator } from "./ui/separator.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Show } from "solid-js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

type IndentMode = "tabs" | "spaces";

interface EditorToolbarProps {
  searchOpen: boolean;
  showInvisibles: boolean;
  showLineNumbers: boolean;
  /** Sync scroll only pairs the editor with a visible preview, so the host
   *  shows the toggle only in split mode — anywhere else it's a dead switch. */
  showSyncScroll?: boolean;
  indentMode: IndentMode;
  indentSize: number;
  syncScroll: boolean;
  wrapText: boolean;
  canRedo: boolean;
  canUndo: boolean;
  onRedo: () => void;
  onToggleFind: () => void;
  onIndentChange: (mode: IndentMode, size: number) => void;
  onUndo: () => void;
  onToggleShowInvisibles: () => void;
  onToggleShowLineNumbers: () => void;
  onToggleWrapText: () => void;
  onToggleSyncScroll: () => void;
}

/** "Spaces: 2", in the language of the screen. */
function indentOption(mode: IndentMode, size: number): string {
  useLocale();
  return `${mode === "tabs" ? m.settings_editor_indent_tabs() : m.settings_editor_indent_spaces()}: ${size}`;
}

export function EditorToolbar(props: EditorToolbarProps) {
  function indentLabel() {
    return indentOption(props.indentMode, props.indentSize);
  }

  return (
    <div class="editor-toolbar no-print space-x-0.5">
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.editor_find())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.editor_find())}
              size="sm"
              pressed={props.searchOpen}
              onChange={() => props.onToggleFind()}
            >
              <IconSearch width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.editor_find())}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          as="button"
          class="content-toolbar-btn"
          aria-label={(useLocale(), m.editor_undo())}
          aria-disabled={props.canUndo ? "false" : "true"}
          onClick={() => { if (props.canUndo) props.onUndo(); }}
        >
          <IconUndo2 width={14} height={14} />
        </TooltipTrigger>
        <TooltipContent>{(useLocale(), m.editor_undo())}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          as="button"
          class="content-toolbar-btn"
          aria-label={(useLocale(), m.editor_redo())}
          aria-disabled={props.canRedo ? "false" : "true"}
          onClick={() => { if (props.canRedo) props.onRedo(); }}
        >
          <IconRedo2 width={14} height={14} />
        </TooltipTrigger>
        <TooltipContent>{(useLocale(), m.editor_redo())}</TooltipContent>
      </Tooltip>
      <Separator orientation="vertical" class="content-toolbar-separator" />
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.editor_show_line_numbers())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.editor_show_line_numbers())}
              size="sm"
              pressed={props.showLineNumbers}
              onChange={props.onToggleShowLineNumbers}
            >
              <IconListOrdered width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.settings_editor_line_numbers())}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.settings_editor_invisibles())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.settings_editor_invisibles())}
              size="sm"
              pressed={props.showInvisibles}
              onChange={props.onToggleShowInvisibles}
            >
              <IconPilcrow width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.settings_editor_invisibles())}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.settings_editor_wrap_text())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.settings_editor_wrap_text())}
              size="sm"
              pressed={props.wrapText}
              onChange={props.onToggleWrapText}
            >
              <IconTextWrap width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.settings_editor_wrap_text())}</TooltipContent>
      </Tooltip>
      <Show when={props.showSyncScroll}>
        <Tooltip>
          <TooltipTrigger
            aria-label={(useLocale(), m.settings_editor_sync_scroll())}
            render={(triggerProps) => (
              <Toggle
                {...triggerProps}
              aria-label={(useLocale(), m.settings_editor_sync_scroll())}
                size="sm"
                pressed={props.syncScroll}
                onChange={props.onToggleSyncScroll}
              >
                <IconArrowUpDown width={14} height={14} />
              </Toggle>
            )}
          />
          <TooltipContent>{(useLocale(), m.settings_editor_sync_scroll())}</TooltipContent>
        </Tooltip>
      </Show>
      <Separator orientation="vertical" class="content-toolbar-separator" />
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            as={DropdownMenuTrigger}
            class="content-toolbar-btn"
            aria-label={(useLocale(), m.editor_indent_settings({ value: indentLabel() }))}
          >
            <IconIndentIncrease width={14} height={14} />
          </TooltipTrigger>
          <TooltipContent>{indentLabel()}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent>
          <DropdownMenuRadioGroup
            value={`${props.indentMode}:${props.indentSize}`}
            onChange={(value) => {
              const [modeRaw, sizeRaw] = value.split(":");
              const mode = modeRaw === "tabs" ? "tabs" : "spaces";
              const size = Number(sizeRaw) === 4 ? 4 : 2;
              props.onIndentChange(mode, size);
            }}
          >
            <DropdownMenuRadioItem value="spaces:2">{indentOption("spaces", 2)}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="spaces:4">{indentOption("spaces", 4)}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="tabs:2">{indentOption("tabs", 2)}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="tabs:4">{indentOption("tabs", 4)}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
