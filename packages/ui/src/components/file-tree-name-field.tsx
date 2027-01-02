import { createSignal, onSettled, Show } from "solid-js";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { isEntryName, NameRefusal, nameRefusalOf } from "@markdraw/core/entry-name.ts";
import type { QualifiedPath } from "@markdraw/core/types.ts";
import type { CreatingAt } from "../composables/create-app-state.ts";
import { showToast } from "./ui/toast.tsx";

const LONGEST_NAME_SHOWN = 48;
/** The chevron and the icon before a name, with their gaps. */
const ICONS_WIDTH = 44;

/** A long name keeps its start and its end, where the extension is. */
export function shortEntryName(name: string): string {
  if (name.length <= LONGEST_NAME_SHOWN) return name;
  return `${name.slice(0, 30)}…${name.slice(-16)}`;
}

function refusalText(refusal: NameRefusal, path: boolean): string {
  const name = shortEntryName(refusal.entryName);
  switch (refusal.reason) {
    case "exists": return m.tree_name_exists({ name });
    case "file-in-path": return m.tree_name_file_in_path({ name });
    case "invalid": return path ? m.tree_path_invalid({ name }) : m.tree_name_invalid({ name });
    case "not-accepted": return m.tree_name_not_accepted({ name });
    case "outside": return m.tree_name_outside({ name });
    case "too-long": return m.tree_name_too_long({ name });
    case "denied": return m.tree_name_denied({ name });
    case "gone": return m.entry_gone({ name });
    case "failed": return m.tree_name_failed({ name });
  }
}

const tell = (title: string) => showToast({ title, variant: "error", duration: 8000 });

/**
 * One request for a name: a new file, a new folder or a rename. It lives as long
 * as the request, not as long as its row: reading the tree again mounts the rows
 * of a changed folder anew, and the typed text must come back in the new row.
 * `original` is the name to change; without it the entry is new, and can have a
 * path.
 */
export function createNameField(original?: string) {
  const path = original === undefined;
  const [refusal, setRefusal] = createSignal<NameRefusal | null>(null);
  const [busy, setBusy] = createSignal(false);
  // The signals are for the screen, and show a write only after the next flush.
  // Two keys can come before it, so the decisions read these.
  let refused = false;
  let running = false;
  let over = false;
  let cancelled = false;

  return {
    refusal,
    path,
    busy,
    /** The text in the field, null while nobody changed it. */
    draft: null as string | null,
    caret: null as number | null,
    /** Whether the field had the focus when its row left the page. */
    focused: false,
    /** How the person ended the field: the entry has the name, or Escape gave it
     *  up. Null while it is open, and when it lost its place. */
    outcome: null as "done" | "cancelled" | null,
    isOver: () => over,
    /** The refused name is still in the field, as it was refused. */
    isRefused: () => refused,

    /** Takes a change of the text. False while the disk works on the name: its
     *  answer is about that name, so the field keeps it until then. */
    typed(text: string): boolean {
      if (running) return false;
      this.draft = text;
      refused = false;
      setRefusal(null);
      return true;
    },

    /** Asks for the name. True when the entry has it. */
    async submit(name: string, run: () => void | Promise<void>): Promise<boolean> {
      if (running || over) return false;
      this.draft = name;
      const refuse = (reason: NameRefusal) => {
        refused = true;
        setRefusal(reason);
      };
      if (!isEntryName(name, { path })) {
        refuse(new NameRefusal("invalid", name));
        return false;
      }
      running = true;
      setBusy(true);
      try {
        await run();
        if (!over) this.outcome = "done";
        over = true;
        return true;
      } catch (error) {
        console.error("Name refused:", error);
        running = false;
        setBusy(false);
        const reason = nameRefusalOf(error, name);
        if (!over) refuse(reason);
        else if (!cancelled) tell(refusalText(reason, path));
        return false;
      }
    },

    /** The person gave the name up: nothing more is said about it. */
    cancel(): void {
      over = true;
      cancelled = true;
      this.outcome = "cancelled";
    },

    /** The field lost its place. A typed name does not go without a word: when
     *  the disk still has to answer, its refusal says it. */
    leave(): void {
      if (over) return;
      over = true;
      const name = this.draft?.trim();
      if (!running && name && name !== original) tell(m.tree_name_dropped({ name: shortEntryName(name) }));
    },
  };
}

export type NameField = ReturnType<typeof createNameField>;

const fields = new WeakMap<object, NameField>();

/** The field of a request: a `creatingAt` or an `editingPath` of the app state. */
export function nameFieldOf(request: CreatingAt | QualifiedPath): NameField {
  let field = fields.get(request);
  if (!field) {
    field = createNameField("path" in request ? request.path.slice(request.path.lastIndexOf("/") + 1) : undefined);
    fields.set(request, field);
  }
  return field;
}

/**
 * The reason under a name field. It takes its own room and pushes the rows
 * below. A press on one of them takes the focus from the field, which can refuse
 * the name right then: the reason waits for the release, or the row would move
 * away under the pointer and lose the click.
 */
export function NameRefusalNote(props: { field: NameField; id: string; /** Left padding (px) of the row above. */ indent: number }) {
  const [pressed, setPressed] = createSignal(false);
  let noteRef: HTMLDivElement | undefined;

  onSettled(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const press = () => {
      clearTimeout(timer);
      setPressed(true);
    };
    // The click comes right after the release.
    const release = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setPressed(false), 0);
    };
    window.addEventListener("pointerdown", press, true);
    const ends = ["pointerup", "pointercancel", "blur"] as const;
    for (const end of ends) window.addEventListener(end, release, end !== "blur");
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", press, true);
      for (const end of ends) window.removeEventListener(end, release, end !== "blur");
    };
  });

  const shown = () => (pressed() ? null : props.field.refusal());

  // The region is on the page before its text, or some screen readers miss it.
  return (
    <div ref={noteRef} id={props.id} role="alert">
      <Show when={shown()}>
        {(refusal) => (
          <p
            ref={() => {
              if (props.field.focused) queueMicrotask(() => noteRef?.scrollIntoView({ block: "nearest" }));
            }}
            class="tree-name-refusal"
            style={{ "margin-left": `min(${props.indent + ICONS_WIDTH}px, 40%)` }}
          >
            {(useLocale(), refusalText(refusal(), props.field.path))}
          </p>
        )}
      </Show>
    </div>
  );
}
