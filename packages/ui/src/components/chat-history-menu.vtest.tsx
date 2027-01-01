import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { AIProvider } from "@markdraw/ai/types.ts";
import { setChatMessages, setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import type { AiChatSessionMeta } from "../composables/create-ai-chat-sessions.ts";
import { getAiDraftRegistry, resetAiDraftRegistry } from "../composables/create-ai-drafts.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";
import { ChatHistoryMenu, type ChatHistoryMenuProps } from "./chat-history-menu.tsx";

afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
});

const NOW = new Date("2026-06-07T12:00:00").getTime();

function meta(over: Partial<AiChatSessionMeta>): AiChatSessionMeta {
  return {
    id: "x",
    title: "Chat",
    createdAt: 1,
    lastActiveAt: NOW - 1000,
    isArchived: false,
    isOpen: true,
    ...over,
  };
}

const ITEMS: AiChatSessionMeta[] = [
  meta({ id: "a", title: "Project status" }),
  meta({ id: "b", title: "", lastActiveAt: NOW - 2000 }), // untitled → defaultTitle
  meta({ id: "c", title: "Old archived", isArchived: true, isOpen: false }),
];

function baseProps(over: Partial<ChatHistoryMenuProps> = {}): ChatHistoryMenuProps {
  return {
    items: ITEMS,
    activeId: "a",
    defaultTitle: "New chat",
    now: () => NOW,
    onActivate: vi.fn(),
    onArchive: vi.fn(),
    onRestore: vi.fn(),
    onDelete: vi.fn(),
    ...over,
  };
}

function open(props: ChatHistoryMenuProps) {
  const result = render(() => <ChatHistoryMenu {...props} />);
  fireEvent.click(screen.getByLabelText("Chat history"));
  flush();
  return result;
}

