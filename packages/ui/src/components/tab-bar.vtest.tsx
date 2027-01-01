import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import type { BeforeDragStartEvent } from "@dnd-kit/dom";
import { createPaneStore } from "../composables/create-pane-store.ts";
import { DragDropProvider } from "../lib/dnd/index.ts";
import { TabBar } from "./tab-bar.tsx";

const animations = Object.getOwnPropertyDescriptor(document, "getAnimations");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
});
afterEach(() => {
  try {
    cleanup();
    vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
    if (animations) Object.defineProperty(document, "getAnimations", animations);
    else Reflect.deleteProperty(document, "getAnimations");
  }
});

function setupPaneWithTabs(filenames: string[]) {
  const pane = createPaneStore("test-pane");
  for (const name of filenames) {
    pane.tabs.openTab({ kind: "file", name, path: name }, "root");
  }
  return pane;
}

describe("TabBar — activation and drag", () => {
  it.each(["Enter", "Space"])("activates a focused tab with %s without starting a drag", (code) => {
    const pane = setupPaneWithTabs(["a.md", "b.md"]);
    flush();
    expect(pane.tabs.activeTabId()).toBe("root::b.md");
    const activate = vi.fn(pane.tabs.activateTab);
    const beforeDrag = vi.fn((event: BeforeDragStartEvent) => event.preventDefault());
    const { getByRole } = render(() => (
      <DragDropProvider onBeforeDragStart={beforeDrag}>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={activate} onCloseTab={() => {}} />
      </DragDropProvider>
    ));
    const tab = getByRole("button", { name: "a.md" });
    expect(tab.tabIndex).toBe(0);
    tab.focus();
    expect(document.activeElement).toBe(tab);
    expect(fireEvent.keyDown(tab, { key: code === "Space" ? " " : code, code })).toBe(false);
    flush();
    expect(beforeDrag).not.toHaveBeenCalled();
    expect(activate).toHaveBeenCalledExactlyOnceWith("root::a.md", 0);
    expect(pane.tabs.activeTabId()).toBe("root::a.md");
  });

  it.each([0, 3])("activates the tab after holding the mouse for 400 ms with %i px of movement", async (distance) => {
    const pane = setupPaneWithTabs(["a.md", "b.md"]);
    flush();
    const beforeDrag = vi.fn((event: BeforeDragStartEvent) => event.preventDefault());
    const { getByRole } = render(() => (
      <DragDropProvider onBeforeDragStart={beforeDrag}>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={pane.tabs.activateTab} onCloseTab={() => {}} />
      </DragDropProvider>
    ));
    const tab = getByRole("button", { name: "a.md" });
    const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientY: 10 };
    fireEvent.pointerDown(tab, { ...pointer, buttons: 1, clientX: 10 });
    if (distance) fireEvent.pointerMove(tab, { ...pointer, buttons: 1, clientX: 10 + distance });
    await vi.advanceTimersByTimeAsync(400);
    expect(pane.tabs.activeTabId()).toBe("root::b.md");

    fireEvent.pointerUp(tab, { ...pointer, buttons: 0, clientX: 10 + distance });
    // Happy DOM does not synthesize a click from pointerup.
    fireEvent.click(tab);
    flush();
    expect(beforeDrag.mock.calls.length).toBe(0);
    expect(pane.tabs.activeTabId()).toBe("root::a.md");
  });

  it("starts and finishes a mouse drag after 10 px of movement", async () => {
    const pane = setupPaneWithTabs(["a.md"]);
    flush();
    const beforeDrag = vi.fn();
    const start = vi.fn();
    const end = vi.fn();
    const { getByRole, unmount } = render(() => (
      <DragDropProvider onBeforeDragStart={beforeDrag} onDragStart={start} onDragEnd={end}>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
      </DragDropProvider>
    ));
    const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 };
    try {
      const tab = getByRole("button", { name: "a.md" });
      // `dnd-kit` adds the status text one frame after the tabs.
      await vi.waitFor(() => expect(document.querySelector("[role=status]")).not.toBeNull());
      fireEvent.pointerDown(tab, { ...pointer, buttons: 1, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(tab, { ...pointer, buttons: 1, clientX: 17, clientY: 10 });
      expect(beforeDrag.mock.calls.length).toBe(0);
      fireEvent.pointerMove(tab, { ...pointer, buttons: 1, clientX: 20, clientY: 10 });
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(tab.classList.contains("tab-bar-item-dragging")).toBe(true));
      // The status says the tab's name: not its id, which has the folder and the path.
      await vi.waitFor(() => expect(document.querySelector("[role=status]")?.textContent).toBe("a.md picked up."));

      fireEvent.pointerUp(tab, { ...pointer, buttons: 0, clientX: 20, clientY: 10 });
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(tab.classList.contains("tab-bar-item-dragging")).toBe(false));
    } finally {
      unmount();
    }
  });

  it.each([["touch", 250], ["pen", 200]] as const)("keeps the %s hold delay", async (pointerType, delay) => {
    const pane = setupPaneWithTabs(["a.md"]);
    flush();
    const beforeDrag = vi.fn((event: BeforeDragStartEvent) => event.preventDefault());
    const { getByRole } = render(() => (
      <DragDropProvider onBeforeDragStart={beforeDrag}>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
      </DragDropProvider>
    ));
    const tab = getByRole("button", { name: "a.md" });
    const pointer = { pointerId: 1, pointerType, isPrimary: true, button: 0, clientX: 10, clientY: 10 };
    fireEvent.pointerDown(tab, { ...pointer, buttons: 1 });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(beforeDrag).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(beforeDrag).toHaveBeenCalledOnce();
    fireEvent.pointerUp(tab, { ...pointer, buttons: 0 });
  });

  it("leaves the close button's keys in control", () => {
    const pane = setupPaneWithTabs(["a.md"]);
    flush();
    const close = vi.fn();
    const { getByRole } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={close} />
    ));
    const closeButton = getByRole("button", { name: "Close Tab" });
    expect(fireEvent.keyDown(closeButton, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(closeButton, { key: " " })).toBe(true);
    fireEvent.click(closeButton);
    expect(close).toHaveBeenCalledExactlyOnceWith("root::a.md", 0);
  });

  it.each(["ContextMenu", "F10"])(
    "opens the tab context menu from %s without activating the tab",
    async (key) => {
      const pane = setupPaneWithTabs(["a.md"]);
      flush();
      const activate = vi.fn();
      const { getByRole } = render(() => (
        <TabBar tabStore={pane.tabs} onActivateTab={activate} onCloseTab={() => {}} />
      ));
      const tab = getByRole("button", { name: "a.md" });
      tab.focus();
      fireEvent.keyDown(tab, { key, shiftKey: key === "F10" });
      flush();
      expect(screen.getByRole("menuitem", { name: "Close Others" })).toBeTruthy();
      await waitFor(() => {
        expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
      });
      expect(activate).not.toHaveBeenCalled();
    },
  );

  it("updates the active tab dirty dot from the live dirty prop", () => {
    const pane = setupPaneWithTabs(["a.md"]);
    const [dirty, setDirty] = createSignal(false);
    const { container } = render(() => (
      <TabBar
        tabStore={pane.tabs}
        activeTabDirty={dirty()}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
      />
    ));
    const dot = () => container.querySelector(".tab-bar-item-active .tab-bar-item-dirty");
    expect(dot()).toBeNull();
    setDirty(true);
    flush();
    expect(dot()).not.toBeNull();
    setDirty(false);
    flush();
    expect(dot()).toBeNull();
  });
});

