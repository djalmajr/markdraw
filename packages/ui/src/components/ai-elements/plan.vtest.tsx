import { flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render } from "@solidjs/testing-library"

import { Plan } from "./plan.tsx"

afterEach(cleanup)

const steps = [
  { title: "Install the package", status: "done" as const },
  { title: "Replace the imports", status: "running" as const },
  { title: "Run the type checker", status: "pending" as const },
]

describe("Plan", () => {
  it("renders the title, done count and every step", () => {
    const { container, getByText } = render(() => (
      <div class="style-mira">
        <Plan title="Plan: migrate" steps={steps} />
      </div>
    ))
    expect(getByText("Plan: migrate")).toBeTruthy()
    expect(getByText("1 of 3 done")).toBeTruthy()
    expect(getByText("Install the package")).toBeTruthy()
    expect(getByText("Replace the imports")).toBeTruthy()
    expect(getByText("Run the type checker")).toBeTruthy()
    const lines = container.querySelectorAll('[data-slot="trace-line"]')
    expect(lines.length).toBe(4)
    expect(lines[3]!.getAttribute("data-status")).toBe("pending")
    expect(lines[2]!.getAttribute("data-status")).toBeNull()
  })

  it("marks the running step and the header while streaming", () => {
    const { container } = render(() => (
      <div class="style-mira">
        <Plan title="Plan: migrate" steps={steps} streaming />
      </div>
    ))
    const lines = container.querySelectorAll('[data-slot="trace-line"]')
    expect(lines[0]!.getAttribute("data-status")).toBe("running")
    expect(lines[2]!.getAttribute("data-status")).toBe("running")
  })

  it("renders the empty state and the optional description", () => {
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Plan title="Plan: empty" steps={[]} description="Why we do this." />
      </div>
    ))
    expect(getByText("0 of 0 done")).toBeTruthy()
    expect(getByText("No steps yet")).toBeTruthy()
    expect(getByText("Why we do this.")).toBeTruthy()
    expect(queryByText("Install the package")).toBeFalsy()
  })

  it("collapses and reopens the steps when the header is clicked", () => {
    const { container, getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Plan title="Plan: migrate" steps={steps} />
      </div>
    ))
    const trigger = container.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    )!
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    expect(getByText("Replace the imports")).toBeTruthy()

    fireEvent.click(trigger)
    flush()
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(queryByText("Replace the imports")).toBeFalsy()

    fireEvent.click(trigger)
    flush()
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    expect(getByText("Replace the imports")).toBeTruthy()
  })

  it("shows the description above the steps", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <Plan
          title="Plan: add dark mode"
          steps={steps}
          description="Store the theme in a cookie."
        />
      </div>
    ))
    expect(getByText("Store the theme in a cookie.")).toBeTruthy()
  })
})
