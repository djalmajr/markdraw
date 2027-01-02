// MRK-254: an attached file goes only with the message, and the conversation,
// it was attached for. Everything here goes through the real app state and the
// mounted panel, and reads the request that the provider received.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createRoot, createSignal, flush, Show } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { getChatMessages, setChatMessages, setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import type { AIMessage, AIProvider } from "@markdraw/ai/types.ts";
import { createAppState, type ThemeMode } from "../composables/create-app-state.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { AiPanel, type AiMentionEntry } from "./ai-panel.tsx";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  flush();
});

const act = (run: () => unknown): void => {
  run();
  flush();
};
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
};

const entry = (name: string): AiMentionEntry => ({ label: `${name}.md`, path: `${name}.md`, rootId: "r" });
const FILES = ["alpha", "beta", "gamma"].map(entry);
const [ALPHA, BETA, GAMMA] = FILES as [AiMentionEntry, AiMentionEntry, AiMentionEntry];

interface Read {
  file: AiMentionEntry;
  chat: string | null;
  land: (text?: string) => Promise<void>;
  fail: () => Promise<void>;
}

/** The app state with its panel. `held`: the files of the mentions are read
 *  only when the test says so, as the desktop app reads them from the disk. */
function app({ held = false } = {}) {
  let connected = true;
  /** What the host was asked to read for a message. */
  const asked: { path: string; rootId?: string; saved?: true }[] = [];
  /** The documents on the disk, by path. A promise: the disk is slow. */
  const disk = new Map<string, string | Promise<string>>();
  const sent: { chat: string; content: string }[] = [];
  const replies = new Map<string, (how: "ends" | "fails") => void>();
  const provider: AIProvider = {
    async *chat(messages: AIMessage[], opts) {
      const chat = opts!.sessionId!;
      sent.push({ chat, content: messages.at(-1)!.content });
      const how = await new Promise<string>((resolve) => {
        // Stop can come before the request leaves.
        if (opts?.signal?.aborted) resolve("stopped");
        replies.set(chat, resolve);
        opts?.signal?.addEventListener("abort", () => resolve("stopped"));
      });
      if (how === "stopped") yield { type: "error", code: "aborted", message: "aborted" };
      else if (how === "fails") yield { type: "error", code: "network", message: "offline" };
      else {
        yield { type: "text-delta", text: "ok" };
        yield { type: "done" };
      }
    },
    complete: async () => "",
    embed: async () => [],
  };
  const { state, dispose } = createRoot((dispose) => ({
    dispose,
    state: createAppState({
      applyTheme: vi.fn(),
      convertAdoc: vi.fn(async () => ({ html: "", frontmatter: null })),
      convertMarkdown: vi.fn(async () => ({ html: "", frontmatter: null })),
      getStoredTheme: () => "system" as ThemeMode,
      createAIProvider: () => (connected ? provider : null),
      readChatDocument: async (place) => {
        asked.push(place);
        const { path } = place;
        const text = disk.get(path);
        if (text === undefined) throw new Error("gone");
        return text;
      },
    }),
  }));
  flush();
  onTestFinished(dispose);
  const chats = state.aiSessions;
  const reads: Read[] = [];
  /** "Add to chat" of the tree and "@": the file is for the chat that was on
   *  the screen when the person asked, by the mark of its read. */
  const attach = (file: AiMentionEntry, text = `${file.label}-TEXT`): Promise<void> => {
    const chat = chats.activeId();
    const { label, path, rootId } = file;
    const read = state.beginAiRead({ kind: "file", label, path, rootId }, file);
    const land = (content = text) => state.addFileMention({ content, label, path, rootId }, undefined, read);
    if (!held) {
      land();
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const end = async (run: () => void) => {
        run();
        await settle();
      };
      reads.push({
        file,
        chat,
        land: (content) => end(() => (land(content), resolve())),
        fail: () => end(() => (read.fail(), reject(new Error("unreadable")))),
      });
    });
  };
  const [shown, setShown] = createSignal(true);
  render(() => (
    <Show when={shown()}>
      <AiPanel
        store={chats.activeStore()}
        activeFileContext={state.activeFileContext()}
        contextItems={state.aiContextItems()}
        sentContextItems={state.sentContextItems}
        contextLimit={1000}
        inlineReferenceHost={state.aiInlineReferenceHost}
        mentionFiles={() => FILES}
        onMention={(file) => attach(file)}
        onRemoveContext={state.removeAiContext}
        onReorderContext={state.reorderAiContext}
        onDismissActiveFile={state.dismissActiveFileContext}
      />
    </Show>
  ));
  flush();
  const wireOf = (chat: string) => chats.draftIdOf(chat)!;
  const pane = state.paneManager.activePane();
  return {
    disconnect: () => (connected = false),
    asked,
    disk,
    /** Opens a document in a tab of its own, saved as it is. */
    open: (path: string, text = `${path}-TEXT`, root = "r") => {
      const file = { name: path.split("/").at(-1)!, path, kind: "file" as const };
      act(() => pane.tabs.openTab(file, root));
      act(() => {
        pane.setSelectedFile(file);
        pane.setSelectedRootId(root);
        pane.setEditorContent(text);
        pane.setSavedContent(text);
      });
    },
    /** Closes the documents on the screen: only the disk has their text. */
    closeDocuments: () => {
      act(() => pane.tabs.closeAllTabs());
      act(() => {
        pane.setSelectedFile(null);
        pane.setEditorContent("");
        pane.setSavedContent("");
      });
    },
    edit: (text: string) => act(() => pane.setEditorContent(text)),
    state,
    chats,
    reads,
    tree: (file: AiMentionEntry, text?: string) => act(() => void attach(file, text).catch(() => {})),
    show: (on: boolean) => act(() => setShown(on)),
    /** Ends the reply in course of a chat (the one on the screen). */
    answer: async (chat = chats.activeId()!, how: "ends" | "fails" = "ends") => {
      await waitFor(() => expect(replies.has(wireOf(chat))).toBe(true));
      const reply = replies.get(wireOf(chat))!;
      replies.delete(wireOf(chat));
      reply(how);
      await settle();
    },
    /** The name and the place of each file in the last request of a chat. */
    sources: (chat = chats.activeId()!) =>
      [
        ...sent
          .filter((request) => request.chat === wireOf(chat))
          .at(-1)!
          .content.matchAll(/source="([^"]*)"(?: path="([^"]*)")?/g),
      ].map(([, name, path]) => `${name} at ${path}`),
    /** The files and words of each request of a chat, in order. */
    requests: (chat = chats.activeId()!) =>
      sent
        .filter((request) => request.chat === wireOf(chat))
        .map(({ content }) => ({
          files: content.match(/[\w.]+-TEXT/g) ?? [],
          words: content.split("</context>\n\n").at(-1),
        })),
  };
}

/** Closes the chat, and starts the app again: only what is stored is left. The
 *  list of the chats is stored at once with a change of mode. */
function restart(before: ReturnType<typeof app>, chat: string): ReturnType<typeof app> {
  act(() => before.state.closeChat(chat));
  act(() => before.state.setAiMode("build"));
  cleanup();
  return app();
}

const field = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
const chips = () => [...document.querySelectorAll(".ai-context-chip-label")].map((chip) => chip.textContent);
const pills = () => [...document.querySelectorAll(".ai-inline-mention")].map((pill) => pill.textContent);
const queue = () => [...document.querySelectorAll(".ai-queued-text")].map((row) => row.textContent);
/** The files of each waiting message, and what the row says of them. */
const waitingFiles = () =>
  [...document.querySelectorAll(".ai-queued-bar")].map((row) =>
    [...row.querySelectorAll(".ai-queued-file-label")].map((file) => file.textContent),
  );
const says = () => [...document.querySelectorAll(".ai-queued-state")].map((state) => state.textContent);
/** The button of the row, by its word: the field has a "Send" of its own. */
const sendButtons = () => [...document.querySelectorAll<HTMLElement>(".ai-queued-send")];
function pressSend(word: string): void {
  const [first] = sendButtons();
  expect(first?.textContent).toBe(word);
  first!.focus();
  act(() => fireEvent.click(first!));
}
const fileStates = () =>
  [...document.querySelectorAll(".ai-queued-file")].map((file) => /ai-queued-file-(\w+)/.exec(file.className)![1]);
const usage = () => screen.getByRole("button", { name: "Context usage" }).textContent;
const button = (name: string, n = 0) => act(() => fireEvent.click(screen.getAllByRole("button", { name })[n]!));

function type(value: string): void {
  field().value = value;
  field().setSelectionRange(value.length, value.length);
  act(() => fireEvent.input(field()));
}
/** Types `before`, then picks "@name" in the list. */
function mention(before: string, name: string): void {
  type(`${before}@${name}`);
  act(() => fireEvent.mouseDown(document.querySelector(".ai-mention-item")!));
}
const enter = () => act(() => fireEvent.keyDown(field(), { key: "Enter" }));
const later = (): void => {
  const now = performance.now() + 501;
  vi.spyOn(performance, "now").mockReturnValue(now);
};
function send(text: string): void {
  type(text);
  enter();
}
/** Takes the chip of an attached file out, by its label. */
function takeOut(label: string): void {
  const chip = [...document.querySelectorAll(".ai-context-chip")].find((el) => el.textContent === label)!;
  act(() => fireEvent.click(chip.querySelector("button")!));
}

describe("a message takes the items it had when it was sent", () => {
  it("two messages wait, each with its file, and each goes with its own", async () => {
    const a = app();
    send("one");
    a.tree(ALPHA);
    send("two");
    takeOut("alpha.md");
    a.tree(BETA);
    send("three");
    takeOut("beta.md");
    a.tree(GAMMA);
    await a.answer();
    await a.answer();
    await a.answer();
    expect(a.requests()).toEqual([
      { files: [], words: "one" },
      { files: ["alpha.md-TEXT"], words: "two" },
      { files: ["beta.md-TEXT"], words: "three" },
    ]);
    // What stays attached is what is attached now.
    expect(chips()).toEqual(["gamma.md"]);
  });

  it("the same with mentions, and the next message takes none of them", async () => {
    const a = app();
    send("one");
    mention("two ", "alpha");
    enter();
    mention("three ", "beta");
    enter();
    const empty = usage();
    send("four");
    for (let i = 0; i < 4; i++) await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], ["alpha.md-TEXT"], ["beta.md-TEXT"], []]);
    expect(empty).toBe("0% context");
    expect(chips()).toEqual([]);
  });

  it("a file from the tree stays attached after the send, as before", async () => {
    const a = app();
    a.tree(ALPHA);
    send("one");
    await a.answer();
    send("two");
    await settle();
    expect(a.requests().map(({ files }) => files)).toEqual([["alpha.md-TEXT"], ["alpha.md-TEXT"]]);
  });

  it("a folder closed, or a file renamed, while the message waits changes nothing in it", async () => {
    const a = app();
    send("one");
    a.tree(ALPHA);
    send("two");
    act(() => a.state.removeRoot("r"));
    a.tree({ ...ALPHA, label: "renamed.md", path: "renamed.md" });
    await a.answer();
    expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT"], words: "two" });
  });

  it("the open document is the one of when it was sent, with its text of when it leaves", async () => {
    const a = app();
    a.open("first.md");
    send("one");
    a.tree(ALPHA);
    send("two");
    a.edit("first.md-changed-TEXT");
    a.open("second.md");
    send("three");
    expect(waitingFiles()).toEqual([["first.md", "alpha.md"], ["second.md", "alpha.md"]]);
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([
      ["first.md-TEXT"],
      ["changed-TEXT", "alpha.md-TEXT"],
      ["second.md-TEXT", "alpha.md-TEXT"],
    ]);
  });
});

describe("what was not sent keeps its text, mentions and items together", () => {
  it("Stop gives back the files that each message had, also one taken out since", async () => {
    const a = app();
    send("one");
    a.tree(ALPHA);
    mention("two ", "beta");
    enter();
    takeOut("alpha.md");
    a.tree(GAMMA);
    button("Stop");
    await settle();
    expect(field().value).toBe("two @beta.md ");
    expect(pills()).toEqual(["@beta.md"]);
    expect(chips()).toEqual(["alpha.md", "gamma.md"]);
    later();
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files.sort()).toEqual(["alpha.md-TEXT", "beta.md-TEXT", "gamma.md-TEXT"]);
  });

  it("the × of the queue takes the message out with its mention, and leaves the others", async () => {
    const a = app();
    send("one");
    mention("two ", "alpha");
    enter();
    mention("three ", "beta");
    enter();
    button("Cancel queued message");
    expect(queue()).toEqual(["three @beta.md"]);
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], ["beta.md-TEXT"]]);
    expect(chips()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("a chat closed with a message that waits gets the text and its files back from the history", async () => {
    const a = app();
    const first = a.chats.activeId()!;
    send("one");
    a.tree(ALPHA);
    mention("two ", "beta");
    enter();
    takeOut("alpha.md");
    act(() => a.chats.createSession());
    act(() => a.chats.closeSession(first));
    expect(a.state.aiContextItems()).toEqual([]);
    act(() => a.chats.openFromHistory(first));
    expect(field().value).toBe("two @beta.md ");
    expect(pills()).toEqual(["@beta.md"]);
    expect(chips()).toEqual(["alpha.md"]);
  });
});

