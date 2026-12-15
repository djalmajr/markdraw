import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@solidjs/testing-library";
import {
  Attachment,
  AttachmentAction,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "./attachment.tsx";

describe("Attachment", () => {
  it("renders with the attachment data-slot and default state/size/orientation", () => {
    const { container } = render(() => <Attachment>file.pdf</Attachment>);
    const node = container.querySelector('[data-slot="attachment"]');
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-state")).toBe("done");
    expect(node!.getAttribute("data-size")).toBe("default");
    expect(node!.getAttribute("data-orientation")).toBe("horizontal");
    expect(node!.classList.contains("cn-attachment")).toBe(true);
    expect(node!.classList.contains("cn-attachment-size-default")).toBe(true);
  });

  it("applies size, orientation and state per props", () => {
    const { container } = render(() => (
      <Attachment state="uploading" size="sm" orientation="vertical">
        file.pdf
      </Attachment>
    ));
    const node = container.querySelector('[data-slot="attachment"]')!;
    expect(node.getAttribute("data-state")).toBe("uploading");
    expect(node.getAttribute("data-size")).toBe("sm");
    expect(node.getAttribute("data-orientation")).toBe("vertical");
    expect(node.classList.contains("cn-attachment-size-sm")).toBe(true);
    expect(node.classList.contains("cn-attachment-orientation-vertical")).toBe(true);
  });

  it("merges a user class via cn() without dropping the base classes", () => {
    const { container } = render(() => (
      <Attachment class="custom-test-class">file.pdf</Attachment>
    ));
    const node = container.querySelector('[data-slot="attachment"]')!;
    expect(node.classList.contains("custom-test-class")).toBe(true);
    expect(node.classList.contains("cn-attachment")).toBe(true);
  });

  it("renders media, content parts, trigger and group with their data-slots", () => {
    const { container } = render(() => (
      <AttachmentGroup>
        <Attachment>
          <AttachmentMedia variant="image">img</AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle>report.pdf</AttachmentTitle>
            <AttachmentDescription>2 MB</AttachmentDescription>
          </AttachmentContent>
          <AttachmentTrigger>open</AttachmentTrigger>
        </Attachment>
      </AttachmentGroup>
    ));
    expect(
      container.querySelector('[data-slot="attachment-group"]')!.classList.contains(
        "cn-attachment-group",
      ),
    ).toBe(true);
    const media = container.querySelector('[data-slot="attachment-media"]')!;
    expect(media.classList.contains("cn-attachment-media-variant-image")).toBe(true);
    expect(container.querySelector('[data-slot="attachment-content"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="attachment-title"]')!.textContent).toBe(
      "report.pdf",
    );
    expect(
      container.querySelector('[data-slot="attachment-description"]')!.textContent,
    ).toBe("2 MB");
    const trigger = container.querySelector('[data-slot="attachment-trigger"]')!;
    expect(trigger.tagName.toLowerCase()).toBe("button");
    expect(trigger.getAttribute("type")).toBe("button");
  });

  it("renders the action as a button with size-5 and the label as aria-label", () => {
    let clicks = 0;
    const { container, getByLabelText } = render(() => (
      <AttachmentAction label="Remove report.pdf" onClick={() => clicks++}>
        ×
      </AttachmentAction>
    ));
    const btn = getByLabelText("Remove report.pdf");
    expect(btn.tagName.toLowerCase()).toBe("button");
    expect(btn.classList.contains("cn-attachment-action")).toBe(true);
    expect(btn.classList.contains("size-5")).toBe(true);
    const slotted = container.querySelector('[data-slot="attachment-action"]');
    expect(slotted).not.toBeNull();
    expect(slotted).toBe(btn);
    fireEvent.click(btn);
    expect(clicks).toBe(1);
  });
});
