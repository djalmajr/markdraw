import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { StackTrace, parseStackTrace } from "./stack-trace.tsx";

afterEach(cleanup);

const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'total')",
  "    at formatInvoice (app/lib/billing.ts:42:31)",
  "    at InvoiceRow (app/components/invoice-row.tsx:18:12)",
  "    at renderWithHooks (node_modules/react-dom/cjs/react-dom.development.js:14985:18)",
  "    at beginWork (node_modules/react-dom/cjs/react-dom.development.js:19049:16)",
].join("\n");

describe("StackTrace", () => {
  it("renders the error as the title and the app frames open by default", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack={STACK} />
      </div>
    ));
    expect(
      getByText("Failed: TypeError: Cannot read properties of undefined (reading 'total')"),
    ).toBeTruthy();
    expect(getByText("formatInvoice in app/lib/billing.ts:42")).toBeTruthy();
    expect(getByText("InvoiceRow in app/components/invoice-row.tsx:18")).toBeTruthy();
  });

  it("folds the framework frames into their own collapsible", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack={STACK} />
      </div>
    ));
    expect(getByText("2 framework frames")).toBeTruthy();
    expect(queryByText(/renderWithHooks/)).toBeFalsy();
    const triggers = container.querySelectorAll('[data-slot="trace-collapsible-trigger"]');
    fireEvent.click(triggers[triggers.length - 1]!);
    flush();
    expect(getByText(/at renderWithHooks/)).toBeTruthy();
  });

  it("calls onFrameClick with the parsed frame when an app frame is clicked", () => {
    const onFrameClick = vi.fn();
    parseStackTrace(STACK);
    const { getByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack={STACK} onFrameClick={onFrameClick} />
      </div>
    ));
    fireEvent.click(getByText("formatInvoice in app/lib/billing.ts:42"));
    expect(onFrameClick).toHaveBeenCalledTimes(1);
    expect(onFrameClick.mock.calls[0]![0]).toMatchObject({
      name: "formatInvoice",
      file: "app/lib/billing.ts",
      lineNumber: "42",
      column: "31",
      internal: false,
    });
  });

  it("folds non-parenthesized framework frames by the raw line", () => {
    const stack = [
      "Error: boom",
      "    at formatInvoice (app/lib/billing.ts:42:31)",
      "    at node_modules/pkg/index.js:10:5",
      "    at node:internal/modules/run_main:125:12",
    ].join("\n");
    const parsed = parseStackTrace(stack);
    expect(parsed.frames.map((frame) => frame.internal)).toEqual([false, true, true]);
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack={stack} />
      </div>
    ));
    expect(getByText("formatInvoice in app/lib/billing.ts:42")).toBeTruthy();
    expect(getByText("2 framework frames")).toBeTruthy();
    expect(queryByText(/node_modules\/pkg/)).toBeFalsy();
  });

  it("follows stack and frameIn label prop changes after render", () => {
    const [stack, setStack] = createSignal(STACK);
    const [frameIn, setFrameIn] = createSignal("in");
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack={stack()} labels={{ frameIn: frameIn() }} />
      </div>
    ));
    expect(getByText("formatInvoice in app/lib/billing.ts:42")).toBeTruthy();
    setFrameIn("em");
    flush();
    expect(getByText("formatInvoice em app/lib/billing.ts:42")).toBeTruthy();
    setStack(
      [
        "RangeError: bad range",
        "    at grow (app/lib/growth.ts:7:3)",
        "    at node_modules/pkg/index.js:10:5",
      ].join("\n"),
    );
    flush();
    expect(getByText("Failed: RangeError: bad range")).toBeTruthy();
    expect(getByText("grow em app/lib/growth.ts:7")).toBeTruthy();
    expect(getByText("1 framework frames")).toBeTruthy();
    expect(queryByText("formatInvoice em app/lib/billing.ts:42")).toBeFalsy();
  });

  it("renders the empty label for an empty stack", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <StackTrace stack="" />
      </div>
    ));
    expect(getByText("No stack trace")).toBeTruthy();
    expect(container.querySelectorAll('[data-slot="trace-line"]').length).toBe(1);
  });
});
