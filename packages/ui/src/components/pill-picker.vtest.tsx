import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { PillPicker } from "./pill-picker.tsx";

afterEach(cleanup);

const OPTIONS = [
  { value: "ask", label: "Ask" },
  { value: "build", label: "Build" },
  { value: "plan", label: "Plan" },
];

const byKeyboard = (button: HTMLElement) => {
  button.focus();
  fireEvent.click(button, { detail: 0 });
};

async function openPicker(open = byKeyboard) {
  const onSelect = vi.fn();
  const [current, setCurrent] = createSignal("build");
  render(() => (
    <PillPicker
      options={OPTIONS}
      current={current()}
      currentLabel={current()}
      ariaLabel="Chat mode"
      onSelect={(value) => {
        onSelect(value);
        setCurrent(value);
      }}
    />
  ));
  const trigger = screen.getByRole("button", { name: "Chat mode" });
  open(trigger);
  flush();
  await screen.findByRole("menu");
  return { onSelect, trigger };
}
const option = (name: string) => screen.getByRole("menuitemradio", { name });
const press = (key: string) => {
  fireEvent.keyDown(document.activeElement!, { key });
  flush();
};

describe("PillPicker", () => {
  it("announces the current option, and only it", async () => {
    await openPicker();
    expect(OPTIONS.map((o) => option(o.label).getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
  });

  it("moves with the arrows, Home and End, as one stop of Tab", async () => {
    const { onSelect } = await openPicker();
    for (const [key, name] of [["Home", "Ask"], ["ArrowDown", "Build"], ["End", "Plan"], ["ArrowUp", "Build"]] as const) {
      press(key);
      expect(document.activeElement, key).toBe(option(name));
      const stops = OPTIONS.filter((o) => option(o.label).tabIndex === 0);
      expect(stops.length).toBeLessThanOrEqual(1);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("opened by a click that does not focus the button, Escape still goes to the button", async () => {
    render(() => <button type="button">Before</button>);
    const { trigger } = await openPicker((button) => {
      screen.getByRole("button", { name: "Before" }).focus();
      fireEvent.pointerDown(button, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(button, { button: 0, pointerType: "mouse" });
      fireEvent.click(button, { detail: 1 });
    });
    option("Build").focus();
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("one press on the composer closes the list and leaves the focus there", async () => {
    render(() => <textarea aria-label="Composer" />);
    await openPicker();
    const composer = screen.getByRole("textbox", { name: "Composer" });
    for (const event of [
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
    ]) expect(composer.dispatchEvent(event), event.type).toBe(true);
    // What the browser does with a press that nobody took.
    composer.focus();
    fireEvent.pointerUp(composer, { button: 0, pointerType: "mouse" });
    fireEvent.click(composer, { detail: 1 });
    flush();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(composer);
  });

  it("Enter picks the option, closes the list and goes back to the button", async () => {
    const { onSelect, trigger } = await openPicker();
    press("End");
    press("Enter");
    expect(onSelect.mock.calls).toEqual([["plan"]]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
