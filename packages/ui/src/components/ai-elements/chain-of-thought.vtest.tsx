import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, createStore, flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { ChainOfThought } from "./chain-of-thought.tsx";
import type {
  ChainOfThoughtStep,
  ChainOfThoughtStepStatus,
} from "./chain-of-thought.tsx";

afterEach(cleanup);

function wrap(node: () => JSX.Element) {
  return () => <div class="style-mira">{node()}</div>;
}

const doneSteps: ChainOfThoughtStep[] = [
  {
    title: "Read the build log for dpl_8Kx2",
    defaultOpen: true,
    output: { kind: "code", text: "install    41s\nimages   3m 52s" },
  },
  {
    title: "Searched the code for cacheKey",
    output: { kind: "files", items: ["next.config.ts"] },
  },
];

describe("ChainOfThought", () => {
  it("summarizes done steps and expands to the step outputs", () => {
    const { container, getByText } = render(
      wrap(() => <ChainOfThought steps={doneSteps} />),
    );
    expect(getByText("Researched in 2 steps")).toBeTruthy();
    expect(
      container.querySelector('[data-slot="trace-collapsible-content"]'),
    ).toBeFalsy();

    fireEvent.click(getByText("Researched in 2 steps"));
    flush();
    expect(getByText("Read the build log for dpl_8Kx2")).toBeTruthy();
    expect(getByText(/install/)).toBeTruthy();
    expect(getByText("Searched the code for cacheKey")).toBeTruthy();

    fireEvent.click(getByText("Searched the code for cacheKey"));
    flush();
    expect(getByText("next.config.ts")).toBeTruthy();
  });

  it("opens itself while researching and reports the toggle", () => {
    const onOpenChange = vi.fn();
    const { container, getByText } = render(
      wrap(() => (
        <ChainOfThought
          steps={[{ title: "Searching the web for cache key", status: "running" }]}
          streaming
          onOpenChange={onOpenChange}
        />
      )),
    );
    expect(getByText("Researching")).toBeTruthy();
    const headerLine = container.querySelector(
      '[data-slot="trace-line"]',
    )!;
    expect(headerLine.getAttribute("data-status")).toBe("running");
    expect(getByText("Searching the web for cache key")).toBeTruthy();

    fireEvent.click(getByText("Researching"));
    flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("counts failed steps and shows the error detail", () => {
    const { getByText } = render(
      wrap(() => (
        <ChainOfThought
          steps={[
            {
              title: "Failed to search the web for cache key",
              status: "error",
              defaultOpen: true,
              errorText: "network unreachable",
            },
          ]}
        />
      )),
    );
    fireEvent.click(getByText("Researched in 1 steps, 1 failed"));
    flush();
    expect(
      getByText("Failed to search the web for cache key"),
    ).toBeTruthy();
    expect(getByText("network unreachable")).toBeTruthy();
  });

  it("renders nothing when there are no steps and links only http(s) results", () => {
    const empty = render(wrap(() => <ChainOfThought steps={[]} />));
    expect(empty.container.textContent).toBe("");
    cleanup();

    const { container, getByText } = render(
      wrap(() => (
        <ChainOfThought
          steps={[
            {
              title: "Searched the web for cache key",
              defaultOpen: true,
              output: {
                kind: "links",
                items: [
                  { url: "https://nextjs.org/docs", title: "Docs" },
                  { url: "javascript:alert(1)", title: "Evil" },
                ],
              },
            },
          ]}
          defaultOpen
        />
      )),
    );
    // Header and step both start open via defaultOpen.
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("https://nextjs.org/docs");
    expect(links[0]!.getAttribute("target")).toBe("_blank");
    expect(links[0]!.getAttribute("rel")).toContain("noreferrer");
    expect(links[0]!.getAttribute("rel")).toContain("noopener");
    expect(getByText(/Evil/)).toBeTruthy();
  });

  it("updates the header and step icons when the status changes after render", () => {
    const [streaming, setStreaming] = createSignal(true);
    const [stepStatus, setStepStatus] =
      createSignal<ChainOfThoughtStepStatus | undefined>("running");
    const { container, getByText } = render(
      wrap(() => (
        <ChainOfThought
          steps={[{ title: "Searching the web", status: stepStatus() }]}
          streaming={streaming()}
        />
      )),
    );
    const lines = () =>
      Array.from(container.querySelectorAll('[data-slot="trace-line"]'));
    expect(getByText("Researching")).toBeTruthy();
    expect(lines()[0]!.querySelector(".animate-spin")).toBeTruthy();
    expect(lines()[1]!.querySelector(".animate-spin")).toBeTruthy();

    setStepStatus(undefined);
    flush();
    expect(lines()[1]!.querySelector(".animate-spin")).toBeFalsy();
    expect(lines()[1]!.querySelector("svg")).toBeTruthy();

    setStreaming(false);
    flush();
    expect(getByText("Researched in 1 steps")).toBeTruthy();
    expect(lines()[0]!.querySelector(".animate-spin")).toBeFalsy();
    expect(lines()[0]!.querySelector("svg")).toBeTruthy();
  });

  it("re-renders the output when the same store step changes kind", () => {
    const [step, setStep] = createStore<ChainOfThoughtStep>({
      title: "Searched the code",
      defaultOpen: true,
      output: { kind: "text", text: "v1-text" },
    });
    const { getByText, queryByText } = render(
      wrap(() => <ChainOfThought steps={[step]} defaultOpen />),
    );
    expect(getByText("v1-text")).toBeTruthy();

    setStep((draft) => {
      draft.output = { kind: "files", items: ["second.txt"] };
    });
    flush();
    expect(queryByText("v1-text")).toBeFalsy();
    expect(getByText("second.txt")).toBeTruthy();
  });
});
