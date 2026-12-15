import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemHeader,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "./item.tsx";

describe("Item", () => {
  it("renders with the item data-slot and default variant/size", () => {
    const { container } = render(() => <Item>Row</Item>);
    const node = container.querySelector('[data-slot="item"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-variant")).toBe("default");
    expect(node!.getAttribute("data-size")).toBe("default");
    expect(node!.classList.contains("cn-item")).toBe(true);
    expect(node!.classList.contains("cn-item-variant-default")).toBe(true);
    expect(node!.classList.contains("cn-item-size-default")).toBe(true);
  });

  it("applies variant and size classes per props", () => {
    const { container } = render(() => (
      <Item variant="outline" size="sm">
        Row
      </Item>
    ));
    const node = container.querySelector('[data-slot="item"]')!;
    expect(node.getAttribute("data-variant")).toBe("outline");
    expect(node.getAttribute("data-size")).toBe("sm");
    expect(node.classList.contains("cn-item-variant-outline")).toBe(true);
    expect(node.classList.contains("cn-item-size-sm")).toBe(true);
  });

  it("merges a user class via cn() without dropping the variant classes", () => {
    const { container } = render(() => (
      <Item class="custom-test-class">Row</Item>
    ));
    const node = container.querySelector('[data-slot="item"]')!;
    expect(node.classList.contains("custom-test-class")).toBe(true);
    expect(node.classList.contains("cn-item-variant-default")).toBe(true);
  });

  it("renders group, media, content parts and separator", () => {
    const { container } = render(() => (
      <>
        <ItemGroup>
          <Item>
            <ItemMedia variant="icon">★</ItemMedia>
            <ItemContent>
              <ItemHeader>
                <ItemTitle>Title</ItemTitle>
                <ItemActions>act</ItemActions>
              </ItemHeader>
              <ItemDescription>Desc</ItemDescription>
              <ItemFooter>foot</ItemFooter>
            </ItemContent>
          </Item>
          <ItemSeparator />
        </ItemGroup>
      </>
    ));
    const group = container.querySelector('[data-slot="item-group"]')!;
    expect(group.getAttribute("role")).toBe("list");
    expect(group.classList.contains("cn-item-group")).toBe(true);
    const media = container.querySelector('[data-slot="item-media"]')!;
    expect(media.classList.contains("cn-item-media-variant-icon")).toBe(true);
    expect(container.querySelector('[data-slot="item-content"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="item-title"]')!.textContent).toBe("Title");
    const description = container.querySelector('[data-slot="item-description"]')!;
    expect(description.tagName.toLowerCase()).toBe("p");
    expect(container.querySelector('[data-slot="item-actions"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="item-header"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="item-footer"]')).not.toBeNull();
    const separator = container.querySelector('[data-slot="item-separator"]')!;
    expect(separator).not.toBeNull();
    expect(separator.classList.contains("cn-item-separator")).toBe(true);
  });
});
