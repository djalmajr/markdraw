import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./empty.tsx";

describe("Empty", () => {
  it("renders with the empty data-slot and base class", () => {
    const { container } = render(() => <Empty>Nothing here</Empty>);
    const node = container.querySelector('[data-slot="empty"]');
    expect(node).not.toBeNull();
    expect(node!.className).toContain("cn-empty");
    expect(node!.textContent).toBe("Nothing here");
  });

  it("merges a user class via cn() without dropping the base classes", () => {
    const { container } = render(() => (
      <Empty class="custom-test-class">Empty</Empty>
    ));
    const node = container.querySelector('[data-slot="empty"]')!;
    expect(node.className).toContain("custom-test-class");
    expect(node.className).toContain("cn-empty");
  });

  it("applies the media variant class and data-variant", () => {
    const { container } = render(() => <EmptyMedia variant="icon">★</EmptyMedia>);
    const node = container.querySelector('[data-slot="empty-media"]')!;
    expect(node.getAttribute("data-variant")).toBe("icon");
    expect(node.className).toContain("cn-empty-media-icon");
  });

  it("renders header, title, description and content with their data-slots", () => {
    const { container } = render(() => (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>Title</EmptyTitle>
          <EmptyDescription>Desc</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>Action</EmptyContent>
      </Empty>
    ));
    expect(container.querySelector('[data-slot="empty-header"]')!.className).toContain(
      "cn-empty-header",
    );
    expect(container.querySelector('[data-slot="empty-title"]')!.textContent).toBe("Title");
    const description = container.querySelector('[data-slot="empty-description"]')!;
    expect(description.tagName.toLowerCase()).toBe("p");
    expect(description.textContent).toBe("Desc");
    expect(container.querySelector('[data-slot="empty-content"]')!.textContent).toBe("Action");
  });
});
