import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import { Suggestion, Suggestions } from "./suggestion.tsx";

afterEach(cleanup);

const suggestions = [
  "Add a dark mode toggle",
  "Fix the failing build",
  "Write tests for the form"
];

describe("Suggestion", () => {
  it("renders one suggestion per string in a labelled scrolling row", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Suggestions suggestions={suggestions} />
      </div>
    ));

    const group = screen.getByRole("group", { name: "Suggestions" });
    expect(group.className).toContain("overflow-x-auto");
    expect(group.className).toContain("scroll-fade-x");
    for (const suggestion of suggestions) {
      const button = screen.getByRole("button", { name: suggestion }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.className).toContain("shrink-0");
    }
  });

  it("renders nothing when there are no suggestions", () => {
    const screen = render(() => (
      <div class="style-mira">
        <Suggestions suggestions={[]} />
      </div>
    ));
    expect(screen.queryByRole("group", { name: "Suggestions" })).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("calls onSelect with the clicked suggestion", () => {
    const onSelect = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Suggestions suggestions={suggestions} onSelect={onSelect} />
      </div>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Fix the failing build" }));
    flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("Fix the failing build");
  });

  it("disables every suggestion when disabled", () => {
    const onSelect = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Suggestions suggestions={suggestions} disabled onSelect={onSelect} />
      </div>
    ));
    for (const suggestion of suggestions) {
      const button = screen.getByRole("button", { name: suggestion }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: suggestions[0] }));
    flush();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("renders a single Suggestion button that selects itself", () => {
    const onSelect = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <Suggestion suggestion="Add a loading state" onSelect={onSelect} />
      </div>
    ));
    fireEvent.click(screen.getByRole("button", { name: "Add a loading state" }));
    flush();
    expect(onSelect).toHaveBeenCalledWith("Add a loading state");
  });
});
