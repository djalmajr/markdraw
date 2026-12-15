import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";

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

  it("honours custom labels", () => {
    const screen = render(() => (
      <div class="style-mira">
        <ModelSelector providers={providers} value="gpt-5" labels={{ model: "Modelo" }} />
      </div>
    ));
    expect(screen.getByRole("button", { name: "Modelo: GPT-5" })).toBeTruthy();
  });
});
