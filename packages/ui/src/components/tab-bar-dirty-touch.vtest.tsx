// MRK-333 E5: the unsaved dot of a tab, touched on a screen with no hover.
// The touch lands on the close button that stands under the dot: the rule that
// hides it without a hover takes it out of the flow and dims it, but never out
// of the touch. A tab that is unsaved closes only through the host's gesture,
// which asks once for the text (`close-unsaved-tabs.ts`).
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { createPaneStore } from "../composables/create-pane-store.ts";
import { TabBar } from "./tab-bar.tsx";

afterEach(cleanup);

function paneWithTab(name: string) {
  const pane = createPaneStore("test-pane");
  pane.tabs.openTab({ kind: "file", name, path: name }, "root");
  flush();
  return pane;
}

describe("TabBar — the unsaved dot on a touch screen (MRK-333)", () => {
  it("a touch on the spot of the dot closes the dirty tab", () => {
    const pane = paneWithTab("a.md");
    const close = vi.fn();
    const { container } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={close} activeTabDirty />
    ));
    // The dot is what a screen with no hover shows for an unsaved tab.
    expect(container.querySelector(".tab-bar-item-dirty")).not.toBeNull();
    // And the close button is still there, a real button under the dot: the
    // touch closes the tab, it does nothing less than a click of the mouse.
    const button = container.querySelector<HTMLButtonElement>(".tab-bar-item-close-dirty");
    expect(button, "the close button stays in the DOM while the dot shows").not.toBeNull();
    fireEvent.click(button!);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("the rule that hides the button without a hover keeps it touchable", () => {
    // happy-dom does not compute the cascade of `:hover`, so what the screen
    // does with the pointer away is read from the sheet, parsed: only `opacity`
    // dims the button; `display: none`, `visibility: hidden` or
    // `pointer-events: none` would take the touch away and leave the dot with
    // nothing under it.
    const cssPath = ["src/styles/index.css", "packages/ui/src/styles/index.css"].find(existsSync)!;
    const stylesheet = new CSSStyleSheet();
    stylesheet.replaceSync(readFileSync(cssPath, "utf8"));
    const rule = [...stylesheet.cssRules].find(
      (r) =>
        r.selectorText?.includes(".tab-bar-item-close-dirty") &&
        r.selectorText.includes(":not(:hover)"),
    ) as CSSStyleRule | undefined;
    expect(rule, "the tab without a hover dims the close button").toBeTruthy();
    expect(rule!.style.opacity).toBe("0");
    expect(rule!.style.display, "the button stays in the touch").toBe("");
    expect(rule!.style.visibility, "the button stays in the touch").toBe("");
    expect(rule!.style.pointerEvents, "the button stays in the touch").toBe("");
  });
});
