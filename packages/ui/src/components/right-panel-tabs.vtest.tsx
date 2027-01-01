import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, flush, OBSERVE } from "solid-js";
import { attribution } from "solid-js/attribution";
import {
  RightPanelTabs,
  fromRpTabDndId,
  rpDropIndicator,
  toRpTabDndId,
  type RightPanelTab,
  type RightPanelTabsProps,
} from "./right-panel-tabs.tsx";
import { fromTabDndId, toTabDndId } from "./tab-bar.tsx";
import { DragDropProvider } from "../lib/dnd/index.ts";

afterEach(cleanup);

const TABS: RightPanelTab[] = [
  { id: "toc", kind: "toc", title: "Outline" },
  { id: "s1", kind: "chat", title: "Chat one" },
  { id: "s2", kind: "chat", title: "Chat two", streaming: true },
];

function baseProps(over: Partial<RightPanelTabsProps> = {}): RightPanelTabsProps {
  return {
    tabs: TABS,
    activeId: "toc",
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onCloseOthers: vi.fn(),
    onCloseToRight: vi.fn(),
    onCloseAll: vi.fn(),
    onTogglePin: vi.fn(),
    onRenameChat: vi.fn(),
    onExportChat: vi.fn(),
    onArchiveChat: vi.fn(),
    onDeleteChat: vi.fn(),
    onNewChat: vi.fn(),
    overflowItems: [{ id: "references", label: "References", count: 2, onSelect: vi.fn() }],
    ...over,
  };
}

