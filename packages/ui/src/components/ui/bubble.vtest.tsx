import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";
import {
  Bubble,
  BubbleContent,
  BubbleGroup,
  BubbleReactions,
} from "./bubble.tsx";

describe("Bubble", () => {
  it("renders with the bubble data-slot, default variant and start align", () => {
    const { container } = render(() => <Bubble>Hi</Bubble>);
    const node = container.querySelector('[data-slot="bubble"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-variant")).toBe("default");
    expect(node!.getAttribute("data-align")).toBe("start");
    expect(node!.classList.contains("cn-bubble")).toBe(true);
    expect(node!.classList.contains("cn-bubble-variant-default")).toBe(true);
  });

  it("applies the variant class per variant prop", () => {
    const { container } = render(() => (
      <Bubble variant="tinted" align="end">
        Hi
      </Bubble>
    ));
    const node = container.querySelector('[data-slot="bubble"]')!;
    expect(node.getAttribute("data-variant")).toBe("tinted");
    expect(node.getAttribute("data-align")).toBe("end");
    expect(node.classList.contains("cn-bubble-variant-tinted")).toBe(true);
  });

  it("merges a user class via cn() without dropping the variant class", () => {
    const { container } = render(() => (
      <Bubble variant="outline" class="custom-test-class">
        Hi
      </Bubble>
    ));
    const node = container.querySelector('[data-slot="bubble"]')!;
    expect(node.classList.contains("custom-test-class")).toBe(true);
    expect(node.classList.contains("cn-bubble-variant-outline")).toBe(true);
  });

  it("renders group, content and reactions with their data-slots", () => {
    const { container } = render(() => (
      <BubbleGroup>
        <Bubble>
          <BubbleContent>inside</BubbleContent>
          <BubbleReactions>👍</BubbleReactions>
        </Bubble>
      </BubbleGroup>
    ));
    expect(container.querySelector('[data-slot="bubble-group"]')).not.toBeNull();
    const content = container.querySelector('[data-slot="bubble-content"]')!;
    expect(content.classList.contains("cn-bubble-content")).toBe(true);
    const reactions = container.querySelector('[data-slot="bubble-reactions"]')!;
    expect(reactions.getAttribute("data-side")).toBe("bottom");
    expect(reactions.getAttribute("data-align")).toBe("end");
    expect(reactions.classList.contains("cn-bubble-reactions-side-bottom")).toBe(true);
  });
});
