import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@solidjs/testing-library"

import { Checkpoint } from "./checkpoint.tsx"

afterEach(cleanup)

describe("Checkpoint", () => {
  it("renders the label in a separator marker with a restore button", () => {
    const { container, getByRole, getByText } = render(() => (
      <div class="style-mira">
        <Checkpoint label="Button renamed" onRestore={() => {}} />
      </div>
    ))
    const marker = container.querySelector('[data-slot="marker"]')!
    expect(marker).toBeTruthy()
    expect(marker.getAttribute("data-variant")).toBe("separator")
    expect(getByText("Button renamed")).toBeTruthy()
    const button = getByRole("button", { name: "Restore to Button renamed" })
    expect(button.textContent).toBe("Restore")
  })

  it("calls onRestore with the label when the button is clicked", () => {
    const onRestore = vi.fn()
    const { getByRole } = render(() => (
      <div class="style-mira">
        <Checkpoint label="Button renamed" onRestore={onRestore} />
      </div>
    ))
    fireEvent.click(getByRole("button"))
    expect(onRestore).toHaveBeenCalledTimes(1)
    expect(onRestore).toHaveBeenCalledWith("Button renamed")
  })

  it("renders no button when onRestore is omitted", () => {
    const { getByText, queryByRole, queryByText } = render(() => (
      <div class="style-mira">
        <Checkpoint label="Button renamed" />
      </div>
    ))
    expect(getByText("Button renamed")).toBeTruthy()
    expect(queryByRole("button")).toBeFalsy()
    expect(queryByText("Restore")).toBeFalsy()
  })

  it("uses custom labels for the button text and accessible name", () => {
    const { getByRole, getByText } = render(() => (
      <div class="style-mira">
        <Checkpoint
          label="Button renamed"
          onRestore={() => {}}
          labels={{ restore: "Voltar", restoreTo: "Voltar para Button renamed" }}
        />
      </div>
    ))
    expect(getByText("Voltar")).toBeTruthy()
    expect(
      getByRole("button", { name: "Voltar para Button renamed" }),
    ).toBeTruthy()
  })
})