describe("Regenerate, and Edit and resend", () => {
  it.each(["ends", "fails"] as const)(
    "a reply that %s: Regenerate sends the files of the message, not the ones attached since",
    async (how) => {
      const a = app();
      a.tree(ALPHA);
      mention("one ", "beta");
      enter();
      await a.answer(undefined, how);
      takeOut("alpha.md");
      a.tree(GAMMA);
      button("Regenerate");
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT", "beta.md-TEXT"], words: "one @beta.md" });
      expect(chips()).toEqual(["gamma.md"]);
    },
  );

  it("Regenerate after the app started again sends no file that the message did not have", async () => {
    const before = app();
    before.tree(ALPHA);
    send("one");
    await before.answer();
    const chat = before.chats.activeId()!;
    const a = restart(before, chat);
    act(() => a.state.openChatFromHistory(chat));
    // Nothing is known of the message but the ids of its files.
    expect(chips()).toEqual([]);
    a.tree(ALPHA);
    a.tree(BETA);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it("Regenerate in a chat opened from the history sends no file that the message did not have", async () => {
    const a = app();
    const first = a.chats.activeId()!;
    a.tree(ALPHA);
    send("one");
    await a.answer();
    a.tree(BETA);
    act(() => a.chats.closeSession(first));
    act(() => a.chats.openFromHistory(first));
    expect(chips()).toEqual(["alpha.md", "beta.md"]);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it("Edit brings the mentions of the message with its text, and the × takes them out again", async () => {
    const a = app();
    mention("one ", "alpha");
    enter();
    await a.answer();
    mention("draft ", "beta");
    button("Edit and resend");
    expect(field().value).toBe("one @alpha.md");
    expect(pills()).toEqual(["@alpha.md"]);
    button("Cancel editing");
    expect(pills()).toEqual(["@beta.md"]);
    expect(a.state.aiContextItems().map(({ path }) => path)).toEqual(["beta.md"]);

    button("Edit and resend");
    type("one @alpha.md changed");
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT"], words: "one @alpha.md changed" });
    expect(field().value).toBe("draft @beta.md ");
    expect(a.state.aiContextItems().map(({ path }) => path)).toEqual(["beta.md"]);
  });

  it("Edit of a message whose file is also attached now leaves its chip alone", async () => {
    const a = app();
    mention("one ", "alpha");
    enter();
    await a.answer();
    a.tree(ALPHA);
    button("Edit and resend");
    button("Cancel editing");
    expect(chips()).toEqual(["alpha.md"]);
  });
});

describe("the items belong to their conversation", () => {
  it("chips, usage and request change with the conversation; a new one has none", async () => {
    const a = app();
    const first = a.chats.activeId()!;
    a.tree(ALPHA, `alpha.md-TEXT${"x".repeat(1600)}`);
    const full = usage();
    expect(Number.parseInt(full!)).toBeGreaterThan(40);
    act(() => a.state.newChat());
    const second = a.chats.activeId()!;
    expect(chips()).toEqual([]);
    expect(usage()).toBe("0% context");
    expect(a.state.sentContextItems()).toEqual([]);
    a.tree(BETA);
    send("in the second");
    await settle();
    expect(a.requests(second)).toEqual([{ files: ["beta.md-TEXT"], words: "in the second" }]);
    act(() => a.chats.activateSession(first));
    expect(chips()).toEqual(["alpha.md"]);
    expect(usage()).toBe(full);
    // Counted for the chat that asks, whichever is on the screen.
    expect(a.chats.storeFor(second)!.requestSize("hi").context).toBeLessThan(400);
    send("in the first");
    await settle();
    expect(a.requests(first)).toEqual([{ files: ["alpha.md-TEXT"], words: "in the first" }]);
  });

  it.each<[string, (a: ReturnType<typeof app>, chat: string) => void]>([
    ["another tab", (a, chat) => {
      act(() => a.state.newChat());
      act(() => a.chats.activateSession(chat));
    }],
    ["the panel hidden, or the Outline tab", (a) => {
      a.show(false);
      a.show(true);
    }],
    ["closed, and opened from the history", (a, chat) => {
      act(() => a.state.closeChat(chat));
      expect(chips()).toEqual([]);
      act(() => a.state.openChatFromHistory(chat));
    }],
  ])("%s keeps them", async (_way, leave) => {
    const a = app();
    const chat = a.chats.activeId()!;
    a.tree(ALPHA);
    act(() => a.state.addSelectionToContext({ from: 0, to: 3, text: "SELECTED-TEXT" }));
    leave(a, chat);
    expect(chips()).toEqual(["alpha.md"]);
    expect(pills()).toHaveLength(1);
    enter();
    await settle();
    expect(a.requests(chat)[0]!.files).toEqual(["alpha.md-TEXT", "SELECTED-TEXT"]);
  });

  it("a deleted one drops them, and a file still being read for it goes nowhere", async () => {
    const a = app({ held: true });
    const chat = a.chats.activeId()!;
    const wire = a.chats.draftIdOf(chat)!;
    a.tree(ALPHA);
    await a.reads[0]!.land();
    expect(a.state.aiDrafts.items(wire)).toHaveLength(1);
    a.tree(BETA);
    act(() => a.state.deleteChat(chat));
    expect(a.state.aiDrafts.items(wire)).toEqual([]);
    await a.reads[1]!.land();
    expect(a.state.aiDrafts.items(wire)).toEqual([]);
    expect(chips()).toEqual([]);
  });

  it.each(["a draft", "an edit"])("a deleted one that is on the screen keeps nothing of %s (MRK-107)", async (what) => {
    const a = app();
    const chat = a.chats.activeId()!;
    const wire = a.chats.draftIdOf(chat)!;
    a.tree(ALPHA);
    if (what === "an edit") {
      send("one");
      await a.answer();
      button("Edit and resend");
    }
    type("doomed words");
    act(() => a.state.deleteChat(chat));
    await settle();
    expect(a.state.aiDrafts.has(wire)).toBe(false);
    expect(a.state.aiDrafts.take(wire)).toBeUndefined();
    expect(a.state.aiDrafts.takeEdit(wire, () => true)).toBeUndefined();
    expect(a.state.aiDrafts.items(wire)).toEqual([]);
    expect([field().value, chips()]).toEqual(["", []]);
  });

  it("the next message of the queue goes with its own files while another chat is on the screen", async () => {
    const a = app();
    const first = a.chats.activeId()!;
    send("one");
    a.tree(ALPHA);
    send("two");
    act(() => a.state.newChat());
    a.tree(BETA);
    await a.answer(first);
    expect(a.requests(first)[1]).toEqual({ files: ["alpha.md-TEXT"], words: "two" });
  });

  it("two chats that answer at the same time, with the same file as each one had it", async () => {
    const a = app();
    const first = a.chats.activeId()!;
    send("one");
    a.tree(ALPHA, "old-TEXT");
    send("two");
    act(() => a.state.newChat());
    const second = a.chats.activeId()!;
    send("uno");
    a.tree(ALPHA, "new-TEXT");
    send("dos");
    await a.answer(second);
    await a.answer(first);
    expect(a.requests(first).map(({ files }) => files)).toEqual([[], ["old-TEXT"]]);
    expect(a.requests(second).map(({ files }) => files)).toEqual([[], ["new-TEXT"]]);
  });

  it("a selection goes to the chat of the screen, and with none to the one that opens for it", async () => {
    const a = app();
    act(() => a.state.openSpecial("toc"));
    act(() => a.chats.closeSession(a.chats.activeId()!));
    expect(a.chats.activeId()).toBeNull();
    act(() => a.state.setSelectionPopover({ from: 0, to: 3, text: "SELECTED-TEXT", left: 0, bottom: 0 }));
    act(() => a.state.addSelectionContextFromPopover());
    expect(a.chats.sessions()).toHaveLength(1);
    expect(a.state.aiActiveTab()).toBe(`chat:${a.chats.activeId()}`);
    expect(pills()).toHaveLength(1);
    enter();
    await settle();
    expect(a.requests()[0]!.files).toEqual(["SELECTED-TEXT"]);
  });
});

describe("a duplicated chat (review F1)", () => {
  /** A chat whose message "one" went with alpha from the tree and beta by
   *  mention, answered. */
  async function answered({ tree = true, byMention = true } = {}) {
    const a = app();
    if (tree) a.tree(ALPHA);
    if (byMention) {
      mention("one ", "beta");
      enter();
    } else send("one");
    await a.answer();
    return { a, source: a.chats.activeId()! };
  }
  const duplicate = (a: ReturnType<typeof app>, chat = a.chats.activeId()!): string => {
    act(() => a.state.forkChat(chat));
    return a.chats.activeId()!;
  };
  const regenerated = async (a: ReturnType<typeof app>) => {
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    return a.requests()[0]!.files;
  };
  /** Sends the edit that is open, as it is, with other words at its end. */
  const resent = async (a: ReturnType<typeof app>) => {
    type(`${field().value} changed`);
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    return a.requests()[0]!.files;
  };

  it.each([
    ["the attached items and the mentions", { tree: true, byMention: true }, ["alpha.md-TEXT", "beta.md-TEXT"]],
    ["the attached items only", { tree: true, byMention: false }, ["alpha.md-TEXT"]],
    ["the mentions only", { tree: false, byMention: true }, ["beta.md-TEXT"]],
  ])("Regenerate sends %s of the message, and the copy has none attached", async (_what, how, files) => {
    const { a } = await answered(how);
    duplicate(a);
    expect(chips()).toEqual([]);
    expect(await regenerated(a)).toEqual(files);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it.each([
    ["the attached items and the mentions", { tree: true, byMention: true }, ["alpha.md-TEXT", "beta.md-TEXT"]],
    ["the attached items only", { tree: true, byMention: false }, ["alpha.md-TEXT"]],
    ["the mentions only", { tree: false, byMention: true }, ["beta.md-TEXT"]],
  ])("Edit and resend shows and sends %s of the message, and nothing stays attached", async (_what, how, files) => {
    const { a } = await answered(how);
    duplicate(a);
    button("Edit and resend");
    expect(chips()).toEqual(how.tree ? ["alpha.md"] : []);
    expect(pills()).toEqual(how.byMention ? ["@beta.md"] : []);
    expect(await resent(a)).toEqual(files);
    expect(chips()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
    // The message as edited is of the copy still: a second edit has them too.
    await a.answer();
    button("Edit and resend");
    expect(chips()).toEqual(how.tree ? ["alpha.md"] : []);
  });

  it("a chip taken out during the edit does not go; the × of the edit takes the others out", async () => {
    const { a } = await answered();
    duplicate(a);
    button("Edit and resend");
    button("Cancel editing");
    expect(chips()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
    button("Edit and resend");
    takeOut("alpha.md");
    expect(await resent(a)).toEqual(["beta.md-TEXT"]);
  });

  it("the edit left for another chat and back keeps its chips, and the other chat has none", async () => {
    const { a, source } = await answered();
    const copy = duplicate(a);
    button("Edit and resend");
    act(() => a.state.newChat());
    expect(chips()).toEqual([]);
    expect(a.state.aiDrafts.items(a.chats.draftIdOf(copy)!)).toEqual([]);
    act(() => a.chats.activateSession(copy));
    expect(chips()).toEqual(["alpha.md"]);
    button("Cancel editing");
    expect(chips()).toEqual([]);
    act(() => a.chats.activateSession(source));
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("a file attached in the copy stays after an edit of a message that had it", async () => {
    const { a } = await answered();
    duplicate(a);
    a.tree(ALPHA);
    button("Edit and resend");
    expect(await resent(a)).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
    expect(chips()).toEqual(["alpha.md"]);
    // The edited message went with the file of the copy: the next edit of it
    // does not take that one out either.
    await a.answer();
    button("Edit and resend");
    button("Cancel editing");
    expect(chips()).toEqual(["alpha.md"]);
  });

  it.each(["cancelled", "sent"])(
    "a file added again during the edit, with its chip there already, stays when the edit is %s",
    async (how) => {
      const { a } = await answered();
      duplicate(a);
      button("Edit and resend");
      expect(chips()).toEqual(["alpha.md"]);
      a.tree(ALPHA);
      a.tree(GAMMA);
      expect(chips()).toEqual(["alpha.md", "gamma.md"]);
      if (how === "cancelled") button("Cancel editing");
      else expect((await resent(a)).sort()).toEqual(["alpha.md-TEXT", "beta.md-TEXT", "gamma.md-TEXT"]);
      expect(chips()).toEqual(["alpha.md", "gamma.md"]);
      expect(pills()).toEqual([]);
    },
  );

  it("added again during the edit, it stays also when the chat is left and the edit cancelled later", async () => {
    const { a } = await answered();
    const copy = duplicate(a);
    button("Edit and resend");
    a.tree(ALPHA);
    act(() => a.state.newChat());
    act(() => a.chats.activateSession(copy));
    button("Cancel editing");
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("in the source, an edit does not bring back a file taken out since", async () => {
    const { a } = await answered();
    takeOut("alpha.md");
    button("Edit and resend");
    expect(chips()).toEqual([]);
    expect(pills()).toEqual(["@beta.md"]);
  });

  it.each(["deleted", "closed"])("the source %s after the copy changes nothing in it", async (how) => {
    const { a, source } = await answered();
    duplicate(a);
    act(() => (how === "deleted" ? a.state.deleteChat(source) : a.state.closeChat(source)));
    expect(await regenerated(a)).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
  });

  it("the copy of a copy has them too", async () => {
    const { a } = await answered();
    duplicate(a);
    duplicate(a);
    expect(await regenerated(a)).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
  });

  it("the copy closed, and opened from the history, has them too", async () => {
    const { a } = await answered();
    const copy = duplicate(a);
    act(() => a.state.closeChat(copy));
    act(() => a.state.openChatFromHistory(copy));
    button("Edit and resend");
    expect(chips()).toEqual(["alpha.md"]);
    button("Cancel editing");
    expect(await regenerated(a)).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
  });

  it("copied from the history with the source closed: the same files, in Regenerate and in an edit", async () => {
    const { a, source } = await answered();
    act(() => a.state.closeChat(source));
    duplicate(a, source);
    button("Edit and resend");
    expect(chips()).toEqual(["alpha.md"]);
    button("Cancel editing");
    expect(await regenerated(a)).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
  });

  it("copied from the history of an earlier run: no file, also one with the same name attached elsewhere", async () => {
    const { a: before, source } = await answered();
    const a = restart(before, source);
    a.tree(ALPHA);
    duplicate(a, source);
    expect(await regenerated(a)).toEqual([]);
  });

  it("copied while a reply runs and a message waits: the running one has its files, the other stays behind", async () => {
    const a = app({ held: true });
    const source = a.chats.activeId()!;
    a.tree(ALPHA);
    await a.reads[0]!.land();
    send("one");
    takeOut("alpha.md");
    mention("two ", "beta");
    enter();
    await settle();
    const copy = duplicate(a);
    expect(queue()).toEqual([]);
    // The file of the message that waits arrives while the copy is shown.
    await a.reads[1]!.land();
    expect(chips()).toEqual([]);
    button("Edit and resend");
    expect(chips()).toEqual(["alpha.md"]);
    expect(await resent(a)).toEqual(["alpha.md-TEXT"]);
    await a.answer(source);
    await settle();
    expect(a.requests(source).map(({ files }) => files)).toEqual([["alpha.md-TEXT"], ["beta.md-TEXT"]]);
    expect(a.requests(copy)).toHaveLength(1);
  });

  it("a long chat keeps only its last messages when closed, each still with its own files", async () => {
    setChatSessionsIndex({
      sessions: [{ id: "long", title: "Long", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }],
      activeId: "long",
    });
    setChatMessages(
      "long",
      Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }) as const),
    );
    const a = app();
    expect(a.chats.activeId()).toBe("long");
    mention("one ", "alpha");
    enter();
    await a.answer();
    expect(a.chats.activeStore().messages()).toHaveLength(202);
    act(() => a.state.closeChat("long"));
    act(() => a.state.openChatFromHistory("long"));
    expect(a.chats.activeStore().messages()).toHaveLength(200);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["alpha.md-TEXT"]);
  });
});

describe("a message from before the app started (review 2, F1)", () => {
  /** A message that went with alpha and beta from the tree, after a restart:
   *  only their ids are known. */
  async function started() {
    const before = app();
    before.tree(ALPHA);
    before.tree(BETA);
    send("one");
    await before.answer();
    const chat = before.chats.activeId()!;
    const a = restart(before, chat);
    act(() => a.state.openChatFromHistory(chat));
    return { a, chat };
  }
  const reopen = (a: ReturnType<typeof app>, chat: string): void => {
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
  };
  const LEAVE: [string, (a: ReturnType<typeof app>, chat: string) => void][] = [
    ["closed and opened", reopen],
    ["duplicated", (a, chat) => act(() => a.state.forkChat(chat))],
    ["duplicated from the history", (a, chat) => {
      act(() => a.state.closeChat(chat));
      act(() => a.state.forkChat(chat));
    }],
  ];

  it.each(LEAVE)("%s, and its file attached again: Regenerate sends it", async (_how, leave) => {
    const { a, chat } = await started();
    leave(a, chat);
    a.tree(ALPHA);
    a.tree(GAMMA);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it.each(LEAVE)("%s, and its file attached again: Edit and resend sends it", async (_how, leave) => {
    const { a, chat } = await started();
    leave(a, chat);
    a.tree(ALPHA);
    button("Edit and resend");
    expect(chips()).toEqual(["alpha.md"]);
    type("one changed");
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it.each(LEAVE.slice(0, 2))("%s with one of its files attached: the other one still goes when it is back", async (_how, leave) => {
    const { a, chat } = await started();
    a.tree(ALPHA);
    leave(a, chat);
    a.tree(BETA);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
  });

  it("a file attached when the chat closed, and taken out later, does not go", async () => {
    const { a, chat } = await started();
    a.tree(ALPHA);
    reopen(a, chat);
    takeOut("alpha.md");
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual([]);
  });
});

describe("the storage is full when the chat closes (review 2, F2)", () => {
  /** "one" went with alpha and is stored; what `then` does is not. Then the
   *  chat is closed and opened: "one" is what it has. */
  async function halfStored(then: (a: ReturnType<typeof app>) => void) {
    const a = app();
    const chat = a.chats.activeId()!;
    a.tree(ALPHA);
    send("one");
    await a.answer();
    takeOut("alpha.md");
    // The first message is stored by itself, a moment after its reply.
    await waitFor(() => expect(getChatMessages(chat)).toHaveLength(2));
    const real = localStorage;
    vi.stubGlobal(
      "localStorage",
      new Proxy(real, {
        get: (target, name) => {
          const value = Reflect.get(target, name) as unknown;
          if (name !== "setItem") return typeof value === "function" ? value.bind(target) : value;
          return (key: string, text: string) => {
            if (key.includes(chat)) throw new DOMException("full", "QuotaExceededError");
            target.setItem(key, text);
          };
        },
      }),
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    a.tree(BETA);
    then(a);
    await a.answer();
    act(() => a.state.aiContextItems().forEach(({ id }) => a.state.removeAiContext(id)));
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
    vi.unstubAllGlobals();
    expect(a.chats.activeStore().messages().map(({ content }) => content)).toEqual(["one", "ok"]);
    return a;
  }

  it.each<[string, (a: ReturnType<typeof app>) => void, string?]>([
    ["another message", () => send("two")],
    ["the same one, edited to other words", () => {
      button("Edit and resend");
      type("other words");
      enter();
    }],
    ["the same one, sent again with the same words and another file", () => {
      button("Edit and resend");
      later();
      enter();
    }],
    ["the same one, edited to other words with a newer text of its file", (a) => {
      takeOut("beta.md");
      a.tree(ALPHA, "newer-TEXT");
      button("Edit and resend");
      type("other words");
      enter();
    }, "newer-TEXT"],
  ])("the message that stayed does not get the file of what was lost: %s", async (_what, then, lost = "beta.md-TEXT") => {
    const a = await halfStored(then);
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(3));
    expect(a.requests()[1]!.files).toEqual([lost]);
    expect(a.requests()[2]).toEqual({ files: [], words: "one" });
  });

  it("a message longer than what is stored of it keeps its files", async () => {
    const a = app();
    const chat = a.chats.activeId()!;
    a.tree(ALPHA);
    send("word ".repeat(10_100));
    await a.answer();
    takeOut("alpha.md");
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
    expect(a.chats.activeStore().messages()[0]!.content).toContain("[truncated]");
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests().map(({ files }) => files)).toEqual([["alpha.md-TEXT"], ["alpha.md-TEXT"]]);
  });
});

describe("a file that is still being read", () => {
  it("goes with the message that waits, and not with the next one", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    enter();
    await a.reads[0]!.land();
    expect(chips()).toEqual([]);
    send("three");
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], ["alpha.md-TEXT"], []]);
  });

  it("each of two messages with the same file gets it, and nothing is left attached", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    enter();
    mention("three ", "alpha");
    enter();
    await a.reads[0]!.land();
    await a.reads[1]!.land();
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], ["alpha.md-TEXT"], ["alpha.md-TEXT"]]);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("mentioned again before it arrived, then sent: the second arrival is not attached", async () => {
    const a = app({ held: true });
    mention("", "alpha");
    type("");
    mention("one ", "alpha");
    enter();
    await a.reads[0]!.land();
    await a.reads[1]!.land();
    expect(chips()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("mentioned twice and taken out after the first arrival: the second is not attached", async () => {
    const a = app({ held: true });
    mention("", "alpha");
    type("");
    mention("", "alpha");
    await a.reads[0]!.land();
    expect(a.state.aiContextItems()).toHaveLength(1);
    type("words");
    expect(a.state.aiContextItems()).toEqual([]);
    await a.reads[1]!.land();
    expect(a.state.aiContextItems()).toEqual([]);
    expect(chips()).toEqual([]);
  });

  it("goes to the chat it was chosen in, also when another is on the screen", async () => {
    const a = app({ held: true });
    const first = a.chats.activeId()!;
    a.tree(ALPHA);
    act(() => a.state.newChat());
    await a.reads[0]!.land();
    expect(chips()).toEqual([]);
    send("in the second");
    await settle();
    expect(a.requests()[0]!.files).toEqual([]);
    act(() => a.chats.activateSession(first));
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("taken out of the text, and the chat left: it is not there on return", async () => {
    const a = app({ held: true });
    const first = a.chats.activeId()!;
    mention("", "alpha");
    type("words");
    act(() => a.state.newChat());
    await a.reads[0]!.land();
    act(() => a.chats.activateSession(first));
    expect(chips()).toEqual([]);
    enter();
    await settle();
    expect(a.requests()[0]).toEqual({ files: [], words: "words" });
  });

  it("a read that fails for a message leaves nothing that takes the file added later", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    enter();
    await a.reads[0]!.fail();
    a.tree(ALPHA);
    await a.reads[1]!.land();
    expect(chips()).toEqual(["alpha.md"]);
    // The message has it too, once the person sends it.
    await a.answer();
    expect(a.requests()).toHaveLength(1);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["alpha.md-TEXT"]);
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("Stop gives the message back, and the file arrives in the field with it", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    enter();
    button("Stop");
    await settle();
    await a.reads[0]!.land();
    expect(pills()).toEqual(["@alpha.md"]);
    later();
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it("closed with the message in the queue: the file is read again for the text that comes back", async () => {
    const a = app({ held: true });
    const first = a.chats.activeId()!;
    send("one");
    mention("two ", "alpha");
    enter();
    act(() => a.state.newChat());
    act(() => a.chats.closeSession(first));
    await a.reads[0]!.land();
    act(() => a.chats.openFromHistory(first));
    expect(pills()).toEqual(["@alpha.md"]);
    expect(a.reads).toHaveLength(2);
    await a.reads[1]!.land();
    enter();
    await waitFor(() => expect(a.requests(first)).toHaveLength(2));
    expect(a.requests(first)[1]!.files).toEqual(["alpha.md-TEXT"]);
  });

  it("the open file taken out of the context changes nothing in the messages that wait", async () => {
    const a = app({ held: true });
    act(() => {
      const pane = a.state.paneManager.activePane();
      pane.setSelectedFile({ name: "beta.md", path: "beta.md", kind: "file" });
      pane.setSelectedRootId("r");
      pane.setEditorContent("beta-TEXT");
    });
    send("one");
    mention("two ", "alpha");
    mention(field().value, "beta");
    enter();
    await a.reads[1]!.land();
    takeOut("beta.md");
    await a.reads[0]!.land();
    await a.answer();
    // Beta goes once, as the open document's text — the mention's read is
    // dropped while it is on the screen, and taking the chip out changes
    // nothing for the message that waits.
    expect(a.requests()[1]).toEqual({ files: ["beta-TEXT", "alpha.md-TEXT"], words: "two @alpha.md @beta.md" });
  });
});

describe("a message sent while its file is read (MRK-279)", () => {
  it("waits with nothing else running, says for what, and leaves with the file", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    await settle();
    expect(a.requests()).toEqual([]);
    expect(field().value).toBe("");
    expect(queue()).toEqual(["one @alpha.md"]);
    expect(waitingFiles()).toEqual([["alpha.md"]]);
    expect(screen.getByRole("status").textContent).toBe("Reading alpha.md");
    await a.reads[0]!.land();
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["alpha.md-TEXT"], words: "one @alpha.md" }]));
    expect(queue()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("the same with a file added from the tree, which stays attached", async () => {
    const a = app({ held: true });
    a.tree(ALPHA);
    send("one");
    await settle();
    expect(a.requests()).toEqual([]);
    await a.reads[0]!.land();
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["alpha.md-TEXT"], words: "one" }]));
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("a selection still being read goes with the message only, and one that is empty holds nothing", async () => {
    const a = app();
    const read = () => a.state.beginAiRead({ kind: "selection", label: "map.excalidraw:sel" });
    const first = read();
    send("one");
    expect(waitingFiles()).toEqual([["map.excalidraw:sel"]]);
    let attached: boolean | undefined;
    act(() => (attached = first.land({ id: "s", kind: "selection", label: "map · 1 el", content: "SCENE-TEXT" })));
    await a.answer();
    expect(a.requests()).toEqual([{ files: ["SCENE-TEXT"], words: "one" }]);
    expect(attached).toBe(false);
    expect(chips()).toEqual([]);
    const second = read();
    send("two");
    expect(a.requests()).toHaveLength(1);
    act(() => second.drop());
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: [], words: "two" });
  });

  it("its × takes it back: nothing is sent, and the file goes nowhere", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    button("Cancel queued message");
    await a.reads[0]!.land();
    expect(queue()).toEqual([]);
    expect(a.requests()).toEqual([]);
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("two reads that end in another order: the messages leave in the order they were sent", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    mention("two ", "beta");
    enter();
    send("three");
    await a.reads[1]!.land();
    expect(a.requests()).toEqual([]);
    expect(queue()).toEqual(["one @alpha.md", "two @beta.md", "three"]);
    await a.reads[0]!.land();
    await a.answer();
    await a.answer();
    await a.answer();
    expect(a.requests()).toEqual([
      { files: ["alpha.md-TEXT"], words: "one @alpha.md" },
      { files: ["beta.md-TEXT"], words: "two @beta.md" },
      { files: [], words: "three" },
    ]);
  });

  it("a read that fails holds the message, names the file, and the person sends it without it", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    mention(field().value, "beta");
    enter();
    send("two");
    await a.reads[1]!.land();
    await a.reads[0]!.fail();
    expect(a.requests()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe("Failed to read alpha.md");
    expect(queue()).toEqual(["one @alpha.md @beta.md", "two"]);
    button("Send anyway");
    await a.answer();
    await a.answer();
    expect(a.requests()).toEqual([
      { files: ["beta.md-TEXT"], words: "one @alpha.md @beta.md" },
      { files: [], words: "two" },
    ]);
  });

  it("a failed message taken back with its × lets the ones behind it go", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    send("two");
    await a.reads[0]!.fail();
    button("Cancel queued message");
    await waitFor(() => expect(a.requests()).toEqual([{ files: [], words: "two" }]));
  });

  it("a read of more than 10 s is a failure, and its late end changes nothing in the message", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    await vi.advanceTimersByTimeAsync(9_900);
    flush();
    expect(says()).toEqual(["Reading alpha.md"]);
    await vi.advanceTimersByTimeAsync(200);
    flush();
    expect(says()).toEqual(["Failed to read alpha.md"]);
    const landed = a.reads[0]!.land();
    await vi.advanceTimersByTimeAsync(10);
    await landed;
    expect(a.requests()).toEqual([]);
    expect(says()).toEqual(["Failed to read alpha.md"]);
    expect(a.state.aiContextItems()).toEqual([]);
    button("Send anyway");
    await vi.advanceTimersByTimeAsync(10);
    expect(a.requests()).toEqual([{ files: [], words: "one @alpha.md" }]);
  });

  it("a file that failed before the send is read again, and the message waits for it", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    await a.reads[0]!.fail();
    enter();
    await settle();
    expect(a.requests()).toEqual([]);
    expect(a.reads).toHaveLength(2);
    await a.reads[1]!.land();
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["alpha.md-TEXT"], words: "one @alpha.md" }]));
  });

  it("Stop gives back a message with a failed file, and the next send reads the file again", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    enter();
    await a.reads[0]!.fail();
    button("Stop");
    await settle();
    expect(queue()).toEqual([]);
    expect(pills()).toEqual(["@alpha.md"]);
    later();
    enter();
    await a.reads[1]!.land();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT"], words: "two @alpha.md" });
  });

  it("an edit of a sent message waits too, and the conversation changes only when it leaves", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    button("Edit and resend");
    mention("other ", "alpha");
    enter();
    await settle();
    const said = () => a.chats.activeStore().messages().map(({ content }) => content);
    expect(said()).toEqual(["one", "ok"]);
    expect(queue()).toEqual(["other @alpha.md"]);
    await a.reads[0]!.land();
    await a.answer();
    expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT"], words: "other @alpha.md" });
    expect(said()).toEqual(["other @alpha.md", "ok"]);
  });

  it("an edit whose message is gone when it could leave comes back to the field", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    send("two");
    await a.answer();
    button("Edit and resend", 1);
    mention("other ", "alpha");
    enter();
    act(() => a.chats.activeStore().restoreCheckpoint(1));
    await a.reads[0]!.land();
    expect(field().value).toBe("other @alpha.md ");
    expect(queue()).toEqual([]);
    expect(a.requests()).toHaveLength(2);
    expect(a.state.aiContextItems().map(({ path }) => path)).toEqual(["alpha.md"]);
  });

  describe("and then", () => {
    async function waitingFirst() {
      const a = app({ held: true });
      const chat = a.chats.activeId()!;
      mention("one ", "alpha");
      enter();
      await settle();
      return { a, chat };
    }

    it("another chat on the screen: it leaves in its own, with the file", async () => {
      const { a, chat } = await waitingFirst();
      act(() => a.state.newChat());
      expect(queue()).toEqual([]);
      await a.reads[0]!.land();
      await waitFor(() => expect(a.requests(chat)).toEqual([{ files: ["alpha.md-TEXT"], words: "one @alpha.md" }]));
      expect(a.requests()).toEqual([]);
      expect(chips()).toEqual([]);
    });

    it("the chat closed: nothing is sent, and the history gives the words and the file back", async () => {
      const { a, chat } = await waitingFirst();
      act(() => a.state.closeChat(chat));
      await a.reads[0]!.land();
      expect(a.requests(chat)).toEqual([]);
      act(() => a.state.openChatFromHistory(chat));
      expect(field().value).toBe("one @alpha.md ");
      await a.reads[1]?.land();
      expect(a.state.aiContextItems()).toHaveLength(1);
      later();
      enter();
      await waitFor(() => expect(a.requests(chat)).toEqual([{ files: ["alpha.md-TEXT"], words: "one @alpha.md" }]));
    });

    it("the chat duplicated: the copy has no message and no file, and the source sends its own", async () => {
      const { a, chat } = await waitingFirst();
      act(() => a.state.forkChat(chat));
      const copy = a.chats.activeId()!;
      expect(copy).not.toBe(chat);
      expect(queue()).toEqual([]);
      await a.reads[0]!.land();
      await waitFor(() => expect(a.requests(chat)).toHaveLength(1));
      expect(a.requests(chat)[0]!.files).toEqual(["alpha.md-TEXT"]);
      expect(a.requests(copy)).toEqual([]);
      expect(chips()).toEqual([]);
    });

    it("the chat deleted: nothing is sent, and the file goes nowhere", async () => {
      const { a, chat } = await waitingFirst();
      const wire = a.chats.draftIdOf(chat)!;
      act(() => a.state.deleteChat(chat));
      await a.reads[0]!.land();
      expect(a.requests()).toEqual([]);
      expect(a.state.aiDrafts.items(wire)).toEqual([]);
      expect(chips()).toEqual([]);
    });

    it("the folder closed, or the file renamed: a read that ends well goes, one that fails is told", async () => {
      const { a } = await waitingFirst();
      act(() => a.state.removeRoot("r"));
      act(() => a.state.rewriteTabPaths("r", "alpha.md", "renamed.md"));
      await a.reads[0]!.fail();
      expect(says()).toEqual(["Failed to read renamed.md"]);
      expect(a.requests()).toEqual([]);
    });
  });
});

