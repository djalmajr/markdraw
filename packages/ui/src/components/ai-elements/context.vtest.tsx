import { flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render } from "@solidjs/testing-library"

import { Context, formatContextTokens } from "./context.tsx"

afterEach(cleanup)

function openCard(trigger: HTMLElement) {
  fireEvent.keyDown(document, { key: "Tab" })
  trigger.focus()
  fireEvent.focus(trigger)
  fireEvent.focusIn(trigger)
  fireEvent.pointerEnter(trigger)
  fireEvent.mouseEnter(trigger)
  flush()
}

describe("Context", () => {
  it("shows the percent used on the trigger", () => {
    const { getByRole } = render(() => (
      <div class="style-mira">
        <Context usedTokens={64000} maxTokens={128000} />
      </div>
    ))
    expect(getByRole("button").textContent).toBe("50% context")
  })

  it("applies labels.triggerAriaLabel as the trigger's accessible name", () => {
    const { getByRole } = render(() => (
      <div class="style-mira">
        <Context
          usedTokens={64000}
          maxTokens={128000}
          labels={{ triggerAriaLabel: "Context usage" }}
        />
      </div>
    ))
    const trigger = getByRole("button", { name: "Context usage" })
    expect(trigger.getAttribute("aria-label")).toBe("Context usage")
    // Visible text is unchanged — only the accessible name names the control.
    expect(trigger.textContent).toBe("50% context")
  })

  it("leaves the trigger without an aria-label when no trigger label is given", () => {
    const { getByRole } = render(() => (
      <div class="style-mira">
        <Context usedTokens={64000} maxTokens={128000} />
      </div>
    ))
    expect(getByRole("button").getAttribute("aria-label")).toBeNull()
  })

  it("shows used/max, the progress bar and token rows in the hover card", () => {
    const { baseElement, getByRole } = render(() => (
      <div class="style-mira">
        <Context
          usedTokens={10660}
          maxTokens={128000}
          inputTokens={8420}
          outputTokens={1260}
          reasoningTokens={980}
          delay={0}
        />
      </div>
    ))
    const trigger = getByRole("button")
    expect(trigger.textContent).toBe("8% context")
    openCard(trigger)

    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]',
    )!
    expect(content).toBeTruthy()
    expect(content.textContent).toContain("Context")
    expect(content.textContent).toContain("10.7k / 128k")
    expect(content.textContent).toContain("Input")
    expect(content.textContent).toContain("8.4k")
    expect(content.textContent).toContain("Output")
    expect(content.textContent).toContain("1.3k")
    expect(content.textContent).toContain("Reasoning")
    expect(content.textContent).toContain("980")

    const bar = baseElement.querySelector('[role="progressbar"]')!
    expect(bar.getAttribute("aria-label")).toBe("Context used")
    expect(bar.getAttribute("aria-valuenow")).toBe("8")
    expect(bar.getAttribute("aria-valuemax")).toBe("100")
  })

  it("shows the cost row only when a cost is provided", () => {
    const { baseElement, getByRole } = render(() => (
      <div class="style-mira">
        <Context
          usedTokens={500}
          maxTokens={1000}
          cost={0.42}
          delay={0}
        />
      </div>
    ))
    openCard(getByRole("button"))
    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]',
    )!
    expect(content.textContent).toContain("Cost")
    expect(content.textContent).toContain("$0.42")
    expect(content.textContent).not.toContain("Input")
  })

  it("shows custom rows instead of the fixed input/output/reasoning/cost rows", () => {
    const { baseElement, getByRole } = render(() => (
      <div class="style-mira">
        <Context
          usedTokens={10660}
          maxTokens={128000}
          inputTokens={8420}
          outputTokens={1260}
          reasoningTokens={980}
          cost={0.42}
          rows={[
            { label: "System prompt", tokens: 8420 },
            { label: "Tool definitions (3)", tokens: 1260 },
            { label: "Conversation", tokens: 980 },
            { label: "Total (estimated)", tokens: 10660 },
          ]}
          delay={0}
        />
      </div>
    ))
    openCard(getByRole("button"))
    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]',
    )!
    expect(content.textContent).toContain("System prompt")
    expect(content.textContent).toContain("8.4k")
    expect(content.textContent).toContain("Tool definitions (3)")
    expect(content.textContent).toContain("1.3k")
    expect(content.textContent).toContain("Conversation")
    expect(content.textContent).toContain("Total (estimated)")
    expect(content.textContent).toContain("10.7k")
    // The fixed rows are replaced, not merged.
    expect(content.textContent).not.toContain("Input")
    expect(content.textContent).not.toContain("Output")
    expect(content.textContent).not.toContain("Reasoning")
    expect(content.textContent).not.toContain("Cost")
    expect(content.textContent).not.toContain("$0.42")
  })

  it("shows no detail rows when rows is an empty array", () => {
    const { baseElement, getByRole } = render(() => (
      <div class="style-mira">
        <Context
          usedTokens={500}
          maxTokens={1000}
          inputTokens={400}
          rows={[]}
          delay={0}
        />
      </div>
    ))
    openCard(getByRole("button"))
    const content = baseElement.querySelector<HTMLElement>(
      '[data-slot="hover-card-content"]',
    )!
    expect(content.textContent).toContain("500 / 1k")
    expect(content.textContent).not.toContain("Input")
    expect(content.textContent).not.toContain("400")
  })

  it("renders 0% with an empty window instead of dividing by zero", () => {
    const { getByRole } = render(() => (
      <div class="style-mira">
        <Context usedTokens={0} maxTokens={0} />
      </div>
    ))
    expect(getByRole("button").textContent).toBe("0% context")
  })

  it("clamps the progress bar when usage exceeds the window", () => {
    const { baseElement, getByRole } = render(() => (
      <div class="style-mira">
        <Context usedTokens={3000} maxTokens={2000} delay={0} />
      </div>
    ))
    const trigger = getByRole("button")
    expect(trigger.textContent).toBe("150% context")
    openCard(trigger)
    expect(
      baseElement
        .querySelector('[role="progressbar"]')!
        .getAttribute("aria-valuenow"),
    ).toBe("100")
  })
})

describe("formatContextTokens", () => {
  it("keeps small values plain and abbreviates thousands with k", () => {
    expect(formatContextTokens(980)).toBe("980")
    expect(formatContextTokens(1000)).toBe("1k")
    expect(formatContextTokens(8420)).toBe("8.4k")
    expect(formatContextTokens(128000)).toBe("128k")
  })
})