describe("ChatHistoryMenu", () => {
  it("opens and groups sessions into Today and Archived", () => {
    open(baseProps());
    expect(screen.getByText("Today")).not.toBeNull();
    expect(screen.getByText("Archived")).not.toBeNull();
    expect(screen.getByText("Project status")).not.toBeNull();
    expect(screen.getByText("New chat")).not.toBeNull(); // untitled fallback
    expect(screen.getByText("Old archived")).not.toBeNull();
  });

  it("filters rows by the search query (case-insensitive)", () => {
    open(baseProps());
    const input = screen.getByPlaceholderText("Search chats…");
    fireEvent.input(input, { target: { value: "project" } });
    flush();
    expect(screen.getByText("Project status")).not.toBeNull();
    expect(screen.queryByText("Old archived")).toBeNull();
  });

  it("clicking a row activates it", () => {
    const onActivate = vi.fn();
    open(baseProps({ onActivate }));
    fireEvent.click(screen.getByText("Project status"));
    flush();
    expect(onActivate).toHaveBeenCalledWith("a");
  });

  it("renders the empty state when there are no chats", () => {
    open(baseProps({ items: [] }));
    expect(screen.getByText("No chats yet")).not.toBeNull();
  });

  it("a non-archived row's menu offers Archive; an archived row offers Restore", () => {
    const { baseElement } = open(baseProps());
    // Open the row menu for the active (non-archived) "Project status". Kobalte's
    // DropdownMenu trigger opens on the pointer sequence, not a bare click.
    const activeRow = screen.getByText("Project status").closest(".rp-history-row")!;
    const menuBtn = activeRow.querySelector(".rp-history-row-menu")!;
    fireEvent.pointerDown(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.pointerUp(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.click(menuBtn);
    flush();
    expect(screen.getByText("Archive")).not.toBeNull();
    expect(baseElement.querySelector(".rp-history-delete")).not.toBeNull();
  });

  it("offers Duplicate chat when onForkSession is provided and fires it with the row id", () => {
    const onForkSession = vi.fn();
    open(baseProps({ onForkSession }));
    const activeRow = screen.getByText("Project status").closest(".rp-history-row")!;
    const menuBtn = activeRow.querySelector(".rp-history-row-menu")!;
    fireEvent.pointerDown(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.pointerUp(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.click(menuBtn);
    flush();
    const fork = screen.getByText("Duplicate chat");
    fireEvent.pointerDown(fork, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.pointerUp(fork, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.click(fork);
    flush();
    expect(onForkSession).toHaveBeenCalledWith("a");
  });

  it("hides Duplicate chat when onForkSession is absent", () => {
    open(baseProps());
    const activeRow = screen.getByText("Project status").closest(".rp-history-row")!;
    const menuBtn = activeRow.querySelector(".rp-history-row-menu")!;
    fireEvent.pointerDown(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.pointerUp(menuBtn, { button: 0, pointerType: "mouse" });
    flush();
    fireEvent.click(menuBtn);
    flush();
    expect(screen.getByText("Archive")).not.toBeNull(); // menu is open
    expect(screen.queryByText("Duplicate chat")).toBeNull();
  });
});

// happy-dom has no `showPopover`, and ui-sdk then moves every popup to the end
// of the body. With it, as in the app, a popup stays where it is written, and
// its clicks and keys go up to what is around it.
function keepPopupsInPlace(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.showPopover = proto.hidePopover = () => {};
  onTestFinished(() => {
    cleanup();
    delete proto.showPopover;
    delete proto.hidePopover;
  });
}

const settle = async (): Promise<void> => {
  flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  flush();
};

/** The keys go to what has the focus. A button is pressed by Enter and Space,
 *  as the browser does when nobody prevents the key. */
async function press(...keys: string[]): Promise<void> {
  for (const key of keys) {
    const target = document.activeElement!;
    const shiftKey = key.startsWith("Shift+");
    const allowed = fireEvent.keyDown(target, { key: key.replace("Shift+", ""), shiftKey });
    if (allowed && target instanceof HTMLButtonElement && (key === "Enter" || key === " ")) {
      fireEvent.click(target, { detail: 0 });
    }
    await settle();
  }
}

const historyList = () => document.querySelector<HTMLElement>(".rp-history-list");
const button = () => screen.getByRole("button", { name: "Chat history" });
const search = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Search chats…" });
/** The groups on the screen, each with the names of its rows. */
const shown = () =>
  Object.fromEntries(
    [...document.querySelectorAll('.rp-history [role="list"]')].map((group) => [
      document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent,
      [...group.querySelectorAll("li > button:first-child")].map((row) => row.textContent),
    ]),
  );
/** What has the focus, by its name. */
function focused(): string {
  const el = document.activeElement;
  if (!el || el === document.body) return "nothing";
  return el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.textContent!.trim();
}
function type(text: string): void {
  fireEvent.input(search(), { target: { value: text } });
  flush();
}
const rowMenu = () => screen.queryByRole("menu");
async function choose(name: string): Promise<void> {
  const item = screen.getByRole("menuitem", { name });
  fireEvent.pointerDown(item, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(item, { button: 0, pointerType: "mouse" });
  fireEvent.click(item, { detail: 1 });
  await waitFor(() => expect(rowMenu()).toBeNull());
  await settle();
}
async function openMenuOf(name: string): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: `More options: ${name}` }), { detail: 1 });
  await settle();
  expect(rowMenu()).not.toBeNull();
}

describe("the history of the app", () => {
  beforeEach(() => {
    localStorage.clear();
    resetAiDraftRegistry();
  });

  const chat = (id: string, title: string, daysAgo: number, isArchived = false) => ({
    id,
    title,
    createdAt: 1,
    lastActiveAt: Date.now() - daysAgo * 86_400_000,
    isArchived,
    isOpen: false,
  });

  /** The mounted window, with "Now" open and four chats kept, and the history
   *  open: Now · Beta, Gamma · Delta, Epsilon (archived). */
  async function app(provider: AIProvider | null = null) {
    keepPopupsInPlace();
    setChatSessionsIndex({
      sessions: [
        { ...chat("now", "Now", 0), isOpen: true },
        chat("beta", "Beta", 2),
        chat("gamma", "Gamma", 3),
        chat("delta", "Delta", 4, true),
        chat("epsilon", "Epsilon", 5, true),
      ],
      activeId: "now",
    });
    let state!: ReturnType<typeof createAppState>;
    const dispose = createRoot((stop) => {
      state = createAppState({
        applyTheme: () => {},
        convertAdoc: async () => ({ html: "", frontmatter: null }),
        convertMarkdown: async () => ({ html: "", frontmatter: null }),
        getStoredTheme: () => "system",
        createAIProvider: () => provider,
      });
      return stop;
    });
    flush();
    state.addRoot({ id: "/one", name: "one", collapsed: false, entries: [] });
    flush();
    state.setTocVisible(true);
    flush();
    render(() => (
      <AppShell
        state={state}
        showToolbar
        showWindowControls={false}
        windowFrameToolbar
        hasRoot
        showEditorTabs
        showNavButtons
        showSidebar={false}
        toolbarFilePath={null}
        toolbarRootName=""
        onGoBack={vi.fn()}
        onGoForward={vi.fn()}
        onLoadFile={vi.fn()}
        onNavigate={vi.fn()}
      />
    ));
    onTestFinished(() => {
      cleanup();
      dispose();
    });
    await settle();
    button().focus();
    await press("Enter");
    expect(shown()).toEqual({ Today: ["Now"], Earlier: ["Beta", "Gamma"], Archived: ["Delta", "Epsilon"] });
    expect(focused()).toBe("Search chats…");
    return state;
  }

  // MRK-57
  it("Archive files the chat under Archived, with Restore, and opens nothing", async () => {
    const state = await app();
    await openMenuOf("Beta");
    await choose("Archive");
    expect(shown()).toEqual({ Today: ["Now"], Earlier: ["Gamma"], Archived: ["Beta", "Delta", "Epsilon"] });
    expect(state.aiSessions.activeId()).toBe("now");
    await openMenuOf("Beta");
    expect(screen.getByRole("menuitem", { name: "Restore" })).not.toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Archive" })).toBeNull();
  });

  it("Duplicate of an archived chat leaves the original there, and the focus on its row", async () => {
    const state = await app();
    await openMenuOf("Delta");
    await choose("Duplicate chat");
    expect(shown()).toEqual({ Today: ["Delta", "Now"], Earlier: ["Beta", "Gamma"], Archived: ["Delta", "Epsilon"] });
    expect(state.aiSessions.allSessions().find((s) => s.id === "delta")!.isArchived).toBe(true);
    expect(document.activeElement!.closest<HTMLElement>("[data-chat-id]")!.dataset.chatId).toBe("delta");
  });

  // MRK-241
  it.each([
    ["Gamma", "Archive", "Delta"],
    ["Epsilon", "Delete", "Delta"],
    ["Beta", "Delete", "Gamma"],
    ["Delta", "Restore", "Epsilon"],
  ])("the menu of %s, %s: the history stays open and the focus goes to %s", async (name, item, next) => {
    await app();
    await openMenuOf(name);
    await choose(item);
    expect(historyList()).not.toBeNull();
    expect(focused()).toBe(next);
  });

  it("the menu opened again after a command gives the focus to its own row", async () => {
    await app();
    await press("ArrowDown", "ArrowDown", "ArrowRight");
    await choose("Archive");
    expect(focused()).toBe("Gamma");
    for (const [name, up] of [["Epsilon", 0], ["Beta", 2]] as const) {
      await press("End", ...Array<string>(up).fill("ArrowUp"));
      expect(focused()).toBe(name);
      await press("ArrowRight", "Escape");
      await waitFor(() => expect(rowMenu()).toBeNull());
      expect(focused()).toBe(name);
    }
  });

  it("the only chat archived: the focus is on the row that the app puts there", async () => {
    await app();
    for (const name of ["Beta", "Gamma", "Delta", "Epsilon"]) {
      await openMenuOf(name);
      await choose("Delete");
    }
    expect(shown()).toEqual({ Today: ["Now"] });
    await openMenuOf("Now");
    await choose("Archive");
    expect(shown()).toEqual({ Today: ["New chat"], Archived: ["Now"] });
    expect(focused()).toBe("New chat");
  });

  it.each(["Enter", " "])("%j on a row opens it, and the focus goes to the field of the message", async (key) => {
    const state = await app();
    await press("ArrowDown", "ArrowDown", key);
    expect(state.aiSessions.activeId()).toBe("beta");
    await waitFor(() => expect(historyList()).toBeNull());
    expect(document.activeElement).toBe(document.querySelector(".ai-panel .ai-composer-input"));
  });

  it("a chat opened over the Outline shows its field, and the focus goes there", async () => {
    const state = await app();
    state.setAiActiveTab("toc");
    await settle();
    expect(document.querySelector(".ai-composer-input")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Gamma" }), { detail: 1 });
    await settle();
    expect(state.aiSessions.activeId()).toBe("gamma");
    expect(document.activeElement).toBe(document.querySelector(".ai-panel .ai-composer-input"));
  });

  it("Escape closes the menu, then the history, and the focus goes back to the button", async () => {
    await app();
    await press("ArrowDown", "ArrowRight");
    expect(rowMenu()).not.toBeNull();
    await press("Escape");
    await waitFor(() => expect(rowMenu()).toBeNull());
    expect(historyList()).not.toBeNull();
    expect(focused()).toBe("Now");
    await press("Escape");
    await waitFor(() => expect(historyList()).toBeNull());
    expect(document.activeElement).toBe(button());
  });

  describe("Delete asks first", () => {
    const question = () => screen.queryByRole("alertdialog");
    const ids = (state: Awaited<ReturnType<typeof app>>) => state.aiSessions.allSessions().map((s) => s.id);
    const ALL = ["now", "beta", "gamma", "delta", "epsilon"];
    // The question is of the module: one left open would be open in the next test.
    afterEach(() => {
      question()?.querySelector("button")?.click();
      flush();
    });
    /** Now and Beta have a message; the others have none. */
    async function talked(provider?: AIProvider) {
      for (const id of ["now", "beta"]) setChatMessages(id, [{ role: "user", content: "hello" }]);
      return app(provider);
    }
    async function deleteFromTab(id: string): Promise<void> {
      fireEvent.contextMenu(document.querySelector(`[data-rp-tab="chat:${id}"]`)!, { button: 2 });
      await settle();
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }), { detail: 1 });
      await settle();
    }
    async function deleteFromHistory(name: string): Promise<void> {
      await openMenuOf(name);
      await choose("Delete");
    }
    async function answer(name: "Delete" | "Cancel"): Promise<void> {
      const target = [...question()!.querySelectorAll("button")].find((b) => b.textContent!.trim() === name)!;
      fireEvent.pointerDown(target, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(target, { button: 0, pointerType: "mouse" });
      fireEvent.click(target, { detail: 1 });
      await waitFor(() => expect(question()).toBeNull());
      await settle();
    }

    it.each([
      ["the history", "beta", "Beta", () => deleteFromHistory("Beta")],
      ["the tab", "now", "Now", () => deleteFromTab("now")],
    ] as const)("in the menu of %s, and only Delete deletes, only that chat", async (_from, id, name, ask) => {
      const state = await talked();
      await ask();
      expect(question()!.textContent).toBe(
        `Delete chat“${name}” and its messages will be deleted. This cannot be undone.CancelDelete`,
      );
      expect(ids(state)).toEqual(ALL);
      await answer("Cancel");
      expect(ids(state)).toEqual(ALL);
      await ask();
      await press("Escape");
      await waitFor(() => expect(question()).toBeNull());
      expect(ids(state)).toEqual(ALL);
      expect(localStorage.getItem(`markdraw-ai-chat-msgs-${id}`)).not.toBeNull();
      await ask();
      await answer("Delete");
      // The app opens a new chat when none is left open.
      expect(ids(state).filter((other) => ALL.includes(other))).toEqual(ALL.filter((other) => other !== id));
      expect(localStorage.getItem(`markdraw-ai-chat-msgs-${id}`)).toBeNull();
    });

    it.each([
      ["Cancel", "Beta"],
      ["Delete", "Gamma"],
    ] as const)("%s: the history stays open and the focus goes to %s", async (name, next) => {
      await talked();
      await deleteFromHistory("Beta");
      expect(question()!.contains(document.activeElement)).toBe(true);
      expect(historyList()).not.toBeNull();
      await answer(name);
      expect(historyList()).not.toBeNull();
      expect(focused()).toBe(next);
      await press("Escape");
      await waitFor(() => expect(historyList()).toBeNull());
      expect(document.activeElement).toBe(button());
    });

    it("Escape answers the question alone: the row has the focus and the history is open", async () => {
      await talked();
      await deleteFromHistory("Beta");
      await press("Escape");
      await waitFor(() => expect(question()).toBeNull());
      await settle();
      expect(historyList()).not.toBeNull();
      expect(focused()).toBe("Beta");
    });

    it("the rest of the press that answers does not close the history", async () => {
      await talked();
      await deleteFromHistory("Beta");
      const cancel = [...question()!.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Cancel")!;
      fireEvent.click(cancel, { detail: 1 });
      // Between two listeners of one press the browser runs the promises.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      flush();
      fireEvent.pointerDown(document.body, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(document.body, { button: 0, pointerType: "mouse" });
      fireEvent.click(document.body, { detail: 1 });
      await settle();
      expect(historyList()).not.toBeNull();
      fireEvent.pointerDown(document.body, { button: 0, pointerType: "mouse" });
      fireEvent.pointerUp(document.body, { button: 0, pointerType: "mouse" });
      fireEvent.click(document.body, { detail: 1 });
      await waitFor(() => expect(historyList()).toBeNull());
    });

    it("names the chat that was chosen, whatever changes behind the question", async () => {
      const state = await talked();
      await deleteFromHistory("Beta");
      const asked = question()!.textContent;
      state.renameChat("beta", "Another name");
      state.openChatFromHistory("gamma");
      await settle();
      expect(question()!.textContent).toBe(asked);
      await answer("Delete");
      expect(ids(state)).toEqual(["now", "gamma", "delta", "epsilon"]);
      expect(state.aiSessions.activeId()).toBe("gamma");
    });

    it.each(["closeChat", "archiveChat"] as const)("%s from another place: the answer is still for that chat", async (leave) => {
      const state = await talked();
      await deleteFromTab("now");
      state[leave]("now");
      await settle();
      await answer("Delete");
      expect(ids(state)).not.toContain("now");
      expect(ids(state)).toEqual(expect.arrayContaining(["beta", "gamma", "delta", "epsilon"]));
    });

    it("a chat that left in the meantime: the answer deletes nothing else", async () => {
      const state = await talked();
      await deleteFromHistory("Beta");
      state.deleteChat("beta");
      await settle();
      const deleted = vi.spyOn(state, "deleteChat");
      await answer("Delete");
      expect(deleted).not.toHaveBeenCalled();
      expect(ids(state)).toEqual(["now", "gamma", "delta", "epsilon"]);
      expect(focused()).toBe("Gamma");
    });

    it("a second Delete takes the place of the first question", async () => {
      const state = await talked();
      await deleteFromHistory("Beta");
      await deleteFromTab("now");
      expect(question()!.textContent).toContain("“Now”");
      await answer("Delete");
      expect(ids(state)).toContain("beta");
      expect(ids(state)).not.toContain("now");
    });

    it("the panel hidden with the question open: the answer still counts", async () => {
      const state = await talked();
      await deleteFromHistory("Beta");
      state.setTocVisible(false);
      await settle();
      await answer("Delete");
      expect(ids(state)).toEqual(["now", "gamma", "delta", "epsilon"]);
    });

    it("the reply in course goes on behind the question and after Cancel", async () => {
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const state = await talked({
        async *chat() {
          yield { type: "text-delta", text: "half" };
          await ended;
          yield { type: "text-delta", text: " and half" };
          yield { type: "done" };
        },
        complete: async () => "",
        embed: async () => [],
      });
      const store = state.aiSessions.storeFor("now")!;
      const reply = store.sendMessage("go");
      await settle();
      await deleteFromHistory("Now");
      await answer("Cancel");
      expect(store.streaming()).toBe(true);
      await deleteFromHistory("Now");
      end();
      await reply;
      await settle();
      expect(question()).not.toBeNull();
      await answer("Cancel");
      expect(store.messages().at(-1)!.content).toBe("half and half");
      expect(focused()).toBe("Now");
    });

    it("a chat with no message and no text is deleted without the question", async () => {
      const state = await talked();
      await deleteFromHistory("Gamma");
      expect(question()).toBeNull();
      state.newChat();
      await settle();
      const empty = state.aiSessions.activeId()!;
      fireEvent.input(document.querySelector(".ai-composer-input")!, { target: { value: "  " } });
      await deleteFromTab(empty);
      expect(question()).toBeNull();
      expect(ids(state)).toEqual(["now", "beta", "delta", "epsilon"]);
    });

    it("a chat whose stored messages cannot be read asks, closed and open", async () => {
      localStorage.setItem("markdraw-ai-chat-msgs-gamma", "{broken");
      localStorage.setItem("markdraw-ai-chat-msgs-now", "{broken");
      const state = await app();
      await deleteFromHistory("Gamma");
      expect(question()!.textContent).toContain("“Gamma” and its messages will be deleted.");
      await answer("Cancel");
      await deleteFromTab("now");
      expect(question()!.textContent).toContain("“Now” and its messages will be deleted.");
      await answer("Cancel");
      expect(ids(state)).toEqual(ALL);
    });

    it("text written and not sent is something to lose, on the screen and behind another chat", async () => {
      const state = await talked();
      state.newChat();
      await settle();
      const written = state.aiSessions.activeId()!;
      const field = () => document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
      fireEvent.input(field(), { target: { value: "not sent" } });
      await deleteFromTab(written);
      expect(question()!.textContent).toContain("“New chat”");
      await answer("Cancel");
      expect(field().value).toBe("not sent");

      state.setAiActiveTab("chat:now");
      await settle();
      await deleteFromTab(written);
      expect(question()).not.toBeNull();
      await answer("Cancel");
      state.setAiActiveTab(`chat:${written}`);
      await settle();
      expect(field().value).toBe("not sent");
    });

    it("to look at a draft does not give its context to the chat on the screen", async () => {
      const state = await talked();
      state.openChatFromHistory("gamma");
      state.setAiActiveTab("chat:now");
      await settle();
      const own = { id: "own", kind: "selection", label: "own", content: "own" } as const;
      const both = { id: "both", kind: "selection", label: "both", content: "both" } as const;
      state.addAiContext(both);
      flush();
      const draft = { text: "", tokens: [{ token: "@own", ref: { kind: "item" as const, itemId: "own" } }], items: [own, both] };
      const draftId = state.aiSessions.draftIdOf("gamma")!;
      getAiDraftRegistry().set(draftId, draft);
      await deleteFromTab("gamma");
      expect(question()).not.toBeNull();
      expect(state.aiContextItems()).toEqual([both]);
      await answer("Cancel");
      expect(getAiDraftRegistry().take(draftId)).toEqual(draft);
    });

    it.each([
      ["pt-BR", "Excluir conversa", "“Beta” e suas mensagens serão excluídas. Não é possível desfazer.", "Cancelar", "Excluir"],
      ["es", "Eliminar chat", "“Beta” y sus mensajes se eliminarán. No se puede deshacer.", "Cancelar", "Eliminar"],
    ] as const)("%s", async (locale, title, text, no, yes) => {
      await talked();
      await openMenuOf("Beta");
      switchLocale(locale);
      flush();
      await choose(yes);
      expect(question()!.textContent).toBe(`${title}${text}${no}${yes}`);
    });
  });
});

describe("the list by the keyboard", () => {
  const CHATS = [
    meta({ id: "a", title: "Alpha" }),
    meta({ id: "b", title: "Beta", lastActiveAt: NOW - 3 * 86_400_000 }),
    meta({ id: "c", title: "Gamma", isArchived: true, isOpen: false }),
  ];

  /** The history open over a list that the test changes. */
  async function mount(over: Partial<ChatHistoryMenuProps> = {}, chats = CHATS) {
    keepPopupsInPlace();
    const [items, setItems] = createSignal(chats);
    const props = baseProps(over);
    const warn = vi.spyOn(console, "warn");
    onTestFinished(() => warn.mockRestore());
    render(() => <ChatHistoryMenu {...props} items={items()} />);
    button().focus();
    await press("Enter");
    const change = async (next: AiChatSessionMeta[]) => {
      setItems(next);
      await settle();
    };
    return { props, change, items, warn };
  }

  it("the arrows go through the rows of every group, and back to the search", async () => {
    await mount();
    const path: string[] = [];
    for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown", "End", "Home"]) {
      await press(key);
      path.push(focused());
    }
    expect(path).toEqual([
      "Alpha", "Beta", "Gamma", "Gamma", "Beta", "Alpha", "Search chats…", "Alpha", "Gamma", "Alpha",
    ]);
  });

  it("Enter in the search opens the first row only when something was typed", async () => {
    const { props } = await mount();
    await press("Enter");
    expect(props.onActivate).not.toHaveBeenCalled();
    expect(historyList()).not.toBeNull();
    type("  ");
    await press("Enter");
    expect(props.onActivate).not.toHaveBeenCalled();
    type("a");
    fireEvent.keyDown(search(), { key: "Enter", isComposing: true });
    expect(props.onActivate).not.toHaveBeenCalled();
    // WebKit's last Enter comes after the composition ended, at keyCode 229.
    fireEvent.keyDown(search(), { key: "Process", keyCode: 229 });
    expect(props.onActivate).not.toHaveBeenCalled();
    type("gam");
    await press("Enter");
    expect(props.onActivate).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("Enter in the search with no match opens nothing", async () => {
    const { props } = await mount();
    type("zzz");
    await press("Enter", "ArrowDown");
    expect(props.onActivate).not.toHaveBeenCalled();
    expect(focused()).toBe("Search chats…");
  });

  it.each(["ArrowRight", "Shift+F10", "ContextMenu"])("%s on a row opens its menu, and Escape gives the row back", async (key) => {
    const { props } = await mount();
    await press("ArrowDown", "ArrowDown", key);
    expect(rowMenu()).not.toBeNull();
    // The keys of the menu stay in the menu.
    await press("ArrowDown");
    expect(document.activeElement!.closest('[role="menu"]')).not.toBeNull();
    await press("Escape");
    await waitFor(() => expect(rowMenu()).toBeNull());
    expect(focused()).toBe("Beta");
    await press(key);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Archive" }), { key: "Enter" });
    await settle();
    expect(props.onArchive).toHaveBeenCalledExactlyOnceWith("b");
    expect(props.onActivate).not.toHaveBeenCalled();
  });

  it("the button after the name, reached with Tab, opens the menu and gets the focus back", async () => {
    await mount();
    await press("ArrowDown");
    const row = document.activeElement!.closest("li")!;
    const tabStops = [...row.querySelectorAll<HTMLElement>("*")].filter((el) => el.tabIndex >= 0);
    expect(tabStops.map((el) => el.getAttribute("aria-label") ?? el.textContent)).toEqual(["Alpha", "More options: Alpha"]);
    tabStops[1]!.focus();
    await press("Enter");
    expect(rowMenu()).not.toBeNull();
    await press("Escape");
    await waitFor(() => expect(rowMenu()).toBeNull());
    expect(focused()).toBe("More options: Alpha");
  });

  it("a right click opens the same menu", async () => {
    const { props } = await mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Gamma" }), { button: 2, clientX: 5, clientY: 5 });
    await settle();
    await choose("Restore");
    expect(props.onRestore).toHaveBeenCalledExactlyOnceWith("c");
    expect(props.onActivate).not.toHaveBeenCalled();
  });

  it("the first right click on another row opens the menu of that one", async () => {
    const { props } = await mount();
    const rightClick = async (name: string) => {
      const row = screen.getByRole("button", { name });
      // Linux and macOS send all of it at once.
      fireEvent.pointerDown(row, { button: 2, buttons: 2, pointerType: "mouse" });
      if (fireEvent.mouseDown(row, { button: 2, buttons: 2 })) row.focus();
      fireEvent.contextMenu(row, { button: 2, buttons: 2 });
      fireEvent.pointerUp(row, { button: 2, pointerType: "mouse" });
      await settle();
    };
    await rightClick("Beta");
    expect(rowMenu()).not.toBeNull();
    await rightClick("Gamma");
    expect(screen.getByRole("menuitem", { name: "Restore" })).not.toBeNull();
    await press("Escape");
    await waitFor(() => expect(rowMenu()).toBeNull());
    expect(focused()).toBe("Gamma");
    await rightClick("Gamma");
    await rightClick("Beta");
    await choose("Delete");
    expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("b");
    expect(props.onActivate).not.toHaveBeenCalled();
  });

  it("letters typed on a row go to the search", async () => {
    await mount();
    await press("ArrowDown", "g");
    expect(focused()).toBe("Search chats…");
    expect(search().value).toBe("g");
    expect(shown()).toEqual({ Archived: ["Gamma"] });
  });

  // What the key writes comes from the web engine, which happy-dom has not.
  it.each([
    ["a dead key", { key: "Dead" }],
    ["a dead key with Shift", { key: "Dead", shiftKey: true }],
    ["an input method", { key: "Process" }],
    ["an input method that hides the key", { key: "Unidentified", keyCode: 229 }],
  ])("%s on a row gives the focus to the search and is not prevented", async (_name, key) => {
    await mount();
    await press("ArrowDown");
    expect(fireEvent.keyDown(document.activeElement!, key)).toBe(true);
    await settle();
    expect(focused()).toBe("Search chats…");
    expect(search().value).toBe("");
  });

  it("a shortcut on a row is not a letter", async () => {
    await mount();
    await press("ArrowDown");
    for (const held of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      fireEvent.keyDown(document.activeElement!, { key: "k", ...held });
      flush();
    }
    await settle();
    expect(focused()).toBe("Alpha");
    expect(search().value).toBe("");
  });

  it("each group has its label, each row its name, and only the current chat is current", async () => {
    await mount({ activeId: "b" });
    expect(shown()).toEqual({ Today: ["Alpha"], Earlier: ["Beta"], Archived: ["Gamma"] });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect([...document.querySelectorAll("[aria-current]")].map((el) => [el.textContent, el.getAttribute("aria-current")]))
      .toEqual([["Beta", "true"]]);
  });

  // The list changes while it is open.
  it("a title that arrives keeps the row and its focus", async () => {
    const { change, warn } = await mount();
    await press("ArrowDown");
    const row = document.activeElement;
    await change(CHATS.map((c) => (c.id === "a" ? { ...c, title: "Named now" } : c)));
    expect(document.activeElement).toBe(row);
    expect(focused()).toBe("Named now");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("STRICT_READ_UNTRACKED");
  });

  it("a row that moves to another group keeps the focus", async () => {
    const { change } = await mount();
    await press("ArrowDown", "ArrowDown");
    await change(CHATS.map((c) => (c.id === "b" ? { ...c, lastActiveAt: NOW } : c)));
    expect(shown()).toEqual({ Today: ["Beta", "Alpha"], Archived: ["Gamma"] });
    expect(focused()).toBe("Beta");
  });

  it("a row that leaves gives the focus to the next one, and the last one to the search", async () => {
    const { change } = await mount();
    await press("ArrowDown", "ArrowDown");
    await change(CHATS.filter((c) => c.id !== "b"));
    expect(focused()).toBe("Gamma");
    await change([CHATS[0]!]);
    expect(focused()).toBe("Alpha");
    await change([]);
    expect(focused()).toBe("Search chats…");
    expect(historyList()!.textContent).toBe("No chats yet");
  });

  it("the menu of a row that leaves closes, and the focus goes to the next row", async () => {
    const { change } = await mount();
    await press("ArrowDown", "ArrowDown", "ArrowRight");
    await change(CHATS.filter((c) => c.id !== "b"));
    await waitFor(() => expect(rowMenu()).toBeNull());
    await settle();
    expect(historyList()).not.toBeNull();
    expect(focused()).toBe("Gamma");
  });

  it("the menu of a row that moves to another group stays, and acts on that chat", async () => {
    const { change, props } = await mount();
    await press("ArrowDown", "ArrowDown", "ArrowRight");
    await change(CHATS.map((c) => (c.id === "b" ? { ...c, lastActiveAt: NOW } : c)));
    expect(rowMenu()).not.toBeNull();
    expect(shown().Earlier).toEqual(["Beta"]);
    await choose("Delete");
    expect(shown().Today).toEqual(["Beta", "Alpha"]);
    expect(props.onDelete).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("the menu does not turn Archive into Restore while it closes", async () => {
    const { change } = await mount({
      onArchive: (id) => void change(CHATS.map((c) => (c.id === id ? { ...c, isArchived: true } : c))),
    });
    await openMenuOf("Beta");
    const written: string[] = [];
    const watch = new MutationObserver((changes) => {
      for (const node of changes.flatMap((c) => [...c.addedNodes])) written.push(node.textContent ?? "");
    });
    watch.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => watch.disconnect());
    await choose("Archive");
    expect(shown().Archived).toEqual(["Gamma", "Beta"]);
    expect(written.join()).not.toContain("Restore");
  });

  it("the only match deleted: the focus goes to the search", async () => {
    const { change } = await mount({
      onDelete: () => void change(CHATS.filter((c) => c.id !== "b")),
    });
    type("beta");
    await press("ArrowDown", "ArrowRight");
    await choose("Delete");
    expect(focused()).toBe("Search chats…");
    expect(historyList()!.textContent).toBe("No chat matches your search.");
  });

  // MRK-58, MRK-59
  it.each([
    ["en", "New chat", "new CH", "No chat matches your search.", "No chats yet"],
    ["pt-BR", "Nova conversa", "nova", "Nenhuma conversa corresponde à busca.", "Nenhum chat ainda"],
    ["es", "Nuevo chat", "nuevo", "Ningún chat coincide con la búsqueda.", "Aún no hay chats"],
  ] as const)("%s: finds a chat by the name on the screen, and says when none matches", async (locale, name, typed, none, empty) => {
    switchLocale(locale);
    flush();
    keepPopupsInPlace();
    const [items, setItems] = createSignal([meta({ id: "u", title: "" }), CHATS[0]!]);
    const { container } = render(() => <ChatHistoryMenu {...baseProps()} defaultTitle={name} items={items()} />);
    fireEvent.click(container.querySelector(".rp-icon-btn")!);
    await settle();
    const field = document.querySelector<HTMLInputElement>(".rp-history-search input")!;
    fireEvent.input(field, { target: { value: typed } });
    flush();
    expect(Object.values(shown())).toEqual([[name]]);
    fireEvent.input(field, { target: { value: "zzz" } });
    flush();
    expect(historyList()!.textContent).toBe(none);
    setItems([]);
    flush();
    expect(historyList()!.textContent).toBe(empty);
  });

  it("the search is empty each time the history opens", async () => {
    await mount();
    type("beta");
    expect(shown()).toEqual({ Earlier: ["Beta"] });
    await press("Escape");
    await waitFor(() => expect(historyList()).toBeNull());
    await press("Enter");
    expect(search().value).toBe("");
    expect(shown()).toEqual({ Today: ["Alpha"], Earlier: ["Beta"], Archived: ["Gamma"] });
  });
});