describe("the document that was open when the message was sent (MRK-279)", () => {
  /** "one" runs, and "two" waits with doc.md, open when it was sent. */
  function waitingWithDocument(options?: Parameters<typeof app>[0]) {
    const a = app(options);
    a.open("doc.md");
    send("one");
    send("two");
    return a;
  }

  it("closed since: its text of the disk goes, and not the document that is open now", async () => {
    const a = waitingWithDocument();
    a.closeDocuments();
    a.open("private.md");
    a.disk.set("doc.md", "disk-TEXT");
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["disk-TEXT"], words: "two" });
  });

  it("in another tab, not saved: the text of the tab goes", async () => {
    const a = waitingWithDocument();
    a.edit("unsaved-TEXT");
    a.open("other.md");
    a.disk.set("doc.md", "disk-TEXT");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["unsaved-TEXT"]);
  });

  it("renamed: it is the same document, and the text of the screen goes", async () => {
    const a = waitingWithDocument();
    act(() => a.state.rewriteTabPaths("r", "doc.md", "renamed.md"));
    a.edit("after-TEXT");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["after-TEXT"]);
  });

  it("gone from the disk: the message stays and says so, and goes without it when the person wants", async () => {
    const a = waitingWithDocument();
    a.closeDocuments();
    a.open("private.md");
    await a.answer();
    await settle();
    expect(a.requests()).toHaveLength(1);
    expect(says()).toEqual(["Failed to read doc.md"]);
    button("Send anyway");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: [], words: "two" });
  });

  it("read from the disk again when another turn ran before the message left", async () => {
    const a = waitingWithDocument();
    let arrive = (_text: string) => {};
    a.disk.set("doc.md", new Promise((resolve) => (arrive = resolve)));
    a.closeDocuments();
    await a.answer();
    expect(says()).toEqual(["Reading doc.md"]);
    button("Regenerate");
    arrive("old-TEXT");
    await settle();
    a.disk.set("doc.md", "new-TEXT");
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(3));
    expect(a.requests()[2]).toEqual({ files: ["new-TEXT"], words: "two" });
  });

  it("taken out of the context before the send: it does not go, also when another one is opened", async () => {
    const a = app();
    a.open("doc.md");
    takeOut("doc.md");
    send("one");
    send("two");
    expect(waitingFiles()).toEqual([[]]);
    a.open("private.md");
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], []]);
  });

  it("a mention of the open document that cannot be read does not hold the message", async () => {
    const a = app({ held: true });
    a.open("alpha.md", "screen-TEXT");
    mention("one ", "alpha");
    enter();
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["screen-TEXT"], words: "one @alpha.md" }]));
    await a.reads[0]!.land();
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("a mention of the open document while it is empty: its one chip says that the read failed", async () => {
    const a = app({ held: true });
    a.open("alpha.md", "");
    mention("one ", "alpha");
    enter();
    expect(waitingFiles()).toEqual([["alpha.md"]]);
    expect(says()).toEqual(["Reading alpha.md"]);
    await a.reads[0]!.fail();
    expect(says()).toEqual(["Failed to read alpha.md"]);
    button("Send anyway");
    await waitFor(() => expect(a.requests()).toEqual([{ files: [], words: "one @alpha.md" }]));
  });
});

describe("the files on the row of a waiting message (MRK-281)", () => {
  const remove = (file: string) => screen.getByRole("button", { name: `Remove ${file} from the message` });

  it("each one leaves by its own ×, and the others go", async () => {
    const a = app();
    a.open("doc.md");
    a.tree(ALPHA);
    send("one");
    mention("two ", "beta");
    enter();
    send("three");
    expect(waitingFiles()).toEqual([["doc.md", "alpha.md", "beta.md"], ["doc.md", "alpha.md"]]);
    act(() => fireEvent.click(screen.getAllByRole("button", { name: "Remove doc.md from the message" })[0]!));
    act(() => fireEvent.click(remove("beta.md")));
    expect(waitingFiles()).toEqual([["alpha.md"], ["doc.md", "alpha.md"]]);
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([
      ["doc.md-TEXT", "alpha.md-TEXT"],
      ["alpha.md-TEXT"],
      ["doc.md-TEXT", "alpha.md-TEXT"],
    ]);
  });

  it("the × of the field changes nothing in the messages that wait, also for the open document", async () => {
    const a = app();
    a.open("doc.md");
    a.tree(ALPHA);
    send("one");
    send("two");
    takeOut("doc.md");
    takeOut("alpha.md");
    expect(chips()).toEqual([]);
    expect(waitingFiles()).toEqual([["doc.md", "alpha.md"]]);
    send("three");
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files).slice(1)).toEqual([["doc.md-TEXT", "alpha.md-TEXT"], []]);
  });

  it("the open document that is mentioned too has one chip, and its × takes both out", async () => {
    const a = app();
    a.open("alpha.md");
    send("one");
    mention("two ", "alpha");
    enter();
    expect(waitingFiles()).toEqual([["alpha.md"]]);
    act(() => fireEvent.click(remove("alpha.md")));
    await a.answer();
    expect(a.requests()[1]).toEqual({ files: [], words: "two @alpha.md" });
  });

  it("the × of a file still being read lets the message go without it", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    act(() => fireEvent.click(remove("alpha.md")));
    await waitFor(() => expect(a.requests()).toEqual([{ files: [], words: "one @alpha.md" }]));
    await a.reads[0]!.land();
    expect(a.state.aiContextItems()).toEqual([]);
  });

  it("the keyboard goes on to the next file, then to the field, and never to the × of the message", () => {
    const a = app();
    a.tree(ALPHA);
    a.tree(BETA);
    send("one");
    send("two");
    remove("alpha.md").focus();
    act(() => fireEvent.click(remove("alpha.md")));
    expect(document.activeElement).toBe(remove("beta.md"));
    act(() => fireEvent.click(remove("beta.md")));
    expect(document.activeElement).toBe(field());
    expect(queue()).toEqual(["two"]);
    const cancel = screen.getByRole("button", { name: "Cancel queued message" });
    cancel.focus();
    act(() => fireEvent.click(cancel));
    expect(document.activeElement).toBe(field());
  });

  it("the keyboard goes to \"Send anyway\" when no file is left but what it is for", async () => {
    const a = app({ held: true });
    send("one");
    mention("two ", "alpha");
    mention(field().value, "beta");
    enter();
    await a.reads[0]!.fail();
    // The one that is gone was the first: the next file, and not the message.
    remove("beta.md").focus();
    act(() => fireEvent.click(remove("beta.md")));
    expect(document.activeElement).toBe(remove("alpha.md"));
    const anyway = screen.getByRole("button", { name: "Send anyway" });
    anyway.focus();
    act(() => fireEvent.click(anyway));
    expect(queue()).toEqual(["two @alpha.md @beta.md"]);
    expect(document.activeElement).toBe(field());
  });

  it("the words fit several files and a folder, in each language", async () => {
    const a = app({ held: true });
    const folder = a.state.beginAiRead({ kind: "folder", label: "notes/", path: "notes", rootId: "r" });
    a.tree(ALPHA);
    send("one");
    onTestFinished(() => act(() => switchLocale("en")));
    const inEach = () =>
      (["en", "pt-BR", "es"] as const).map((locale) => {
        act(() => switchLocale(locale));
        return says()[0];
      });
    expect(inEach()).toEqual(["Reading notes/, alpha.md", "Lendo notes/, alpha.md", "Leyendo notes/, alpha.md"]);
    act(() => folder.fail());
    await a.reads[0]!.fail();
    expect(inEach()).toEqual([
      "Failed to read notes/, alpha.md",
      "Falha ao ler notes/, alpha.md",
      "Error al leer notes/, alpha.md",
    ]);
  });

  it("the names of the × are in the language of the app", () => {
    const a = app();
    a.tree(ALPHA);
    send("one");
    send("two");
    onTestFinished(() => act(() => switchLocale("en")));
    const names = (["pt-BR", "es"] as const).map((locale) => {
      act(() => switchLocale(locale));
      return document.querySelector(".ai-queued-file button")!.getAttribute("aria-label");
    });
    expect(names).toEqual(["Remover alpha.md da mensagem", "Quitar alpha.md del mensaje"]);
  });
});

describe("each read has its own mark (MRK-283)", () => {
  it("the first read of a file fails and the second works: the file goes to the second message", async () => {
    const a = app({ held: true });
    send("zero");
    mention("one ", "alpha");
    enter();
    mention("two ", "alpha");
    enter();
    await a.reads[0]!.fail();
    await a.reads[1]!.land("second-TEXT");
    await a.answer();
    expect(says()).toEqual(["Failed to read alpha.md"]);
    button("Send anyway");
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], [], ["second-TEXT"]]);
  });

  it("the second read ends first: each message gets the text of its own", async () => {
    const a = app({ held: true });
    send("zero");
    mention("one ", "alpha");
    enter();
    mention("two ", "alpha");
    enter();
    await a.reads[1]!.land("second-TEXT");
    await a.reads[0]!.land("first-TEXT");
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ files }) => files)).toEqual([[], ["first-TEXT"], ["second-TEXT"]]);
  });

  it("a file added from the tree does not take the read of a mention that waits", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    a.tree(ALPHA);
    await a.reads[1]!.land("tree-TEXT");
    expect(a.requests()).toEqual([]);
    expect(chips()).toEqual(["alpha.md"]);
    await a.reads[0]!.land("mention-TEXT");
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["mention-TEXT"], words: "one @alpha.md" }]));
  });
});

