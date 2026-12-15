import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";

import { Input } from "./input.tsx";

afterEach(cleanup);

describe("Input", () => {
  it("renders an input with the SDK slot and merges classes", () => {
    const { getByPlaceholderText } = render(() => (
      <Input placeholder="Search" class="custom-input" />
    ));
    const input = getByPlaceholderText("Search") as HTMLInputElement;
    expect(input.tagName.toLowerCase()).toBe("input");
    expect(input.getAttribute("data-slot")).toBe("input");
    expect(input.classList.contains("cn-input")).toBe(true);
    expect(input.classList.contains("custom-input")).toBe(true);
  });

  it("an explicit data-slot wins over the SDK slot and keeps props", () => {
    const { container } = render(() => (
      <Input
        data-slot="input-group-control"
        type="email"
        placeholder="mail"
        disabled
        value="a@b.c"
      />
    ));
    const input = container.querySelector(
      '[data-slot="input-group-control"]'
    )! as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.tagName.toLowerCase()).toBe("input");
    expect(input.type).toBe("email");
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("a@b.c");
    expect(input.classList.contains("cn-input")).toBe(true);
  });

  it("passes native props through and can be disabled", () => {
    const { getByPlaceholderText } = render(() => (
      <Input type="email" placeholder="mail" disabled value="a@b.c" />
    ));
    const input = getByPlaceholderText("mail") as HTMLInputElement;
    expect(input.type).toBe("email");
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("a@b.c");
  });
});