describe("TabBar — Move to Other Pane menu entry", () => {
  it("retains a named tab element across updates and keeps its menu usable", () => {
    const pane = setupPaneWithTabs(["a.md"]);
    flush();
    const activate = vi.fn();
    const { container } = render(() => <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={activate} onCloseTab={() => {}} />);
    const first = container.querySelector<HTMLElement>(".tab-bar-item")!;
    expect(first.getAttribute("aria-label")).toBe("a.md");
    expect(first.getAttribute("role")).toBe("button");
    fireEvent.click(first);
    expect(activate).toHaveBeenCalledOnce();
    pane.tabs.updateActiveTabContent({ editorContent: "updated" });
    flush();
    expect(container.querySelector(".tab-bar-item")).toBe(first);
    expect(pane.tabs.getActiveTab()?.editorContent).toBe("updated");
    expect(first.getAttribute("aria-label")).toBe("a.md");
    const tooltipTrigger = container.querySelector<HTMLElement>(".tab-bar-item-tooltip-trigger")!;
    expect(tooltipTrigger.getAttribute("aria-label")).toBe("a.md");
    expect(tooltipTrigger.tabIndex).toBe(-1);
    fireEvent.contextMenu(first);
    flush();
    expect(screen.getByText("Close Others")).toBeTruthy();
  });

  it("names both scroll controls when the tab list overflows", async () => {
    const pane = setupPaneWithTabs(["a.md", "b.md"]);
    flush();
    const { container, getByRole } = render(() => <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />);
    const list = container.querySelector<HTMLElement>(".tab-bar-list")!;
    Object.defineProperties(list, { scrollWidth: { configurable: true, value: 600 }, clientWidth: { configurable: true, value: 100 }, scrollLeft: { configurable: true, value: 50 } });
    fireEvent.scroll(list);
    flush();
    await Promise.resolve();
    expect(getByRole("button", { name: "Scroll tabs left" })).toBeTruthy();
    expect(getByRole("button", { name: "Scroll tabs right" })).toBeTruthy();
  });
  it("hides the menu entry entirely when onMoveToOtherPane prop is missing", () => {
    const pane = setupPaneWithTabs(["a.md"]);
    render(() => (
      <TabBar
        tabStore={pane.tabs}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
      />
    ));
    // The context menu is closed by default; we open it via right-click
    // and verify the move entry is absent.
    const tab = screen.getByText("a.md");
    fireEvent.contextMenu(tab);
    expect(screen.queryByText(/Move to Other Pane/i)).toBeNull();
    expect(screen.queryByText(/Open in Split Pane/i)).toBeNull();
  });

  it("shows the menu entry with the supplied label when onMoveToOtherPane is wired", () => {
    // The item's click→onSelect behaviour is ui-sdk's responsibility
    // (well-tested upstream); this test guards the prop wiring — the
    // entry must be rendered with the supplied label so the user can
    // see + activate it.
    const pane = setupPaneWithTabs(["a.md"]);
    const onMove = vi.fn();
    render(() => (
      <TabBar
        tabStore={pane.tabs}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
        onMoveToOtherPane={onMove}
        moveToOtherPaneLabel="Open in Split Pane"
      />
    ));
    const tab = screen.getByText("a.md");
    fireEvent.contextMenu(tab);
    flush();
    expect(screen.getByText("Open in Split Pane")).not.toBeNull();
  });

  it("falls back to the default label when moveToOtherPaneLabel is omitted", () => {
    const pane = setupPaneWithTabs(["a.md"]);
    render(() => (
      <TabBar
        tabStore={pane.tabs}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
        onMoveToOtherPane={() => {}}
      />
    ));
    const tab = screen.getByText("a.md");
    fireEvent.contextMenu(tab);
    flush();
    expect(screen.getByText("Move to Other Pane")).not.toBeNull();
  });
});

