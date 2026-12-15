import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";
import { Marker, MarkerContent, MarkerIcon } from "./marker.tsx";

describe("Marker", () => {
  it("renders with the marker data-slot and default variant", () => {
    const { container } = render(() => <Marker>Today</Marker>);
    const node = container.querySelector('[data-slot="marker"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-variant")).toBe("default");
    expect(node!.className).toContain("cn-marker");
    expect(node!.className).toContain("cn-marker-variant-default");
    expect(node!.textContent).toBe("Today");
  });

  it("applies the variant class per variant prop", () => {
    const { container } = render(() => <Marker variant="separator">Today</Marker>);
    const node = container.querySelector('[data-slot="marker"]')!;
    expect(node.getAttribute("data-variant")).toBe("separator");
    expect(node.className).toContain("cn-marker-variant-separator");
  });

  it("merges a user class via cn() without dropping the variant class", () => {
    const { container } = render(() => (
      <Marker variant="border" class="custom-test-class">
        Today
      </Marker>
    ));
    const node = container.querySelector('[data-slot="marker"]')!;
    expect(node.className).toContain("custom-test-class");
    expect(node.className).toContain("cn-marker-variant-border");
  });

  it("renders icon and content parts with their data-slots", () => {
    const { container } = render(() => (
      <Marker>
        <MarkerIcon>◆</MarkerIcon>
        <MarkerContent>Label</MarkerContent>
      </Marker>
    ));
    const icon = container.querySelector('[data-slot="marker-icon"]')!;
    expect(icon.tagName.toLowerCase()).toBe("span");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.className).toContain("cn-marker-icon");
    const content = container.querySelector('[data-slot="marker-content"]')!;
    expect(content.textContent).toBe("Label");
    expect(content.className).toContain("cn-marker-content");
  });
});
