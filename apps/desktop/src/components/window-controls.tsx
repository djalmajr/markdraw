import { Show, createSignal, onSettled } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { bindAboveModals } from "@markdraw/ui/lib/above-modals.ts";

/** `minimize`/`maximize` default to shown; Linux hides the ones its compositor
 *  doesn't perform (see `window_capabilities`). Close is always there.
 *
 *  They work with a dialog of the app open too (`bindAboveModals`, MRK-196). They are
 *  out of the Tab order, as the buttons of a window of the system: Tab stays in the dialog. */
export function WindowControls(props: { minimize?: boolean; maximize?: boolean }) {
  const [isMax, setIsMax] = createSignal(false);

  onSettled(() => {
    const win = getCurrentWindow();
    void invoke<boolean>("window_is_maximized").then(setIsMax);
    const unlistenPromise = win.onResized(() => {
      void invoke<boolean>("window_is_maximized").then(setIsMax);
    });
    return () => {
      void unlistenPromise.then((fn) => fn());
    };
  });

  // Not in the `ref`: there the element is not in the page yet, and the browser refuses
  // to show it in the top layer with an error that leaves the app with nothing drawn.
  let layer!: HTMLDivElement;
  onSettled(() => bindAboveModals(layer));

  const win = () => getCurrentWindow();

  return (
    <div class="win-controls-layer" ref={layer}>
      {/* A press does not take the keyboard from the dialog, or from the text. */}
      <div class="win-controls" onMouseDown={(e) => e.preventDefault()} role="group" aria-label={(useLocale(), m.window_controls())}>
        <Show when={props.minimize ?? true}>
          <button
            class="win-controls-btn"
            tabindex={-1}
            aria-label="Minimize"
            title="Minimize"
            onClick={() => void win().minimize()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1">
              <line x1="0" y1="5" x2="10" y2="5" />
            </svg>
          </button>
        </Show>
        <Show when={props.maximize ?? true}>
          <button
            class="win-controls-btn"
            tabindex={-1}
            aria-label={isMax() ? "Restore" : "Maximize"}
            title={isMax() ? "Restore" : "Maximize"}
            onClick={() => void invoke("toggle_maximize_instant")}
          >
            {isMax() ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1">
                <rect x="0.5" y="2.5" width="7" height="7" />
                <path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1">
                <rect x="0.5" y="0.5" width="9" height="9" />
              </svg>
            )}
          </button>
        </Show>
        <button
          class="win-controls-btn win-controls-btn-close"
          tabindex={-1}
          aria-label="Close"
          title="Close"
          onClick={() => void win().close()}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1">
            <line x1="0" y1="0" x2="10" y2="10" />
            <line x1="10" y1="0" x2="0" y2="10" />
          </svg>
        </button>
      </div>
    </div>
  );
}