describe("RightPanelTabs — tabs", () => {
  it("renders one closeable tab per entry (specials + chats)", () => {
    const { baseElement } = render(() => <RightPanelTabs {...baseProps()} />);
    const tabs = baseElement.querySelectorAll(".rp-tab");
    expect(tabs).toHaveLength(3);
    for (const t of tabs) expect(t.querySelector(".rp-tab-close")).not.toBeNull();
  });

  it("renders special tabs without tab icons", () => {
    const { baseElement } = render(() => (
      <RightPanelTabs
        {...baseProps({
          tabs: [
            { id: "toc", kind: "toc", title: "Outline" },
            { id: "backlinks", kind: "backlinks", title: "References" },
            { id: "s1", kind: "chat", title: "Chat one" },
          ],
        })}
      />
    ));
    expect(baseElement.querySelector('[data-rp-tab="toc"] .rp-tab-icon')).toBeNull();
    expect(baseElement.querySelector('[data-rp-tab="backlinks"] .rp-tab-icon')).toBeNull();
    expect(baseElement.querySelector('[data-rp-tab="chat:s1"] .rp-tab-icon')).toBeNull();
  });

  it("shows a pin glyph on a pinned tab (still closeable)", () => {
    const { baseElement } = render(() => (
      <RightPanelTabs {...baseProps({ tabs: [{ id: "s1", kind: "chat", title: "Pinned", pinned: true }] })} />
    ));
    const tab = baseElement.querySelector('[data-rp-tab="chat:s1"]')!;
    expect(tab.classList.contains("rp-tab-pinned")).toBe(true);
    const pin = tab.querySelector(".rp-tab-pin");
    expect(pin).not.toBeNull();
    // HI4/Q18: the glyph carries an accessible name, so screen readers and
    // the e2e tree see the pin state (an unnamed svg is invisible to both).
    expect(pin!.getAttribute("role")).toBe("img");
    expect(pin!.getAttribute("aria-label")).toMatch(/^(Pinned|Fixado|Fijado)$/);
    expect(tab.querySelector(".rp-tab-close")).not.toBeNull();
  });

  it("renders no pin glyph (and no pin name) on an unpinned tab", () => {
    const { baseElement } = render(() => (
      <RightPanelTabs {...baseProps({ tabs: [{ id: "s1", kind: "chat", title: "Chat one" }] })} />
    ));
    const tab = baseElement.querySelector('[data-rp-tab="chat:s1"]')!;
    expect(tab.querySelector(".rp-tab-pin")).toBeNull();
    // No pin name anywhere in the row (the close button keeps its own
    // label, so the check targets the pin's names only).
    expect(
      tab.querySelector('[aria-label="Pinned"], [aria-label="Fixado"], [aria-label="Fijado"]'),
    ).toBeNull();
  });

  it("marks the active tab (toc and chat encodings)", () => {
    const { baseElement, unmount } = render(() => <RightPanelTabs {...baseProps({ activeId: "toc" })} />);
    expect(baseElement.querySelector('[data-rp-tab="toc"]')!.classList.contains("rp-tab-active")).toBe(true);
    unmount();
    const { baseElement: b2 } = render(() => <RightPanelTabs {...baseProps({ activeId: "chat:s1" })} />);
    expect(b2.querySelector('[data-rp-tab="chat:s1"]')!.classList.contains("rp-tab-active")).toBe(true);
    expect(b2.querySelector('[data-rp-tab="toc"]')!.classList.contains("rp-tab-active")).toBe(false);
  });

  it("keeps each row when the host re-emits field-equivalent tab objects", ({ onTestFinished }) => {
    // The strip model is rebuilt on every host change, handing back fresh
    // objects for the same tabs. Identity-keyed <For> would dispose and
    // rebuild every row (losing DOM, hover and focus) — Solid reports it as
    // UNSTABLE_LIST_IDENTITY. Keying by the tab id keeps the rows.
    if (!OBSERVE) throw new Error("Solid's diagnostics runtime is required");
    const diagnostics = OBSERVE.diagnostics.capture();
    // The list-identity verdict is computed by the attribution engine.
    const releaseAttribution = attribution.enable({ log: false });
    onTestFinished(() => {
      diagnostics.stop();
      releaseAttribution();
    });
    const [tabs, setTabs] = createSignal<RightPanelTab[]>(TABS);
    const { baseElement } = render(() => <RightPanelTabs {...baseProps()} tabs={tabs()} />);
    const codes = (): string[] => diagnostics.events.map(({ code }) => code);
    const row = baseElement.querySelector('[data-rp-tab="chat:s1"]');
    expect(row).not.toBeNull();

    setTabs(TABS.map((tab) => ({ ...tab })));
    flush();
    expect.soft(codes()).not.toContain("UNSTABLE_LIST_IDENTITY");
    expect(baseElement.querySelector('[data-rp-tab="chat:s1"]')).toBe(row);

    // A rename re-emits the same tab with a new title: the surviving row
    // renders the new title instead of being rebuilt.
    setTabs([TABS[0]!, { ...TABS[1]!, title: "Renamed chat" }, TABS[2]!]);
    flush();
    expect(baseElement.querySelector('[data-rp-tab="chat:s1"]')).toBe(row);
    expect(row!.textContent).toContain("Renamed chat");
    expect(codes()).not.toContain("UNSTABLE_LIST_IDENTITY");
  });

  it("clicking a tab emits onSelect with its encoded id", () => {
    const onSelect = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onSelect })} />);
    fireEvent.click(baseElement.querySelector('[data-rp-tab="toc"]')!);
    expect(onSelect).toHaveBeenCalledWith("toc");
    fireEvent.click(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    expect(onSelect).toHaveBeenCalledWith("chat:s1");
  });

  it("clicking close fires onClose(encoded) and NOT onSelect", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onSelect, onClose })} />);
    fireEvent.click(baseElement.querySelector('[data-rp-tab="chat:s1"] .rp-tab-close')!);
    expect(onClose).toHaveBeenCalledWith("chat:s1");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows a streaming dot on an inactive streaming chat, hides it when active", () => {
    const { baseElement, unmount } = render(() => <RightPanelTabs {...baseProps({ activeId: "toc" })} />);
    expect(baseElement.querySelector('[data-rp-tab="chat:s2"] .rp-tab-dot')).not.toBeNull();
    expect(baseElement.querySelector('[data-rp-tab="chat:s1"] .rp-tab-dot')).toBeNull();
    unmount();
    const { baseElement: b2 } = render(() => <RightPanelTabs {...baseProps({ activeId: "chat:s2" })} />);
    expect(b2.querySelector('[data-rp-tab="chat:s2"] .rp-tab-dot')).toBeNull();
  });
});

