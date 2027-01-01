import { For, Show } from "solid-js";
import IconMinus from "~icons/lucide/minus";
import IconPlus from "~icons/lucide/plus";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconSearch from "~icons/lucide/search";
import IconType from "~icons/lucide/type";
import IconTable from "~icons/lucide/table";

import type { FontPrefs } from "@markdraw/core/font-prefs.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { Toggle } from "./ui/toggle.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { Separator } from "./ui/separator.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

interface ContentToolbarProps {
  autoRefresh: boolean;
  fontFamilies: readonly { readonly id: string; readonly label: string }[];
  fontPrefs: FontPrefs;
  fontSizes: readonly number[];
  onFind?: () => void;
  searchOpen?: boolean;
  onToggleFind?: () => void;
  onFontPrefsChange: (prefs: Partial<FontPrefs>) => void;
  onToggleAutoRefresh: () => void;
  /** When pressed, wide tables wrap to fit the width instead of scrolling. */
  tableWrap: boolean;
  onToggleTableWrap: () => void;
}

export function ContentToolbar(props: ContentToolbarProps) {
  function currentSizeIndex() {
    return props.fontSizes.indexOf(props.fontPrefs.fontSize);
  }

  function decreaseFont() {
    const idx = currentSizeIndex();
    if (idx > 0) {
      props.onFontPrefsChange({ fontSize: props.fontSizes[idx - 1] });
    }
  }

  function increaseFont() {
    const idx = currentSizeIndex();
    if (idx < props.fontSizes.length - 1) {
      props.onFontPrefsChange({ fontSize: props.fontSizes[idx + 1] });
    }
  }

  function currentFontLabel() {
    const found = props.fontFamilies.find((f) => f.id === props.fontPrefs.fontFamily);
    return found?.label ?? props.fontPrefs.fontFamily;
  }

  return (
    <div class="content-toolbar no-print space-x-0.5">
      {/* Reload when the file changes on disk */}
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.preview_auto_refresh())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.preview_auto_refresh())}
              size="sm"
              pressed={props.autoRefresh}
              onChange={props.onToggleAutoRefresh}
            >
              <IconRefreshCw width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.preview_auto_refresh())}</TooltipContent>
      </Tooltip>
      {/* Wrap wide tables (fit width) vs horizontal scroll */}
      <Tooltip>
        <TooltipTrigger
          aria-label={(useLocale(), m.preview_wrap_tables())}
          render={(triggerProps) => (
            <Toggle
              {...triggerProps}
              aria-label={(useLocale(), m.preview_wrap_tables())}
              size="sm"
              pressed={props.tableWrap}
              onChange={props.onToggleTableWrap}
            >
              <IconTable width={14} height={14} />
            </Toggle>
          )}
        />
        <TooltipContent>{(useLocale(), m.preview_wrap_tables_hint())}</TooltipContent>
      </Tooltip>
      <Show when={props.onFind || props.onToggleFind}>
        <Tooltip>
          <TooltipTrigger
            aria-label={(useLocale(), m.preview_find())}
            render={(triggerProps) => (
              <Toggle
                {...triggerProps}
              aria-label={(useLocale(), m.preview_find())}
                size="sm"
                pressed={!!props.searchOpen}
                onChange={() => {
                  if (props.onToggleFind) {
                    props.onToggleFind();
                    return;
                  }
                  props.onFind?.();
                }}
              >
                <IconSearch width={14} height={14} />
              </Toggle>
            )}
          />
          <TooltipContent>{(useLocale(), m.preview_find())}</TooltipContent>
        </Tooltip>
      </Show>
      <Separator orientation="vertical" class="content-toolbar-separator" />
      {/* Font size */}
      <div class="content-toolbar-group">
        <Tooltip>
          <TooltipTrigger
            as="button"
            class="content-toolbar-btn"
            disabled={currentSizeIndex() <= 0}
            aria-label={(useLocale(), m.preview_font_decrease())}
            onClick={decreaseFont}
          >
            <IconMinus width={12} height={12} />
          </TooltipTrigger>
          <TooltipContent>{(useLocale(), m.preview_font_decrease())}</TooltipContent>
        </Tooltip>
        <span class="content-toolbar-value">{props.fontPrefs.fontSize}</span>
        <Tooltip>
          <TooltipTrigger
            as="button"
            class="content-toolbar-btn"
            disabled={currentSizeIndex() >= props.fontSizes.length - 1}
            aria-label={(useLocale(), m.preview_font_increase())}
            onClick={increaseFont}
          >
            <IconPlus width={12} height={12} />
          </TooltipTrigger>
          <TooltipContent>{(useLocale(), m.preview_font_increase())}</TooltipContent>
        </Tooltip>
      </div>
      <Separator orientation="vertical" class="content-toolbar-separator" />
      {/* Font family */}
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            as={DropdownMenuTrigger}
            class="content-toolbar-btn"
            aria-label={(useLocale(), m.preview_font_family({ name: currentFontLabel() }))}
          >
            <IconType width={14} height={14} />
          </TooltipTrigger>
          <TooltipContent>{currentFontLabel()}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent class="w-48">
          <DropdownMenuRadioGroup
            value={props.fontPrefs.fontFamily}
            onChange={(v) => props.onFontPrefsChange({ fontFamily: v })}
          >
            <For each={[...props.fontFamilies]}>
              {(fam) => (
                <DropdownMenuRadioItem value={fam.id}>
                  {fam.label}
                </DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
