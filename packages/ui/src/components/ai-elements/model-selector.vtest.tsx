import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { ModelSelector } from "./model-selector.tsx";

afterEach(cleanup);

const providers = [
  {
    name: "OpenAI",
    models: [
      { id: "gpt-5", name: "GPT-5" },
      { id: "gpt-5-mini", name: "GPT-5 mini" }
    ]
  },
  {
    name: "Anthropic",
    models: [
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }
    ]
  }
];

const efforts = [
  { id: "low", name: "Low" },
  { id: "medium", name: "Medium" },
  { id: "high", name: "High" }
];

describe("ModelSelector", () => {
  it("renders the current model and effort triggers", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" efforts={efforts} effortValue="medium" />
      </div>
    ));

    const modelTrigger = screen.getByRole("button", { name: "Model: GPT-5" });
    expect(modelTrigger.textContent).toContain("GPT-5");
    const effortTrigger = screen.getByRole("button", { name: "Effort: Medium" });
    expect(effortTrigger.textContent).toContain("Medium");
    expect(effortTrigger.textContent).toContain("Effort");
  });

  it("opens the model menu grouped by provider and reports the chosen model", () => {
    const onValueChange = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" onValueChange={onValueChange} />
      </div>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Model: GPT-5" }));
    flush();

    const menu = screen.baseElement.querySelector('[data-slot="menu-content"]');
    expect(menu).toBeTruthy();
    expect(screen.baseElement.textContent).toContain("OpenAI");
    expect(screen.baseElement.textContent).toContain("Anthropic");

    const items = screen.baseElement.querySelectorAll('[data-slot="menu-radio-item"]');
    expect(items.length).toBe(4);
    const mini = Array.from(items).find((item) => item.textContent?.includes("GPT-5 mini"))!;
    expect(mini).toBeTruthy();
    fireEvent.click(mini);
    flush();
    expect(onValueChange).toHaveBeenCalledWith("gpt-5-mini");
  });

  it("opens the effort menu and reports the chosen effort", () => {
    const onEffortChange = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector
          providers={providers}
          value="gpt-5"
          efforts={efforts}
          effortValue="medium"
          onEffortChange={onEffortChange}
        />
      </div>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Effort: Medium" }));
    flush();

    const items = screen.baseElement.querySelectorAll('[data-slot="menu-radio-item"]');
    expect(items.length).toBe(3);
    const low = Array.from(items).find((item) => item.textContent?.includes("Low"))!;
    fireEvent.click(low);
    flush();
    expect(onEffortChange).toHaveBeenCalledWith("low");
  });

  it("renders a disabled No model trigger when there are no providers", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={[]} />
      </div>
    ));

    const trigger = screen.getByRole("button", { name: "Model" }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.textContent).toContain("No model");
    expect(screen.baseElement.querySelector('[data-slot="menu-content"]')).toBeNull();
  });

  it("labels each provider group uniquely via aria-labelledby (group-label-key-collision)", async () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" />
      </div>
    ));
    fireEvent.click(screen.getByRole("button", { name: "Model: GPT-5" }));
    flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    const groups = Array.from(
      screen.baseElement.querySelectorAll('[role="group"]')
    );
    expect(groups.length).toBe(2);
    const labelIds = groups.map((group) => group.getAttribute("aria-labelledby"));
    expect(labelIds[0]).toBeTruthy();
    expect(labelIds[1]).toBeTruthy();
    expect(labelIds[0]).not.toBe(labelIds[1]);
    expect(groups[0].textContent).toContain("OpenAI");
    expect(groups[1].textContent).toContain("Anthropic");
    for (const [index, group] of groups.entries()) {
      const label = screen.baseElement.querySelector(`#${CSS.escape(labelIds[index]!)}`);
      expect(label).toBeTruthy();
      expect(label).toBe(group.querySelector('[data-slot="menu-group-label"]'));
      expect(label?.textContent).toBe(index === 0 ? "OpenAI" : "Anthropic");
    }
    const checked = Array.from(
      screen.baseElement.querySelectorAll('[data-slot="menu-radio-item"]')
    ).filter((item) => item.getAttribute("aria-checked") === "true");
    expect(checked.length).toBe(1);
    expect(checked[0].textContent).toContain("GPT-5");
  });

  it("labels the effort group via aria-labelledby", async () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" efforts={efforts} effortValue="medium" />
      </div>
    ));
    fireEvent.click(screen.getByRole("button", { name: "Effort: Medium" }));
    flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    const group = screen.baseElement.querySelector('[role="group"]');
    const labelledBy = group?.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    const label = screen.baseElement.querySelector(`#${CSS.escape(labelledBy!)}`);
    expect(label?.textContent).toBe("Effort");
  });

  it("falls back to the second effort when uncontrolled (mutant: first-effort fallback)", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} efforts={efforts} />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Effort: Medium" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Effort: Low" })).toBeNull();
  });

  it("normalizes a stale controlled model to the checked fallback", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="removed-model" efforts={efforts} effortValue="removed-effort" />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Model: GPT-5" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Effort: Medium" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Model: GPT-5" }));
    flush();
    const items = Array.from(
      screen.baseElement.querySelectorAll('[data-slot="menu-radio-item"]')
    );
    const checked = items.filter((item) => item.getAttribute("aria-checked") === "true");
    expect(checked.length).toBe(1);
    expect(checked[0].textContent).toContain("GPT-5");
  });

  it("works uncontrolled from defaultValue and updates on selection", () => {
    const onValueChange = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector
          providers={providers}
          defaultValue="gpt-5-mini"
          onValueChange={onValueChange}
        />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Model: GPT-5 mini" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Model: GPT-5 mini" }));
    flush();
    const items = screen.baseElement.querySelectorAll('[data-slot="menu-radio-item"]');
    const haiku = Array.from(items).find((item) => item.textContent?.includes("Claude Haiku"))!;
    fireEvent.click(haiku);
    flush();
    expect(onValueChange).toHaveBeenCalledWith("claude-haiku-4-5");
  });

  it("reacts to value and providers changes after render", () => {
    const [value, setValue] = createSignal("gpt-5");
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value={value()} efforts={efforts} />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Model: GPT-5" })).toBeTruthy();
    setValue("claude-haiku-4-5");
    flush();
    expect(screen.getByRole("button", { name: "Model: Claude Haiku 4.5" })).toBeTruthy();
  });

  it("honours custom labels", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" labels={{ model: "Modelo" }} />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Modelo: GPT-5" })).toBeTruthy();
  });
});
