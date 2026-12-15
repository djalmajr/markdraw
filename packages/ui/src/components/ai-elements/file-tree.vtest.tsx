import { flush } from "solid-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@solidjs/testing-library"

import { buildFileTree, FileTree } from "./file-tree.tsx"

afterEach(cleanup)

describe("FileTree", () => {
  it("builds the nested tree and annotates file status for assistive tech", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <FileTree
          files={[
            { path: "components/ui/button.tsx", status: "modified" },
            { path: "components/ui/card.tsx", status: "added" },
            "app/page.tsx",
          ]}
        />
      </div>
    ))
    expect(getByText("components")).toBeTruthy()
    expect(getByText("ui")).toBeTruthy()
    expect(getByText("app")).toBeTruthy()
    const button = getByText("button.tsx").closest("button")!
    expect(button.getAttribute("data-status")).toBe("modified")
    expect(button.textContent).toContain("Modified")
    const card = getByText("card.tsx").closest("button")!
    expect(card.getAttribute("data-status")).toBe("added")
    expect(card.textContent).toContain("Added")
    const page = getByText("page.tsx").closest("button")!
    expect(page.hasAttribute("data-status")).toBe(false)
  })

  it("renders the empty state when no files changed", () => {
    const { getByText } = render(() => (
      <div class="style-mira">
        <FileTree files={[]} />
      </div>
    ))
    expect(getByText("No files changed")).toBeTruthy()
  })

  it("selects a file on click, calls onSelect and marks it current", () => {
    const onSelect = vi.fn()
    const { getByText } = render(() => (
      <div class="style-mira">
        <FileTree
          files={["components/ui/button.tsx", "app/page.tsx"]}
          defaultSelectedPath="app/page.tsx"
          onSelect={onSelect}
        />
      </div>
    ))
    const page = getByText("page.tsx").closest("button")!
    expect(page.getAttribute("aria-current")).toBe("true")
    expect(page.className).toContain("bg-accent")

    const button = getByText("button.tsx")
    fireEvent.click(button)
    flush()
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith("components/ui/button.tsx")
    expect(button.closest("button")!.getAttribute("aria-current")).toBe(
      "true",
    )
    expect(page.getAttribute("aria-current")).toBeNull()
  })

  it("collapses a folder when its trigger is clicked", () => {
    const { getByText, queryByText } = render(() => (
      <div class="style-mira">
        <FileTree files={["app/layout.tsx", "app/page.tsx"]} />
      </div>
    ))
    const trigger = getByText("app").closest("button")!
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    expect(getByText("page.tsx")).toBeTruthy()

    fireEvent.click(trigger)
    flush()
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(queryByText("page.tsx")).toBeFalsy()
  })

  it("respects a controlled selectedPath", () => {
    const onSelect = vi.fn()
    const { getByText } = render(() => (
      <div class="style-mira">
        <FileTree
          files={["a/one.ts", "a/two.ts"]}
          selectedPath="a/one.ts"
          onSelect={onSelect}
        />
      </div>
    ))
    fireEvent.click(getByText("two.ts"))
    flush()
    expect(onSelect).toHaveBeenCalledWith("a/two.ts")
    expect(getByText("one.ts").closest("button")!.getAttribute("aria-current")).toBe(
      "true",
    )
    expect(getByText("two.ts").closest("button")!.getAttribute("aria-current")).toBeNull()
  })
})

describe("buildFileTree", () => {
  it("nests shared folders once, in first-seen order", () => {
    const tree = buildFileTree([
      "components/ui/button.tsx",
      "components/login-form.tsx",
      "app/page.tsx",
      "components/ui/card.tsx",
    ])
    expect(tree.map((node) => node.name)).toEqual(["components", "app"])
    const components = tree[0]!
    expect(components.type).toBe("folder")
    if (components.type === "folder") {
      expect(components.children.map((child) => child.name)).toEqual([
        "ui",
        "login-form.tsx",
      ])
      const ui = components.children[0]!
      if (ui.type === "folder") {
        expect(ui.children.map((child) => child.path)).toEqual([
          "components/ui/button.tsx",
          "components/ui/card.tsx",
        ])
      }
    }
  })
})