describe("a file added with no chat open (review 1, F1)", () => {
  /** The Outline is open, and the last chat was closed. */
  function withoutChat() {
    const a = app({ held: true });
    act(() => a.state.openSpecial("toc"));
    act(() => a.state.closeChat(a.chats.activeId()!));
    expect(a.chats.activeId()).toBeNull();
    return a;
  }

  it.each([
    ["a file", { kind: "file", label: "alpha.md", path: "alpha.md", rootId: "r" }],
    ["a PDF", { kind: "file", label: "paper.pdf", path: "paper.pdf", rootId: "r" }],
    ["a folder", { kind: "folder", label: "notes/", path: "notes", rootId: "r" }],
    ["the selection of a drawing", { kind: "selection", label: "map.excalidraw", path: "map.excalidraw" }],
  ] as const)("%s: the chat that opens holds its message, and the file goes with it", async (_what, file) => {
    const a = withoutChat();
    const read = a.state.beginAiRead(file);
    act(() => a.state.focusAiComposer());
    const chat = a.chats.activeId()!;
    send("one");
    await settle();
    expect(a.requests()).toEqual([]);
    expect(waitingFiles()).toEqual([[file.label]]);
    act(() => void read.land({ ...file, id: "x", content: "FILE-TEXT" }));
    await waitFor(() => expect(a.requests(chat)).toEqual([{ files: ["FILE-TEXT"], words: "one" }]));
    // A selection goes with one message; a file stays in its chat.
    expect(chips()).toEqual(file.kind === "selection" ? [] : [file.label]);
  });

  it("a selection of a text opens the chat at once, and goes", async () => {
    const a = withoutChat();
    act(() => a.state.addSelectionToContext({ from: 0, to: 3, text: "SELECTED-TEXT" }));
    act(() => a.state.focusAiComposer());
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["SELECTED-TEXT"]);
  });

  it("another chat on the screen when the read ends: the message leaves in its own, and only there is the file", async () => {
    const a = withoutChat();
    a.tree(ALPHA);
    act(() => a.state.focusAiComposer());
    const chat = a.chats.activeId()!;
    send("one");
    act(() => a.state.newChat());
    await a.reads[0]!.land();
    await waitFor(() => expect(a.requests(chat)).toEqual([{ files: ["alpha.md-TEXT"], words: "one" }]));
    expect(chips()).toEqual([]);
    act(() => a.chats.activateSession(chat));
    expect(chips()).toEqual(["alpha.md"]);
  });

  it("the chat closed, or deleted: nothing is sent, and the file is only where it was asked for", async () => {
    const a = withoutChat();
    a.tree(ALPHA);
    act(() => a.state.focusAiComposer());
    const chat = a.chats.activeId()!;
    send("one");
    act(() => a.state.newChat());
    act(() => a.state.closeChat(chat));
    await a.reads[0]!.land();
    expect(a.requests(chat)).toEqual([]);
    expect(chips()).toEqual([]);
    act(() => a.state.openChatFromHistory(chat));
    expect(field().value).toBe("one");
    expect(chips()).toEqual(["alpha.md"]);

    const b = withoutChat();
    b.tree(ALPHA);
    act(() => b.state.focusAiComposer());
    const gone = b.chats.activeId()!;
    act(() => b.state.newChat());
    act(() => b.state.deleteChat(gone));
    await b.reads[0]!.land();
    expect(b.state.aiContextItems()).toEqual([]);
  });

  it("Stop gives the message back, and the file arrives in the same chat", async () => {
    const a = withoutChat();
    a.tree(ALPHA);
    act(() => a.state.focusAiComposer());
    await settle();
    // The file is read still: a first message waits for it, and a second one.
    send("one");
    await a.reads[0]!.land();
    a.tree(BETA);
    send("two");
    button("Stop");
    await settle();
    expect(field().value).toBe("two");
    await a.reads[1]!.land();
    expect(chips()).toEqual(["alpha.md", "beta.md"]);
  });

  it("read before any chat opens: one opens for it, and a read with nothing opens none", async () => {
    const a = withoutChat();
    const empty = a.state.beginAiRead({ kind: "selection", label: "map.excalidraw" });
    act(() => empty.drop());
    expect(a.chats.sessions()).toEqual([]);
    a.tree(ALPHA);
    await a.reads[0]!.land();
    expect(a.chats.sessions()).toHaveLength(1);
    expect(a.state.aiContextItems().map(({ path }) => path)).toEqual(["alpha.md"]);
  });
});

describe("a draft saved while its message waits (review 1, F2)", () => {
  const DRAFT = "scratch://Untitled-1.md";
  const tabOf = (a: ReturnType<typeof app>, path: string) =>
    a.state.paneManager.activePane().tabs.tabs().find((tab) => tab.filePath === path)!;
  function waitingWithDraft() {
    const a = app();
    a.open(DRAFT, "draft-TEXT", "__scratch__");
    send("one");
    send("two");
    return a;
  }
  /** What the desktop does: the text is on the disk, the file opens in the
   *  place of the draft, and the tab of the draft closes. */
  function save(a: ReturnType<typeof app>, { shown = true, path = "notes.md", root = "/w" } = {}): void {
    const draft = tabOf(a, DRAFT);
    act(() => a.state.noteDraftSaved(draft, `/w/${path}`));
    a.disk.set(path, "saved-TEXT");
    if (!shown) return;
    a.open(path, "saved-TEXT", root);
    act(() => a.state.paneManager.activePane().tabs.closeTab(draft.id));
  }

  it("the message leaves with the text of the saved file, as it is on the screen", async () => {
    const a = waitingWithDraft();
    save(a);
    a.edit("more-TEXT");
    await a.answer();
    expect(a.requests()[1]).toEqual({ files: ["more-TEXT"], words: "two" });
  });

  it("the file opened in a folder above its own is the same document", async () => {
    const a = waitingWithDraft();
    const draft = tabOf(a, DRAFT);
    act(() => a.state.noteDraftSaved(draft, "C:\\w\\deep\\notes.md"));
    a.open("deep/notes.md", "screen-TEXT", "C:/w");
    act(() => a.state.paneManager.activePane().tabs.closeTab(draft.id));
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["screen-TEXT"]);
  });

  it("a file that the app does not show: the draft stays open and its text goes; closed, the file is read", async () => {
    const a = waitingWithDraft();
    save(a, { shown: false });
    a.edit("draft-later-TEXT");
    send("three");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["later-TEXT"]);
    a.closeDocuments();
    a.open("private.md", "private-TEXT");
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(3));
    // Sent from the draft after its save: the file has the text of it now.
    expect(a.requests()[2]).toEqual({ files: ["saved-TEXT"], words: "three" });
  });

  it("sent from a draft that stayed open after its save: the text of the draft goes, not of the file beside it", async () => {
    const a = app();
    a.open(DRAFT, "draft-TEXT", "__scratch__");
    act(() => a.state.noteDraftSaved(tabOf(a, DRAFT), "/w/notes.md"));
    a.edit("newer-TEXT");
    send("one");
    send("two");
    a.open("notes.md", "older-TEXT", "/w");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["newer-TEXT"]);
  });

  it("closed after the save: the saved file is read, also with no folder open for it", async () => {
    const a = waitingWithDraft();
    save(a);
    a.closeDocuments();
    a.open("private.md", "private-TEXT");
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["saved-TEXT"], words: "two" });
    expect(a.asked).toEqual([{ path: "notes.md", rootId: "/w", saved: true }]);
  });

  it("saved twice, or saved and then renamed: the last place counts", async () => {
    const a = waitingWithDraft();
    save(a, { shown: false });
    save(a, { path: "second.md" });
    act(() => a.state.rewriteTabPaths("/w", "second.md", "third.md"));
    a.edit("third-TEXT");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["third-TEXT"]);
  });

  it("another chat on the screen: the message leaves in its own with the saved text", async () => {
    const a = waitingWithDraft();
    const chat = a.chats.activeId()!;
    act(() => a.state.newChat());
    save(a);
    await a.answer(chat);
    await waitFor(() => expect(a.requests(chat)).toHaveLength(2));
    expect(a.requests(chat)[1]).toEqual({ files: ["saved-TEXT"], words: "two" });
  });

  it.each(["the chat closed", "Stop"])("%s: nothing is sent, and the words come back", async (how) => {
    const a = waitingWithDraft();
    const chat = a.chats.activeId()!;
    save(a);
    if (how === "Stop") button("Stop");
    else {
      act(() => a.state.closeChat(chat));
      act(() => a.state.openChatFromHistory(chat));
    }
    await settle();
    expect(field().value).toBe("two");
    expect(a.requests(chat)).toHaveLength(1);
  });
});

describe("only the document of the message goes (review 1, F3)", () => {
  /** "two" waits with doc.md of the folder "r", which is closed now. */
  function closedDocument() {
    const a = app();
    a.open("doc.md", "mine-TEXT");
    send("one");
    send("two");
    a.closeDocuments();
    a.disk.set("doc.md", "disk-TEXT");
    return a;
  }
  const sentSecond = async (a: ReturnType<typeof app>) => {
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    return a.requests()[1]!.files;
  };

  it("the same path in another folder is another document", async () => {
    const a = closedDocument();
    a.open("doc.md", "other-TEXT", "q");
    expect(await sentSecond(a)).toEqual(["disk-TEXT"]);
    expect(a.asked).toEqual([{ path: "doc.md", rootId: "r" }]);
  });

  it("the same path in another folder, in a tab behind", async () => {
    const a = closedDocument();
    a.open("doc.md", "other-TEXT", "q");
    a.open("front.md", "front-TEXT", "q");
    expect(await sentSecond(a)).toEqual(["disk-TEXT"]);
  });

  it("the same folder path and file, open through a folder above", async () => {
    const a = app();
    a.open("doc.md", "mine-TEXT", "/w/in");
    send("one");
    send("two");
    a.closeDocuments();
    a.open("in/doc.md", "above-TEXT", "/w");
    expect(await sentSecond(a)).toEqual(["above-TEXT"]);
  });

  it("opened again and still loading: the pane has the text of another document yet", async () => {
    const a = closedDocument();
    const pane = a.state.paneManager.activePane();
    a.open("doc.md", "before-TEXT");
    act(() => pane.setLoading(true));
    expect(await sentSecond(a)).toEqual(["disk-TEXT"]);
  });

  it.each(["active", "in the background"])("a tab that was not read yet, %s, has no text to send", async (where) => {
    const a = closedDocument();
    const pane = a.state.paneManager.activePane();
    a.open("doc.md", "unread-TEXT");
    const { id } = pane.tabs.getActiveTab()!;
    if (where !== "active") a.open("front.md");
    act(() => pane.tabs.markTabNeedsLoad(id));
    expect(await sentSecond(a)).toEqual(["disk-TEXT"]);
  });

  it("a drawing is not a document: nothing of it is on the row, nor sent", async () => {
    const a = app();
    a.open("map.excalidraw", "SCENE-TEXT");
    send("one");
    send("two");
    expect(waitingFiles()).toEqual([[]]);
    expect(await sentSecond(a)).toEqual([]);
  });

  it("the document attached too, and renamed while the message waits, goes once", async () => {
    const a = app();
    a.open("alpha.md", "old-TEXT");
    a.tree(ALPHA, "attached-TEXT");
    send("one");
    send("two");
    act(() => a.state.rewriteTabPaths("r", "alpha.md", "renamed.md"));
    a.edit("new-TEXT");
    expect(await sentSecond(a)).toEqual(["new-TEXT"]);
  });

  it("a read of a file that fails does not hide a good one of the same file", async () => {
    const a = app({ held: true });
    a.tree(ALPHA);
    a.tree(ALPHA);
    send("one");
    await a.reads[0]!.fail();
    expect(says()).toEqual(["Reading alpha.md"]);
    await a.reads[1]!.land("good-TEXT");
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["good-TEXT"], words: "one" }]));
  });

  it("an edit goes before the messages that wait: at once when it is ready", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    mention("later ", "alpha");
    enter();
    button("Edit and resend");
    type("one changed");
    enter();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.words).toBe("one changed");
    expect(queue()).toEqual(["later @alpha.md"]);
  });

  it("an edit with no provider says so, stays open, and leaves the messages that wait alone", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    mention("later ", "alpha");
    enter();
    button("Edit and resend");
    type("one changed");
    a.disconnect();
    enter();
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("No AI provider configured");
    expect(field().value).toBe("one changed");
    expect(document.querySelector(".ai-editing-bar")).not.toBeNull();
    expect(queue()).toEqual(["later @alpha.md"]);
  });

  it("an edit goes before the messages that wait: also when it waits for its own file", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    mention("later ", "alpha");
    enter();
    button("Edit and resend");
    mention("changed ", "beta");
    enter();
    expect(queue()).toEqual(["changed @beta.md", "later @alpha.md"]);
    await a.reads[0]!.land();
    expect(a.requests()).toHaveLength(1);
    await a.reads[1]!.land();
    await a.answer();
    await a.answer();
    expect(a.requests().slice(1).map(({ words }) => words)).toEqual(["changed @beta.md", "later @alpha.md"]);
  });
});

describe("an edit that waited and did not leave (review 1, F4)", () => {
  const isEditing = () => document.querySelector(".ai-editing-bar") !== null;
  const said = (a: ReturnType<typeof app>) => a.chats.activeStore().messages().map(({ content }) => content);
  async function waitingEdit({ copied = false } = {}) {
    const a = app({ held: true });
    if (copied) {
      a.tree(GAMMA);
      await a.reads[0]!.land();
    }
    send("one");
    await a.answer();
    if (copied) act(() => a.state.forkChat(a.chats.activeId()!));
    type("my draft");
    button("Edit and resend");
    mention("other ", "alpha");
    enter();
    await settle();
    expect(field().value).toBe("my draft");
    expect(queue()).toEqual(["other @alpha.md"]);
    return { a, chat: a.chats.activeId()! };
  }

  it.each(["on the screen", "behind another"])("the chat closed %s: it opens with the edit, which replaces the message", async (where) => {
    const { a, chat } = await waitingEdit();
    if (where !== "on the screen") act(() => a.state.newChat());
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
    expect(field().value.trim()).toBe("other @alpha.md");
    expect(isEditing()).toBe(true);
    for (const read of a.reads) await read.land();
    later();
    enter();
    await a.answer(chat);
    expect(said(a)).toEqual(["other @alpha.md", "ok"]);
    expect(a.requests(chat)[1]!.files).toEqual(["alpha.md-TEXT"]);
    // The draft behind the edit has the field again.
    expect(field().value).toBe("my draft");
    expect(isEditing()).toBe(false);
  });

  it("in a duplicated chat it has the attached files of its message, which leave with it", async () => {
    const { a, chat } = await waitingEdit({ copied: true });
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
    expect(isEditing()).toBe(true);
    expect(chips()).toEqual(["gamma.md"]);
    button("Cancel editing");
    expect(chips()).toEqual([]);
    expect(field().value).toBe("my draft");
  });

  it("Stop during another reply gives the edit back too, and a message behind it as a draft", async () => {
    const { a } = await waitingEdit();
    type("");
    send("two");
    button("Regenerate");
    button("Stop");
    await settle();
    expect(isEditing()).toBe(true);
    expect(field().value.trim()).toBe("other @alpha.md");
    button("Cancel editing");
    expect(field().value).toBe("two");
  });
});

describe("a message that said it failed never leaves without the person (review 2, F1)", () => {
  async function failed() {
    const a = app();
    a.open("doc.md", "v1-TEXT");
    send("one");
    send("two");
    a.closeDocuments();
    await a.answer();
    await settle();
    expect(says()).toEqual(["Failed to read doc.md"]);
    expect(sendButtons().map((one) => one.textContent)).toEqual(["Send anyway"]);
    return a;
  }
  const isHeld = async (a: ReturnType<typeof app>, chat?: string) => {
    await settle();
    expect(a.requests(chat)).toHaveLength(1);
  };

  it("its document open again: the row says ready and Send, and one press sends the text of then", async () => {
    const a = await failed();
    send("three");
    a.open("private.md", "private-TEXT");
    await isHeld(a);
    expect(says()).toEqual(["Failed to read doc.md"]);
    a.open("doc.md", "back-TEXT");
    await isHeld(a);
    expect(says()).toEqual([]);
    expect(fileStates()[0]).toBe("ready");
    expect(queue()).toEqual(["two", "three"]);
    // Changed since, by the person or on the disk.
    a.edit("newer-TEXT");
    pressSend("Send");
    await a.answer();
    await a.answer();
    expect(a.requests().slice(1)).toEqual([
      { files: ["newer-TEXT"], words: "two" },
      { files: [], words: "three" },
    ]);
  });

  it("its document open again, and another message sent: both wait for the press", async () => {
    const a = await failed();
    a.open("doc.md", "back-TEXT");
    send("three");
    await isHeld(a);
    expect(queue()).toEqual(["two", "three"]);
    pressSend("Send");
    await a.answer();
    await a.answer();
    expect(a.requests().slice(1).map(({ words }) => words)).toEqual(["two", "three"]);
  });

  it("the document gets its text before its mention fails: the message goes, with that text", async () => {
    const a = app({ held: true });
    a.open("alpha.md", "");
    mention("one ", "alpha");
    enter();
    a.edit("typed-TEXT");
    await a.reads[0]!.fail();
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["typed-TEXT"]);
    expect(queue()).toEqual([]);
  });

  it("that document is empty again when its turn comes: the row says that the read failed", async () => {
    const a = app({ held: true });
    send("one");
    a.open("alpha.md", "");
    mention("two ", "alpha");
    enter();
    a.edit("typed-TEXT");
    await a.reads[0]!.fail();
    expect(says()).toEqual([]);
    a.edit("");
    await a.answer();
    await isHeld(a);
    expect(says()).toEqual(["Failed to read alpha.md"]);
    // It said that it failed, so a new text waits for the press.
    a.edit("again-TEXT");
    await isHeld(a);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["again-TEXT"]);
  });

  it("another file failed before Enter, with a document open: the message waits and says so", async () => {
    const a = app({ held: true });
    a.open("alpha.md", "alpha-TEXT");
    mention("one ", "beta");
    await a.reads[0]!.fail();
    // Enter reads it once more.
    enter();
    await a.reads[1]!.fail();
    await settle();
    expect(a.requests()).toEqual([]);
    expect(says()).toEqual(["Failed to read beta.md"]);
  });

  it("the words of the button are the ones of the field, in each language", async () => {
    const a = await failed();
    a.open("doc.md", "back-TEXT");
    onTestFinished(() => act(() => switchLocale("en")));
    const words = (["en", "pt-BR", "es"] as const).map((locale) => {
      act(() => switchLocale(locale));
      return sendButtons()[0]!.textContent;
    });
    expect(words).toEqual(["Send", "Enviar", "Enviar"]);
  });

  it("opened, and closed again before the press: it says that it failed again", async () => {
    const a = await failed();
    a.open("doc.md", "back-TEXT");
    expect(says()).toEqual([]);
    a.closeDocuments();
    await isHeld(a);
    expect(says()).toEqual(["Failed to read doc.md"]);
    expect(fileStates()).toEqual(["failed"]);
    pressSend("Send anyway");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: [], words: "two" });
  });

  it("opened empty, or not read yet: it is not ready", async () => {
    const a = await failed();
    const pane = a.state.paneManager.activePane();
    a.open("doc.md", "");
    await isHeld(a);
    expect(says()).toEqual(["Failed to read doc.md"]);
    expect(fileStates()).toEqual(["failed"]);
    a.edit("typed-TEXT");
    expect(fileStates()).toEqual(["ready"]);
    act(() => {
      pane.setLoading(true);
      pane.setSavedContent("typed-TEXT");
    });
    expect(fileStates()).toEqual(["failed"]);
  });

  it("opened again and renamed: the press sends it, with its new name", async () => {
    const a = await failed();
    a.open("doc.md", "back-TEXT");
    act(() => a.state.rewriteTabPaths("r", "doc.md", "renamed.md"));
    await isHeld(a);
    expect(fileStates()).toEqual(["ready"]);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["back-TEXT"]);
  });

  it("closed after the press, while a reply runs: the disk is read again", async () => {
    const a = await failed();
    a.open("doc.md", "back-TEXT");
    button("Regenerate");
    pressSend("Send");
    a.closeDocuments();
    a.disk.set("doc.md", "disk-TEXT");
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(3));
    expect(a.requests()[2]).toEqual({ files: ["disk-TEXT"], words: "two" });
  });

  it("behind another chat it stays there, and the person sends it", async () => {
    const a = await failed();
    const chat = a.chats.activeId()!;
    act(() => a.state.newChat());
    a.open("doc.md", "back-TEXT");
    await isHeld(a, chat);
    act(() => a.chats.activateSession(chat));
    pressSend("Send");
    await waitFor(() => expect(a.requests(chat)).toHaveLength(2));
    expect(a.requests(chat)[1]!.files).toEqual(["back-TEXT"]);
  });

  it("two messages that failed with the same document: each one waits for its own press", async () => {
    const a = app({ held: true });
    a.open("alpha.md", "");
    mention("one ", "alpha");
    enter();
    mention("two ", "alpha");
    enter();
    await a.reads[0]!.fail();
    await a.reads[1]!.fail();
    expect(says()).toEqual(["Failed to read alpha.md", "Failed to read alpha.md"]);
    a.edit("back-TEXT");
    expect(says()).toEqual([]);
    expect(sendButtons()).toHaveLength(2);
    await settle();
    expect(a.requests()).toEqual([]);
    pressSend("Send");
    await a.answer();
    await settle();
    expect(a.requests()).toEqual([{ files: ["back-TEXT"], words: "one @alpha.md" }]);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["back-TEXT"], words: "two @alpha.md" });
  });

  it("a file read again for the conversation is ready for the message, until it is taken out", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    enter();
    await a.reads[0]!.fail();
    a.tree(ALPHA);
    await a.reads[1]!.land("again-TEXT");
    expect(fileStates()).toEqual(["ready"]);
    takeOut("alpha.md");
    expect(says()).toEqual(["Failed to read alpha.md"]);
    a.tree(ALPHA);
    await a.reads[2]!.land("third-TEXT");
    await settle();
    expect(a.requests()).toEqual([]);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["third-TEXT"], words: "one @alpha.md" }]));
  });

  it("a document attached again, and not open, goes with the press", async () => {
    const a = await failed();
    a.tree({ label: "doc.md", path: "doc.md", rootId: "r" }, "attached-TEXT");
    await isHeld(a);
    expect(fileStates()).toEqual(["ready"]);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: ["attached-TEXT"], words: "two" });
  });

  it("one file is back and one is not: the press sends the first, and says so by its words", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    mention(field().value, "beta");
    enter();
    await a.reads[0]!.fail();
    await a.reads[1]!.fail();
    a.tree(ALPHA);
    await a.reads[2]!.land("again-TEXT");
    expect(says()).toEqual(["Failed to read beta.md"]);
    pressSend("Send anyway");
    await waitFor(() => expect(a.requests()).toEqual([{ files: ["again-TEXT"], words: "one @alpha.md @beta.md" }]));
  });

  it("the × of the only file that failed is an answer too: the message leaves without it", async () => {
    const a = await failed();
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove doc.md from the message" })));
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: [], words: "two" });
  });
});

