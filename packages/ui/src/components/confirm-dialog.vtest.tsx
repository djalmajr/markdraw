// MRK-131 slice 2 — the confirmation gate. `isConfirmOpen` / `appShortcutAllowed`
// (confirm-dialog.tsx) are reactive and reset on EVERY resolution path — each
// button, Esc and the backdrop — so the app's shortcut gate (handleKeyDown,
// app.tsx) stays blocked while the dialog is up and works again after it,
// while the dialog's OWN keys keep working behind the gate.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { flush } from "solid-js";
import {
  ConfirmDialog,
  appShortcutAllowed,
  confirmThree,
  isConfirmOpen,
  onConfirmSettled,
} from "./confirm-dialog.tsx";

afterEach(() => {
  cleanup();
});

function mountAndOpen() {
  render(() => <ConfirmDialog />);
  flush();
  const pending = confirmThree({
    title: "Unsaved changes",
    description: "These tabs have unsaved changes: notes.md",
    confirmLabel: "Save and close",
    denyLabel: "Discard",
    cancelLabel: "Cancel",
  });
  flush();
  return pending;
}

describe("confirm-dialog gate (MRK-131 slice 2)", () => {
  it("a dialog that takes the place of another answers it with cancel, and waits for its own answer", async () => {
    const first = mountAndOpen();
    const second = confirmThree({ title: "Could not save", confirmLabel: "OK", denyLabel: "Later" });
    flush();
    expect(await first).toBe("cancel");
    expect(isConfirmOpen()).toBe(true);
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(await second).toBe("confirm");
    flush();
    expect(isConfirmOpen()).toBe(false);
  });

  it("the gate is false at rest and true while a confirm is pending", async () => {
    render(() => <ConfirmDialog />);
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);

    const pending = confirmThree({
      title: "Unsaved changes",
      description: "These tabs have unsaved changes: notes.md",
      confirmLabel: "Save and close",
      denyLabel: "Discard",
      cancelLabel: "Cancel",
    });
    flush();
    // The smallest extracted entry the app's handleKeyDown applies: with the
    // real dialog open, the gate says NO — an app shortcut does nothing.
    expect(isConfirmOpen()).toBe(true);
    expect(appShortcutAllowed()).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await pending).toBe("cancel");
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);
  });

  it("the Confirm button resolves and resets the gate", async () => {
    const pending = mountAndOpen();
    expect(appShortcutAllowed()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save and close" }));
    expect(await pending).toBe("confirm");
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);
  });

  it("the Deny button resolves and resets the gate", async () => {
    const pending = mountAndOpen();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(await pending).toBe("deny");
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);
  });

  it("the Cancel button resolves and resets the gate", async () => {
    const pending = mountAndOpen();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await pending).toBe("cancel");
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);
  });

  it("Esc dismisses the open dialog — the dialog's own keys work behind the gate — and resets it", async () => {
    const pending = mountAndOpen();
    expect(appShortcutAllowed()).toBe(false);
    // The dialog's own dismiss key: it belongs to the dialog, not to the
    // gated global handler, so it still works while the gate is shut.
    const dialog = screen.getByRole("alertdialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(await pending).toBe("cancel");
    flush();
    expect(isConfirmOpen()).toBe(false);
    expect(appShortcutAllowed()).toBe(true);
  });

  // MRK-131 slice 2 fix round 1 F1 [settle-double-fire]: settle is idempotent
  // per dialog — the second call of ANY kind (a double click mid
  // exit-transition, a dismiss after a button) returns early; the listeners
  // fire exactly once and the first choice stands.
  it("a double click on Cancel notifies the subscribers exactly once", async () => {
    render(() => <ConfirmDialog />);
    flush();
    const seen: boolean[] = [];
    const stop = onConfirmSettled(() => { seen.push(isConfirmOpen()); });
    const pending = confirmThree({
      title: "Unsaved changes",
      description: "notes.md",
      confirmLabel: "Save and close",
      denyLabel: "Discard",
      cancelLabel: "Cancel",
    });
    flush();
    // The element stays clickable mid exit-transition; both clicks reach
    // settle (the reviewer's probe saw [false,false] before the fix).
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancel);
    fireEvent.click(cancel);
    expect(await pending).toBe("cancel");
    flush();
    expect(seen).toEqual([false]); // exactly once
    stop();
  });

  it("a Confirm followed by a dismiss attempt notifies once and keeps the first choice", async () => {
    render(() => <ConfirmDialog />);
    flush();
    const seen: boolean[] = [];
    const stop = onConfirmSettled(() => { seen.push(isConfirmOpen()); });
    const pending = confirmThree({
      title: "Unsaved changes",
      description: "notes.md",
      confirmLabel: "Save and close",
      denyLabel: "Discard",
      cancelLabel: "Cancel",
    });
    flush();
    fireEvent.click(screen.getByRole("button", { name: "Save and close" }));
    // The dismiss paths (backdrop pointerdown, Escape) go through
    // onOpenChange(false) → settle; after the Confirm they must return
    // early — no second notification, and the promise keeps "confirm".
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(await pending).toBe("confirm");
    flush();
    expect(seen).toEqual([false]);
    stop();
  });

  it("onConfirmSettled fires once per settle, AFTER the open state turned false, until unsubscribed", async () => {
    // MRK-131 slice 2 F1: the second-instance open queue replays through
    // this subscription — the REAL dialog state must be settled (and the
    // subscriber told) on every resolution path, once.
    render(() => <ConfirmDialog />);
    flush();
    const seen: boolean[] = [];
    const stop = onConfirmSettled(() => { seen.push(isConfirmOpen()); });

    const first = confirmThree({
      title: "Unsaved changes",
      description: "notes.md",
      confirmLabel: "Save and close",
      denyLabel: "Discard",
      cancelLabel: "Cancel",
    });
    flush();
    expect(seen).toEqual([]); // not settled yet

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(await first).toBe("deny");
    expect(seen).toEqual([false]); // once, with the settled state

    stop();
    const second = confirmThree({
      title: "Unsaved changes",
      description: "notes.md",
      confirmLabel: "Save and close",
      denyLabel: "Discard",
      cancelLabel: "Cancel",
    });
    flush();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await second).toBe("cancel");
    // Unsubscribed: the second settle does not fire.
    expect(seen).toEqual([false]);
  });
});