describe("RightPanelTabs — a decision that waits (MRK-237)", () => {
  it("marks the tab of the chat, active or not, in words too, and no other tab", () => {
    const tabs = [
      { id: "s1", kind: "chat" as const, title: "One", awaitingDecision: true, streaming: true },
      { id: "s2", kind: "chat" as const, title: "Two", awaitingDecision: false },
    ];
    for (const activeId of ["chat:s1", "chat:s2"]) {
      const { getAllByRole, unmount } = render(() => <RightPanelTabs {...baseProps({ tabs, activeId })} />);
      const marks = getAllByRole("img", { name: "Waiting for your decision" });
      expect(marks.map((mark) => mark.closest("[data-rp-tab]")!.getAttribute("data-rp-tab"))).toEqual(["chat:s1"]);
      expect(marks[0]!.getAttribute("aria-hidden")).toBeNull();
      unmount();
    }
  });
});

describe("RightPanelTabs — drag-and-drop wiring", () => {
  // jsdom/happy-dom can't run real pointer drags; like the tab-bar tests we
  // assert at presence/parser depth: the draggable-wired tabs still render
  // and behave, and the id namespace stays mutually exclusive.

  it("round-trips encoded ids through the rp dnd namespace", () => {
    expect(fromRpTabDndId(toRpTabDndId("toc"))).toBe("toc");
    expect(fromRpTabDndId(toRpTabDndId("backlinks"))).toBe("backlinks");
    expect(fromRpTabDndId(toRpTabDndId("chat:s1"))).toBe("chat:s1");
  });

  it("fromRpTabDndId rejects editor-tab, pane, root and non-string dnd ids", () => {
    expect(fromRpTabDndId(toTabDndId(0, "a.md"))).toBeNull();
    expect(fromRpTabDndId("pane::1")).toBeNull();
    expect(fromRpTabDndId("root::r1")).toBeNull();
    expect(fromRpTabDndId(null)).toBeNull();
    expect(fromRpTabDndId(undefined)).toBeNull();
    expect(fromRpTabDndId(42)).toBeNull();
  });

  it("the editor-tab parser rejects rp-tab dnd ids (namespaces never collide)", () => {
    expect(fromTabDndId(toRpTabDndId("chat:s1"))).toBeNull();
    expect(fromTabDndId(toRpTabDndId("toc"))).toBeNull();
  });

  it("tabs render and stay clickable with the draggable wiring (multi-tab strip)", () => {
    const onSelect = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onSelect })} />);
    expect(baseElement.querySelectorAll(".rp-tab")).toHaveLength(3);
    fireEvent.click(baseElement.querySelector('[data-rp-tab="chat:s2"]')!);
    expect(onSelect).toHaveBeenCalledWith("chat:s2");
  });

  describe("keys and mouse inside the drag provider (MRK-216)", () => {
    const animations = Object.getOwnPropertyDescriptor(document, "getAnimations");
    beforeEach(() => {
      Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
    });
    afterEach(() => {
      cleanup();
      if (animations) Object.defineProperty(document, "getAnimations", animations);
      else Reflect.deleteProperty(document, "getAnimations");
    });

    function mount() {
      const onSelect = vi.fn();
      const onClose = vi.fn();
      const start = vi.fn();
      const { baseElement } = render(() => (
        <DragDropProvider onBeforeDragStart={start}>
          <RightPanelTabs {...baseProps({ onSelect, onClose })} />
        </DragDropProvider>
      ));
      return { onSelect, onClose, start, tab: baseElement.querySelector<HTMLElement>('[data-rp-tab="chat:s1"]')! };
    }

    it.each([["Enter", "Enter"], ["Space", " "]])("%s shows the focused tab and picks nothing up", async (code, key) => {
      const { onSelect, start, tab } = mount();
      await waitFor(() => expect(tab.tabIndex).toBe(0));
      tab.focus();
      expect(document.activeElement).toBe(tab);
      expect(fireEvent.keyDown(tab, { key, code })).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("chat:s1");
      expect(start).not.toHaveBeenCalled();
    });

    it("leaves the keys of the close button to the button", () => {
      const { onSelect, start, tab } = mount();
      const close = tab.querySelector<HTMLElement>(".rp-tab-close")!;
      expect(fireEvent.keyDown(close, { key: "Enter", code: "Enter" })).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });

    it("the mouse still drags a tab, and the status says its title", async () => {
      const { start, tab } = mount();
      const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: 10, clientY: 10 };
      fireEvent.pointerDown(tab, { ...pointer, buttons: 1 });
      await new Promise((resolve) => setTimeout(resolve, 260));
      fireEvent.pointerMove(document, { ...pointer, buttons: 1, clientX: 30 });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      await waitFor(() => expect(document.querySelector("[role=status]")?.textContent).toMatch(/^Chat one /));
      fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientX: 30 });
    });
  });

  it("a single-tab strip (drag disabled) still renders and selects", () => {
    const onSelect = vi.fn();
    const { baseElement } = render(() => (
      <RightPanelTabs
        {...baseProps({ onSelect, tabs: [{ id: "s1", kind: "chat", title: "Only" }] })}
      />
    ));
    expect(baseElement.querySelectorAll(".rp-tab")).toHaveLength(1);
    fireEvent.click(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    expect(onSelect).toHaveBeenCalledWith("chat:s1");
  });
});