describe("the other points of review 2", () => {
  it("F2: after Send anyway the focus is in the field, also when a file is read still", async () => {
    const a = app({ held: true });
    mention("one ", "alpha");
    mention(field().value, "beta");
    enter();
    await a.reads[0]!.fail();
    pressSend("Send anyway");
    expect(waitingFiles()).toEqual([["beta.md"]]);
    expect(document.activeElement).toBe(field());
    await a.reads[1]!.land();
    await waitFor(() => expect(a.requests()).toHaveLength(1));
    expect(a.requests()[0]!.files).toEqual(["beta.md-TEXT"]);
  });

  it("F3: an edit that comes back has the file that was taken out of the field meanwhile", async () => {
    const a = app({ held: true });
    const chat = a.chats.activeId()!;
    send("one");
    await a.answer();
    a.tree(BETA);
    await a.reads[0]!.land();
    button("Edit and resend");
    mention("other ", "alpha");
    enter();
    takeOut("beta.md");
    expect(waitingFiles()).toEqual([["beta.md", "alpha.md"]]);
    act(() => a.state.closeChat(chat));
    act(() => a.state.openChatFromHistory(chat));
    expect(document.querySelector(".ai-editing-bar")).not.toBeNull();
    expect(chips()).toEqual(["beta.md"]);
    for (const read of a.reads.slice(1)) await read.land();
    later();
    enter();
    await waitFor(() => expect(a.requests(chat)).toHaveLength(2));
    expect(a.requests(chat)[1]!.files.sort()).toEqual(["alpha.md-TEXT", "beta.md-TEXT"]);
    // It came for the edit, and leaves with it.
    expect(chips()).toEqual([]);
  });

  it("F4: a read that failed with no chat open is not of the next chat, also when it ends late", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const a = app({ held: true });
    act(() => a.state.openSpecial("toc"));
    act(() => a.state.closeChat(a.chats.activeId()!));
    a.tree(ALPHA);
    await vi.advanceTimersByTimeAsync(10_100);
    act(() => a.state.focusAiComposer());
    send("unrelated");
    await vi.advanceTimersByTimeAsync(10);
    expect(queue()).toEqual([]);
    expect(a.requests()).toEqual([{ files: [], words: "unrelated" }]);
    const landed = a.reads[0]!.land();
    await vi.advanceTimersByTimeAsync(10);
    await landed;
    expect(chips()).toEqual([]);
  });
});

describe("Regenerate, and Edit and resend, take the document of the message (MRK-287)", () => {
  const isEditing = () => document.querySelector(".ai-editing-bar") !== null;
  const said = (a: ReturnType<typeof app>) => a.chats.activeStore().messages().map(({ content }) => content);
  /** "one" was answered, with doc.md open when it was sent. */
  async function answered(path = "doc.md", root = "r") {
    const a = app();
    a.open(path, "asked-TEXT", root);
    send("one");
    await a.answer();
    expect(a.requests()).toEqual([{ files: ["asked-TEXT"], words: "one" }]);
    return { a, chat: a.chats.activeId()! };
  }
  /** The same, and only private.md is open now. */
  async function closedSince() {
    const found = await answered();
    found.a.closeDocuments();
    found.a.open("private.md", "private-TEXT");
    return found;
  }
  /** The disk answers when the test says so. */
  function slowDisk(a: ReturnType<typeof app>) {
    let arrive = (_text: string) => {};
    a.disk.set("doc.md", new Promise((resolve) => (arrive = resolve)));
    return async (text: string) => {
      arrive(text);
      await settle();
    };
  }
  const tabOf = (a: ReturnType<typeof app>, path: string) =>
    a.state.paneManager.activePane().tabs.tabs().find((tab) => tab.filePath === path)!;

  const AGAIN: [string, () => void, string][] = [
    ["Regenerate", () => button("Regenerate"), "one"],
    [
      "Edit and resend",
      () => {
        button("Edit and resend");
        type("one changed");
        enter();
      },
      "one changed",
    ],
  ];

  describe.each(AGAIN)("%s", (_name, again, words) => {
    const goesWith = async (a: ReturnType<typeof app>, ...files: string[]) => {
      again();
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      expect(a.requests()[1]).toEqual({ files, words });
    };

    it("its text of now goes", async () => {
      const { a } = await answered();
      a.edit("now-TEXT");
      await goesWith(a, "now-TEXT");
    });

    it("another document on the screen: the one behind it goes, not saved", async () => {
      const { a } = await answered();
      a.edit("unsaved-TEXT");
      a.open("private.md", "private-TEXT");
      await goesWith(a, "unsaved-TEXT");
    });

    it("in another pane, with another document in the active one", async () => {
      const { a } = await answered();
      a.edit("unsaved-TEXT");
      act(() => a.state.paneManager.splitFromActive());
      const pane = a.state.paneManager.activePane();
      const file = { name: "private.md", path: "private.md", kind: "file" as const };
      act(() => pane.tabs.openTab(file, "r"));
      act(() => {
        pane.setSelectedFile(file);
        pane.setSelectedRootId("r");
        pane.setEditorContent("private-TEXT");
        pane.setSavedContent("private-TEXT");
      });
      expect(chips()).toEqual(["private.md"]);
      await goesWith(a, "unsaved-TEXT");
    });

    it("closed: the disk is read", async () => {
      const { a } = await closedSince();
      a.disk.set("doc.md", "disk-TEXT");
      await goesWith(a, "disk-TEXT");
      expect(a.asked).toEqual([{ path: "doc.md", rootId: "r" }]);
    });

    it("renamed while it is open", async () => {
      const { a } = await answered();
      act(() => a.state.rewriteTabPaths("r", "doc.md", "renamed.md"));
      a.edit("renamed-TEXT");
      a.open("private.md", "private-TEXT");
      await goesWith(a, "renamed-TEXT");
    });

    it("closed, then renamed, then its folder moved", async () => {
      const { a } = await answered("sub/doc.md");
      a.closeDocuments();
      a.open("private.md", "private-TEXT");
      // Another folder, whose name begins like the one of the document.
      act(() => a.state.noteFileMoved("r/su", "r/other"));
      act(() => a.state.noteFileMoved("r/sub/doc.md", "r/sub/new.md"));
      act(() => a.state.noteFileMoved("r/sub", "r/deep/sub"));
      // Another file has the old name by now.
      a.disk.set("sub/doc.md", "other-TEXT");
      a.disk.set("deep/sub/new.md", "moved-TEXT");
      await goesWith(a, "moved-TEXT");
      expect(a.asked).toEqual([{ path: "deep/sub/new.md", rootId: "r" }]);
    });

    it("closed, then moved to another open folder: it is read through that one", async () => {
      const { a } = await closedSince();
      for (const id of ["q", "q/in"]) act(() => a.state.addRoot({ collapsed: false, entries: [], id, name: id }));
      act(() => a.state.noteFileMoved("r/doc.md", "q/in/deep/doc.md"));
      a.disk.set("deep/doc.md", "moved-TEXT");
      await goesWith(a, "moved-TEXT");
      expect(a.asked).toEqual([{ path: "deep/doc.md", rootId: "q/in" }]);
    });

    it("a draft that was saved since", async () => {
      const draft = "scratch://Untitled-1.md";
      const { a } = await answered(draft, "__scratch__");
      act(() => a.state.noteDraftSaved(tabOf(a, draft), "/w/notes.md"));
      a.closeDocuments();
      a.open("private.md", "private-TEXT");
      a.disk.set("notes.md", "saved-TEXT");
      await goesWith(a, "saved-TEXT");
    });

    it("a message sent with no document open goes with none", async () => {
      const a = app();
      send("one");
      await a.answer();
      a.open("private.md", "private-TEXT");
      await goesWith(a);
    });

    it("a message whose document was taken out goes with none", async () => {
      const a = app();
      a.open("doc.md");
      takeOut("doc.md");
      send("one");
      await a.answer();
      a.open("private.md", "private-TEXT");
      await goesWith(a);
    });

    it("gone from the disk: the old reply stays, the row says so, and the person sends it without", async () => {
      const { a } = await closedSince();
      again();
      await settle();
      expect(a.requests()).toHaveLength(1);
      expect(said(a)).toEqual(["one", "ok"]);
      expect(queue()).toEqual([words]);
      expect(waitingFiles()).toEqual([["doc.md"]]);
      expect(says()).toEqual(["Failed to read doc.md"]);
      pressSend("Send anyway");
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      expect(a.requests()[1]).toEqual({ files: [], words });
      await a.answer();
      expect(said(a)).toEqual([words, "ok"]);
    });

    it("the disk is slow, and another chat comes to the screen: it leaves in its own", async () => {
      const { a, chat } = await closedSince();
      const arrive = slowDisk(a);
      again();
      expect(says()).toEqual(["Reading doc.md"]);
      act(() => a.state.newChat());
      await arrive("disk-TEXT");
      await waitFor(() => expect(a.requests(chat)).toHaveLength(2));
      expect(a.requests(chat)[1]).toEqual({ files: ["disk-TEXT"], words });
      expect(a.requests()).toEqual([]);
    });

    it("after a restart: the document is told by the names stored, never by its text", async () => {
      const { a: before, chat } = await answered();
      const a = restart(before, chat);
      expect(JSON.stringify({ ...localStorage })).not.toContain("asked-TEXT");
      a.open("private.md", "private-TEXT");
      a.disk.set("doc.md", "disk-TEXT");
      act(() => a.state.openChatFromHistory(chat));
      again();
      await waitFor(() => expect(a.requests()).toHaveLength(1));
      expect(a.requests()[0]).toEqual({ files: ["disk-TEXT"], words });
      expect(a.asked).toEqual([{ path: "doc.md", rootId: "r" }]);
    });

    it("after a restart: a message with no document goes with none", async () => {
      const before = app();
      send("one");
      await before.answer();
      const chat = before.chats.activeId()!;
      const a = restart(before, chat);
      a.open("private.md", "private-TEXT");
      act(() => a.state.openChatFromHistory(chat));
      again();
      await waitFor(() => expect(a.requests()).toHaveLength(1));
      expect(a.requests()[0]).toEqual({ files: [], words });
    });

    it("after a restart: a new draft with the name of the old one is another document", async () => {
      const draft = "scratch://Untitled-1.md";
      const { a: before, chat } = await answered(draft, "__scratch__");
      const a = restart(before, chat);
      a.open(draft, "newdraft-TEXT", "__scratch__");
      a.disk.set(draft, "never-TEXT");
      act(() => a.state.openChatFromHistory(chat));
      again();
      await settle();
      expect(a.requests()).toEqual([]);
      expect(says()).toEqual(["Failed to read Untitled-1.md"]);
    });

    it.each(["duplicated", "opened from the history", "duplicated from the history", "duplicated after a restart"])(
      "a chat %s remembers it",
      async (how) => {
        const { a: before, chat } = await closedSince();
        const a = how.endsWith("restart") ? restart(before, chat) : before;
        if (a !== before) a.open("private.md", "private-TEXT");
        a.disk.set("doc.md", "disk-TEXT");
        if (how.includes("history")) act(() => a.state.closeChat(chat));
        if (how.startsWith("duplicated")) act(() => a.state.forkChat(chat));
        else act(() => a.state.openChatFromHistory(chat));
        const sent = a.requests().length;
        again();
        await waitFor(() => expect(a.requests()).toHaveLength(sent + 1));
        expect(a.requests().at(-1)).toEqual({ files: ["disk-TEXT"], words });
      },
    );
  });

  describe("while Regenerate reads the closed document", () => {
    async function reading() {
      const { a, chat } = await closedSince();
      const arrive = slowDisk(a);
      button("Regenerate");
      expect(says()).toEqual(["Reading doc.md"]);
      expect(said(a)).toEqual(["one", "ok"]);
      return { a, arrive, chat };
    }

    it("the chat closed: nothing is sent, and it opens with its reply and an empty field", async () => {
      const { a, arrive, chat } = await reading();
      act(() => a.state.closeChat(chat));
      await arrive("disk-TEXT");
      act(() => a.state.openChatFromHistory(chat));
      expect(a.requests()).toHaveLength(1);
      expect(said(a)).toEqual(["one", "ok"]);
      expect(field().value).toBe("");
      expect(queue()).toEqual([]);
    });

    it("another message sent: it goes after, in the order of the presses", async () => {
      const { a, arrive } = await reading();
      send("two");
      expect(queue()).toEqual(["one", "two"]);
      await arrive("disk-TEXT");
      await a.answer();
      await a.answer();
      expect(a.requests().slice(1)).toEqual([
        { files: ["disk-TEXT"], words: "one" },
        { files: ["private-TEXT"], words: "two" },
      ]);
      expect(said(a)).toEqual(["one", "ok", "two", "ok"]);
    });

    it("a second Regenerate: one request, with what the last one read", async () => {
      const { a, arrive } = await reading();
      a.disk.set("doc.md", "last-TEXT");
      button("Regenerate");
      await settle();
      await arrive("first-TEXT");
      await a.answer();
      await settle();
      expect(a.requests().slice(1)).toEqual([{ files: ["last-TEXT"], words: "one" }]);
      expect(queue()).toEqual([]);
    });

    it("its × takes it back: the reply stays, and nothing is written in the field", async () => {
      const { a, arrive } = await reading();
      button("Cancel queued message");
      await arrive("disk-TEXT");
      expect(a.requests()).toHaveLength(1);
      expect(said(a)).toEqual(["one", "ok"]);
      expect(field().value).toBe("");
    });

    it("Stop, and then Stop when it has left: nothing of it comes to the field", async () => {
      const { a, arrive } = await reading();
      act(() => a.chats.activeStore().cancel());
      await arrive("disk-TEXT");
      expect(a.requests()).toHaveLength(1);
      expect(said(a)).toEqual(["one", "ok"]);
      expect(queue()).toEqual([]);

      a.disk.set("doc.md", "disk-TEXT");
      button("Regenerate");
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      button("Stop");
      await settle();
      expect(field().value).toBe("");
      expect(said(a)).toEqual(["one"]);
    });

    it("its message edited meanwhile: only the edit goes", async () => {
      const { a, arrive } = await reading();
      button("Edit and resend");
      takeOut("doc.md");
      type("one changed");
      enter();
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      await arrive("disk-TEXT");
      await a.answer();
      await settle();
      expect(a.requests().slice(1)).toEqual([{ files: [], words: "one changed" }]);
      expect(queue()).toEqual([]);
      expect(field().value).toBe("");
    });

    it("the provider gone: the reply stays, and the reason is told", async () => {
      const { a, arrive } = await reading();
      a.disconnect();
      await arrive("disk-TEXT");
      expect(said(a)).toEqual(["one", "ok"]);
      expect(screen.getByRole("alert").textContent).toBe("No AI provider configured");
      expect(queue()).toEqual([]);
      expect(field().value).toBe("");
    });
  });

  describe.each(AGAIN)("%s waits, and its message is not there any more (review, F1)", (name, again, words) => {
    /** What comes back to the field: the text of an edit, never a Regenerate. */
    const back = name === "Regenerate" ? "" : words;
    const editWithoutDocument = (n = 0): void => {
      button("Edit and resend", n);
      if (chips().includes("doc.md")) takeOut("doc.md");
      type("one replaced");
      enter();
    };

    it.each(["reading", "failed", "open again"])("its row is %s: it leaves at once, and the ones behind it go in order", async (state) => {
      const { a } = await closedSince();
      const arrive = state === "reading" ? slowDisk(a) : undefined;
      again();
      await settle();
      expect(says()).toEqual([state === "reading" ? "Reading doc.md" : "Failed to read doc.md"]);
      send("two");
      send("three");
      if (state === "open again") {
        a.open("doc.md", "back-TEXT");
        expect(sendButtons().map((one) => one.textContent)).toEqual(["Send"]);
        a.open("private.md", "private-TEXT");
      }
      editWithoutDocument();
      await settle();
      // The reply of the edit is still in course.
      expect(queue()).toEqual(["two", "three"]);
      expect(says()).toEqual([]);
      expect(field().value).toBe(back);
      expect(isEditing()).toBe(false);
      await arrive?.("late-TEXT");
      for (let i = 0; i < 3; i += 1) await a.answer();
      await settle();
      expect(a.requests().slice(1)).toEqual([
        { files: [], words: "one replaced" },
        { files: ["private-TEXT"], words: "two" },
        { files: ["private-TEXT"], words: "three" },
      ]);
      expect(said(a)).toEqual(["one replaced", "ok", "two", "ok", "three", "ok"]);
      expect(field().value).toBe(back);
    });

    it("after the press on Send anyway, behind an edit that reads: it leaves with the turn", async () => {
      const { a } = await closedSince();
      again();
      await settle();
      const arrive = slowDisk(a);
      button("Edit and resend");
      type("one replaced");
      enter();
      expect(queue()).toEqual(["one replaced", words]);
      pressSend("Send anyway");
      expect(queue()).toEqual(["one replaced", words]);
      await arrive("disk-TEXT");
      await a.answer();
      await settle();
      expect(a.requests().slice(1)).toEqual([{ files: ["disk-TEXT"], words: "one replaced" }]);
      expect(queue()).toEqual([]);
      expect(field().value).toBe(back);
    });

    it("an earlier message edited, or an earlier point restored: the next message leaves", async () => {
      for (const how of ["edited", "restored"]) {
        const a = app();
        send("zero");
        await a.answer();
        a.open("doc.md");
        send("one");
        await a.answer();
        a.closeDocuments();
        if (name === "Regenerate") again();
        else {
          button("Edit and resend", 1);
          type(words);
          enter();
        }
        await settle();
        expect(says()).toEqual(["Failed to read doc.md"]);
        send("two");
        if (how === "edited") editWithoutDocument();
        else act(() => a.chats.activeStore().restoreCheckpoint(1));
        await settle();
        expect(field().value).toBe(back);
        await a.answer();
        if (how === "edited") await a.answer();
        await settle();
        expect(queue()).toEqual([]);
        expect(a.requests().slice(2).map((request) => request.words)).toEqual(
          how === "edited" ? ["one replaced", "two"] : ["two"],
        );
        cleanup();
      }
    });

    it("control: a message that is still there keeps its row, also when the ones behind it wait", async () => {
      const { a } = await closedSince();
      again();
      await settle();
      send("two");
      await settle();
      expect(queue()).toEqual([words, "two"]);
      expect(a.requests()).toHaveLength(1);
    });
  });

  it("control: an edit that waits stays when its message is only asked again", async () => {
    const a = app({ held: true });
    send("one");
    await a.answer();
    button("Edit and resend");
    mention("other ", "beta");
    enter();
    button("Regenerate");
    await settle();
    expect(queue()).toEqual(["other @beta.md"]);
    await a.reads[0]!.land();
    await a.answer();
    await a.answer();
    expect(a.requests().map(({ words }) => words)).toEqual(["one", "one", "other @beta.md"]);
    expect(said(a)).toEqual(["other @beta.md", "ok"]);
  });

  it("the provider gone behind a Regenerate that failed: the next send empties the queue, and the words come back", async () => {
    const { a } = await closedSince();
    button("Regenerate");
    await settle();
    send("two");
    a.disconnect();
    send("three");
    await settle();
    expect(queue()).toEqual([]);
    expect(field().value).toBe("two\n\nthree");
    expect(said(a)).toEqual(["one", "ok"]);
    expect(a.requests()).toHaveLength(1);
  });

  it("a rename made before the send is of another file (review, F2)", async () => {
    const { a } = await answered();
    act(() => a.state.noteFileMoved("r/doc.md", "r/new.md"));
    act(() => a.state.rewriteTabPaths("r", "doc.md", "new.md"));
    a.open("doc.md", "second-TEXT");
    send("two");
    await a.answer();
    a.closeDocuments();
    a.disk.set("doc.md", "second-TEXT");
    a.disk.set("new.md", "first-TEXT");
    button("Regenerate");
    await waitFor(() => expect(a.requests()).toHaveLength(3));
    expect(a.requests()[2]).toEqual({ files: ["second-TEXT"], words: "two" });
  });

  describe("a new file with the old name of the document, in an edit (review, F4)", () => {
    /** alpha.md is other.md by now, and the edit mentions the new alpha.md. */
    async function mentioned(options: { shown: boolean }) {
      const a = app({ held: true });
      a.open("alpha.md", "asked-TEXT");
      send("one");
      await a.answer();
      act(() => a.state.noteFileMoved("r/alpha.md", "r/other.md"));
      act(() => a.state.rewriteTabPaths("r", "alpha.md", "other.md"));
      a.edit("renamed-TEXT");
      if (!options.shown) a.closeDocuments();
      a.disk.set("other.md", "renamed-TEXT");
      button("Edit and resend");
      mention("one ", "alpha");
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md"]]);
      return a;
    }
    const both = { files: ["renamed-TEXT", "alpha.md-TEXT"], words: "one @alpha.md" };

    it.each([true, false])("both go, and Regenerate sends both again (its document open: %s)", async (shown) => {
      const a = await mentioned({ shown });
      await a.reads[0]!.land();
      enter();
      await a.answer();
      expect(a.requests().slice(1)).toEqual([both]);
      button("Regenerate");
      await a.answer();
      expect(a.requests().slice(1)).toEqual([both, both]);
    });

    it.each([true, false])("still read at the send: the row shows both, and both go (its document open: %s)", async (shown) => {
      const a = await mentioned({ shown });
      enter();
      expect(waitingFiles()).toEqual([["other.md", "alpha.md"]]);
      await a.reads[0]!.land();
      await a.answer();
      expect(a.requests().slice(1)).toEqual([both]);
    });

    it("added from the tree it has its own chip, and the × of the document leaves it", async () => {
      const a = await mentioned({ shown: true });
      type("one");
      a.tree(ALPHA);
      await a.reads.at(-1)!.land();
      expect(chips()).toEqual(["other.md", "alpha.md"]);
      takeOut("other.md");
      expect(chips()).toEqual(["alpha.md"]);
      enter();
      await a.answer();
      expect(a.requests().slice(1)).toEqual([{ files: ["alpha.md-TEXT"], words: "one" }]);
    });

    it("the × of the one in the row leaves the other", async () => {
      const a = await mentioned({ shown: true });
      enter();
      button("Remove alpha.md from the message");
      await a.answer();
      expect(a.requests().slice(1)).toEqual([{ files: ["renamed-TEXT"], words: "one @alpha.md" }]);
    });

    it("the one that failed is attached again: the document does not pass for it", async () => {
      const a = await mentioned({ shown: true });
      enter();
      await a.reads[0]!.fail();
      expect(says()).toEqual(["Failed to read alpha.md"]);
      a.tree(ALPHA);
      await a.reads[1]!.land("again-TEXT");
      pressSend("Send");
      await a.answer();
      expect(a.requests().slice(1)).toEqual([{ files: ["renamed-TEXT", "again-TEXT"], words: "one @alpha.md" }]);
    });
  });

  describe("the field during an edit", () => {
    it("shows the document of the message, whatever is opened, and the open one again after it", async () => {
      const { a } = await closedSince();
      expect(chips()).toEqual(["private.md"]);
      button("Edit and resend");
      expect(chips()).toEqual(["doc.md"]);
      a.open("third.md", "third-TEXT");
      expect(chips()).toEqual(["doc.md"]);
      button("Cancel editing");
      expect(chips()).toEqual(["third.md"]);
    });

    it("shows the new name of a document that was renamed", async () => {
      const { a } = await closedSince();
      act(() => a.state.noteFileMoved("r/doc.md", "r/new.md"));
      button("Edit and resend");
      expect(chips()).toEqual(["new.md"]);
      act(() => a.state.noteFileMoved("r/new.md", "r/newer.md"));
      expect(chips()).toEqual(["newer.md"]);
    });

    it("shows none for a message that had none", async () => {
      const a = app();
      send("one");
      await a.answer();
      a.open("private.md", "private-TEXT");
      expect(field().placeholder).toBe("Ask about this document…");
      button("Edit and resend");
      expect(chips()).toEqual([]);
      expect(field().placeholder).toBe("Ask anything…");
    });

    it("counts the document of the message in its words, also with none open", async () => {
      const { a } = await answered();
      a.closeDocuments();
      expect(field().placeholder).toBe("Ask anything…");
      button("Edit and resend");
      expect(field().placeholder).toBe("Ask about this document…");
    });

    it("the document taken out does not go, another one added does, and the open one keeps its chip", async () => {
      const { a } = await closedSince();
      a.disk.set("doc.md", "disk-TEXT");
      button("Edit and resend");
      takeOut("doc.md");
      expect(chips()).toEqual([]);
      a.tree(BETA);
      expect(chips()).toEqual(["beta.md"]);
      type("one changed");
      enter();
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      expect(a.requests()[1]).toEqual({ files: ["beta.md-TEXT"], words: "one changed" });
      expect(chips()).toEqual(["private.md", "beta.md"]);
    });

    it("left for another chat and back, it has the same document, also when it was taken out", async () => {
      const { a, chat } = await closedSince();
      button("Edit and resend");
      act(() => a.state.newChat());
      expect(chips()).toEqual(["private.md"]);
      act(() => a.chats.activateSession(chat));
      expect(chips()).toEqual(["doc.md"]);
      takeOut("doc.md");
      act(() => a.state.newChat());
      act(() => a.chats.activateSession(chat));
      expect(isEditing()).toBe(true);
      expect(chips()).toEqual([]);
    });

    it("the context usage counts the document of the edit, not the open one", async () => {
      const { a } = await answered();
      a.open("private.md", `private-TEXT ${"word ".repeat(4000)}`);
      const open = usage();
      button("Edit and resend");
      expect(usage()).not.toBe(open);
      button("Cancel editing");
      expect(usage()).toBe(open);
    });

    it("a document renamed and mentioned by its new name goes once", async () => {
      const { a } = await answered("alpha.md");
      act(() => a.state.rewriteTabPaths("r", "alpha.md", "beta.md"));
      a.edit("renamed-TEXT");
      button("Edit and resend");
      mention("one ", "beta");
      expect(chips()).toEqual(["beta.md"]);
      enter();
      await waitFor(() => expect(a.requests()).toHaveLength(2));
      expect(a.requests()[1]!.files).toEqual(["renamed-TEXT"]);
    });

    it("an edit whose document failed: the field keeps the focus, and Stop brings the edit back there", async () => {
      const { a } = await closedSince();
      type("my draft");
      button("Edit and resend");
      type("one changed");
      field().focus();
      enter();
      await settle();
      expect(says()).toEqual(["Failed to read doc.md"]);
      expect(field().value).toBe("my draft");
      expect(document.activeElement).toBe(field());

      sendButtons()[0]!.focus();
      act(() => a.chats.activeStore().cancel());
      await settle();
      expect(isEditing()).toBe(true);
      expect(field().value).toBe("one changed");
      expect(chips()).toEqual(["doc.md"]);
      expect(document.activeElement).toBe(field());
      expect(said(a)).toEqual(["one", "ok"]);
      button("Cancel editing");
      expect(field().value).toBe("my draft");
    });
  });
});

