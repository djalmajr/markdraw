import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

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
