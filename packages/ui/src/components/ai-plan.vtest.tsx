import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { AiPlan, type AiPlanItemModel } from "./ai-plan.tsx";

afterEach(cleanup);

const ITEMS: AiPlanItemModel[] = [
  { done: true, text: "Read the brief" },
  { done: false, text: "Draft the outline" },
  { done: false, text: "Review with the user" },
];

function boxes(baseElement: ParentNode) {
  return baseElement.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
}

function stepLines(baseElement: ParentNode) {
  // First trace line is the header; the rest are one per item.
  return baseElement.querySelectorAll('[data-slot="trace-line"]');
}

function trigger(baseElement: ParentNode) {
  return baseElement.querySelector('[data-slot="trace-collapsible-trigger"]')!;
}

describe("AiPlan", () => {
  it("renders via Plan: title, one checkbox row per item with done state", () => {
    const { baseElement, getByText } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={() => {}} />
    ));
    expect(getByText("Plan")).toBeTruthy();
    expect(getByText("Read the brief")).toBeTruthy();
    expect(getByText("Review with the user")).toBeTruthy();
    const allBoxes = boxes(baseElement);
    expect(allBoxes).toHaveLength(3);
    expect(allBoxes[0]!.checked).toBe(true);
    expect(allBoxes[1]!.checked).toBe(false);
    expect(allBoxes[2]!.checked).toBe(false);
    // Accessible name carries the step title.
    expect(allBoxes[1]!.getAttribute("aria-label")).toBe("Draft the outline");
    // No legacy .ai-plan-* markup survives the rewrite.
    expect(baseElement.querySelector(".ai-plan")).toBeNull();
    expect(baseElement.querySelector(".ai-plan-item")).toBeNull();
  });

  it("shows the translated done/total counter in the header", () => {
    const { baseElement } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={() => {}} />
    ));
    expect(baseElement.textContent).toContain("1 of 3 done");
  });

  it("clicking the second item's checkbox fires onToggleItem with index 1", () => {
    const onToggleItem = vi.fn();
    const { baseElement } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={onToggleItem} />
    ));
    fireEvent.click(boxes(baseElement)[1]!);
    flush();
    expect(onToggleItem).toHaveBeenCalledTimes(1);
    expect(onToggleItem).toHaveBeenCalledWith(1);
  });

  it("the clear (X) button fires onClear and does not collapse the card", () => {
    const onClear = vi.fn();
    const { baseElement, getByText, queryByText } = render(() => (
      <AiPlan items={ITEMS} onClear={onClear} onToggleItem={() => {}} />
    ));
    const clear = baseElement.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove from context"]',
    )!;
    expect(clear).toBeTruthy();
    // Outside the collapsible trigger: clicking it must not toggle.
    expect(trigger(baseElement).contains(clear)).toBe(false);
    fireEvent.click(clear);
    flush();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(trigger(baseElement).getAttribute("aria-expanded")).toBe("true");
    expect(queryByText("Draft the outline")).toBeTruthy();
    expect(getByText("Draft the outline")).toBeTruthy();
  });

  it("the header toggle collapses the list but keeps the counter; toggling again restores it", () => {
    const { baseElement, queryByText } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={() => {}} />
    ));
    const toggle = trigger(baseElement);
    fireEvent.click(toggle);
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Draft the outline")).toBeFalsy();
    expect(baseElement.textContent).toContain("1 of 3 done");
    fireEvent.click(toggle);
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(queryByText("Draft the outline")).toBeTruthy();
    expect(boxes(baseElement)).toHaveLength(3);
  });

  it("without streaming the first unfinished item stays pending, not running", () => {
    const { baseElement } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={() => {}} />
    ));
    const lines = stepLines(baseElement);
    expect(lines.length).toBe(4);
    // Header line: not running.
    expect(lines[0]!.getAttribute("data-status")).toBeNull();
    // Done item: no status; unfinished items: pending.
    expect(lines[2]!.getAttribute("data-status")).toBe("pending");
    expect(lines[3]!.getAttribute("data-status")).toBe("pending");
  });

  it("with streaming the first unfinished item is running and the rest stay pending", () => {
    const { baseElement } = render(() => (
      <AiPlan items={ITEMS} onClear={() => {}} onToggleItem={() => {}} streaming />
    ));
    const lines = stepLines(baseElement);
    expect(lines[0]!.getAttribute("data-status")).toBe("running");
    expect(lines[2]!.getAttribute("data-status")).toBe("running");
    expect(lines[3]!.getAttribute("data-status")).toBe("pending");
    expect(boxes(baseElement)[1]!.checked).toBe(false);
  });

  it("tracks a replaced list and a toggled item (streaming arrives via signals)", () => {
    const [items, setItems] = createSignal<AiPlanItemModel[]>(ITEMS);
    const [streaming, setStreaming] = createSignal(true);
    const onToggleItem = (index: number) => {
      setItems((current) =>
        current.map((item, i) => (i === index ? { ...item, done: !item.done } : item)),
      );
    };
    const { baseElement, queryByText } = render(() => (
      <AiPlan
        items={items()}
        onClear={() => {}}
        onToggleItem={onToggleItem}
        streaming={streaming()}
      />
    ));
    expect(baseElement.textContent).toContain("1 of 3 done");
    expect(stepLines(baseElement)[2]!.getAttribute("data-status")).toBe("running");

    // Host replaces the whole list (app__update_plan) and the user checks
    // the now-running second item off.
    fireEvent.click(boxes(baseElement)[1]!);
    flush();
    expect(baseElement.textContent).toContain("2 of 3 done");
    expect(boxes(baseElement)[1]!.checked).toBe(true);
    // The running marker moves to the next unfinished item.
    expect(stepLines(baseElement)[3]!.getAttribute("data-status")).toBe("running");

    // A fresh list from the model swaps titles and resets the counter.
    setItems([
      { done: false, text: "Gather sources" },
      { done: false, text: "Write the draft" },
    ]);
    flush();
    expect(queryByText("Gather sources")).toBeTruthy();
    expect(queryByText("Read the brief")).toBeFalsy();
    expect(baseElement.textContent).toContain("0 of 2 done");
    expect(boxes(baseElement)).toHaveLength(2);
    expect(boxes(baseElement)[0]!.checked).toBe(false);

    // Streaming ends: no step is running any more.
    setStreaming(false);
    flush();
    const lines = stepLines(baseElement);
    expect(lines[0]!.getAttribute("data-status")).toBeNull();
    expect(lines[1]!.getAttribute("data-status")).toBe("pending");
    expect(lines[2]!.getAttribute("data-status")).toBe("pending");
  });
});
