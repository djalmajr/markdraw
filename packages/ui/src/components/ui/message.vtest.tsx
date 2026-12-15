import { describe, expect, it } from "vitest";
import { render } from "@solidjs/testing-library";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
} from "./message.tsx";

describe("Message", () => {
  it("renders with the message data-slot and start alignment by default", () => {
    const { container } = render(() => <Message>Hello</Message>);
    const node = container.querySelector('[data-slot="message"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-align")).toBe("start");
    expect(node!.classList.contains("cn-message")).toBe(true);
    expect(node!.textContent).toBe("Hello");
  });

  it("applies the end-alignment attribute and class hook", () => {
    const { container } = render(() => <Message align="end">Hi</Message>);
    const node = container.querySelector('[data-slot="message"]')!;
    expect(node.getAttribute("data-align")).toBe("end");
    expect(node.classList.contains("data-[align=end]:flex-row-reverse")).toBe(true);
  });

  it("merges a user class via cn() without dropping the base classes", () => {
    const { container } = render(() => (
      <Message class="custom-test-class">Hi</Message>
    ));
    const node = container.querySelector('[data-slot="message"]')!;
    expect(node.classList.contains("custom-test-class")).toBe(true);
    expect(node.classList.contains("cn-message")).toBe(true);
  });

  it("renders group, avatar, content, header and footer with their data-slots", () => {
    const { container } = render(() => (
      <MessageGroup>
        <Message>
          <MessageAvatar>A</MessageAvatar>
          <MessageContent>
            <MessageHeader>head</MessageHeader>
            body
            <MessageFooter>foot</MessageFooter>
          </MessageContent>
        </Message>
      </MessageGroup>
    ));
    for (const slot of [
      "message-group",
      "message-avatar",
      "message-content",
      "message-header",
      "message-footer",
    ]) {
      expect(container.querySelector(`[data-slot="${slot}"]`), slot).not.toBeNull();
    }
    expect(
      container.querySelector('[data-slot="message-group"]')!.classList.contains(
        "cn-message-group",
      ),
    ).toBe(true);
  });
});
