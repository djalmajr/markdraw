// A diagram that ends its drawing after the results were found: the find bar
// counts and marks the text of the drawing too (review of MRK-203). Only the
// drawing itself is simulated.
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";

const drawings = vi.hoisted(() => ({ finish: [] as { source: string; draw: () => void; fail: () => void }[] }));
const drawing = vi.hoisted(() => (source: string, wrap: (svg: string) => unknown) =>
  new Promise((resolve, reject) => {
    drawings.finish.push({
      source,
      draw: () => resolve(wrap(`<svg viewBox="0 0 10 10"><text>${source.replace("source", "drawn")}</text></svg>`)),
      fail: () => reject(new Error("no needle server")),
    });
  }));
vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
  renderInFrame: ((_id: string, source: string) => drawing(source, (svg) => ({ svg }))) as never,
}));
vi.mock("@markdraw/core/kroki.ts", () => ({
  renderKroki: (_type: string, source: string) => drawing(source, (svg) => svg),
}));
vi.mock("../lib/dnd/index.ts", async (original) => ({
  ...await original<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

import { createAppState } from "../composables/create-app-state.ts";
import { mermaidCache } from "../lib/mermaid-cache.ts";
import { PaneView } from "./pane-view.tsx";

let dispose: (() => void) | undefined;
let scrolls: number;
beforeEach(() => {
  localStorage.clear();
  drawings.finish.length = 0;
  mermaidCache.clear();
  scrolls = 0;
  const count = () => { scrolls += 1; };
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(count);
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(count);
});
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  mermaidCache.clear();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** Longer than the wait of the bar before it marks the text. */
const settled = async () => {
  await new Promise((resolve) => setTimeout(resolve, 220));
  flush();
};
const counter = () => document.querySelector(".search-overlay-preview .search-count")!.textContent!.trim();
const marks = () => document.querySelectorAll(".doc-body mark.search-highlight").length;
const current = () => document.querySelector(".doc-body mark.search-active")?.closest("p, .mermaid, .kroki")?.textContent;

async function show(html: string) {
  const state = createRoot((stop) => {
    dispose = stop;
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
  });
  const pane = state.paneManager.activePane();
  const file: FSEntry = { name: "notes.md", path: "notes.md", kind: "file" };
  pane.tabs.openTab(file, "root");
  flush();
  pane.setSelectedFile(file);
  pane.setHtml(html);
  flush();
  render(() => <PaneView pane={pane} state={state} paneIndex={0} showToolbar isActive />);
  state.setPreviewSearchOpen(true);
  flush();
  fireEvent.input(document.querySelector(".search-overlay-preview input")!, { target: { value: "needle" } });
  flush();
  await settled();
}
const next = () => {
  fireEvent.click(document.querySelector('.search-overlay-preview button[aria-label="Next"]')!);
  flush();
};

const diagram = {
  Mermaid: (source: string) => `<div class="mermaid">${source}</div>`,
  Kroki: (source: string) => `<div class="kroki" data-type="plantuml">${source}</div>`,
};

describe.each(["Mermaid", "Kroki"] as const)("a %s diagram drawn after the results were found", (kind) => {
  it("counts and marks its text, and keeps the current result and the scroll", async () => {
    // Around the current result, so that its place moves and an edit "from the
    // first difference to the last" would have it inside.
    await show(`${diagram[kind]("source needle A")}<p>needle one</p><p>needle two</p>${diagram[kind]("source needle B")}`);
    next();
    expect([counter(), marks(), current()]).toEqual(["2/2", 2, "needle two"]);
    const content = document.querySelector<HTMLElement>(".content")!;
    content.scrollTop = 40;
    scrolls = 0;

    await waitFor(() => expect(drawings.finish.length).toBeGreaterThan(0));
    for (let drawn = 0; drawn < 2; drawn += 1) {
      await waitFor(() => expect(drawings.finish.length).toBeGreaterThan(drawn));
      drawings.finish[drawn]!.draw();
    }
    await waitFor(() => expect(document.querySelectorAll(".doc-body svg text")).toHaveLength(2));
    await settled();
    expect([counter(), marks(), current()]).toEqual(["3/4", 4, "needle two"]);
    expect(scrolls).toBe(0);
    expect(content.scrollTop).toBe(40);
  });
});

it("the words of a diagram that failed are results too", async () => {
  await show(`<p>needle one</p>${diagram.Kroki("source")}`);
  expect(counter()).toBe("1/1");
  await waitFor(() => expect(drawings.finish).toHaveLength(1));
  drawings.finish[0]!.fail();
  await waitFor(() => expect(document.querySelector(".mermaid-error")).not.toBeNull());
  await settled();
  expect([counter(), marks(), current()]).toEqual(["1/2", 2, "needle one"]);
});