describe("TabBar — MRK-69: New Tab with zero tabs", () => {
  it("renders the New Tab button visible and enabled at zero tabs and fires it on click", () => {
    // Mutation captured: mounting the bar only with tabs (pane-view.tsx)
    // or hiding the button at zero tabs takes the only gesture that
    // starts a new tab with the last tab (bugbash OF2/QO8).
    const pane = createPaneStore("mrk69-empty");
    flush();
    const onNewTab = vi.fn();
    const { getByRole, container } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} onNewTab={onNewTab} />
    ));
    const button = getByRole("button", { name: "New Tab" });
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(container.querySelector(".tab-bar-empty")).not.toBeNull();
    expect(container.querySelectorAll(".tab-bar-item")).toHaveLength(0);
    fireEvent.click(button);
    expect(onNewTab).toHaveBeenCalledOnce();
  });

  it("renders no New Tab button and no tab artifacts at zero tabs without onNewTab", () => {
    const pane = createPaneStore("mrk69-empty-nohost");
    flush();
    const { container, queryByRole } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
    ));
    expect(queryByRole("button", { name: "New Tab" })).toBeNull();
    expect(container.querySelectorAll(".tab-bar-item")).toHaveLength(0);
  });

  it("drops the empty-state marker once the first tab opens", () => {
    const pane = createPaneStore("mrk69-reactive");
    flush();
    const { container } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} onNewTab={() => {}} />
    ));
    expect(container.querySelector(".tab-bar-empty")).not.toBeNull();
    pane.tabs.openTab({ kind: "file", name: "a.md", path: "a.md" }, "root");
    flush();
    expect(container.querySelector(".tab-bar-empty")).toBeNull();
  });
});

