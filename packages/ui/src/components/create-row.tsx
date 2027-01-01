import { createUniqueId, onCleanup, onSettled, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconFile from "~icons/lucide/file";
import IconFolder from "~icons/lucide/folder";
import type { CreatingAt } from "../composables/create-app-state.ts";
import { useApp } from "../context/app-context.tsx";
import { isInputMethodKey } from "../lib/input-method.ts";
import { createNameField, type NameField, nameFieldOf, NameRefusalNote } from "./file-tree-name-field.tsx";

interface CreateRowProps {
  kind: "file" | "folder";
  /** Left padding (px) so the row aligns with the surrounding tree depth. */
  indent: number;
  /** Leading icon (file/folder), supplied by the caller. */
  icon: JSX.Element;
  /** What outlives this row: the typed text and the answer of the disk. */
  field?: NameField;
  /** Called with the trimmed name on commit (Enter, or blur with text). A
   *  promise that rejects is a refusal: the row stays and says why. */
  onCommit: (name: string) => void | Promise<void>;
  /** Called once the entry exists. */
  onDone?: () => void;
  /** Called on Escape, or blur while empty. */
  onCancel: () => void;
}

/**
 * Transient inline row for naming a new file/folder in the tree. Mirrors the
 * rename UX: Enter commits, Escape cancels, blur commits (cancels if empty).
 * A refused name stays in the row with its reason, also after a blur: the row
 * does not take the focus back, and a later blur does not ask again.
 */
export function CreateRow(props: CreateRowProps) {
  let inputRef: HTMLInputElement | undefined;
  const field = untrack(() => props.field) ?? createNameField();
  const noteId = createUniqueId();
  let left = false;
  // The row is usually opened from a Kobalte menu item. When that menu closes
  // it restores focus to its trigger, which blurs (and would otherwise cancel)
  // the freshly-focused input. Until the user actually interacts, treat any
  // blur as that spurious focus-restoration and reclaim focus instead of
  // committing/cancelling. The short burst of focus attempts covers dropdown
  // implementations that restore focus after the row has already mounted.
  let interacted = field.draft !== null;
  let frameId: number | undefined;
  let timerIds: ReturnType<typeof setTimeout>[] = [];

  function focusInput() {
    if (field.isOver() || interacted || !inputRef) return;
    inputRef.focus();
  }

  function clearScheduledFocus() {
    if (frameId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
    for (const timerId of timerIds) {
      clearTimeout(timerId);
    }
    timerIds = [];
  }

  function scheduleFocus() {
    clearScheduledFocus();
    queueMicrotask(focusInput);
    if (typeof requestAnimationFrame === "function") {
      frameId = requestAnimationFrame(() => {
        frameId = undefined;
        focusInput();
      });
    }
    for (const delay of [0, 50, 150, 300]) {
      const id = setTimeout(() => {
        timerIds = timerIds.filter((timerId) => timerId !== id);
        focusInput();
      }, delay);
      timerIds.push(id);
    }
  }

  onSettled(() => {
    if (field.draft === null) {
      scheduleFocus();
    } else if (inputRef) {
      // The same request in a new row: the tree was read again.
      inputRef.value = field.draft;
      if (field.focused) {
        inputRef.focus();
        inputRef.setSelectionRange(field.caret, field.caret);
      }
    }
    return clearScheduledFocus;
  });

  onCleanup(() => {
    left = true;
    if (field.isOver() || !inputRef?.value) return;
    field.draft = inputRef.value;
    field.caret = inputRef.selectionStart;
  });

  function cancel() {
    field.cancel();
    props.onCancel();
  }

  function commit() {
    if (field.isOver()) return;
    const name = (inputRef?.value ?? "").trim();
    if (!name) {
      cancel();
      return;
    }
    void field.submit(name, () => props.onCommit(name)).then((created) => {
      if (created) props.onDone?.();
    });
  }

  function onBlur() {
    // Some engines send a blur when the focused row leaves the page.
    if (left) return;
    // Before the user has touched the input, a blur is the menu's close-time
    // focus restoration — reclaim focus rather than commit/cancel.
    if (!interacted) {
      scheduleFocus();
      return;
    }
    field.focused = false;
    if (!field.isRefused()) commit();
  }

  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    interacted = true;
    if (isInputMethodKey(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  }

  return (
    <>
      <div class="tree-item create-row" style={{ "padding-left": `${props.indent}px` }}>
        <span class="tree-icon" />
        <span class="tree-icon">{props.icon}</span>
        <input
          ref={inputRef}
          class="tree-create-input"
          type="text"
          spellcheck={false}
          autocomplete="off"
          placeholder={(useLocale(), props.kind === "file" ? m.tree_create_file_placeholder() : m.tree_create_folder_placeholder())}
          readonly={field.busy()}
          aria-invalid={field.refusal() ? "true" : undefined}
          aria-describedby={field.refusal() ? noteId : undefined}
          onInput={(e) => {
            interacted = true;
            if (!field.typed(e.currentTarget.value)) e.currentTarget.value = field.draft ?? "";
          }}
          onKeyDown={onKeyDown}
          onFocus={() => { field.focused = true; }}
          onBlur={onBlur}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        />
      </div>
      <NameRefusalNote field={field} id={noteId} indent={props.indent} />
    </>
  );
}

/** The row of a request for a new entry of the app state. */
export function NewEntryRow(props: {
  request: CreatingAt;
  indent: number;
  onCreate?: (parentPath: string, name: string, kind: "file" | "folder", rootId: string) => void | Promise<void>;
}) {
  const app = useApp();
  const request = untrack(() => props.request);
  const close = () => {
    if (app.creatingAt() === request) app.setCreatingAt(null);
  };
  return (
    <CreateRow
      kind={request.kind}
      indent={props.indent}
      icon={request.kind === "folder" ? <IconFolder width={14} height={14} /> : <IconFile width={14} height={14} />}
      field={nameFieldOf(request)}
      onCommit={(name) => props.onCreate?.(request.parentPath, name, request.kind, request.rootId)}
      onDone={close}
      onCancel={close}
    />
  );
}
