import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "./code-block.tsx";

describe("CodeBlock", () => {
  it("renders with the code-block data-slot and default variant/size", () => {
    const { container } = render(() => <CodeBlock>code</CodeBlock>);
    const node = container.querySelector('[data-slot="code-block"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-variant")).toBe("default");
    expect(node!.getAttribute("data-size")).toBe("default");
    expect(node!.classList.contains("cn-code-block")).toBe(true);
    expect(node!.classList.contains("cn-code-block-variant-default")).toBe(true);
  });

  it("applies the destructive variant class and sm size per props", () => {
    const { container } = render(() => (
      <CodeBlock variant="destructive" size="sm">
        code
      </CodeBlock>
    ));
    const node = container.querySelector('[data-slot="code-block"]')!;
    expect(node.getAttribute("data-variant")).toBe("destructive");
    expect(node.getAttribute("data-size")).toBe("sm");
    expect(node.classList.contains("cn-code-block-variant-destructive")).toBe(true);
  });

  it("merges a user class via cn() without dropping the base classes", () => {
    const { container } = render(() => (
      <CodeBlock class="custom-test-class">code</CodeBlock>
    ));
    const node = container.querySelector('[data-slot="code-block"]')!;
    expect(node.classList.contains("custom-test-class")).toBe(true);
    expect(node.classList.contains("cn-code-block")).toBe(true);
  });

  it("renders header, title, actions, footer and line parts with their data-slots", () => {
    const { container } = render(() => (
      <CodeBlock>
        <CodeBlockHeader>
          <CodeBlockTitle>main.ts</CodeBlockTitle>
          <CodeBlockActions>act</CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent>
          <CodeBlockLine>const x = 1</CodeBlockLine>
        </CodeBlockContent>
        <CodeBlockFooter>foot</CodeBlockFooter>
      </CodeBlock>
    ));
    expect(
      container.querySelector('[data-slot="code-block-header"]')!.classList.contains(
        "cn-code-block-header",
      ),
    ).toBe(true);
    expect(container.querySelector('[data-slot="code-block-title"]')!.textContent).toBe(
      "main.ts",
    );
    expect(container.querySelector('[data-slot="code-block-actions"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="code-block-footer"]')).not.toBeNull();
    const content = container.querySelector('[data-slot="code-block-content"]')!;
    expect(content.tagName.toLowerCase()).toBe("pre");
    const line = container.querySelector('[data-slot="code-block-line"]')!;
    expect(line.classList.contains("cn-code-block-line-variant-default")).toBe(true);
    expect(line.textContent).toContain("const x = 1");
  });

  it("splits string content into numbered lines when lineNumbers is set", () => {
    const { container } = render(() => (
      <CodeBlockContent lineNumbers>{"a\nb"}</CodeBlockContent>
    ));
    const lines = container.querySelectorAll('[data-slot="code-block-line"]');
    expect(lines.length).toBe(2);
    expect(lines[0]!.textContent).toContain("a");
    expect(lines[1]!.textContent).toContain("b");
  });

  it("copies the value to the clipboard and uses the copyLabel prop", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    // The clipboard accessor may be getter-only; redefine it like the
    // existing ai-panel test does.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { container, getByLabelText } = render(() => (
      <CodeBlockCopyButton
        value="const x = 1"
        copyLabel="Copy snippet"
        copiedLabel="Snippet copied"
      />
    ));
    const btn = getByLabelText("Copy snippet") as HTMLButtonElement;
    expect(container.querySelector('[data-slot="code-block-copy-button"]')).toBe(btn);
    expect(btn.classList.contains("cn-code-block-copy-button")).toBe(true);
    expect(btn.classList.contains("size-5")).toBe(true);
    expect(container.querySelector('[aria-live="polite"]')!.textContent).toBe("");
    fireEvent.click(btn);
    expect(writeText).toHaveBeenCalledWith("const x = 1");
    await waitFor(() => {
      expect(btn.getAttribute("aria-label")).toBe("Snippet copied");
    });
    await waitFor(() => {
      expect(container.querySelector('[aria-live="polite"]')!.textContent).toBe(
        "Snippet copied",
      );
    });
  });
});