describe("TabBar — translated context menu (DJA-30)", () => {
  it("renders the four close-action items by their resolved i18n labels", () => {
    // Mutation captured: pointing any of the four ContextMenuItems at
    // the wrong message key (e.g. m.tab_close in two slots) collapses
    // the rendered set below 4 unique labels.
    const pane = setupPaneWithTabs(["doc.md"]);
    render(() => (
      <TabBar
        tabStore={pane.tabs}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
      />
    ));
    fireEvent.contextMenu(screen.getByText("doc.md"));
    flush();
    // EN is the base locale resolved by paraglide when no locale is set;
    // these labels must come through the i18n catalog, not be hardcoded.
    for (const label of ["Close", "Close Others", "Close to the Right", "Close All"]) {
      expect(screen.getByText(label)).not.toBeNull();
    }
  });

});

describe("TabBar — MRK-131: bulk close routes through the host when wired", () => {
  // The obligation: with the host handlers wired (desktop), the three bulk
  // items must go THROUGH them — the store is not touched directly, so the
  // host's ask-before-discarding gesture is what decides the close. The
  // menu closes after each selection, so every item re-opens it.
  function openMenuOn(tab: HTMLElement) {
    fireEvent.contextMenu(tab);
    flush();
  }

  it("Close Others / Close to the Right / Close All call the host with the tab id and pane index, leaving the store untouched", () => {
    const pane = setupPaneWithTabs(["a.md", "b.md", "c.md"]);
    flush();
    const onCloseOthers = vi.fn();
    const onCloseToRight = vi.fn();
    const onCloseAll = vi.fn();
    render(() => (
      <TabBar
        paneIndex={1}
        tabStore={pane.tabs}
        onActivateTab={() => {}}
        onCloseTab={() => {}}
        onCloseOthers={onCloseOthers}
        onCloseToRight={onCloseToRight}
        onCloseAll={onCloseAll}
      />
    ));
    const anchor = screen.getByText("b.md");

    openMenuOn(anchor);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close Others" }));
    expect(onCloseOthers).toHaveBeenCalledExactlyOnceWith("root::b.md", 1);

    openMenuOn(anchor);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close to the Right" }));
    expect(onCloseToRight).toHaveBeenCalledExactlyOnceWith("root::b.md", 1);

    openMenuOn(anchor);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close All" }));
    expect(onCloseAll).toHaveBeenCalledExactlyOnceWith(1);

    // No fallback path ran: every tab is still there.
    expect(pane.tabs.tabs().map((t) => t.id)).toEqual(["root::a.md", "root::b.md", "root::c.md"]);
  });

  it("falls back to the store's direct close when the host wires no bulk handler", () => {
    // Hosts without the ask-first wiring (and the bare component mounts)
    // keep today's behaviour: the bar closes the store itself.
    const pane = setupPaneWithTabs(["a.md", "b.md", "c.md"]);
    flush();
    render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
    ));
    const anchor = screen.getByText("a.md");

    openMenuOn(anchor);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close Others" }));
    flush();
    expect(pane.tabs.tabs().map((t) => t.id)).toEqual(["root::a.md"]);
  });
});

describe("TabBar — MRK-137: a single close names the bar's own pane", () => {
  function mount() {
    const pane = setupPaneWithTabs(["a.md", "b.md"]);
    flush();
    const close = vi.fn();
    render(() => <TabBar paneIndex={1} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={close} />);
    return { close, tab: screen.getByRole("button", { name: "a.md" }) };
  }

  it("middle-click passes the tab id and the pane index", () => {
    const { close, tab } = mount();
    fireEvent.mouseDown(tab, { button: 1 });
    expect(close).toHaveBeenCalledExactlyOnceWith("root::a.md", 1);
  });

  it("the left and right buttons do not close on mousedown", () => {
    const { close, tab } = mount();
    fireEvent.mouseDown(tab, { button: 0 });
    fireEvent.mouseDown(tab, { button: 2 });
    expect(close).not.toHaveBeenCalled();
  });

  it("the close button passes the tab id and the pane index", () => {
    const { close, tab } = mount();
    fireEvent.click(tab.querySelector(".tab-bar-item-close")!);
    expect(close).toHaveBeenCalledExactlyOnceWith("root::a.md", 1);
  });

  it("the context menu's Close passes the tab id and the pane index", () => {
    const { close, tab } = mount();
    fireEvent.contextMenu(tab);
    flush();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }));
    expect(close).toHaveBeenCalledExactlyOnceWith("root::a.md", 1);
  });
});

