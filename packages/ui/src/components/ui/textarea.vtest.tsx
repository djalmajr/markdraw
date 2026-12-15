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
    expect(area.className).toContain("cn-textarea");
    expect(area.className).toContain("custom-area");
    // Without `rows`, the registry auto-sizes via field-sizing.
    expect(area.className).toContain("field-sizing-content");
  });

  it("drops field-sizing-content when rows is set and passes props through", () => {
    const { getByPlaceholderText } = render(() => (
      <Textarea placeholder="Fixed" rows={4} disabled />
    ));
    const area = getByPlaceholderText("Fixed") as HTMLTextAreaElement;
    expect(area.getAttribute("rows")).toBe("4");
    expect(area.disabled).toBe(true);
    expect(area.className).not.toContain("field-sizing-content");
  });
});