describe("the row said that it failed, and nothing moved the queue (MRK-287)", () => {
  /** "two" waits behind a reply. Its document had a text when its mention failed. */
  async function waitingWithText() {
    const a = app({ held: true });
    send("one");
    a.open("alpha.md", "");
    mention("two ", "alpha");
    enter();
    a.edit("typed-TEXT");
    await a.reads[0]!.fail();
    await settle();
    expect(says()).toEqual([]);
    return a;
  }
  async function needsPress(a: ReturnType<typeof app>, text: string) {
    await a.answer();
    await settle();
    expect(a.requests()).toHaveLength(1);
    pressSend("Send");
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]).toEqual({ files: [text], words: "two @alpha.md" });
  }

  it("the document empty, then with a text, all during a reply", async () => {
    const a = await waitingWithText();
    a.edit("");
    await settle();
    expect(says()).toEqual(["Failed to read alpha.md"]);
    a.edit("again-TEXT");
    await settle();
    expect(says()).toEqual([]);
    await needsPress(a, "again-TEXT");
  });

  it("the document closed, then opened again, all during a reply", async () => {
    const a = await waitingWithText();
    a.closeDocuments();
    await settle();
    expect(says()).toEqual(["Failed to read alpha.md"]);
    a.open("alpha.md", "back-TEXT");
    await settle();
    await needsPress(a, "back-TEXT");
  });

  it("control: the row never said it, so it leaves when the reply ends", async () => {
    const a = await waitingWithText();
    await a.answer();
    await waitFor(() => expect(a.requests()).toHaveLength(2));
    expect(a.requests()[1]!.files).toEqual(["typed-TEXT"]);
  });
});

describe("the document of a message that has a new name since", () => {
  async function asked(how: "mentioned" | "attached") {
    const a = app();
    a.open("alpha.md", "asked-TEXT");
    if (how === "mentioned") {
      mention("one ", "alpha");
      enter();
    } else {
      a.tree(ALPHA);
      send("one");
    }
    await a.answer();
    expect(a.requests()[0]!.files).toEqual(["asked-TEXT"]);
    return a;
  }
  function rename(a: ReturnType<typeof app>): void {
    act(() => a.state.noteFileMoved("r/alpha.md", "r/other.md"));
    act(() => a.state.rewriteTabPaths("r", "alpha.md", "other.md"));
    a.edit("now-TEXT");
  }
  function sendTheEdit(): void {
    type(`${field().value} changed`);
    enter();
  }

  it.each(["mentioned", "attached"] as const)("also %s in it: Regenerate sends it once", async (how) => {
    const a = await asked(how);
    rename(a);
    button("Regenerate");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual(["now-TEXT"]);
  });

  it("also mentioned in it: an edit, and an edit of that edit, send it once", async () => {
    const a = await asked("mentioned");
    rename(a);
    for (const turn of [1, 2]) {
      button("Edit and resend");
      expect(chips()).toEqual(["other.md"]);
      sendTheEdit();
      await a.answer();
      expect(a.requests()[turn]!.files).toEqual(["now-TEXT"]);
    }
  });

  it("taken out of the edit by its ×: nothing of it goes", async () => {
    const a = await asked("mentioned");
    rename(a);
    button("Edit and resend");
    takeOut("other.md");
    sendTheEdit();
    await a.answer();
    expect(a.requests()[1]!.files).toEqual([]);
  });

  it.each(["mentioned", "attached"] as const)("also %s in it, in a duplicated chat: one chip, and it goes once", async (how) => {
    const a = await asked(how);
    const chat = a.chats.activeId()!;
    rename(a);
    act(() => a.state.forkChat(chat));
    button("Edit and resend");
    expect(chips()).toEqual(["other.md"]);
    sendTheEdit();
    await a.answer();
    expect(a.requests().at(-1)!.files).toEqual(["now-TEXT"]);
  });

  it("control: with the same name, the mention comes back marked", async () => {
    await asked("mentioned");
    button("Edit and resend");
    expect(pills()).toEqual(["@alpha.md"]);
  });
});

