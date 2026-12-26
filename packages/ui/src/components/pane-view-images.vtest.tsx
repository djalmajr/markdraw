import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createRoot, flush } from "solid-js";
import { createAppState } from "../composables/create-app-state.ts";

vi.mock("../lib/dnd/index.ts", () => ({ useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }) }));
vi.mock("./content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("./tab-bar.tsx", () => ({ TabBar: () => null }));
import { PaneView } from "./pane-view.tsx";

let dispose = () => {};
afterEach(() => { cleanup(); dispose(); });

it("the images of the pane without focus start at its own document", async () => {
  const convert = async ({ fileContent }: { fileContent: string }) => ({ html: fileContent, frontmatter: null });
  const state = createRoot((stop) => {
    dispose = stop;
    return createAppState({ applyTheme: () => {}, convertAdoc: convert, convertMarkdown: convert, getStoredTheme: () => "system" });
  });
  state.paneManager.splitFromActive();
  flush();
  const [left, right] = state.paneManager.panes();
  for (const [pane, path] of [[left!, "left.md"], [right!, "right.md"]] as const) {
    pane.setSelectedFile({ name: path, path, kind: "file" });
    pane.setHtml('<img src="a.png">');
    pane.setEditorMode("preview");
  }
  state.paneManager.setActivePane(1);
  flush();
  const { container } = render(() => (
    <PaneView pane={left!} state={state} paneIndex={0} isActive={false} showToolbar={false}
      resolveImageSrc={(src, pane) => `asset:${pane.selectedFile()?.path}/${src}`} />
  ));
  await waitFor(() => expect(container.querySelector("article img")?.getAttribute("src")).toBe("asset:left.md/a.png"));
});
