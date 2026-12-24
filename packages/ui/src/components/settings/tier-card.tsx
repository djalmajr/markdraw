import { Show, createUniqueId } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconCheck from "~icons/lucide/check";

export interface TierCardProps {
  title: string;
  description: string;
  badge?: string;
  selected: boolean;
  onSelect: () => void;
  /** Render unselectable (dimmed, no-op click) — e.g. Complete with no
   *  embedding provider connected. */
  disabled?: boolean;
  /** Extra line under the description (e.g. why the tier is unavailable). */
  note?: string;
}

/** A Workspace-indexing tier card (Off / Fast / Complete) — DJA-15. */
export function TierCard(props: TierCardProps): JSX.Element {
  const titleId = createUniqueId();
  const descriptionId = createUniqueId();
  const noteId = createUniqueId();
  return (
    <button
      type="button"
      role="radio"
      aria-labelledby={titleId}
      aria-describedby={props.note ? `${descriptionId} ${noteId}` : descriptionId}
      aria-checked={props.selected ? "true" : "false"}
      aria-disabled={props.disabled ? "true" : "false"}
      disabled={props.disabled}
      class={["settings-tier-card", {
        "settings-tier-card-selected": props.selected,
        "settings-tier-card-disabled": props.disabled,
      }]}
      
      onClick={() => {
        if (!props.disabled) props.onSelect();
      }}
    >
      <div class="settings-tier-head">
        <span id={titleId} class="settings-tier-title">{props.title}</span>
        <Show when={props.badge}>
          <span class="settings-tier-badge">{props.badge}</span>
        </Show>
        <Show when={props.selected}>
          <IconCheck width={14} height={14} class="settings-tier-check" />
        </Show>
      </div>
      <p id={descriptionId} class="settings-tier-desc">{props.description}</p>
      <Show when={props.note}>
        <p id={noteId} class="settings-tier-note">{props.note}</p>
      </Show>
    </button>
  );
}