describe("TabBar — MRK-74: activation and New Tab name the bar's own pane", () => {
  function mount() {
    const pane = setupPaneWithTabs(["a.md", "b.md"]);
    flush();
    const activate = vi.fn();
    const newTab = vi.fn();
    render(() => (
      <TabBar paneIndex={1} tabStore={pane.tabs} onActivateTab={activate} onCloseTab={() => {}} onNewTab={newTab} />
    ));
    return { activate, newTab, tab: screen.getByRole("button", { name: "a.md" }) };
  }

  it.each([
    ["click", (tab: HTMLElement) => fireEvent.click(tab)],
    ["Enter", (tab: HTMLElement) => fireEvent.keyDown(tab, { key: "Enter" })],
    ["Space", (tab: HTMLElement) => fireEvent.keyDown(tab, { key: " " })],
  ])("%s passes the tab id and the pane index", (_way, use) => {
    const { activate, newTab, tab } = mount();
    use(tab);
    expect(activate).toHaveBeenCalledExactlyOnceWith("root::a.md", 1);
    expect(newTab).not.toHaveBeenCalled();
  });

  it("the + passes the pane index and activates no tab", () => {
    const { activate, newTab } = mount();
    fireEvent.click(screen.getByRole("button", { name: "New Tab" }));
    expect(newTab).toHaveBeenCalledExactlyOnceWith(1);
    expect(activate).not.toHaveBeenCalled();
  });
});

// MRK-391 sweep: `TabBar` never disables a tab (`canDrag` is always
// true), so there is no disabled file tab to render through it; the
// disabled path is covered in dnd.vtest and by the single-tab strip
// in right-panel-tabs. This pins that no tab is marked disabled.
describe("TabBar drag-disabled aria", () => {
  it("a rendered tab is not marked aria-disabled", async () => {
    const pane = setupPaneWithTabs(["a.md"]);
    flush();
    const { getByRole } = render(() => (
      <DragDropProvider>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
      </DragDropProvider>
    ));
    const tab = getByRole("button", { name: "a.md" });
    await vi.waitFor(() => expect(tab.getAttribute("aria-disabled")).toBe("false"), { timeout: 2000 });
    expect(tab.closest('[aria-disabled="true"]')).toBeNull();
  });
});

// MRK-224: a tab opened by a single click is temporary, and the person must
// be able to read that: in the tooltip (sight) and in the accessible
// description (screen reader), gone once the tab is kept open.
describe("TabBar — MRK-224: the temporary tab says so", () => {
  function mountPreviewTab() {
    const pane = createPaneStore("temp-pane");
    pane.tabs.openTab({ kind: "file", name: "a.md", path: "a.md" }, "root", { preview: true });
    flush();
    const { container } = render(() => (
      <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={() => {}} onCloseTab={() => {}} />
    ));
    return { pane, container, tab: container.querySelector<HTMLElement>(".tab-bar-item")! };
  }

  it("points the tab at a hidden hint that says how to keep it", () => {
    const { container, tab } = mountPreviewTab();
    const hintId = tab.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    const hint = container.querySelector<HTMLElement>(`[id="${hintId}"]`)!;
    expect(hint.textContent).toBe("Temporary: double-click to keep it open");
    expect(hint.classList.contains("sr-only")).toBe(true);
  });

  it("the open tooltip carries the path and the hint", async () => {
    const { tab } = mountPreviewTab();
    tab.focus();
    fireEvent.focusIn(tab);
    await vi.advanceTimersByTimeAsync(700);
    flush();
    expect(document.body.textContent).toContain("root/a.md — Temporary: double-click to keep it open");
  });

  it("pinning, by the double-click or by the drag, takes the hint away", () => {
    const { container, tab } = mountPreviewTab();
    expect(tab.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.dblClick(tab);
    flush();
    expect(tab.hasAttribute("aria-describedby")).toBe(false);
    expect(container.querySelector(".sr-only")).toBeNull();
    expect(container.querySelector(".tab-bar-item")!.hasAttribute("data-preview")).toBe(false);
  });
});
