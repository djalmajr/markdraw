import { flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render } from "@solidjs/testing-library"

import { Queue } from "./queue.tsx"

afterEach(cleanup)

const items = [
  { title: "Write the guide", status: "completed" as const },
  {
    title: "Fix the focus ring",
    description: "It is clipped by overflow-hidden.",
    status: "in_progress" as const,
  },
  { title: "Update the snapshots", status: "pending" as const },
]

describe("Queue", () => {
  it("splits items into to-do and completed sections with counts", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <Queue items={items} />
      </div>
    ))
    expect(getByText("2 to do")).toBeTruthy()
    expect(getByText("1 completed")).toBeTruthy()
    expect(getByText("Fix the focus ring")).toBeTruthy()
    expect(getByText("Update the snapshots")).toBeTruthy()
  })

  it("marks the in-progress item as running only while streaming", () => {
    const { container } = render(() => (
      <div class="style-mira">
        <Queue items={items} streaming />
      </div>
    ))
    const running = container.querySelector(
      '[data-slot="trace-line"][data-status="running"]',
    )
    expect(running).toBeTruthy()
    expect(running!.textContent).toContain("Fix the focus ring")
  })

  it("renders only the completed section when everything is done", () => {
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Queue
          items={[{ title: "Ship it", status: "completed" }]}
          completedDefaultOpen
        />
      </div>
    ))
    expect(getByText("1 completed")).toBeTruthy()
    expect(getByText("Ship it")).toBeTruthy()
    expect(queryByText("1 to do")).toBeFalsy()
  })

  it("renders the empty state when there are no items", () => {
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Queue items={[]} />
      </div>
    ))
    expect(getByText("No tasks yet")).toBeTruthy()
    expect(queryByText("0 to do")).toBeFalsy()
  })

  it("expands an item description when its row is clicked", () => {
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <Queue items={items} />
      </div>
    ))
    expect(queryByText("It is clipped by overflow-hidden.")).toBeFalsy()

    fireEvent.click(getByText("Fix the focus ring"))
    flush()
    expect(getByText("It is clipped by overflow-hidden.")).toBeTruthy()
  })
})
