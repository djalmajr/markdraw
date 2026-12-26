import { createSignal, Show } from "solid-js";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";

interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** When set, a middle "deny" button appears, enabling a three-way choice
   *  (e.g. Save / Don't save / Cancel). Use `confirmThree` to read it. */
  denyLabel?: string;
  variant?: "default" | "destructive";
}

type ConfirmResult = "confirm" | "deny" | "cancel";

let showFn: ((opts: ConfirmOptions) => Promise<ConfirmResult>) | null = null;

/** MRK-131 slice 2: the dialog's open state, module-level so the gate
 *  readers below see it wherever they run. True from `showFn` until the
 *  dialog settles — every resolution path (a button, Esc, the backdrop)
 *  goes through `settle`, which is the only place it turns false. */
const [confirmOpen, setConfirmOpen] = createSignal(false);

/** Reactive: true while a confirm dialog is open. App shortcuts must not
 *  run behind it — app.tsx's handleKeyDown gates on this at its top. */
export function isConfirmOpen(): boolean {
  return confirmOpen();
}

/** The smallest gate app.tsx's handleKeyDown (and the second-instance
 *  open-file listener) apply: a shortcut runs only when no confirmation is
 *  open. Extracted from the handler so the unit test can drive the real
 *  gate against the real dialog state. */
export function appShortcutAllowed(): boolean {
  return !confirmOpen();
}

/** MRK-131 slice 2 F1: settle subscribers run once per settle (any
 *  resolution path — a button, Esc, the backdrop), AFTER the open state has
 *  turned false, so a reader of `isConfirmOpen()` sees the settled state:
 *  the notification goes through `queueMicrotask` (a batched signal write is
 *  flushed by then) and is queued BEFORE the promise resolves, so by the
 *  time the confirm promise settles, subscribers have already run. The
 *  second-instance open queue replays through it (pending-open-files.ts).
 *  Returns the unsubscribe. */
const settledListeners = new Set<() => void>();

export function onConfirmSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => { settledListeners.delete(listener); };
}

/**
 * Imperative confirm dialog. Returns a Promise that resolves to
 * true (confirmed) or false (cancelled/denied/dismissed).
 *
 * Requires `<ConfirmDialog />` to be mounted in the component tree.
 */
export function confirm(opts: ConfirmOptions): Promise<boolean> {
  if (!showFn) return Promise.resolve(false);
  return showFn(opts).then((r) => r === "confirm");
}

/**
 * Three-way variant — resolves "confirm" | "deny" | "cancel". Pass `denyLabel`
 * to render the middle button (e.g. Save / Don't save / Cancel). Dismissing the
 * dialog (Esc / backdrop) resolves "cancel", the safe no-op.
 */
export function confirmThree(opts: ConfirmOptions & { denyLabel: string }): Promise<ConfirmResult> {
  if (!showFn) return Promise.resolve("cancel");
  return showFn(opts);
}

export function ConfirmDialog() {
  const [options, setOptions] = createSignal<ConfirmOptions>({
    title: "",
  });
  let resolveFn: ((value: ConfirmResult) => void) | null = null;

  showFn = (opts) => {
    // Only one dialog shows: the one it replaces gets the safe answer, or its
    // caller would wait for ever.
    resolveFn?.("cancel");
    setOptions(opts);
    setConfirmOpen(true);
    return new Promise<ConfirmResult>((resolve) => {
      resolveFn = resolve;
    });
  };

  function settle(value: ConfirmResult) {
    // Idempotent per dialog (MRK-131 slice 2 fix round 1 F1
    // [settle-double-fire]): once this dialog's resolver is consumed, later
    // calls — a second click on a button mid exit-transition, a backdrop
    // dismiss after a button — return early. The settle listeners fire
    // exactly once per dialog, and the first choice stands.
    if (!resolveFn) return;
    setConfirmOpen(false);
    // Queued before the resolve: a subscriber (and the test awaiting the
    // promise) sees the settled state and the fired notification.
    queueMicrotask(() => {
      for (const listener of settledListeners) listener();
    });
    resolveFn(value);
    resolveFn = null;
  }

  return (
    <AlertDialog open={confirmOpen()} onOpenChange={(isOpen) => { if (!isOpen) settle("cancel"); }}>
      <AlertDialogContent>
        <AlertDialogTitle>{options().title}</AlertDialogTitle>
        <Show when={options().description}>
          {/* The whole of a long path is read before the answer: it wraps, and scrolls
              alone, with the buttons always on the screen. */}
          <AlertDialogDescription class="max-h-[50dvh] overflow-y-auto whitespace-pre-line wrap-anywhere">
            {options().description}
          </AlertDialogDescription>
        </Show>
        <div class="flex justify-end gap-2 mt-2">
          <Button variant="outline" size="sm" onClick={() => settle("cancel")}>
            {options().cancelLabel ?? (useLocale(), m.dialog_cancel())}
          </Button>
          <Show when={options().denyLabel}>
            <Button variant="outline" size="sm" onClick={() => settle("deny")}>
              {options().denyLabel}
            </Button>
          </Show>
          <Button
            variant={options().variant === "destructive" ? "destructive" : "default"}
            size="sm"
            onClick={() => settle("confirm")}
          >
            {options().confirmLabel ?? (useLocale(), m.dialog_confirm())}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
