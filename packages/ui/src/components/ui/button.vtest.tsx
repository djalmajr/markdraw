import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@solidjs/testing-library";
import { Button } from "./button.tsx";

describe("Button", () => {
  it("renders children inside a button element by default", () => {
    const { getByRole } = render(() => <Button>Click me</Button>);
    const btn = getByRole("button");
    expect(btn.tagName.toLowerCase()).toBe("button");
    expect(btn.textContent).toBe("Click me");
    expect(btn.getAttribute("data-slot")).toBe("button");
  });

  it("an explicit data-slot wins over the primitive slot and stays clickable", () => {
    let clicks = 0;
    const { container } = render(() => (
      <Button data-slot="my-action" onClick={() => (clicks += 1)}>
        Go
      </Button>
    ));
    const btn = container.querySelector('[data-slot="my-action"]')!;
    expect(btn).not.toBeNull();
    expect(btn.tagName.toLowerCase()).toBe("button");
    expect(btn.textContent).toBe("Go");
    fireEvent.click(btn);
    expect(clicks).toBe(1);
  });

  it("an explicit data-slot keeps a disabled button inert", () => {
    let clicks = 0;
    const { container } = render(() => (
      <Button data-slot="my-action" disabled onClick={() => (clicks += 1)}>
        Off
      </Button>
    ));
    const btn = container.querySelector('[data-slot="my-action"]')! as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(clicks).toBe(0);
  });

  it("invokes onClick", () => {
    let clicks = 0;
    const { getByRole } = render(() => (
      <Button onClick={() => (clicks += 1)}>Go</Button>
    ));
    fireEvent.click(getByRole("button"));
    expect(clicks).toBe(1);
  });

  it("disabled buttons do not invoke onClick", () => {
    let clicks = 0;
    const { getByRole } = render(() => (
      <Button disabled onClick={() => (clicks += 1)}>
        Off
      </Button>
    ));
    fireEvent.click(getByRole("button"));
    expect(clicks).toBe(0);
  });

  it("applies size and variant classes", () => {
    const { getByRole } = render(() => (
      <Button size="lg" variant="destructive">
        Delete
      </Button>
    ));
    const btn = getByRole("button");
    expect(btn.classList.contains("bg-destructive")).toBe(true);
    expect(btn.classList.contains("h-7")).toBe(true);
  });
});
