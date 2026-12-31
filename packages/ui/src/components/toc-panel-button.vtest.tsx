// MRK-416 / MRK-414: the "Toggle table of contents" button is pressed only
// when the outline is on the screen, and "Expand All" shows every title by
// going to the deepest level of the menu. Mounted through the real AppShell
// and the real AppState, the way outline.vtest.tsx drives the panel.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell, toggleTocPanel } from "./app-shell.tsx";

const noopRead = async () => null;
const settle = async () => {
  flush();
  await Promise.resolve();
  await Promise.resolve();
  flush();
};

afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
  localStorage.clear();
});

const DEEP_MD = "# Alpha\n\n## Beta\n\n### Gamma\n\n#### Delta\n";

function mountShell(folder = true) {
  let state!: ReturnType<typeof createAppState>;
  const noop = () => {};
  const view = render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc,
      convertMarkdown,
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state} showToolbar hasRoot={folder} showEditorTabs showNavButtons={false} showSidebar={false}
        toolbarFilePath={null} toolbarRootName="vault"
        onGoBack={noop} onGoForward={noop} onLoadFile={noop} onOpenFolder={noop}
      />
    );
  });
  const open = async (name: string, text: string) => {
    const pane = state.paneManager.activePane();
    const entry = { kind: "file" as const, name, path: name };
    pane.tabs.openTab(entry, "/vault");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("/vault");
    const { html } = await convertMarkdown({ filePath: name, fileContent: text, readFile: noopRead });
    pane.setHtml(html);
    pane.setEditorContent(text);
    pane.setSavedContent(text);
    await settle();
  };
  const button = () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="Toggle table of contents"]')!;
  const pressed = () => button().getAttribute("aria-pressed");
  const levelsAttr = () =>
    view.container.querySelector(".toc-panel")!.getAttribute("data-toc-levels");
  const chatTabId = () => state.aiActiveTab();
  /** The strip's "…" overflow. The same pointer sequence toc-panel.vtest.tsx
   *  uses (kobalte-style menus ignore bare clicks). Idempotent: a menu that
   *  is already open is left open, so a reopen after a selection never
   *  toggles it closed. */
  const openOverflow = async () => {
    const itemsOpen = () =>
      document.querySelector('.rp-overflow-menu [role="menuitem"]');
    if (!itemsOpen()) {
      const trigger = view.container.querySelector<HTMLButtonElement>(
        ".rp-strip [aria-label=\"More options\"]",
      )!;
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(trigger, { button: 0, pointerType: "mouse" });
      fireEvent.click(trigger);
      flush();
    }
    await vi.waitFor(() => expect(itemsOpen()).toBeTruthy());
  };
  const menuItems = () =>
    [...document.querySelectorAll<HTMLElement>('.rp-overflow-menu [role="menuitem"]')];
  const menuItem = async (name: RegExp): Promise<HTMLElement> => {
    let found: HTMLElement | undefined;
    await vi.waitFor(() => {
      found = menuItems().find((el) => name.test(el.textContent ?? ""));
      expect(found).toBeTruthy();
    });
    return found!;
  };
  const collapsibles = () =>
    [...view.container.querySelectorAll("#toc li.toc-collapsible")];
  return {
    state, view, open, button, pressed, levelsAttr, chatTabId,
    openOverflow, menuItem, menuItems, collapsibles, unmount: view.unmount,
  };
}

describe("S1 — the button says what is on the screen", () => {
  it("is not pressed with no folder open: the panel is not on the screen", () => {
    const { state, pressed } = mountShell(false);
    state.openSpecial("toc");
    flush();
    expect(state.tocVisible()).toBe(true);
    expect(pressed()).toBe("false");
  });

  it("is not pressed with the panel open on the chat, and the click fronts the outline", async () => {
    // Fails on the baseline: pressed was `tocVisible` alone, and the app
    // boots with the panel visible on a chat tab.
    const { state, button, pressed } = mountShell();
    expect(state.tocVisible()).toBe(true);
    expect(state.aiActiveTab().startsWith("chat:")).toBe(true);
    expect(pressed()).toBe("false");
    // The click does what it did before (toggleTocPanel, MRK-80): it fronts
    // the outline; from there it closes the panel.
    fireEvent.click(button());
    flush();
    expect(state.aiActiveTab()).toBe("toc");
    expect(state.tocVisible()).toBe(true);
    expect(pressed()).toBe("true");
    fireEvent.click(button());
    flush();
    expect(state.tocVisible()).toBe(false);
    expect(pressed()).toBe("false");
  });

  it("is not pressed with the panel open on the references", () => {
    const { state, pressed } = mountShell();
    state.openSpecial("backlinks");
    flush();
    expect(state.tocVisible()).toBe(true);
    expect(state.aiActiveTab()).toBe("backlinks");
    expect(pressed()).toBe("false");
  });
});

