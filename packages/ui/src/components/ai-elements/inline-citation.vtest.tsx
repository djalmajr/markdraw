import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { InlineCitation } from "./inline-citation.tsx";

afterEach(cleanup);

function wrap(node: () => JSX.Element) {
  return () => <div class="style-mira">{node()}</div>;
}

const source = {
  url: "https://nextjs.org/docs/app/getting-started/linking-and-navigating#streaming",
  title: "Linking and Navigating",
  description: "How the App Router streams a route to the browser.",
};

describe("InlineCitation", () => {
  it("renders the hostname chip as a secondary button", () => {
    const { getByText } = render(
      wrap(() => <InlineCitation source={source} />),
    );
    const chip = getByText("nextjs.org");
    expect(chip.tagName.toLowerCase()).toBe("button");
    expect(chip.className).toContain("bg-secondary");
  });

  it("opens the hover card on focus with title, description and link", async () => {
    const onOpenChange = vi.fn();
    const { baseElement, getByText } = render(
      wrap(() => (
        <InlineCitation source={source} onOpenChange={onOpenChange} />
      )),
    );
    const chip = getByText("nextjs.org");
    fireEvent.keyDown(document, { key: "Tab" });
    (chip as HTMLElement).focus();
    fireEvent.focus(chip);
    fireEvent.focusIn(chip);
    fireEvent.pointerEnter(chip);
    fireEvent.mouseEnter(chip);
    // The card opens after its resting delay (10ms).
    await new Promise((resolve) => setTimeout(resolve, 50));
    flush();
    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]',
    );
    expect(content).toBeTruthy();
    expect(content!.textContent).toContain("Linking and Navigating");
    expect(content!.textContent).toContain(
      "How the App Router streams a route to the browser.",
    );
    const link = content!.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(source.url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.textContent).toContain("(opens in a new tab)");
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("renders a non-http(s) source as plain text, no chip and no link", () => {
    const { container, getByText } = render(
      wrap(() => (
        <InlineCitation
          source={{
            url: "javascript:alert(1)",
            title: "Evil",
            description: "Nope.",
          }}
        />
      )),
    );
    expect(getByText("javascript:alert(1)")).toBeTruthy();
    expect(container.querySelector("button")).toBeFalsy();
    expect(container.querySelector("a")).toBeFalsy();
  });
});
