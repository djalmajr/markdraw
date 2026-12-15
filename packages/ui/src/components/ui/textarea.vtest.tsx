import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";

import { Textarea } from "./textarea.tsx";

afterEach(cleanup);

describe("Textarea", () => {
  it("renders a textarea with its slot and merges classes", () => {
    const { getByPlaceholderText } = render(() => (
      <Textarea placeholder="Write" class="custom-area" />
    ));
    const area = getByPlaceholderText("Write") as HTMLTextAreaElement;
    expect(area.tagName.toLowerCase()).toBe("textarea");
    expect(area.getAttribute("data-slot")).toBe("textarea");
    expect(area.classList.contains("cn-textarea")).toBe(true);
    expect(area.classList.contains("custom-area")).toBe(true);
    // Without `rows`, the registry auto-sizes via field-sizing.
    expect(area.classList.contains("field-sizing-content")).toBe(true);
  });

  it("an explicit data-slot wins over the textarea slot", () => {
    const { container } = render(() => (
      <Textarea data-slot="input-group-control" placeholder="Write" />
    ));
    const area = container.querySelector(
      '[data-slot="input-group-control"]'
    )! as HTMLTextAreaElement;
    expect(area).not.toBeNull();
    expect(area.tagName.toLowerCase()).toBe("textarea");
    expect(area.classList.contains("cn-textarea")).toBe(true);
  });

  it("drops field-sizing-content when rows is set and passes props through", () => {
    const { getByPlaceholderText } = render(() => (
      <Textarea placeholder="Fixed" rows={4} disabled />
    ));
    const area = getByPlaceholderText("Fixed") as HTMLTextAreaElement;
    expect(area.getAttribute("rows")).toBe("4");
    expect(area.disabled).toBe(true);
    expect(area.classList.contains("field-sizing-content")).toBe(false);
  });
});