describe("the files of the chats follow a rename (MRK-257)", () => {
  const NEW_ALPHA = "new-alpha-TEXT";
  const said = (a: ReturnType<typeof app>) => a.chats.activeStore().messages().map(({ content }) => content);
  /** What the app says when a file or a folder has a new place. */
  const move = (a: ReturnType<typeof app>, from: string, to: string): void =>
    act(() => a.state.noteFileMoved(`r/${from}`, `r/${to}`));
  /** alpha.md, open or not, is other.md. */
  function rename(a: ReturnType<typeof app>): void {
    move(a, "alpha.md", "other.md");
    act(() => a.state.rewriteTabPaths("r", "alpha.md", "other.md"));
  }
  const tabOf = (a: ReturnType<typeof app>, path: string) =>
    a.state.paneManager.activePane().tabs.tabs().find((tab) => tab.filePath === path)!;
  /** The files that the messages of the conversation show. */
  const shownFiles = () =>
    [...document.querySelectorAll(".ai-message-context-chip")].map((chip) => chip.textContent?.trim());
  const select = (a: ReturnType<typeof app>, text = "SELECTED-TEXT") =>
    act(() => a.state.addSelectionToContext({ from: 0, to: 3, text }));

  describe("each place that shows it has the new name", () => {
    it("the field, the conversation, and the next message", async () => {
      const a = app();
      a.tree(ALPHA);
      a.tree(BETA);
      send("one");
      await a.answer();
      rename(a);
      expect(chips()).toEqual(["other.md", "beta.md"]);
      expect(shownFiles()).toEqual(["other.md", "beta.md"]);
      send("two");
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md", "beta.md at beta.md"]);
      takeOut("other.md");
      expect(chips()).toEqual(["beta.md"]);
    });

    it("a folder with it inside was renamed, and then moved", async () => {
      const a = app();
      a.tree({ label: "doc.md", path: "sub/doc.md", rootId: "r" });
      a.tree({ label: "doc.md", path: "submarine/doc.md", rootId: "r" });
      send("one");
      await a.answer();
      move(a, "sub", "top");
      move(a, "top", "deep/top");
      button("Regenerate");
      await a.answer();
      expect(a.sources()).toEqual(["doc.md at deep/top/doc.md", "doc.md at submarine/doc.md"]);
    });

    it("a folder that is attached itself", async () => {
      const a = app();
      act(() =>
        a.state.addFileMention({
          kind: "folder", label: "docs/", path: "a/docs", rootId: "r", rootPath: "r", absolutePath: "r/a/docs", content: "LIST-TEXT",
        }),
      );
      move(a, "a/docs", "a/notes");
      expect(chips()).toEqual(["notes/"]);
      expect(a.state.aiContextItems()).toEqual([
        { id: "folder:r:a/notes", kind: "folder", label: "notes/", path: "a/notes", rootId: "r", rootPath: "r", absolutePath: "r/a/notes", content: "LIST-TEXT" },
      ]);
    });

    it("moved to another open folder", async () => {
      const a = app();
      act(() => a.state.addRoot({ collapsed: false, entries: [], id: "q", name: "q" }));
      act(() =>
        a.state.addFileMention({ label: "alpha.md", path: "alpha.md", rootId: "r", rootPath: "r", absolutePath: "r/alpha.md", content: "x-TEXT" }),
      );
      act(() => a.state.noteFileMoved("r/alpha.md", "q/in/alpha.md"));
      expect(a.state.aiContextItems()).toEqual([
        { id: "mention:q:in/alpha.md", kind: "file", label: "alpha.md", path: "in/alpha.md", rootId: "q", rootPath: "q", absolutePath: "q/in/alpha.md", content: "x-TEXT" },
      ]);
    });

    it("moved into a folder that is open inside another one: the open document goes once (MRK-296)", async () => {
      const a = app();
      for (const id of ["q", "q/in"]) act(() => a.state.addRoot({ collapsed: false, entries: [], id, name: id }));
      a.tree(ALPHA, "old-TEXT");
      act(() => a.state.noteFileMoved("r/alpha.md", "q/in/alpha.md"));
      expect(a.state.aiContextItems()).toMatchObject([{ path: "alpha.md", rootId: "q/in" }]);
      a.open("in/alpha.md", "now-TEXT", "q");
      expect(chips()).toEqual(["alpha.md"]);
      send("one");
      await a.answer();
      expect(a.sources()).toEqual(["alpha.md at in/alpha.md"]);
      expect(a.requests()[0]!.files).toEqual(["now-TEXT"]);
      expect(shownFiles()).toEqual(["in/alpha.md"]);
    });

    it("the same name in a folder inside another one is another file", async () => {
      const a = app();
      for (const id of ["q", "q/in"]) act(() => a.state.addRoot({ collapsed: false, entries: [], id, name: id }));
      a.tree({ label: "alpha.md", path: "alpha.md", rootId: "q/in" }, "inner-TEXT");
      a.open("alpha.md", "outer-TEXT", "q");
      send("one");
      await a.answer();
      expect(a.requests()[0]!.files.toSorted()).toEqual(["inner-TEXT", "outer-TEXT"]);
    });

    it("a message that waits, and its × still takes the file out", async () => {
      const a = app();
      send("one");
      a.tree(ALPHA);
      mention("two ", "beta");
      enter();
      rename(a);
      move(a, "beta.md", "better.md");
      await settle();
      expect(waitingFiles()).toEqual([["other.md", "better.md"]]);
      button("Remove better.md from the message");
      await a.answer();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
    });

    it("a draft left in another chat", async () => {
      const a = app();
      const chat = a.chats.activeId() ?? a.chats.createSession();
      flush();
      mention("two ", "alpha");
      act(() => a.state.newChat());
      rename(a);
      act(() => a.chats.activateSession(chat));
      expect(pills()).toEqual(["@alpha.md"]);
      enter();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
      // It was only of that message.
      expect(chips()).toEqual([]);
    });

    it("an edit left in another chat, of a duplicated one: its items still leave with it", async () => {
      const a = app();
      a.tree(BETA);
      a.tree(ALPHA);
      send("one");
      await a.answer();
      act(() => a.state.forkChat(a.chats.activeId()!));
      const copy = a.chats.activeId()!;
      button("Edit and resend");
      act(() => a.state.newChat());
      rename(a);
      act(() => a.chats.activateSession(copy));
      expect(chips()).toEqual(["beta.md", "other.md"]);
      move(a, "other.md", "third.md");
      expect(chips()).toEqual(["beta.md", "third.md"]);
      button("Cancel editing");
      expect(chips()).toEqual([]);
    });

    it("a chat that is closed, opened from the history later", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      mention("one ", "beta");
      enter();
      await a.answer();
      const chat = a.chats.activeId()!;
      act(() => a.state.closeChat(chat));
      rename(a);
      move(a, "beta.md", "better.md");
      a.edit("now-TEXT");
      act(() => a.chats.openFromHistory(chat));
      await settle();
      expect(shownFiles()).toEqual(["other.md", "better.md"]);
      button("Regenerate");
      await a.answer();
      expect(a.requests(chat).at(-1)!.files).toEqual(["now-TEXT", "beta.md-TEXT"]);
      expect(a.sources(chat)).toEqual(["other.md at other.md", "better.md at better.md"]);
    });

    it("a rename does not change when a chat was used last", async () => {
      const a = app();
      a.tree(ALPHA);
      send("one");
      await a.answer();
      const used = () => a.chats.allSessions().map(({ lastActiveAt }) => lastActiveAt);
      const before = used();
      vi.spyOn(Date, "now").mockReturnValue(before[0]! + 60_000);
      rename(a);
      expect(shownFiles()).toEqual(["other.md"]);
      expect(used()).toEqual(before);
      send("two");
      await a.answer();
      expect(used()).toEqual([before[0]! + 60_000]);
    });
  });

  describe("the document goes once, with its text of now", () => {
    const HOWS = ["mentioned", "attached", "both"] as const;
    async function asked(how: (typeof HOWS)[number]) {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      if (how !== "mentioned") a.tree(ALPHA);
      if (how === "attached") send("one");
      else {
        mention("one ", "alpha");
        enter();
      }
      await a.answer();
      expect(a.requests()[0]!.files).toEqual(["asked-TEXT"]);
      return a;
    }
    const renameNow = (a: ReturnType<typeof app>): void => {
      rename(a);
      a.edit("now-TEXT");
    };
    const change = (): void => {
      type(`${field().value} changed`);
      enter();
    };

    it.each(HOWS)("%s: Regenerate, an edit, an edit of it, and a new message", async (how) => {
      const a = await asked(how);
      renameNow(a);
      const goesOnce = async (): Promise<void> => {
        await a.answer();
        expect(a.requests().at(-1)!.files).toEqual(["now-TEXT"]);
        expect(a.sources()).toEqual(["other.md at other.md"]);
        expect(shownFiles().at(-1)).toBe("other.md");
      };
      button("Regenerate");
      await goesOnce();
      for (let i = 0; i < 2; i += 1) {
        button("Edit and resend");
        expect(chips()).toEqual(["other.md"]);
        change();
        await goesOnce();
      }
      expect(chips()).toEqual(["other.md"]);
      send("two");
      await goesOnce();
      expect(a.requests()).toHaveLength(5);
    });

    it.each(HOWS)("%s: renamed while the edit is open", async (how) => {
      const a = await asked(how);
      button("Edit and resend");
      renameNow(a);
      expect(chips()).toEqual(["other.md"]);
      change();
      await a.answer();
      expect(a.requests()[1]!.files).toEqual(["now-TEXT"]);
    });

    it.each(HOWS.flatMap((how) => (["before", "during"] as const).map((when) => [how, when] as const)))(
      "%s, renamed %s the edit: after its × nothing of it goes",
      async (how, when) => {
        const a = await asked(how);
        if (when === "before") renameNow(a);
        button("Edit and resend");
        if (when === "during") renameNow(a);
        takeOut("other.md");
        expect([chips(), pills()]).toEqual([[], []]);
        change();
        await a.answer();
        expect(a.requests()[1]!.files).toEqual([]);
      },
    );

    it.each(HOWS.flatMap((how) => (["before", "after"] as const).map((when) => [how, when] as const)))(
      "%s, renamed %s the chat was duplicated: Regenerate, an edit, and the ×",
      async (how, when) => {
        const a = await asked(how);
        if (when === "before") renameNow(a);
        act(() => a.state.forkChat(a.chats.activeId()!));
        if (when === "after") renameNow(a);
        button("Regenerate");
        await a.answer();
        button("Edit and resend");
        expect(chips()).toEqual(["other.md"]);
        change();
        await a.answer();
        button("Edit and resend");
        takeOut("other.md");
        expect(chips()).toEqual([]);
        change();
        await a.answer();
        expect(a.requests().map(({ files }) => files)).toEqual([["now-TEXT"], ["now-TEXT"], []]);
      },
    );

    it("another file mentioned with it goes too (last review, F2)", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      mention("one ", "alpha");
      mention(field().value, "beta");
      enter();
      await a.answer();
      renameNow(a);
      button("Edit and resend");
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md", "@beta.md"]]);
      change();
      await a.answer();
      expect(a.requests()[1]!.files).toEqual(["now-TEXT", "beta.md-TEXT"]);
    });
  });

  describe("a text selected in it", () => {
    it.each(["same chat", "duplicated chat"])("stays, with its lines, in an edit and in Regenerate (%s)", async (where) => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      select(a);
      await settle();
      expect(pills()).toEqual(["@alpha.md:1-1"]);
      enter();
      await a.answer();
      if (where === "duplicated chat") act(() => a.state.forkChat(a.chats.activeId()!));
      rename(a);
      a.edit("now-TEXT");
      expect(shownFiles()).toEqual(["other.md", "other.md:1-1"]);
      const both = ["other.md at other.md", "other.md:1-1 at other.md"];
      button("Regenerate");
      await a.answer();
      expect(a.sources()).toEqual(both);
      button("Edit and resend");
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md:1-1"]]);
      type(`${field().value} changed`);
      enter();
      await a.answer();
      expect(a.requests().at(-1)!.files).toEqual(["now-TEXT", "SELECTED-TEXT"]);
      expect(a.sources()).toEqual(both);
      expect(chips()).toEqual(["other.md"]);
    });

    it("renamed while it is in the field: the document taken out leaves the text", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      select(a);
      await settle();
      rename(a);
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md:1-1"]]);
      takeOut("other.md");
      enter();
      await a.answer();
      expect(a.requests()[0]!.files).toEqual(["SELECTED-TEXT"]);
      expect(a.sources()).toEqual(["other.md:1-1 at other.md"]);
      expect(a.state.aiContextItems()).toEqual([]);
    });

    it("the same lines of a new file with the old name are another text", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      select(a);
      await settle();
      rename(a);
      a.open("alpha.md", NEW_ALPHA);
      select(a, "SECOND-TEXT");
      await settle();
      enter();
      await a.answer();
      expect(a.requests()[0]!.files).toEqual(["alpha-TEXT", "SELECTED-TEXT", "SECOND-TEXT"]);
      expect(a.sources()).toEqual(["alpha.md at alpha.md", "other.md:1-1 at other.md", "alpha.md:1-1 at alpha.md"]);
    });

    it("of the rendered page too", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      act(() => a.state.addPreviewSelectionToContext("PAGE-TEXT"));
      await settle();
      rename(a);
      enter();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md", "other.md:sel at other.md"]);
      expect(shownFiles()).toEqual(["other.md", "other.md:sel"]);
    });

    it("the same words of the page of a new file with the old name are another piece", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      act(() => a.state.addPreviewSelectionToContext("PAGE-TEXT"));
      await settle();
      rename(a);
      a.open("alpha.md", NEW_ALPHA);
      act(() => a.state.addPreviewSelectionToContext("PAGE-TEXT"));
      await settle();
      enter();
      await a.answer();
      expect(a.sources()).toEqual(expect.arrayContaining(["other.md:sel at other.md", "alpha.md:sel at alpha.md"]));
    });

    it("of a drawing that was renamed while its shapes were read", async () => {
      const a = app();
      a.open("flow.excalidraw", "");
      const read = a.state.beginAiRead({ kind: "selection", label: "flow.excalidraw", path: "flow.excalidraw" });
      move(a, "flow.excalidraw", "plan.excalidraw");
      act(() =>
        read.land({ id: "excalidraw-selection:flow.excalidraw:x", kind: "selection", label: "flow.excalidraw · 1 el", path: "flow.excalidraw", content: "x" }),
      );
      expect(a.state.aiContextItems()).toEqual([
        { id: "excalidraw-selection:plan.excalidraw:x", kind: "selection", label: "plan.excalidraw · 1 el", path: "plan.excalidraw", rootId: "r", content: "x" },
      ]);
    });

    it("the reference to it waited for the panel to open", async () => {
      const a = app();
      a.show(false);
      a.open("alpha.md", "asked-TEXT");
      select(a);
      rename(a);
      a.show(true);
      await settle();
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md:1-1"]]);
    });
  });

  describe("the words of a mention stay, and are of the renamed file", () => {
    it("in the field", async () => {
      const a = app();
      mention("one ", "alpha");
      rename(a);
      expect([field().value, pills(), chips()]).toEqual(["one @alpha.md ", ["@alpha.md"], []]);
      enter();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
      expect(a.state.aiContextItems()).toEqual([]);
    });

    it("in an open edit, and in the sent message", async () => {
      const a = app();
      mention("one ", "alpha");
      enter();
      await a.answer();
      button("Edit and resend");
      rename(a);
      expect([field().value, pills(), chips()]).toEqual(["one @alpha.md", ["@alpha.md"], []]);
      expect(said(a)).toEqual(["one @alpha.md", "ok"]);
      type("one, without it");
      expect(a.state.aiContextItems()).toEqual([]);
    });
  });

  describe("a new file with the old name is another file", () => {
    it("added from the tree with the renamed one attached: both go", async () => {
      const a = app();
      a.tree(ALPHA);
      rename(a);
      a.tree(ALPHA, NEW_ALPHA);
      expect(chips()).toEqual(["other.md", "alpha.md"]);
      send("one");
      await a.answer();
      expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT", "alpha-TEXT"]);
      expect(a.sources()).toEqual(["other.md at other.md", "alpha.md at alpha.md"]);
    });

    it("mentioned next to the mention of the renamed one: two marks, and none stays attached", async () => {
      const a = app();
      mention("one ", "alpha");
      rename(a);
      mention(field().value, "alpha");
      expect(pills()).toEqual(["@alpha.md", "@alpha.md-2"]);
      enter();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md", "alpha.md at alpha.md"]);
      expect(chips()).toEqual([]);
    });

    it("mentioned in an edit, it goes in the edit of that edit too (last review, F2)", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      send("one");
      await a.answer();
      rename(a);
      button("Edit and resend");
      mention("one ", "alpha");
      enter();
      await a.answer();
      button("Edit and resend");
      expect([chips(), pills()]).toEqual([["other.md"], ["@alpha.md"]]);
      type(`${field().value} again`);
      enter();
      await a.answer();
      expect(a.requests().at(-1)!.files).toEqual(["asked-TEXT", "alpha.md-TEXT"]);
    });

    it("the renamed file took the name of one that was attached: it goes once, with its own text", async () => {
      const a = app();
      a.tree(ALPHA);
      a.tree(BETA);
      move(a, "alpha.md", "beta.md");
      expect(chips()).toEqual(["beta.md"]);
      send("one");
      await a.answer();
      expect(a.requests()[0]!.files).toEqual(["alpha.md-TEXT"]);
    });

    it("control: the same name in another open folder does not move", async () => {
      const a = app();
      a.tree({ ...ALPHA, rootId: "q" });
      a.tree(ALPHA);
      rename(a);
      expect(chips()).toEqual(["alpha.md", "other.md"]);
    });
  });

  describe("a reading in progress", () => {
    it("of a mention in the field: it comes with the new name", async () => {
      const a = app({ held: true });
      mention("one ", "alpha");
      rename(a);
      await a.reads[0]!.land();
      expect([chips(), pills()]).toEqual([[], ["@alpha.md"]]);
      enter();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
    });

    it("of a mention that a message waits for", async () => {
      const a = app({ held: true });
      mention("one ", "alpha");
      enter();
      rename(a);
      await settle();
      expect(waitingFiles()).toEqual([["other.md"]]);
      await a.reads[0]!.land();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
    });

    it("one file came already, and the message waits for another", async () => {
      const a = app({ held: true });
      mention("one ", "alpha");
      mention(field().value, "beta");
      enter();
      await a.reads[0]!.land();
      // Another read, which is not of this message.
      a.tree(GAMMA);
      rename(a);
      await a.reads[1]!.land();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md", "beta.md at beta.md"]);
    });

    it("of a file added with no chat open", async () => {
      const a = app({ held: true });
      act(() => a.state.openSpecial("toc"));
      act(() => a.state.closeChat(a.chats.activeId()!));
      expect(a.chats.activeId()).toBeNull();
      a.tree(ALPHA);
      rename(a);
      await a.reads[0]!.land();
      expect(chips()).toEqual(["other.md"]);
    });

    it("an edit leaves at the moment of the rename: it still replaces its message", async () => {
      const a = app({ held: true });
      a.tree(ALPHA);
      await a.reads[0]!.land();
      for (const text of ["zero", "one"]) {
        send(text);
        await a.answer();
      }
      button("Edit and resend", 1);
      mention("changed ", "beta");
      enter();
      // Nothing is shown between the two.
      a.state.noteFileMoved("r/alpha.md", "r/other.md");
      await a.reads[1]!.land();
      await a.answer();
      expect(said(a)).toEqual(["zero", "ok", "changed @beta.md", "ok"]);
      expect(shownFiles()[0]).toBe("other.md");
    });

    it("of a mention that is sent after the rename: the message waits for it", async () => {
      const a = app({ held: true });
      mention("one ", "alpha");
      rename(a);
      enter();
      expect(waitingFiles()).toEqual([["other.md"]]);
      expect(a.requests()).toEqual([]);
      await a.reads[0]!.land();
      await a.answer();
      expect(a.sources()).toEqual(["other.md at other.md"]);
    });

    it("it failed before the rename, and the person takes it out: the message goes without it", async () => {
      const a = app({ held: true });
      send("one");
      mention("two ", "alpha");
      enter();
      await a.reads[0]!.fail();
      rename(a);
      await settle();
      button("Remove other.md from the message");
      await a.answer();
      await a.answer();
      expect(a.requests()[1]).toEqual({ files: [], words: "two @alpha.md" });
    });

    it("it failed before the rename: the message waits for the person still", async () => {
      const a = app({ held: true });
      send("one");
      mention("two ", "alpha");
      enter();
      await a.reads[0]!.fail();
      expect(says()).toEqual(["Failed to read alpha.md"]);
      rename(a);
      await settle();
      expect(says()).toEqual(["Failed to read other.md"]);
      // There again by its new name: the row offers it, and does not send it.
      a.tree({ label: "other.md", path: "other.md", rootId: "r" });
      await a.reads[1]!.land();
      await a.answer();
      expect(a.requests()).toHaveLength(1);
      pressSend("Send");
      await a.answer();
      expect(a.requests()[1]!.files).toEqual(["other.md-TEXT"]);
    });

    it("of the document, for an edit: it is read again from its new place, and replaces its message", async () => {
      const a = app();
      a.open("alpha.md", "asked-TEXT");
      send("zero");
      await a.answer();
      send("one");
      await a.answer();
      a.closeDocuments();
      a.disk.set("alpha.md", new Promise(() => {}));
      a.disk.set("other.md", "moved-TEXT");
      button("Edit and resend", 1);
      type("one changed");
      enter();
      await settle();
      expect(says()).toEqual(["Reading alpha.md"]);
      rename(a);
      await a.answer();
      expect(a.asked.map(({ path }) => path)).toEqual(["alpha.md", "other.md"]);
      expect(a.requests().at(-1)).toEqual({ files: ["moved-TEXT"], words: "one changed" });
      expect(said(a)).toEqual(["zero", "ok", "one changed", "ok"]);
    });
  });

  describe("a document taken out with its ×", () => {
    /** alpha.md is open, and out of the context. */
    function takenOut() {
      const a = app();
      a.open("alpha.md", "secret-TEXT");
      takeOut("alpha.md");
      expect(chips()).toEqual([]);
      return a;
    }
    /** Nothing is shown, and nothing goes. */
    async function isOut(a: ReturnType<typeof app>): Promise<void> {
      await settle();
      expect(chips()).toEqual([]);
      send("one");
      await a.answer();
      expect(a.requests().at(-1)!.files).toEqual([]);
    }

    it("renamed, twice: it stays out", async () => {
      const a = takenOut();
      rename(a);
      act(() => a.state.rewriteTabPaths("r", "other.md", "third.md"));
      expect(a.state.paneManager.activePane().selectedFile()?.path).toBe("third.md");
      await isOut(a);
    });

    it("its folder renamed: it stays out", async () => {
      const a = app();
      a.open("sub/alpha.md", "secret-TEXT");
      takeOut("alpha.md");
      act(() => a.state.rewriteTabPaths("r", "sub", "top"));
      expect(a.state.paneManager.activePane().selectedFile()?.path).toBe("top/alpha.md");
      await isOut(a);
    });

    it("moved to another open folder: it stays out", async () => {
      const a = takenOut();
      act(() => a.state.addRoot({ collapsed: false, entries: [], id: "q", name: "q" }));
      act(() => a.state.noteFileMoved("r/alpha.md", "q/in/alpha.md"));
      const pane = a.state.paneManager.activePane();
      act(() => {
        pane.tabs.updateTabFile(tabOf(a, "alpha.md").id, "in/alpha.md", "alpha.md", "q", {});
        pane.setSelectedFile({ name: "alpha.md", path: "in/alpha.md", kind: "file" });
        pane.setSelectedRootId("q");
      });
      await isOut(a);
    });

    it("a draft saved to a file for the first time: it stays out", async () => {
      const a = app();
      const draft = "scratch://Untitled-1.md";
      a.open(draft, "secret-TEXT", "__scratch__");
      takeOut("Untitled-1.md");
      act(() => a.state.noteDraftSaved(tabOf(a, draft), "/w/notes.md"));
      a.open("notes.md", "secret-TEXT", "/w");
      await isOut(a);
    });

    it("another document opened brings its chip, also a new one with the old name", async () => {
      const a = takenOut();
      rename(a);
      a.open("alpha.md", NEW_ALPHA);
      expect(chips()).toEqual(["alpha.md"]);
      takeOut("alpha.md");
      a.open("beta.md");
      expect(chips()).toEqual(["beta.md"]);
      // The rename was of the first alpha.md, not of the new one.
      a.open("alpha.md", NEW_ALPHA);
      takeOut("alpha.md");
      a.open("other.md");
      expect(chips()).toEqual(["other.md"]);
    });

    it("closed and opened again, it has its chip", () => {
      const a = takenOut();
      rename(a);
      a.closeDocuments();
      a.open("other.md");
      expect(chips()).toEqual(["other.md"]);
    });

    it("two panes: the rename keeps it out, and to go to the other document and back brings it", async () => {
      const a = app();
      a.open("beta.md");
      act(() => a.state.paneManager.splitFromActive());
      const pane = a.state.paneManager.activePane();
      const file = { name: "alpha.md", path: "alpha.md", kind: "file" as const };
      act(() => pane.tabs.openTab(file, "r"));
      act(() => {
        pane.setSelectedFile(file);
        pane.setSelectedRootId("r");
        pane.setEditorContent("secret-TEXT");
        pane.setSavedContent("secret-TEXT");
      });
      takeOut("alpha.md");
      rename(a);
      await isOut(a);
      const here = a.state.paneManager.panes().indexOf(pane);
      act(() => a.state.paneManager.setActivePane(1 - here));
      expect(chips()).toEqual(["beta.md"]);
      act(() => a.state.paneManager.setActivePane(here));
      expect(chips()).toEqual(["other.md"]);
    });
  });

  describe("the parts that a waiting message has of its own (review, F2)", () => {
    it("its mention comes back to the field and is taken out: the file does not go", async () => {
      const a = app();
      send("one");
      mention("two ", "alpha");
      enter();
      rename(a);
      await settle();
      button("Stop");
      await settle();
      expect([pills(), chips()]).toEqual([["@alpha.md"], []]);
      type("two");
      expect(chips()).toEqual([]);
      later();
      enter();
      await a.answer();
      expect(a.requests().at(-1)).toEqual({ files: [], words: "two" });
    });

    it("its closed document is renamed twice while it is read: the text of now goes", async () => {
      const a = app();
      a.open("alpha.md");
      send("one");
      send("two");
      a.closeDocuments();
      const slow = new Map<string, (text: string) => void>();
      for (const name of ["alpha.md", "b.md"]) a.disk.set(name, new Promise((resolve) => slow.set(name, resolve)));
      a.disk.set("c.md", "now-TEXT");
      await a.answer();
      move(a, "alpha.md", "b.md");
      await settle();
      move(a, "b.md", "c.md");
      await settle();
      for (const land of slow.values()) land("stale-TEXT");
      await a.answer();
      expect(a.asked.map(({ path }) => path)).toEqual(["alpha.md", "b.md", "c.md"]);
      expect(a.requests().at(-1)!.files).toEqual(["now-TEXT"]);
    });

    it("its document failed, and is renamed: the row still says it, and waits", async () => {
      const a = app();
      a.open("alpha.md");
      send("one");
      send("two");
      a.closeDocuments();
      await a.answer();
      await settle();
      expect(says()).toEqual(["Failed to read alpha.md"]);
      a.disk.set("other.md", "now-TEXT");
      move(a, "alpha.md", "other.md");
      await settle();
      expect(says()).toEqual(["Failed to read other.md"]);
      expect(a.requests()).toHaveLength(1);
    });
  });

  describe("a store with no room (review, F1)", () => {
    const LONG = "a-much-longer-name.md";
    const MESSAGES = "markdraw-ai-chat-msgs-";
    const AGO = 1_700_000_000_000;
    const saved = () => new Promise((resolve) => setTimeout(resolve, 600));
    const nameIn = (id: string) => getChatMessages(id)[0]?.context?.[0]?.label;
    /** Chats c1 to c3, with alpha.md in each. With `open`, c2 is open too: a
     *  chat that is closed leaves another one on the screen, and none is made. */
    function chatsWith(open: string | null) {
      const sessions = [1, 2, 3].map((n) => ({
        id: `c${n}`, title: `t${n}`, createdAt: AGO + n, lastActiveAt: AGO + n, isArchived: false, isOpen: open !== null && n > 1, mode: "build" as const,
      }));
      for (const { id } of sessions) {
        setChatMessages(id, [
          { role: "user", content: `asked in ${id}`, context: [{ id: "mention:r:alpha.md", kind: "file", label: "alpha.md", path: "alpha.md", rootId: "r" }] },
          { role: "assistant", content: "ok" },
        ]);
      }
      setChatSessionsIndex({ sessions, activeId: open });
      return app();
    }
    /** From now on the store takes `room` more characters of chats: with the
     *  first number, an index with a pin, and not the longer name. The answer
     *  gives it room again. */
    function fill({ room = 35, error = "QuotaExceededError" } = {}): () => void {
      const data = new Map(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]));
      const isChat = (key: string) => key.startsWith("markdraw-ai-chat");
      const size = () => [...data].reduce((sum, [key, value]) => sum + (isChat(key) ? key.length + value.length : 0), 0);
      let most = size() + room;
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => data.get(key) ?? null,
        removeItem: (key: string) => void data.delete(key),
        setItem: (key: string, value: string) => {
          if (isChat(key) && size() - (data.get(key)?.length ?? -key.length) + value.length > most) throw new DOMException("full", error);
          data.set(key, value);
        },
        clear: () => data.clear(),
        key: (i: number) => [...data.keys()][i] ?? null,
        get length() {
          return data.size;
        },
      });
      onTestFinished(() => void vi.unstubAllGlobals());
      return () => void (most = Infinity);
    }
    const words = () => ["c1", "c2", "c3"].map((id) => getChatMessages(id).map(({ content }) => content));
    const ALL = ["c1", "c2", "c3"].map((id) => [`asked in ${id}`, "ok"]);

    it("closed chats: none is lost, and they show the new name until the app ends", async () => {
      const a = chatsWith(null);
      await saved();
      fill();
      move(a, "alpha.md", LONG);
      await saved();
      expect(words()).toEqual(ALL);
      expect(nameIn("c1")).toBe("alpha.md");
      // A second one, with room again: each follows the name of now.
      act(() => a.chats.openFromHistory("c1"));
      await settle();
      expect(shownFiles()).toEqual([LONG]);
      move(a, LONG, "z.md");
      await saved();
      expect(["c1", "c2", "c3"].map(nameIn)).toEqual(["z.md", "z.md", "z.md"]);
    });

    it("an open chat: none is lost by its save, nor when it is closed after", async () => {
      const a = chatsWith("c3");
      await saved();
      fill();
      move(a, "alpha.md", LONG);
      await saved();
      expect(shownFiles()).toEqual([LONG]);
      expect(words()).toEqual(ALL);
      act(() => a.state.closeChat("c3"));
      await saved();
      expect(words()).toEqual(ALL);
      expect(nameIn("c3")).toBe("alpha.md");
      act(() => a.chats.openFromHistory("c3"));
      await settle();
      expect(shownFiles()).toEqual([LONG]);
    });

    it("a new message that has no room takes none from another chat, and is stored when there is room", async () => {
      for (const when of ["before", "after"]) {
        const a = chatsWith("c3");
        await saved();
        const makeRoom = fill();
        if (when === "after") {
          move(a, "alpha.md", LONG);
          await saved();
        }
        send("a new question");
        if (when === "before") move(a, "alpha.md", LONG);
        await saved();
        expect(words()).toEqual(ALL);
        expect(said(a)).toContain("a new question");
        makeRoom();
        await a.answer("c3");
        await saved();
        expect(words()).toEqual([ALL[0], ALL[1], ["asked in c3", "ok", "a new question", "ok"]]);
        expect(nameIn("c3")).toBe(LONG);
        vi.unstubAllGlobals();
        cleanup();
        localStorage.clear();
      }
    });

    it("a closed chat that is renamed, opened, and closed again: none is lost", async () => {
      const a = chatsWith("c3");
      await saved();
      act(() => a.state.closeChat("c3"));
      await saved();
      fill();
      move(a, "alpha.md", LONG);
      for (const _ of [1, 2]) {
        act(() => a.chats.openFromHistory("c3"));
        await saved();
        expect(shownFiles()).toEqual([LONG]);
        expect(words()).toEqual(ALL);
        expect(nameIn("c3")).toBe("alpha.md");
        act(() => a.state.closeChat("c3"));
        await saved();
        expect(words()).toEqual(ALL);
      }
    });

    it("a chat that got a message, saved before its file is renamed, and then closed: none is lost", async () => {
      const a = chatsWith("c3");
      send("a new question");
      await a.answer();
      await saved();
      expect(nameIn("c3")).toBe("alpha.md");
      fill();
      move(a, "alpha.md", LONG);
      act(() => a.state.closeChat("c3"));
      await saved();
      const all = [...ALL.slice(0, 2), ["asked in c3", "ok", "a new question", "ok"]];
      expect(words()).toEqual(all);
      act(() => a.chats.openFromHistory("c3"));
      await saved();
      expect(shownFiles()).toEqual([LONG]);
      expect(words()).toEqual(all);
    });

    it("opened, and renamed before its first save: none is lost", async () => {
      const a = chatsWith("c3");
      await saved();
      act(() => a.state.closeChat("c3"));
      await saved();
      fill();
      act(() => a.chats.openFromHistory("c3"));
      move(a, "alpha.md", LONG);
      await saved();
      expect(shownFiles()).toEqual([LONG]);
      expect(words()).toEqual(ALL);
    });

    it("an open chat that is renamed, then another tab and back, and a pin: none is lost", async () => {
      const a = chatsWith("c3");
      await saved();
      fill();
      move(a, "alpha.md", LONG);
      act(() => a.chats.activateSession("c2"));
      await saved();
      act(() => a.chats.activateSession("c3"));
      await saved();
      act(() => a.chats.setPinned("c3", true));
      await saved();
      expect(a.chats.sessions().find(({ id }) => id === "c3")!.isPinned).toBe(true);
      expect(words()).toEqual(ALL);
    });

    it("the app starts with a chat that has the old name in the store: none is lost", async () => {
      const before = chatsWith("c3");
      await saved();
      fill();
      move(before, "alpha.md", LONG);
      await saved();
      cleanup();
      const a = app();
      await saved();
      expect(a.chats.activeId()).toBe("c3");
      expect(words()).toEqual(ALL);
    });

    it("the copy of a renamed chat is a new chat: it takes no room from another, and is stored when there is room", async () => {
      const a = chatsWith("c3");
      await saved();
      const makeRoom = fill();
      move(a, "alpha.md", LONG);
      act(() => a.state.forkChat("c3"));
      const copy = a.chats.activeId()!;
      expect(copy).not.toBe("c3");
      await saved();
      expect(words()).toEqual(ALL);
      makeRoom();
      act(() => a.state.closeChat(copy));
      expect(getChatMessages(copy).map(({ content }) => content)).toEqual(["asked in c3", "ok"]);
      expect(nameIn(copy)).toBe(LONG);
    });

    it("the same words sent with another file are not a rename: the new file is stored when there is room", async () => {
      const a = chatsWith("c3");
      await saved();
      const makeRoom = fill();
      a.tree({ label: LONG, path: LONG, rootId: "r" });
      button("Edit and resend");
      later();
      enter();
      await a.answer();
      await saved();
      expect(words()).toEqual(ALL);
      makeRoom();
      act(() => a.state.closeChat("c3"));
      expect(words()).toEqual(ALL);
      expect(nameIn("c3")).toBe(LONG);
    });

    it.each(["send, then rename", "rename, then send"])("%s, with nothing shown between: both are stored", async (order) => {
      const a = app();
      a.tree(ALPHA);
      send("one");
      await a.answer();
      await saved();
      const steps = [() => void a.chats.activeStore().sendMessage("two"), () => a.state.noteFileMoved("r/alpha.md", "r/z.md")];
      if (order === "rename, then send") steps.reverse();
      for (const step of steps) step();
      flush();
      await saved();
      const stored = getChatMessages(a.chats.activeId()!);
      expect(stored.map(({ content, context }) => [content, context?.map(({ label }) => label)])).toEqual([
        ["one", ["z.md"]],
        ["ok", undefined],
        ["two", ["z.md"]],
      ]);
    });

    it("a message that had no room, then a rename: the close still saves it, when there is room by then", async () => {
      const a = chatsWith("c3");
      await saved();
      const makeRoom = fill();
      send("a new question");
      await saved();
      move(a, "alpha.md", LONG);
      await saved();
      expect(words()).toEqual(ALL);
      makeRoom();
      act(() => a.state.closeChat("c3"));
      expect(words()).toEqual([ALL[0], ALL[1], ["asked in c3", "ok", "a new question"]]);
    });

    it("with room, an open chat that is closed has the new name in the store", async () => {
      const a = chatsWith("c3");
      await saved();
      move(a, "alpha.md", LONG);
      expect(["c1", "c2", "c3"].map(nameIn)).toEqual([LONG, LONG, LONG]);
      act(() => a.state.closeChat("c3"));
      expect(nameIn("c3")).toBe(LONG);
    });

    it.each(["a write", "a read"])("%s that fails for another reason: the tabs and the attached files follow", async (what) => {
      const a = chatsWith("c3");
      a.open("alpha.md");
      a.tree(BETA);
      await saved();
      fill({ room: -1e9, error: "SecurityError" });
      if (what === "a read") {
        const { getItem } = localStorage;
        localStorage.getItem = (key) => {
          if (key.startsWith(MESSAGES)) throw new DOMException("no", "SecurityError");
          return getItem(key);
        };
      }
      rename(a);
      move(a, "beta.md", "better.md");
      expect(chips()).toEqual(["other.md", "better.md"]);
      expect(shownFiles()).toEqual(["other.md"]);
    });
  });

  describe("after a restart", () => {
    it.each(["open", "closed"])("renamed with the chat %s: the document of the message is found", async (chatIs) => {
      const before = app();
      before.open("alpha.md", "asked-TEXT");
      send("one");
      await before.answer();
      const chat = before.chats.activeId()!;
      if (chatIs === "closed") act(() => before.state.closeChat(chat));
      rename(before);
      const a = restart(before, chat);
      a.disk.set("alpha.md", NEW_ALPHA);
      a.disk.set("other.md", "now-TEXT");
      act(() => a.chats.openFromHistory(chat));
      expect(shownFiles()).toEqual(["other.md"]);
      button("Regenerate");
      await waitFor(() => expect(a.requests(chat)).toHaveLength(1));
      expect(a.requests(chat)[0]!.files).toEqual(["now-TEXT"]);
    });

    it("two files changed names before the chat is opened: each move counts once", async () => {
      const before = app();
      before.open("alpha.md", "asked-TEXT");
      send("one");
      await before.answer();
      const chat = before.chats.activeId()!;
      const a = restart(before, chat);
      move(a, "alpha.md", "tmp.md");
      move(a, "beta.md", "alpha.md");
      move(a, "tmp.md", "beta.md");
      a.disk.set("alpha.md", "was-beta-TEXT");
      a.disk.set("beta.md", "was-alpha-TEXT");
      act(() => a.chats.openFromHistory(chat));
      button("Regenerate");
      await waitFor(() => expect(a.requests(chat)).toHaveLength(1));
      expect(a.requests(chat)[0]!.files).toEqual(["alpha-TEXT"]);
      expect(a.asked.map(({ path }) => path)).toEqual(["beta.md"]);
    });
  });
});