describe("rpDropIndicator — insertion-line preview semantics", () => {
  const STRIP: RightPanelTab[] = [
    { id: "p1", kind: "chat", title: "P1", pinned: true },
    { id: "p2", kind: "chat", title: "P2", pinned: true },
    { id: "toc", kind: "toc", title: "" },
    { id: "s1", kind: "chat", title: "S1" },
    { id: "s2", kind: "chat", title: "S2" },
  ];

  it("same group: line lands before the hovered tab when moving left, after when moving right", () => {
    expect(rpDropIndicator(STRIP, "chat:s2", "toc")).toEqual({ encoded: "toc", side: "before" });
    expect(rpDropIndicator(STRIP, "toc", "chat:s2")).toEqual({ encoded: "chat:s2", side: "after" });
  });

  it("cross group clamps to the pinned boundary, mirroring the reorder semantics", () => {
    // Pinned dragged over the unpinned region → after the LAST pinned tab.
    expect(rpDropIndicator(STRIP, "chat:p1", "chat:s1")).toEqual({
      encoded: "chat:p2",
      side: "after",
    });
    // Unpinned dragged over the pinned region → before the FIRST unpinned tab.
    expect(rpDropIndicator(STRIP, "chat:s2", "chat:p1")).toEqual({
      encoded: "toc",
      side: "before",
    });
  });

  it("yields null with no drag, a self-hover, or unknown ids", () => {
    expect(rpDropIndicator(STRIP, null, "toc")).toBeNull();
    expect(rpDropIndicator(STRIP, "toc", null)).toBeNull();
    expect(rpDropIndicator(STRIP, "toc", "toc")).toBeNull();
    expect(rpDropIndicator(STRIP, "chat:ghost", "toc")).toBeNull();
    expect(rpDropIndicator(STRIP, "toc", "chat:ghost")).toBeNull();
  });

  it("no drag operation → no insertion line", () => {
    const { container } = render(() => <RightPanelTabs {...baseProps()} />);
    expect(container.querySelector(".rp-tab-drop-before, .rp-tab-drop-after")).toBeNull();
  });
});

