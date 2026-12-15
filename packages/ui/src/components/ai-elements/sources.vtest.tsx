import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Sources } from "./sources.tsx";

afterEach(cleanup);

function wrap(node: () => JSX.Element) {
  return () => <div class="style-mira">{node()}</div>;
}

describe("Sources", () => {
  it("dedupes by URL, counts uniques and links http(s) in a new tab", () => {
    const { container, getByText } = render(
      wrap(() => (
        <Sources
          sources={[
            {
              url: "https://docs.astro.build/en/install-and-setup/",
              title: "Install Astro | docs.astro.build",
            },
            {
              url: "https://docs.astro.build/en/install-and-setup/",
              title: "Install Astro | docs.astro.build",
            },
            { url: "https://pnpm.io/cli/create" },
          ]}
        />
      )),
    );
    expect(getByText("Used 2 sources")).toBeTruthy();
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(2);
    expect(links[0]!.textContent).toContain("Install Astro | docs.astro.build");
    expect(links[0]!.textContent).toContain("(opens in a new tab)");
    // Title falls back to the hostname.
    expect(links[1]!.textContent).toContain("pnpm.io");
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noreferrer");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
  });

  it("closes on trigger click and reports the toggle", () => {
    const onOpenChange = vi.fn();
    const { container, getByText, queryByText } = render(
      wrap(() => (
        <Sources
          sources={[{ url: "https://example.com/docs", title: "Docs" }]}
          onOpenChange={onOpenChange}
        />
      )),
    );
    expect(getByText("Docs")).toBeTruthy();
    fireEvent.click(getByText("Used 1 sources"));
    flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(queryByText("Docs")).toBeFalsy();
    expect(
      container.querySelector('[data-slot="trace-collapsible-content"]'),
    ).toBeFalsy();
  });

  it("renders non-http(s) URLs as plain text without a link", () => {
    const { container, getByText } = render(
      wrap(() => (
        <Sources
          sources={[
            { url: "javascript:alert(1)", title: "Evil" },
            { url: "data:text/html;base64,PHNjcmlwdD4=" },
          ]}
        />
      )),
    );
    expect(getByText("Used 2 sources")).toBeTruthy();
    expect(getByText(/Evil/)).toBeTruthy();
    expect(container.querySelectorAll("a")).toHaveLength(0);
  });

  it("renders a leading globe icon before each source title", () => {
    const { container } = render(
      wrap(() => (
        <Sources
          sources={[
            { url: "https://example.com/docs", title: "Docs" },
            { url: "javascript:alert(1)", title: "Evil" },
          ]}
        />
      )),
    );
    const rows = Array.from(
      container.querySelectorAll('[data-slot="trace-line"]'),
    ).slice(1);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.children[0]!.getAttribute("data-slot")).toBe("trace-icon");
      expect(row.children[0]!.querySelector("svg")).toBeTruthy();
      expect(row.children[1]!.getAttribute("data-slot")).toBe("trace-title");
    }
  });

  it("renders nothing for an empty list", () => {
    const { container } = render(wrap(() => <Sources sources={[]} />));
    expect(container.textContent).toBe("");
  });
});