describe("S2 — the state follows every way to change it", () => {
  it("follows the tab click, the closing tab, the command, and survives a reload", async () => {
    const { state, view, pressed, chatTabId, unmount } = mountShell();
    const chat = chatTabId();
    expect(pressed()).toBe("false");

    // The command (app menu and keyboard shortcut route through this same
    // exported implementation, apps/desktop/src/app.tsx onToggleToc).
    toggleTocPanel(state);
    flush();
    expect(pressed()).toBe("true");

    // A click on another tab of the panel — the real strip button.
    fireEvent.click(view.container.querySelector(`[data-rp-tab="${CSS.escape(chat)}"]`)!);
    flush();
    expect(state.aiActiveTab()).toBe(chat);
    expect(pressed()).toBe("false");

    // The outline tab, closed from its strip close button.
    state.openSpecial("toc");
    flush();
    expect(pressed()).toBe("true");
    fireEvent.click(view.container.querySelector('[data-rp-tab="toc"] .rp-tab-close')!);
    flush();
    expect(state.aiActiveTab()).not.toBe("toc");
    expect(pressed()).toBe("false");

    // The command again, then a reload: the app state re-reads the persisted
    // right-panel state, and the button reflects the restored front tab.
    toggleTocPanel(state);
    flush();
    unmount();
    const again = mountShell();
    expect(again.state.aiActiveTab()).toBe("toc");
    expect(again.pressed()).toBe("true");
  });
});

describe("S4/S5 — Expand All, Collapse All and the four levels", () => {
  it("Expand All goes to level 4 and carries the menu's mark (S4)", async () => {
    const { state, open, levelsAttr, openOverflow, menuItem, menuItems, collapsibles } = mountShell();
    await open("deep.md", DEEP_MD);
    state.openSpecial("toc");
    flush();
    // The person closed the branches and hid the deep titles first.
    await openOverflow();
    fireEvent.click(await menuItem(/Collapse All/));
    state.setTocLevels(1);
    flush();
    expect(levelsAttr()).toBe("1");
    expect(collapsibles().length).toBeGreaterThan(0);
    for (const li of collapsibles()) expect(li.classList.contains("toc-collapsed")).toBe(true);

    await openOverflow();
    fireEvent.click(await menuItem(/Expand All/));
    flush();
    expect(state.tocLevels()).toBe(4);
    expect(levelsAttr()).toBe("4");
    // Every collapsible branch is open again.
    for (const li of collapsibles()) {
      expect(li.classList.contains("toc-expanded")).toBe(true);
      expect(li.querySelector(":scope > .toc-toggle")!.getAttribute("aria-expanded")).toBe("true");
    }

    // The mark in the menu moved to "Show 4 Level".
    await openOverflow();
    const item4 = await menuItem(/Show 4 Level/);
    expect(item4.querySelector("svg")).not.toBeNull();
    const item1 = menuItems()
      .find((el) => /Show 1 Level/.test(el.textContent ?? ""))!;
    expect(item1.querySelector("svg")).toBeNull();
  });

  it("Collapse All collapses without touching the level (S5, passes today — mutant proves it)", async () => {
    const { state, open, levelsAttr, openOverflow, menuItem, menuItems, collapsibles } = mountShell();
    await open("deep.md", DEEP_MD);
    state.openSpecial("toc");
    flush();
    expect(collapsibles().length).toBeGreaterThan(0);

    await openOverflow();
    fireEvent.click(await menuItem(/Collapse All/));
    flush();
    for (const li of collapsibles()) {
      expect(li.classList.contains("toc-collapsed")).toBe(true);
      expect(li.querySelector(":scope > .toc-toggle")!.getAttribute("aria-expanded")).toBe("false");
    }
    // Collapse All never moved a level — neither before nor after this fix.
    expect(state.tocLevels()).toBe(3);
    expect(levelsAttr()).toBe("3");

    // After an Expand All it likewise leaves the reached level alone.
    await openOverflow();
    fireEvent.click(await menuItem(/Expand All/));
    flush();
    await openOverflow();
    fireEvent.click(await menuItem(/Collapse All/));
    flush();
    expect(state.tocLevels()).toBe(4);
    expect(levelsAttr()).toBe("4");
    for (const li of collapsibles()) expect(li.classList.contains("toc-collapsed")).toBe(true);
  });

  it("the four levels pick their number and hold the mark alone (S5)", async () => {
    const { state, open, levelsAttr, openOverflow, menuItem, menuItems } = mountShell();
    await open("deep.md", DEEP_MD);
    state.openSpecial("toc");
    flush();
    for (const lvl of [2, 4, 1, 3]) {
      await openOverflow();
      fireEvent.click(await menuItem(new RegExp(`Show ${lvl} Level`)));
      flush();
      expect(state.tocLevels()).toBe(lvl);
      expect(levelsAttr()).toBe(String(lvl));
      await openOverflow();
      const chosen = await menuItem(new RegExp(`Show ${lvl} Level`));
      expect(chosen.querySelector("svg")).not.toBeNull();
      const others = menuItems()
        .filter((el) => /Show \d Level/.test(el.textContent ?? "") && el !== chosen);
      for (const other of others) expect(other.querySelector("svg")).toBeNull();
    }
  });

  it("the level is not persisted: a fresh app opens at 3, as today (S5)", async () => {
    const { state, open, openOverflow, menuItem } = mountShell();
    await open("deep.md", DEEP_MD);
    state.openSpecial("toc");
    flush();
    await openOverflow();
    fireEvent.click(await menuItem(/Show 1 Level/));
    flush();
    expect(state.tocLevels()).toBe(1);
    const again = mountShell();
    expect(again.state.tocLevels()).toBe(3);
  });
});
