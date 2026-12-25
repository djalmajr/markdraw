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
      createAIProvider: () => provider,
      readChatDocument: async ({ path }) => {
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
        mentionFiles={FILES}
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
    disk,
    /** Opens a document in a tab of its own, saved as it is. */
    open: (name: string, text = `${name}-TEXT`) => {
      const file = { name, path: name, kind: "file" as const };
      act(() => pane.tabs.openTab(file, "r"));
      act(() => {
        pane.setSelectedFile(file);
        pane.setSelectedRootId("r");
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
    button("Send anyway");
    await a.answer();
    expect(a.requests()[1]!.files).toEqual([]);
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
    });
    // Empty, so its file goes for it.
    send("one");
    mention("two ", "alpha");
    mention(field().value, "beta");
    enter();
    await a.reads[1]!.land();
    takeOut("beta.md");
    await a.reads[0]!.land();
    await a.answer();
    expect(a.requests()[1]).toEqual({ files: ["alpha.md-TEXT", "beta.md-TEXT"], words: "two @alpha.md @beta.md" });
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
    expect(screen.getByRole("status").textContent).toBe("Reading file alpha.md");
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
    expect(screen.getByRole("alert").textContent).toBe("Failed to read file alpha.md");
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
    expect(says()).toEqual(["Reading file alpha.md"]);
    await vi.advanceTimersByTimeAsync(200);
    flush();
    expect(says()).toEqual(["Failed to read file alpha.md"]);
    const landed = a.reads[0]!.land();
    await vi.advanceTimersByTimeAsync(10);
    await landed;
    expect(a.requests()).toEqual([]);
    expect(says()).toEqual(["Failed to read file alpha.md"]);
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
      expect(says()).toEqual(["Failed to read file alpha.md"]);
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
    expect(says()).toEqual(["Failed to read file doc.md"]);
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
    expect(says()).toEqual(["Reading file doc.md"]);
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
    expect(says()).toEqual(["Reading file alpha.md"]);
    await a.reads[0]!.fail();
    expect(says()).toEqual(["Failed to read file alpha.md"]);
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

  it("the keyboard goes on to the next file, then to the message, then to the field", () => {
    const a = app();
    a.tree(ALPHA);
    a.tree(BETA);
    send("one");
    send("two");
    remove("alpha.md").focus();
    act(() => fireEvent.click(remove("alpha.md")));
    expect(document.activeElement).toBe(remove("beta.md"));
    act(() => fireEvent.click(remove("beta.md")));
    const cancel = screen.getByRole("button", { name: "Cancel queued message" });
    expect(document.activeElement).toBe(cancel);
    act(() => fireEvent.click(cancel));
    expect(document.activeElement).toBe(field());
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
    expect(says()).toEqual(["Failed to read file alpha.md"]);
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
