// MRK-196, MRK-444 — the window buttons work with a dialog of the app open.
// The real `WindowControls` (apps/desktop) and a real dialog of the app
// (`UpdateAvailableDialog`) are mounted over a page; the disk and the window
// are stubbed through the Tauri internals, as the app-mount tests do.
//
// What is proved here (happy-dom): the dialog's own modal path runs (the page
// is made inert by the library) and the buttons are kept OUT of that inert —
// the mechanism of the persistent layer (`bindAboveModals`) — and a press on
// a button fires its window command with the dialog staying open. What the
// top layer and the backdrop do with the real press — the buttons seen above
// the backdrop, the keyboard back in the dialog after minimize, a dialog
// opened before a later mount of the buttons — is only true in the real app:
// tests/e2e/tauri/window-buttons-over-a-dialog.e2e.ts. happy-dom has no top
// layer and portals the dialog to the body, where the mount-order detail of
// the ref double-counts the freeze; the app mounts the buttons before any
// dialog, as its lifecycle says.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Show, createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";

// The Tauri modules read the internals off `window`, which is what they bind
// to in the app; the event plugin of `onResized` needs its registry. The
// library freezes the page after a paint (`requestAnimationFrame` + timer),
// so the settle below waits a real frame through, as the app-mount tests do
// with fake timers.
const invokes: string[] = [];
let invokeImpl: (command: string, args: Record<string, unknown>) => Promise<unknown> = async () => null;
const internals = {
  invoke: (command: string, args: Record<string, unknown>) => invokeImpl(command, args ?? {}),
  transformCallback: () => 1,
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
};
const eventInternals = { unregisterListener: () => {} };

// happy-dom has no popovers. These two refuse what a browser refuses: one that is not in
// the page (the app then drew nothing), and one that is shown already.
const shown = new Set<HTMLElement>();
const popovers = HTMLElement.prototype as { showPopover?: () => void; hidePopover?: () => void };
beforeEach(() => {
  popovers.showPopover = function (this: HTMLElement) {
    if (!this.isConnected || shown.has(this)) throw new DOMException("not in the page, or shown", "InvalidStateError");
    shown.add(this);
  };
  popovers.hidePopover = function (this: HTMLElement) {
    shown.delete(this);
  };
});
afterEach(() => {
  delete popovers.showPopover;
  delete popovers.hidePopover;
  shown.clear();
});

beforeEach(() => {
  invokes.length = 0;
  invokeImpl = async (command) => {
    invokes.push(command);
    return command === "window_is_maximized" ? false : null;
  };
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = internals;
  (window as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = eventInternals;
});

afterEach(async () => {
  cleanup();
  // The `onResized` unlisten of the component runs through the event plugin;
  // let its promise land while the internals are still on the window.
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const key of ["__TAURI_INTERNALS__", "__TAURI_EVENT_PLUGIN_INTERNALS__"]) {
    delete (window as Record<string, unknown>)[key];
  }
});

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 60));
  flush();
};

import { WindowControls } from "../../../../apps/desktop/src/components/window-controls.tsx";
import { UpdateAvailableDialog } from "./update-available-dialog.tsx";

function dialog() {
  return (
    <UpdateAvailableDialog
      open
      version="0.11.0"
      currentVersion="0.10.0"
      notes="## Notes"
      downloadProgress={null}
      onInstall={() => {}}
      onDismiss={() => {}}
    />
  );
}

describe("the window buttons with a dialog open (MRK-196)", () => {
  it("keeps the buttons out of the dialog's inert, inside the page the dialog makes inert", async () => {
    const { container } = render(() => (
      <div>
        <div class="the-page">
          <button type="button">somewhere of the page</button>
        </div>
        <WindowControls />
        {dialog()}
      </div>
    ));
    await settle();
    const page = container.querySelector<HTMLElement>(".the-page")!;
    const layer = container.querySelector<HTMLElement>(".win-controls-layer")!;
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".win-controls-btn")];
    expect(buttons).toHaveLength(3);

    // The library's modal path is on: the page of the app is inert while the
    // dialog is open — the dialog behaves over the page exactly as before.
    expect(page.inert).toBe(true);
    // The buttons ride out of it: no inert ancestor from the layer down.
    expect(layer.closest("[inert]")).toBeNull();
    for (const button of buttons) {
      expect(button.closest("[inert]")).toBeNull();
    }

    // B3: the three buttons are not part of the Tab order — Tab, and the
    // dialog's own cycle, keep what the dialog holds.
    for (const button of buttons) {
      expect(button.getAttribute("tabindex")).toBe("-1");
    }

    // The layer is the library's own: a manual popover bound as persistent,
    // and the buttons are a named group (the pattern of the library, and
    // how the e2e reaches them with the dialog's own "Close" beside them).
    expect(layer.getAttribute("popover")).toBe("manual");
    expect(shown.has(layer)).toBe(true);
    const group = layer.querySelector('[role="group"]');
    expect(group).not.toBeNull();
    expect(group!.getAttribute("aria-label")).toBe("Window");
  });

  it("a press on a button takes its window command and the dialog stays open", async () => {
    const { container } = render(() => (
      <div>
        <div class="the-page">page</div>
        <WindowControls />
        {dialog()}
      </div>
    ));
    await settle();
    const close = container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    // What the browser would do next is to give the keyboard to the button.
    expect(fireEvent.mouseDown(close)).toBe(false);
    fireEvent.click(close);
    await settle();
    // The close command went to the window, and the dialog is not dismissed
    // by a press that belongs to the layer. (Without a top layer the library
    // portals the dialog to the body, as `portalTarget` says.)
    expect(invokes.filter((command) => command === "plugin:window|close")).not.toHaveLength(0);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it("a browser that refuses the top layer leaves the buttons, and the page goes on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    popovers.showPopover = () => {
      throw new DOMException("refused", "InvalidStateError");
    };
    const [count, setCount] = createSignal(0);
    const { container } = render(() => <div><WindowControls /><span class="count" data-count={count()} /></div>);
    await settle();
    setCount(1);
    await settle();
    expect(container.querySelector<HTMLElement>(".count")!.dataset.count).toBe("1");
    expect(container.querySelectorAll(".win-controls-btn")).toHaveLength(3);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("lets the layer go when the buttons leave the page", async () => {
    const [showButtons, setShowButtons] = createSignal(true);
    const { container } = render(() => <Show when={showButtons()}>{() => <WindowControls />}</Show>);
    await settle();
    const layer = container.querySelector<HTMLElement>(".win-controls-layer")!;
    expect(shown.has(layer)).toBe(true);
    setShowButtons(false);
    await settle();
    expect(layer.isConnected).toBe(false);
    expect(shown.has(layer)).toBe(false);
  });
});
