import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconCheck from "~icons/lucide/check";
import IconChevronDown from "~icons/lucide/chevron-down";
import { MenuRadioItem } from "@ui-sdk/solid/menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

export interface PillOption {
  value: string;
  label: string;
}

export interface PillPickerProps {
  options: PillOption[];
  /** Currently selected value. */
  current?: string;
  /** Label shown on the trigger pill. */
  currentLabel: string;
  onSelect: (value: string) => void;
  ariaLabel?: string;
  title?: string;
  /** Capitalize the trigger + row labels (e.g. reasoning effort: off/low/…). */
  capitalize?: boolean;
  /** Direction for the menu. Composer footer pickers open upward. */
  placement?: "bottom-start" | "top-start";
}

/**
 * A compact menu of options that shares the {@link ModelPicker}'s look — the same
 * `.ai-mp-trigger` pill and `.ai-mp-popover` rows with a right-aligned check —
 * but without the search header or provider groups. Used for the composer bar's
 * short-list selects (mode, reasoning effort) so all three pills are consistent.
 */
export function PillPicker(props: PillPickerProps): JSX.Element {
  let trigger: HTMLElement | undefined;

  return (
    // Not modal: the first press outside closes the list and does its own work.
    <DropdownMenu gutter={4} modal={false}>
      <DropdownMenuTrigger
        as="button"
        ref={(el: HTMLElement) => (trigger = el)}
        type="button"
        class="ai-mp-trigger"
        title={props.title ?? props.currentLabel}
        aria-label={props.ariaLabel ?? props.currentLabel}
      >
        <span class={["ai-mp-trigger-label", { "ai-mp-capitalize": props.capitalize }]} >
          {props.currentLabel}
        </span>
        <IconChevronDown width={13} height={13} class="ai-mp-trigger-chevron" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        class="ai-mp-popover ai-mp-popover-compact"
        side={props.placement === "top-start" ? "top" : "bottom"}
        align="start"
        // A click does not focus the button, and the menu would go back to
        // what had the focus before it.
        finalFocus={() => trigger}
      >
        <DropdownMenuRadioGroup
          class="ai-mp-list"
          aria-label={props.ariaLabel ?? props.currentLabel}
          value={props.current ?? null}
          onValueChange={(value: string) => props.onSelect(value)}
        >
          <For each={props.options}>
            {(opt) => (
              <MenuRadioItem
                value={opt.value}
                closeOnSelect
                class={["ai-mp-row outline-none data-[highlighted]:!bg-accent", {
                  "ai-mp-row-active": opt.value === props.current,
                  "ai-mp-capitalize": props.capitalize,
                }]}
              >
                <span class="ai-mp-row-label">{opt.label}</span>
                <Show when={opt.value === props.current}>
                  <IconCheck width={14} height={14} class="ai-mp-row-check" />
                </Show>
              </MenuRadioItem>
            )}
          </For>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
