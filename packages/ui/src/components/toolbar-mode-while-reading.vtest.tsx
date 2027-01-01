// MRK-196, MRK-444 — the buttons of the mode while a file is still being read.
// The real `AppShell` is mounted on the real app state: the toolbar shows the
// mode the pane is in (`toolbarEditorMode`), not the loading answer of
// `effectivePaneEditorMode`, so the chosen button does not change from the
// press on the file until the text is there, and a press on a mode during the
// read reaches the pane and counts when the text arrives. The rule of the
// images and the PDFs (`kind`) stays for the toolbar too, and every other
// reader of `effectivePaneEditorMode` keeps the loading answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

const README: FSEntry = { name: "README.md", path: "README.md", kind: "file" };
const PHOTO: FSEntry = { name: "photo.png", path: "photo.png", kind: "file" };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const settle = async () => {
  flush();
  await Promise.resolve();
  flush();
};

/** The app shell on a real state, with the tab of `file` read or still open. */
async function mountShell() {
  let state!: ReturnType<typeof createAppState>;
  const { baseElement } = render(() => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot showEditorTabs showNavButtons showSidebar
        toolbarFilePath={null} toolbarRootName=""
        onGoBack={vi.fn()} onGoForward={vi.fn()} onLoadFile={vi.fn()} onOpenFolder={vi.fn()}
      />
    );
  });
  await settle();
  const chosen = () => Object.fromEntries(
    [...baseElement.querySelectorAll('.toolbar-center [role="tab"]')]
      .map((t) => [t.textContent?.trim(), t.getAttribute("aria-selected") === "true"]),
  );
  const disabled = (name: string) =>
    [...baseElement.querySelectorAll('.toolbar-center [role="tab"]')]
      .find((t) => t.textContent?.trim() === name)!
      .getAttribute("aria-disabled") === "true";
  return {
    state,
    pane: state.paneManager.activePane(),
    chosen,
    disabled,
    async pressMode(name: string) {
      const tab = [...baseElement.querySelectorAll<HTMLElement>('.toolbar-center [role="tab"]')]
        .find((t) => t.textContent?.trim() === name)!;
      fireEvent.pointerDown(tab, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(tab, { button: 0, pointerType: "mouse" });
      fireEvent.click(tab);
      await settle();
    },
  };
}

/** The tab of `file` open, chosen, and still being read. */
function reading(shell: Awaited<ReturnType<typeof mountShell>>, file = README) {
  const id = shell.pane.tabs.openTab(file, "/a");
  shell.pane.setSelectedFile(file);
  shell.pane.setSelectedRootId("/a");
  shell.pane.tabs.markTabNeedsLoad(id);
  shell.pane.setEditorMode("edit");
  return id;
}

describe("the buttons of the mode while the file is read (MRK-196, MRK-444)", () => {
  it("M2: the toolbar shows the mode of the pane, not the answer of the loading", async () => {
    const shell = await mountShell();
    reading(shell);
    await settle();
    // The chosen button is the mode of the pane from the press on the file
    // until the text is there: no blink of Edit, Preview, Edit.
    expect(shell.chosen()).toEqual({ "Edit": true, "Edit & Preview": false, "Preview": false });
    // Every other reader keeps the loading answer: with no text the preview
    // path is what the rest of the app sees, so no editor mounts empty.
    expect(shell.state.editorMode()).toBe("preview");
  });

  it("M1: a press on Preview during the read counts when the text arrives", async () => {
    const shell = await mountShell();
    const id = reading(shell);
    await settle();
    await shell.pressMode("Preview");
    // The press reached the pane instead of pressing what was already chosen.
    expect(shell.pane.editorMode()).toBe("preview");
    // The text arrives: the document opens in the mode that was pressed, for
    // the document it was pressed on.
    shell.pane.tabs.updateTabContent(id, {
      editorContent: "hello",
      savedContent: "hello",
      html: "<p>hello</p>",
      needsLoad: false,
    });
    await settle();
    expect(shell.state.editorMode()).toBe("preview");
    expect(shell.chosen()["Preview"]).toBe(true);
  });

  it.each([
    ["Edit", "preview", "edit"],
    ["Edit & Preview", "edit", "split"],
    ["Edit & Preview", "preview", "split"],
    ["Edit", "split", "edit"],
  ] as const)("a press on %s during the read, from %s, counts when the text arrives", async (name, from, to) => {
    const shell = await mountShell();
    const id = reading(shell);
    shell.pane.setEditorMode(from);
    await settle();
    expect(shell.disabled(name)).toBe(false);
    await shell.pressMode(name);
    expect(shell.chosen()[name]).toBe(true);
    // No editor before the text.
    expect(shell.state.editorMode()).toBe("preview");
    shell.pane.tabs.updateTabContent(id, { editorContent: "hello", savedContent: "hello", html: "<p>hello</p>", needsLoad: false });
    await settle();
    expect(shell.state.editorMode()).toBe(to);
  });

  it("M2 again after the text: the chosen button never changed on the way", async () => {
    const shell = await mountShell();
    const id = reading(shell);
    await settle();
    expect(shell.chosen()["Edit"]).toBe(true);
    shell.pane.tabs.updateTabContent(id, {
      editorContent: "hello",
      savedContent: "hello",
      html: "<p>hello</p>",
      needsLoad: false,
    });
    await settle();
    // Edit was the mode all the way: the button stayed the chosen one when
    // the text came, without passing through Preview.
    expect(shell.chosen()).toEqual({ "Edit": true, "Edit & Preview": false, "Preview": false });
  });

  it("the rule of the images stays for the toolbar too", async () => {
    const shell = await mountShell();
    reading(shell, PHOTO);
    await settle();
    // An image is Preview whatever the mode of the pane, read or not.
    expect(shell.chosen()).toEqual({ "Edit": false, "Edit & Preview": false, "Preview": true });
    // And it cannot be taken away by a press: Edit stays off for an image.
    expect(shell.disabled("Edit")).toBe(true);
  });
});