describe("RightPanelTabs — context menu", () => {
  it("a chat tab menu offers Pin, Rename, Export, Archive, the close group and Delete", () => {
    const { baseElement } = render(() => <RightPanelTabs {...baseProps()} />);
    fireEvent.contextMenu(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    flush();
    expect(screen.getByText("Pin")).not.toBeNull();
    expect(screen.getByText("Rename")).not.toBeNull();
    expect(screen.getByText("Export…")).not.toBeNull();
    expect(screen.getByText("Archive")).not.toBeNull();
    expect(screen.getByText("Close All")).not.toBeNull();
    expect(screen.getByText("Delete")).not.toBeNull();
  });

  it("a special tab menu offers Pin + the close group but no chat actions", () => {
    const { baseElement } = render(() => <RightPanelTabs {...baseProps()} />);
    fireEvent.contextMenu(baseElement.querySelector('[data-rp-tab="toc"]')!);
    flush();
    expect(screen.getByText("Pin")).not.toBeNull();
    expect(screen.getByText("Close to the Right")).not.toBeNull();
    expect(screen.queryByText("Export…")).toBeNull();
    expect(screen.queryByText("Delete")).toBeNull();
  });

  it("menu actions invoke the right callbacks", () => {
    const onTogglePin = vi.fn();
    const onDeleteChat = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onTogglePin, onDeleteChat })} />);
    const select = (label: string): void => {
      fireEvent.click(screen.getByText(label));
      flush();
    };
    fireEvent.contextMenu(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    flush();
    select("Pin");
    expect(onTogglePin).toHaveBeenCalledWith("chat:s1");
    fireEvent.contextMenu(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    flush();
    select("Delete");
    expect(onDeleteChat).toHaveBeenCalledWith("s1");
  });
});

describe("RightPanelTabs — inline rename", () => {
  it("double-click a chat tab opens an input that commits on Enter", () => {
    const onRenameChat = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onRenameChat })} />);
    fireEvent.dblClick(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    flush();
    const input = baseElement.querySelector(".rp-tab-rename") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.input(input, { target: { value: "Renamed" } });
    flush();
    fireEvent.keyDown(input, { key: "Enter" });
    flush();
    expect(onRenameChat).toHaveBeenCalledWith("s1", "Renamed");
  });

  it("the Enter and Escape of an input method do not end the rename of a tab, the next Enter does (MRK-245)", () => {
    const onRenameChat = vi.fn();
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onRenameChat })} />);
    fireEvent.dblClick(baseElement.querySelector('[data-rp-tab="chat:s1"]')!);
    flush();
    const input = baseElement.querySelector(".rp-tab-rename") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "名前" } });
    flush();
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Process", keyCode: 229 });
    flush();
    expect(onRenameChat).not.toHaveBeenCalled();
    // The rename is still open: the field holds the word being written.
    expect(baseElement.querySelector(".rp-tab-rename")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    flush();
    expect(onRenameChat).toHaveBeenCalledWith("s1", "名前");
  });
});

describe("RightPanelTabs — actions", () => {
  it("the + button fires onNewChat", () => {
    const onNewChat = vi.fn();
    render(() => <RightPanelTabs {...baseProps({ onNewChat })} />);
    fireEvent.click(screen.getByLabelText("New chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("hides the + control when onNewChat is absent (no AI host)", () => {
    const { baseElement } = render(() => <RightPanelTabs {...baseProps({ onNewChat: undefined })} />);
    expect(screen.queryByLabelText("New chat")).toBeNull();
    expect(baseElement.querySelector(".rp-strip-actions")).not.toBeNull();
  });

  it("opens the overflow menu and renders its items with a count", () => {
    render(() => <RightPanelTabs {...baseProps()} />);
    const trigger = screen.getByLabelText("More options");
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.click(trigger);
    flush();
    expect(screen.getByText("References")).not.toBeNull();
    expect(screen.getByText("2")).not.toBeNull(); // backlinks count
  });
});

// MRK-391: a single-tab strip cannot drag, but the tab must not be
// told `aria-disabled="true"` — only the drag is off.
describe("RightPanelTabs drag-disabled aria", () => {
  it("a single-tab strip does not mark the tab aria-disabled", async () => {
    const { baseElement } = render(() => (
      <DragDropProvider>
        <RightPanelTabs {...baseProps({ tabs: [{ id: "s1", kind: "chat", title: "Only" }] })} />
      </DragDropProvider>
    ));
    const tab = baseElement.querySelector<HTMLElement>('[data-rp-tab="chat:s1"]')!;
    await vi.waitFor(() => expect(tab.getAttribute("aria-disabled")).toBe("false"), { timeout: 2000 });
    expect(tab.getAttribute("aria-disabled")).not.toBe("true");
    expect(tab.closest('[aria-disabled="true"]')).toBeNull();
  });
});
