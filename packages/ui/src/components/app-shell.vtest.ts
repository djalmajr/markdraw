import { describe, expect, it } from "vitest";
import { aiDirectoryContextLabel } from "./app-shell.tsx";

describe("aiDirectoryContextLabel", () => {
  it("keeps the workspace-relative parent path for nested folder context chips", () => {
    expect(aiDirectoryContextLabel({ name: "playwright", path: "output/playwright" })).toBe(
      "output/playwright/",
    );
  });

  it("falls back to the folder name for workspace-root pseudo entries", () => {
    expect(aiDirectoryContextLabel({ name: "markdraw", path: "" })).toBe("markdraw/");
  });
});

import { afterEach, beforeEach, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createComponent, createRoot, flush } from "solid-js";
import { AppShell, toggleTocPanel } from "./app-shell.tsx";
import { createAppState } from "../composables/create-app-state.ts";

afterEach(cleanup);

// MRK-80 tests boot a fresh app state: the right-panel tab strip and the
// chat sessions persist in localStorage, and a persisted open "toc" special
// would make the boot land on the Outline tab instead of a chat — breaking
// the "another tab is active" premise of the toggle tests.
function clearPersistedPanelState(): void {
  localStorage.removeItem("markdraw-right-panel-tabs");
  localStorage.removeItem("markdraw-ai-chat-sessions");
}
beforeEach(clearPersistedPanelState);

describe("AppShell toolbar on the welcome screen", () => {
  function mount(showToolbar: boolean, showWindowControls: boolean) {
    return render(() => {
      const state = createAppState({
        applyTheme: () => {},
        convertAdoc: async () => ({ html: "", frontmatter: null }),
        convertMarkdown: async () => ({ html: "", frontmatter: null }),
        getStoredTheme: () => "system",
      });
      return createComponent(AppShell, {
        state, showToolbar, showWindowControls, windowFrameToolbar: true,
        hasRoot: false, showEditorTabs: true, showNavButtons: false, showSidebar: false,
        toolbarFilePath: null, toolbarRootName: "", onGoBack: vi.fn(), onGoForward: vi.fn(),
        onLoadFile: vi.fn(), onOpenFolder: vi.fn(),
      });
    });
  }

  it("renders the minimal menu for custom window controls", () => {
    const { container } = mount(false, true);
    const header = container.querySelector("header.toolbar");
    expect(header).not.toBeNull();
    expect(header?.querySelector('[aria-label="Menu"]')).not.toBeNull();
    expect(header?.querySelectorAll("button")).toHaveLength(1);
  });
  it("does not render a toolbar without window controls", () => {
    const { container } = mount(false, false);
    expect(container.querySelector("header.toolbar")).toBeNull();
  });
  it("keeps the normal toolbar when enabled", () => {
    const { container } = mount(true, true);
    expect(container.querySelector('header.toolbar [role="tablist"]')).not.toBeNull();
  });
});

describe("toggleTocPanel (MRK-80)", () => {
  // createAppState registers onSettled cleanups that need an owner; the unit
  // tests host each state in its own createRoot and dispose it after the test
  // (the component tests below create the state inside the render callback,
  // which the component owner disposes on cleanup).
  const rootDisposers: Array<() => void> = [];
  afterEach(() => {
    while (rootDisposers.length > 0) rootDisposers.pop()!();
  });

  function makeState() {
    let s!: ReturnType<typeof createAppState>;
    const dispose = createRoot((dispose) => {
      s = createAppState({
        applyTheme: () => {},
        convertAdoc: async () => ({ html: "", frontmatter: null }),
        convertMarkdown: async () => ({ html: "", frontmatter: null }),
        getStoredTheme: () => "system",
      });
      return dispose;
    });
    rootDisposers.push(dispose);
    return s;
  }

  it("shows the panel and fronts the Outline tab when another tab is active", () => {
    const s = makeState();
    flush(); // Solid 2 stages signal writes; commit the boot writes first.
    // The AI-first boot fronts a chat tab, not the Outline.
    expect(s.aiActiveTab()).not.toBe("toc");
    toggleTocPanel(s);
    flush();
    expect(s.tocVisible()).toBe(true);
    expect(s.aiActiveTab()).toBe("toc");
    expect(s.rightPanelTabs().some((t) => t.id === "toc")).toBe(true);
  });

  it("hides the panel when the Outline tab is already fronted", () => {
    const s = makeState();
    flush();
    toggleTocPanel(s);
    flush();
    expect(s.tocVisible()).toBe(true);
    toggleTocPanel(s);
    flush();
    expect(s.tocVisible()).toBe(false);
    // The Outline tab stays fronted — the next toggle re-shows the panel.
    expect(s.aiActiveTab()).toBe("toc");
  });

  it("shows the panel again when hidden while Outline is still the active tab", () => {
    const s = makeState();
    flush();
    toggleTocPanel(s);
    flush();
    s.setTocVisible(false); // hidden externally; Outline still the active tab
    flush();
    toggleTocPanel(s);
    flush();
    expect(s.tocVisible()).toBe(true);
    expect(s.aiActiveTab()).toBe("toc");
  });

  it("fronts the Outline over another special tab (backlinks)", () => {
    const s = makeState();
    flush();
    s.openSpecial("backlinks");
    flush();
    expect(s.aiActiveTab()).toBe("backlinks");
    toggleTocPanel(s);
    flush();
    expect(s.aiActiveTab()).toBe("toc");
    expect(s.tocVisible()).toBe(true);
  });
});

describe("AppShell TOC toggle button (MRK-80)", () => {
  function mountWithState() {
    // The state is created inside the render callback so its onSettled
    // cleanups live under the component owner (disposed by cleanup()).
    let state!: ReturnType<typeof createAppState>;
    const result = render(() => {
      state = createAppState({
        applyTheme: () => {},
        convertAdoc: async () => ({ html: "", frontmatter: null }),
        convertMarkdown: async () => ({ html: "", frontmatter: null }),
        getStoredTheme: () => "system",
      });
      return createComponent(AppShell, {
        state,
        showToolbar: true,
        showWindowControls: true,
        windowFrameToolbar: true,
        hasRoot: false,
        showEditorTabs: true,
        showNavButtons: false,
        showSidebar: false,
        toolbarFilePath: null,
        toolbarRootName: "",
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onLoadFile: vi.fn(),
        onOpenFolder: vi.fn(),
      });
    });
    return { ...result, state };
  }

  function tocButton(container: HTMLElement): HTMLElement {
    const button = container.querySelector<HTMLElement>(
      'button[aria-label="Toggle table of contents"]',
    );
    expect(button, "toolbar TOC toggle button").not.toBeNull();
    return button!;
  }

  it("the toolbar button fronts the Outline tab and shows the panel", () => {
    const { container, state } = mountWithState();
    expect(state.aiActiveTab()).not.toBe("toc");
    fireEvent.click(tocButton(container));
    flush();
    expect(state.tocVisible()).toBe(true);
    expect(state.aiActiveTab()).toBe("toc");
  });

  it("the toolbar button hides the panel on the second press", () => {
    const { container, state } = mountWithState();
    const button = tocButton(container);
    fireEvent.click(button);
    flush();
    expect(state.tocVisible()).toBe(true);
    fireEvent.click(button);
    flush();
    expect(state.tocVisible()).toBe(false);
  });
});
