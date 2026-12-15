import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { TestResults } from "./test-results.tsx";

afterEach(cleanup);

const suites = [
  {
    name: "auth.test.ts",
    tests: [
      { name: "logs in with valid credentials", status: "passed" as const },
      { name: "rejects an invalid password", status: "passed" as const },
    ],
  },
  {
    name: "user-api.test.ts",
    tests: [
      { name: "creates a user", status: "passed" as const },
      {
        name: "updates a user profile",
        status: "failed" as const,
        error: "Expected status 200, received 500",
      },
      { name: "deletes a user", status: "skipped" as const },
    ],
  },
];

describe("TestResults", () => {
  it("summarizes the run and opens the failing suite onto the failure error", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <TestResults suites={suites} />
      </div>
    ));
    expect(getByText("Ran 5 tests, 1 failed, 1 skipped")).toBeTruthy();
    expect(getByText("user-api.test.ts, 3 tests, 1 failed, 1 skipped")).toBeTruthy();
    expect(getByText("updates a user profile")).toBeTruthy();
    expect(getByText("Expected status 200, received 500")).toBeTruthy();
    expect(getByText("Skipped deletes a user")).toBeTruthy();
  });

  it("opens a passing suite on trigger click", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <TestResults suites={suites} />
      </div>
    ));
    expect(getByText("auth.test.ts, 2 tests")).toBeTruthy();
    expect(queryByText("logs in with valid credentials")).toBeFalsy();
    const triggers = container.querySelectorAll('[data-slot="trace-collapsible-trigger"]');
    // Triggers in order: run summary, auth suite, user-api suite (open),
    // failed test (open). The auth suite is the second one.
    fireEvent.click(triggers[1]!);
    flush();
    expect(getByText("logs in with valid credentials")).toBeTruthy();
  });

  it("renders a running run as a plain Running line from the command prop", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <TestResults status="running" command="pnpm test checkout" />
      </div>
    ));
    expect(getByText("Running pnpm test checkout")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-line"]')!.getAttribute("data-status"),
    ).toBe("running");
  });

  it("renders errorText below the Failed to run line as plain text", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <TestResults
          status="error"
          command="pnpm test checkout"
          errorText="spawn <b>failed</b>: ENOENT"
        />
      </div>
    ));
    expect(getByText("Failed to run pnpm test checkout")).toBeTruthy();
    const error = getByText("spawn <b>failed</b>: ENOENT");
    expect(error.tagName).toBe("P");
    expect(container.querySelector("b")).toBeFalsy();
    expect(queryByText("spawn failed: ENOENT")).toBeFalsy();
  });

  it("follows status, suites and errorText prop changes after render", () => {
    const [status, setStatus] = createSignal<"running" | "error" | "available" | undefined>(
      "running",
    );
    const [errorText, setErrorText] = createSignal<string | undefined>(undefined);
    const [currentSuites, setCurrentSuites] = createSignal<typeof suites | undefined>(undefined);
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <TestResults
          status={status()}
          command="pnpm test checkout"
          errorText={errorText()}
          suites={currentSuites()}
        />
      </div>
    ));
    expect(getByText("Running pnpm test checkout")).toBeTruthy();
    setStatus("error");
    setErrorText("spawn failed: ENOENT");
    flush();
    expect(getByText("Failed to run pnpm test checkout")).toBeTruthy();
    expect(getByText("spawn failed: ENOENT")).toBeTruthy();
    expect(queryByText("Running pnpm test checkout")).toBeFalsy();
    setStatus("available");
    setErrorText(undefined);
    setCurrentSuites(suites);
    flush();
    expect(getByText("Ran 5 tests, 1 failed, 1 skipped")).toBeTruthy();
    expect(queryByText("spawn failed: ENOENT")).toBeFalsy();
  });

  it("renders no suites as a plain Ran 0 tests line", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <TestResults suites={[]} />
      </div>
    ));
    expect(getByText("Ran 0 tests")).toBeTruthy();
    expect(container.querySelector('[data-slot="trace-collapsible-trigger"]')).toBeFalsy();
  });
});
