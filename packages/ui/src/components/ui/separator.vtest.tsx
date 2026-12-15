import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";

import { Separator } from "./separator.tsx";

describe("Separator", () => {
  it("renders as horizontal with the separator role by default", () => {
    const { container } = render(() => <Separator />);
    const sep = container.querySelector('[data-orientation="horizontal"]');
    expect(sep).not.toBeNull();
    expect(sep!.getAttribute("role")).toBe("separator");
    expect(sep!.classList.contains("h-px")).toBe(true);
    expect(sep!.classList.contains("w-full")).toBe(true);
  });

  it("renders vertical with aria-orientation", () => {
    const { container } = render(() => <Separator orientation="vertical" />);
    const sep = container.querySelector('[data-orientation="vertical"]');
    expect(sep).not.toBeNull();
    expect(sep!.getAttribute("aria-orientation")).toBe("vertical");
    expect(sep!.classList.contains("h-full")).toBe(true);
    expect(sep!.classList.contains("w-px")).toBe(true);
  });

  it("renders decorative separators as role none", () => {
    const { container } = render(() => <Separator decorative />);
    const sep = container.querySelector('[data-slot="separator"]');
    expect(sep!.getAttribute("role")).toBe("none");
  });

  it("an explicit data-slot wins over the separator slot", () => {
    const { container } = render(() => (
      <Separator data-slot="item-separator" decorative />
    ));
    const sep = container.querySelector('[data-slot="item-separator"]');
    expect(sep).not.toBeNull();
    expect(sep!.getAttribute("role")).toBe("none");
    expect(sep!.getAttribute("data-orientation")).toBe("horizontal");
    expect(container.querySelector('[data-slot="separator"]')).toBeNull();
  });

  it("merges user class with the orientation class", () => {
    const { container } = render(() => <Separator class="my-custom" />);
    const sep = container.querySelector('[data-orientation="horizontal"]');
    expect(sep!.classList.contains("my-custom")).toBe(true);
    expect(sep!.classList.contains("h-px")).toBe(true);
  });
});
