import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from "./input-group.tsx";

afterEach(cleanup);

describe("InputGroup", () => {
  it("renders the group, input control and merges classes", () => {
    const { container, getByPlaceholderText } = render(() => (
      <InputGroup class="custom-group">
        <InputGroupAddon class="custom-addon">
          <InputGroupText class="custom-text">@</InputGroupText>
        </InputGroupAddon>
        <InputGroupInput placeholder="handle" class="custom-input" />
      </InputGroup>
    ));
    const group = container.querySelector('[data-slot="input-group"]')!;
    expect(group).toBeTruthy();
    expect(group.getAttribute("role")).toBe("group");
    expect(group.className).toContain("cn-input-group");
    expect(group.className).toContain("custom-group");
    const addon = container.querySelector('[data-slot="input-group-addon"]')!;
    expect(addon.className).toContain("cn-input-group-addon");
    expect(addon.className).toContain("custom-addon");
    expect(addon.getAttribute("data-align")).toBe("inline-start");
    const input = getByPlaceholderText("handle") as HTMLInputElement;
    // The SDK Input part stamps data-slot="input" over the wrapper's
    // data-slot="input-group-control" (same as in the registry); the
    // cn-input-group-input class is the distinguishing marker here.
    expect(input.getAttribute("data-slot")).toBe("input");
    expect(input.className).toContain("cn-input-group-input");
    expect(input.className).toContain("custom-input");
    expect(container.querySelector(".cn-input-group-text")).toBeTruthy();
  });

  it("focuses the input when the addon is clicked", () => {
    const { container, getByPlaceholderText } = render(() => (
      <InputGroup>
        <InputGroupAddon>https://</InputGroupAddon>
        <InputGroupInput placeholder="site" />
      </InputGroup>
    ));
    const addon = container.querySelector('[data-slot="input-group-addon"]')!;
    const input = getByPlaceholderText("site");
    fireEvent.click(addon);
    flush();
    expect(document.activeElement).toBe(input);
  });

  it("does not refocus when the click lands on a button inside the addon", () => {
    const { container, getByPlaceholderText, getByText } = render(() => (
      <InputGroup>
        <InputGroupAddon align="inline-end">
          <InputGroupButton class="custom-button">Go</InputGroupButton>
        </InputGroupAddon>
        <InputGroupInput placeholder="query" />
      </InputGroup>
    ));
    const button = getByText("Go") as HTMLButtonElement;
    expect(button.tagName.toLowerCase()).toBe("button");
    expect(button.className).toContain("cn-input-group-button");
    expect(button.className).toContain("custom-button");
    expect(button.getAttribute("data-size")).toBe("xs");
    const input = getByPlaceholderText("query");
    fireEvent.click(button);
    flush();
    expect(document.activeElement).not.toBe(input);
  });

  it("renders the textarea control variant", () => {
    const { getByPlaceholderText } = render(() => (
      <InputGroup>
        <InputGroupTextarea placeholder="note" class="custom-area" />
      </InputGroup>
    ));
    const area = getByPlaceholderText("note") as HTMLTextAreaElement;
    expect(area.tagName.toLowerCase()).toBe("textarea");
    expect(area.getAttribute("data-slot")).toBe("input-group-control");
    expect(area.className).toContain("cn-input-group-textarea");
    expect(area.className).toContain("custom-area");
  });
});