describe("the chip of the open document follows what is sent (C1)", () => {
  it("comes with the first text, goes when the document is empty, and keeps the field focus", () => {
    const a = app();
    a.open("note.md", "");
    expect(chips()).toEqual([]);
    field().focus();
    a.edit("hello");
    expect(chips()).toEqual(["note.md"]);
    expect(document.activeElement).toBe(field());
    a.edit("");
    expect(chips()).toEqual([]);
    expect(document.activeElement).toBe(field());
  });
});

describe("the empty chat counts what is sent, open document once (C3)", () => {
  it("a drawing, the open Markdown twice and an AsciiDoc: two taken out, one singular document left", async () => {
    const a = app();
    a.open("note.md", "OPEN-TEXT");
    const DRAWING: AiMentionEntry = { label: "map.excalidraw", path: "map.excalidraw", rootId: "r" };
    const GUIDE: AiMentionEntry = { label: "guide.adoc", path: "guide.adoc", rootId: "r" };
    a.tree({ label: "note.md", path: "note.md", rootId: "r" });
    a.tree(DRAWING);
    a.tree(GUIDE);
    // The open document counts once, though "Add to chat" added it again.
    expect(a.state.sentContextItems().map((item) => item.path)).toEqual([
      "note.md",
      "map.excalidraw",
      "guide.adoc",
    ]);
    expect(field().placeholder).toBe("Ask about these documents…");
    expect(document.body.textContent).toContain("Ask anything about these documents");
    takeOut("map.excalidraw");
    takeOut("guide.adoc");
    expect(chips()).toEqual(["note.md"]);
    expect(a.state.sentContextItems().map((item) => item.path)).toEqual(["note.md"]);
    expect(field().placeholder).toBe("Ask about this document…");
    expect(document.body.textContent).toContain("Ask anything about this document");
    expect(document.body.textContent).not.toContain("Ask anything about these documents");
    send("hi");
    await a.answer();
    expect(a.requests()).toEqual([{ files: ["OPEN-TEXT"], words: "hi" }]);
  });
});
