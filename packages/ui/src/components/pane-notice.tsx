import { For, createMemo, onCleanup } from "solid-js";
import { useLocale } from "@markdraw/i18n/solid";
import type { PaneStore } from "../composables/create-pane-store.ts";
import { Button } from "./ui/button.tsx";

/** What the host has to say about one document, with what the person can do
 *  about it. The functions are read while drawing, and again when the language or
 *  a signal they read changes. */
export interface DocumentNotice {
  text: () => string;
  actions: readonly {
    label: () => string;
    /** `pane` is the one whose button was pressed. */
    run: (pane: PaneStore) => void;
  }[];
}

export interface PaneNoticeProps {
  notice: DocumentNotice;
  pane: PaneStore;
  /** Screen readers hear the text. False when another pane shows the same
   *  notice, or they would hear it twice. */
  announce: boolean;
  /** The notice left with the focus inside it. */
  onFocusLost?: () => void;
}

/** A strip above the text of a pane that stays until its cause is gone. It never
 *  takes the focus. */
export function PaneNotice(props: PaneNoticeProps) {
  let strip: HTMLDivElement | undefined;
  // The same words again must not touch the page: it would be announced again.
  const text = createMemo(() => (useLocale(), props.notice.text()));
  onCleanup(() => {
    if (strip?.contains(strip.ownerDocument.activeElement)) props.onFocusLost?.();
  });
  return (
    <div class="pane-notice" data-slot="pane-notice" ref={strip}>
      <p class="pane-notice-text" role={props.announce ? "alert" : undefined}>{text()}</p>
      <div class="pane-notice-actions">
        {/* By position, so a button keeps the focus when the notice changes. */}
        <For each={props.notice.actions} keyed={false}>
          {(action) => (
            <Button type="button" variant="outline" onClick={() => action().run(props.pane)}>
              {(useLocale(), action().label())}
            </Button>
          )}
        </For>
      </div>
    </div>
  );
}
