// MRK-238, MRK-246: what the person wrote in the composer is never lost, and
// the context count is the size of what is sent. On the mounted panel, with
// the real app state, its conversations and its context.
// happy-dom does not lay out: the carets here are the ones set by code.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Show, createRoot, createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import type { AIMessage, AIProvider, AIStreamPart, AITool } from "@markdraw/ai/types.ts";
import { createProvider } from "@markdraw/ai/adapter.ts";
import { createAppState, type ThemeMode } from "../composables/create-app-state.ts";
import { AiPanel, type AiMentionEntry } from "./ai-panel.tsx";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  switchLocale("en");
  flush();
});

const act = (run: () => unknown): void => {
  run();
  flush();
};
/** Lets the promises of a send settle. */
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
};

const ALPHA: AiMentionEntry = { label: "alpha.md", path: "a/alpha.md", rootId: "r" };
const BETA: AiMentionEntry = { label: "beta.md", path: "beta.md", rootId: "r" };
const TWIN: AiMentionEntry = { label: "alpha.md", path: "b/alpha.md", rootId: "r" };
const idOf = (file: AiMentionEntry) => `mention:${file.rootId}:${file.path}`;
const textOf = (file: AiMentionEntry) => `TEXT OF ${file.path}`;

interface Options {
  tools?: () => AITool[] | Promise<AITool[]>;
  instructions?: () => string | undefined;
  skill?: (userMessage: string) => string | undefined;
  mention?: (file: AiMentionEntry, land: () => void) => void;
  /** Used in place of the provider of the test, when it answers one. */
  provider?: () => AIProvider | undefined;
}

/** How a reply ends, when not with words. */
type Answer = "fails" | "only a call" | "a call, then waits";

/** The app with a provider whose replies wait for `answer`. */
function app(options: Options = {}) {
  const sent: AIMessage[][] = [];
  const replies: ((how?: Answer) => void)[] = [];
  let connected = true;
  const provider: AIProvider = {
    async *chat(messages, opts): AsyncIterable<AIStreamPart> {
      sent.push([...messages]);
      const next = () =>
        new Promise<Answer | "stopped" | undefined>((resolve) => {
          replies.push(resolve);
          opts?.signal?.addEventListener("abort", () => resolve("stopped"));
        });
      let how = await next();
      if (how === "a call, then waits") {
        yield { type: "tool-call", toolCallId: "1", toolName: "t", args: { a: "g".repeat(3990) } };
        yield { type: "tool-result", toolCallId: "1", toolName: "t", result: "r".repeat(7998) };
        yield { type: "text-delta", text: "w".repeat(4000) };
        how = await next();
        if (!how) {
          yield { type: "done" };
          return;
        }
      }
      if (how === "stopped") yield { type: "error", code: "aborted", message: "aborted" };
      else if (how === "fails") yield { type: "error", code: "network", message: "offline" };
      else if (how === "only a call") {
        yield { type: "tool-call", toolCallId: "1", toolName: "t", args: {} };
        yield { type: "tool-result", toolCallId: "1", toolName: "t", result: "r".repeat(8000) };
        yield { type: "done" };
      }
      else {
        yield { type: "text-delta", text: `a${sent.length}` };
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
      createAIProvider: () => (connected ? (options.provider?.() ?? provider) : null),
      ...(options.tools ? { getAITools: options.tools } : {}),
      getCustomInstructions: () => {
        const text = options.instructions?.();
        return text ? { mode: "append", text } : undefined;
      },
      getSkillContext: ({ userMessage }) => options.skill?.(userMessage),
    }),
  }));
  flush();
  onTestFinished(dispose);
  const land = (file: AiMentionEntry) =>
    state.addFileMention({ content: textOf(file), label: file.label, path: file.path, rootId: file.rootId });
  const [shown, setShown] = createSignal(true);
  const mount = () =>
    render(() => (
      <Show when={shown()}>
        <AiPanel
          store={state.aiSessions.activeStore()}
          activeFileContext={state.activeFileContext()}
          contextItems={state.aiContextItems()}
          sentContextItems={state.sentContextItems}
          contextLimit={limit()}
          mentionFiles={() => [ALPHA, BETA, TWIN]}
          slashCommands={[
            { name: "sum", template: "Summarize: $ARGUMENTS" },
            { name: "fix", template: "Fix this\n\n$ARGUMENTS\n\nand explain" },
          ]}
          onMention={(file) => (options.mention ? options.mention(file, () => land(file)) : land(file))}
          onRemoveContext={state.removeAiContext}
          onReorderContext={state.reorderAiContext}
          onDismissActiveFile={state.dismissActiveFileContext}
          mode={state.aiMode()}
          onModeChange={state.setAiMode}
        />
      </Show>
    ));
  const [limit, setLimit] = createSignal<number | undefined>(undefined);
  const chats = state.aiSessions;
  return {
    state,
    chats,
    sent,
    land,
    mount,
    setLimit,
    show: (on: boolean) => act(() => setShown(on)),
    disconnect: () => (connected = false),
    /** Ends the reply in course and lets what follows begin. */
    answer: async (how?: Answer) => {
      await waitFor(() => expect(replies.length).toBeGreaterThan(0));
      replies.splice(0).forEach((reply) => reply(how));
      await settle();
    },
    items: () => state.aiContextItems().map((item) => item.id),
    /** The words of the last request, without the text of the attached files. */
    asked: () => sent.map((messages) => messages.at(-1)!.content.split("</context>\n\n").at(-1)),
  };
}

const field = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
const pills = () => [...document.querySelectorAll(".ai-inline-mention")].map((pill) => pill.textContent);
const editBar = () => document.querySelector(".ai-editing-bar");
const queue = () => [...document.querySelectorAll(".ai-queued-text")].map((row) => row.textContent);

/** Types at the end of the field, as `value` in full. */
function type(value: string): void {
  field().value = value;
  field().setSelectionRange(value.length, value.length);
  act(() => fireEvent.input(field()));
}
/** Types `before`, then picks the row `row` of the list for "@name". */
function mention(before: string, name: string, row = 0): void {
  type(`${before}@${name}`);
  act(() => fireEvent.mouseDown(document.querySelectorAll(".ai-mention-item")[row]!));
}
const enter = () => act(() => fireEvent.keyDown(field(), { key: "Enter" }));
/** More than a double press later. */
const later = (): void => {
  const now = performance.now() + 501;
  vi.spyOn(performance, "now").mockReturnValue(now);
};
const edit = (n = 0) => act(() => fireEvent.click(screen.getAllByRole("button", { name: "Edit and resend" })[n]!));
const cancelEdit = () => act(() => fireEvent.click(screen.getByRole("button", { name: "Cancel editing" })));
const stop = () => act(() => fireEvent.click(screen.getByRole("button", { name: "Stop" })));

/** A conversation with the questions q1 and q2, answered. */
async function answered(a: ReturnType<typeof app>): Promise<void> {
  for (const question of ["q1", "q2"]) {
    type(question);
    enter();
    await a.answer();
  }
  expect(a.chats.activeStore().messages().map((turn) => turn.content)).toEqual(["q1", "a1", "q2", "a2"]);
}

describe("an edit gives the draft back (MRK-238)", () => {
  it.each(["×", "Escape"])("%s: with its mentions, their items, what was attached and the caret", async (how) => {
    const a = app();
    a.mount();
    await answered(a);
    act(() => a.land(BETA)); // attached from the tree: a chip, no token
    mention("look at ", "alpha");
    field().setSelectionRange(3, 6);
    expect(a.items()).toEqual([idOf(BETA), idOf(ALPHA)]);

    edit();
    expect(field().value).toBe("q1");
    expect(pills()).toEqual([]);
    // The mention of the draft is not for the edited message.
    expect(a.items()).toEqual([idOf(BETA)]);
    type("q1 changed");

    if (how === "×") cancelEdit();
    else act(() => fireEvent.keyDown(field(), { key: "Escape" }));
    await settle();
    expect(editBar()).toBeNull();
    expect(field().value).toBe("look at @alpha.md ");
    expect(pills()).toEqual(["@alpha.md"]);
    expect(a.items()).toEqual([idOf(BETA), idOf(ALPHA)]);
    expect([field().selectionStart, field().selectionEnd]).toEqual([3, 6]);
    expect(document.activeElement).toBe(field());
    // The conversation did not change, and the mention is sent with the draft.
    expect(a.chats.activeStore().messages()).toHaveLength(4);
    later();
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(3));
    expect(a.sent[2]!.at(-1)!.content).toContain(textOf(ALPHA));
  });

  it("sending the edited message: it goes without the mentions of the draft, and the draft is back", async () => {
    const a = app();
    a.mount();
    await answered(a);
    mention("look at ", "alpha");
    edit(1);
    mention("q2 with ", "beta");
    enter();
    expect(editBar()).toBeNull();
    expect(field().value).toBe("look at @alpha.md ");
    expect(pills()).toEqual(["@alpha.md"]);
    await waitFor(() => expect(a.sent).toHaveLength(3));
    const request = a.sent[2]!.at(-1)!.content;
    expect(request).toContain(textOf(BETA));
    expect(request).not.toContain(textOf(ALPHA));
    await a.answer();
    // The mention of the edit left with it; the one of the draft stays.
    expect(a.items()).toEqual([idOf(ALPHA)]);
    expect(a.chats.activeStore().messages().map((turn) => turn.content)).toEqual([
      "q1", "a1", "q2 with @beta.md", "a3",
    ]);
  });

  it("a second Edit keeps the same draft behind", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("my draft");
    edit(0);
    edit(1);
    expect(field().value).toBe("q2");
    cancelEdit();
    expect(field().value).toBe("my draft");
  });

  it("a mention still being read when the edit begins is there after it", async () => {
    const reads: (() => void)[] = [];
    const a = app({ mention: (_file, land) => reads.push(land) });
    a.mount();
    await answered(a);
    mention("", "alpha");
    edit();
    cancelEdit();
    // Both readings end at once.
    act(() => reads.forEach((land) => land()));
    await settle();
    expect(a.items()).toEqual([idOf(ALPHA)]);
    expect(pills()).toEqual(["@alpha.md"]);
  });

  it("with no provider the edit stays open, and says why", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("my draft");
    edit();
    type("q1 changed");
    a.disconnect();
    enter();
    expect(field().value).toBe("q1 changed");
    expect(editBar()).not.toBeNull();
    expect(a.chats.activeStore().error()).toEqual({ code: "no_provider" });
    expect(a.chats.activeStore().messages()).toHaveLength(4);
    cancelEdit();
    expect(field().value).toBe("my draft");
  });

  it("the reply that ends while an edit is open changes nothing in the field", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("my draft");
    edit();
    type("q1 changed");
    act(() => fireEvent.click(screen.getByRole("button", { name: "Regenerate" })));
    enter(); // not now: a reply is in course
    expect(field().value).toBe("q1 changed");
    await a.answer();
    expect(field().value).toBe("q1 changed");
    expect(editBar()).not.toBeNull();
    enter();
    await a.answer();
    expect(a.chats.activeStore().messages()[0]!.content).toBe("q1 changed");
    expect(field().value).toBe("my draft");
  });
});

describe("Enter pressed twice, or kept down (MRK-238)", () => {
  const press = (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    act(() => field().dispatchEvent(event));
    return event.defaultPrevented;
  };

  it("the second press after an edit does not send the draft that came back; one made later does", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("half written");
    edit();
    type("q1 changed");
    enter();
    enter();
    expect(queue()).toEqual([]);
    expect(field().value).toBe("half written");
    later();
    enter();
    expect(queue()).toEqual(["half written"]);
  });

  it.each(["×", "Stop"])("the same when the draft came back by the %s", async (how) => {
    const a = app();
    a.mount();
    await answered(a);
    if (how === "×") {
      type("half written");
      edit();
      cancelEdit();
    } else {
      type("q3");
      enter();
      type("half written");
      enter();
      stop();
    }
    await settle();
    const before = a.sent.length;
    enter();
    await settle();
    expect(field().value).toBe("half written");
    expect(a.sent).toHaveLength(before);
  });

  it.each(["a tab", "the history"])("the wait does not go to another chat, by %s", async (way) => {
    const a = app();
    a.mount();
    const other = a.chats.activeId()!;
    type("draft of the other");
    act(() => a.chats.createSession());
    if (way === "the history") act(() => a.chats.closeSession(other));
    await answered(a);
    type("half written");
    edit();
    cancelEdit();
    act(() => (way === "a tab" ? a.chats.activateSession(other) : a.chats.openFromHistory(other)));
    enter();
    await waitFor(() => expect(a.asked().at(-1)).toBe("draft of the other"));
  });

  it("who writes and sends at once is not held", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("half written");
    edit();
    cancelEdit();
    type("half written, now whole");
    enter();
    await waitFor(() => expect(a.asked().at(-1)).toBe("half written, now whole"));
  });

  it("kept down: no message, no choice of a list; with Shift it still writes lines", async () => {
    const a = app();
    a.mount();
    type("hello");
    expect(press({ repeat: true })).toBe(true);
    expect(field().value).toBe("hello");
    expect(press({ repeat: true, shiftKey: true })).toBe(false);
    type("/su");
    press({ repeat: true });
    expect(field().value).toBe("/su");
    press();
    expect(field().value).toBe("/sum ");
    press({ repeat: true });
    await settle();
    expect(a.sent).toHaveLength(0);
    press();
    await waitFor(() => expect(a.sent).toHaveLength(1));
  });
});

describe("Enter twice on Edit and resend (MRK-238)", () => {
  it.each([["pressed twice", {}], ["kept down", { repeat: true }]] as const)(
    "%s: the edit opens and is not sent; a later one sends it",
    async (_how, init) => {
      const a = app();
      a.mount();
      await answered(a);
      edit(0);
      // The first Enter put the focus in the field, so the next one lands there.
      expect(document.activeElement).toBe(field());
      act(() => fireEvent.keyDown(field(), { key: "Enter", ...init }));
      await settle();
      expect(editBar()).not.toBeNull();
      expect(field().value).toBe("q1");
      expect(a.sent).toHaveLength(2);
      expect(a.chats.activeStore().messages()).toHaveLength(4);
      later();
      enter();
      await waitFor(() => expect(a.sent).toHaveLength(3));
    },
  );

  it("who changes it and sends at once is not held", async () => {
    const a = app();
    a.mount();
    await answered(a);
    edit(0);
    type("q1!");
    enter();
    await waitFor(() => expect(a.asked().at(-1)).toBe("q1!"));
  });
});

describe("the chips are what is sent (MRK-238)", () => {
  const chips = () => [...document.querySelectorAll(".ai-context-chip-label")].map((chip) => chip.textContent);
  const open = (a: ReturnType<typeof app>, name: string, path: string, text: string, rootId = "r") =>
    act(() => {
      const pane = a.state.paneManager.activePane();
      pane.setSelectedFile({ name, path, kind: "file" });
      pane.setSelectedRootId(rootId);
      pane.setEditorContent(text);
    });
  const attach = (a: ReturnType<typeof app>, label: string, path: string, content: string, rootId = "r") =>
    act(() => a.state.addFileMention({ content, label, path, rootId }));
  /** Sends a message, and tells the texts of the files that went with it. */
  async function filesSent(a: ReturnType<typeof app>): Promise<string[]> {
    const counted = a.chats.activeStore().requestSize("hi").context;
    type("hi");
    enter();
    await a.answer();
    const content = a.sent.at(-1)!.at(-1)!.content;
    // What is counted is what went before the words.
    expect(content.length).toBe(counted === 0 ? 2 : counted + "\n\nhi".length);
    return content.match(/[A-Z]+-TEXT/g) ?? [];
  }

  it("a drawing attached is sent, also while it is the open one, with one chip", async () => {
    const a = app();
    open(a, "plan.excalidraw", "plan.excalidraw", "");
    a.mount();
    // Open and not attached: the model reads it with a tool.
    expect(await filesSent(a)).toEqual([]);
    attach(a, "plan.excalidraw", "plan.excalidraw", "DRAWING-TEXT");
    expect(chips()).toEqual(["plan.excalidraw"]);
    expect(await filesSent(a)).toEqual(["DRAWING-TEXT"]);
    open(a, "notes.md", "notes.md", "NOTES-TEXT");
    expect(chips()).toEqual(["notes.md", "plan.excalidraw"]);
    expect(await filesSent(a)).toEqual(["NOTES-TEXT", "DRAWING-TEXT"]);
    open(a, "plan.excalidraw", "plan.excalidraw", "");
    expect(await filesSent(a)).toEqual(["DRAWING-TEXT"]);
    // Its chip is of the file, however it got there: removed, nothing goes.
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove from context" })));
    expect(chips()).toEqual([]);
    expect(await filesSent(a)).toEqual([]);
  });

  it.each([
    ["an image", "photo.png", "PICTURE-TEXT", ""],
    ["a PDF", "paper.pdf", "PAPER-TEXT", ""],
    ["an empty document", "empty.md", "KEPT-TEXT", "  "],
  ])("%s open does not take out the same file attached", async (_what, name, text, buffer) => {
    const a = app();
    open(a, name, name, buffer);
    a.mount();
    attach(a, name, name, text);
    expect(chips()).toEqual([name]);
    expect(await filesSent(a)).toEqual([text]);
  });

  it("a text open and attached goes once, as it is in the editor; its twin of another folder goes too", async () => {
    const a = app();
    open(a, "notes.md", "notes.md", "EDITED-TEXT");
    a.mount();
    attach(a, "notes.md", "notes.md", "SAVED-TEXT");
    expect(chips()).toEqual(["notes.md"]);
    expect(await filesSent(a)).toEqual(["EDITED-TEXT"]);
    attach(a, "notes.md", "notes.md", "OTHER-TEXT", "r2");
    expect(chips()).toEqual(["notes.md", "notes.md"]);
    expect(await filesSent(a)).toEqual(["EDITED-TEXT", "OTHER-TEXT"]);
    // The twin is open now, and the first one is only attached.
    open(a, "notes.md", "notes.md", "TWIN-TEXT", "r2");
    expect(chips()).toEqual(["notes.md", "notes.md"]);
    expect(await filesSent(a)).toEqual(["TWIN-TEXT", "SAVED-TEXT"]);
  });

  it("the chip taken out comes back with the file of the same path of another folder", async () => {
    const a = app();
    open(a, "notes.md", "notes.md", "FIRST-TEXT");
    a.mount();
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove from context" })));
    expect(await filesSent(a)).toEqual([]);
    open(a, "notes.md", "notes.md", "SECOND-TEXT", "r2");
    expect(chips()).toEqual(["notes.md"]);
    expect(await filesSent(a)).toEqual(["SECOND-TEXT"]);
  });

  it("after a rename of the open file, or its folder closed, the attached one has its chip and is sent", async () => {
    const a = app();
    open(a, "old.md", "old.md", "EDITED-TEXT");
    a.mount();
    attach(a, "old.md", "old.md", "SAVED-TEXT");
    open(a, "new.md", "new.md", "EDITED-TEXT");
    expect(chips()).toEqual(["new.md", "old.md"]);
    expect(await filesSent(a)).toEqual(["EDITED-TEXT", "SAVED-TEXT"]);
    act(() => a.state.removeRoot("r"));
    expect(chips()).toEqual(["old.md"]);
    expect(await filesSent(a)).toEqual(["SAVED-TEXT"]);
  });
});

describe("a command that came back with other texts (MRK-238)", () => {
  /** `texts` wait behind a reply and Stop gives them back over `own`. */
  async function backWith(texts: string[], own = ""): Promise<ReturnType<typeof app>> {
    const a = app();
    a.mount();
    type("one");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    for (const text of texts) {
      type(text);
      enter();
    }
    type(own);
    stop();
    await settle();
    later();
    return a;
  }
  const sentNext = async (a: ReturnType<typeof app>) => {
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(2));
    return a.sent[1]!.at(-1)!.content;
  };

  it("after another text it is still a command", async () => {
    const a = await backWith(["two", "/sum the text"]);
    expect(field().value).toBe("two\n\n/sum the text");
    expect(await sentNext(a)).toBe("two\n\nSummarize: the text");
  });

  it("before another text it does not take it as its own", async () => {
    const a = await backWith(["/fix a\n\nb"], "my other question");
    expect(field().value).toBe("/fix a\n\nb\n\nmy other question");
    expect(await sentNext(a)).toBe("Fix this\n\na\n\nb\n\nand explain\n\nmy other question");
  });

  it.each(["at once", "after another tab"])(
    "another command written over everything is the command that is sent (%s)",
    async (when) => {
      const a = await backWith(["two", "/sum the text"]);
      if (when === "after another tab") {
        const id = a.chats.activeId()!;
        act(() => a.chats.createSession());
        act(() => a.chats.activateSession(id));
        expect(field().value).toBe("two\n\n/sum the text");
      }
      type("/fix this one\n\nand that");
      expect(await sentNext(a)).toBe("Fix this\n\nthis one\n\nand that\n\nand explain");
    },
  );

  it("another command written before everything takes the words up to the one that came back", async () => {
    const a = await backWith(["two", "/sum the text"]);
    type(`/fix ${field().value}`);
    expect(await sentNext(a)).toBe("Fix this\n\ntwo\n\nand explain\n\nSummarize: the text");
  });

  it("a paragraph taken out of a command does not bring in the next text", async () => {
    const a = await backWith(["/fix a\n\nb"], "my other question");
    type("/fix a\n\nmy other question");
    expect(await sentNext(a)).toBe("Fix this\n\na\n\nand explain\n\nmy other question");
  });

  it("two of the same name, both changed, stay two", async () => {
    const a = await backWith(["/sum a", "/sum b"]);
    type("/sum a!\n\n/sum b!");
    expect(await sentNext(a)).toBe("Summarize: a!\n\nSummarize: b!");
  });

  it("the one being written, and one whose words are changed later, too", async () => {
    const a = await backWith(["two", "/fix x"], "/sum mine");
    type("two\n\n/fix xyz\n\n/sum mine");
    expect(await sentNext(a)).toBe("two\n\nFix this\n\nxyz\n\nand explain\n\nSummarize: mine");
  });

  it("also after another tab, and after it waited and came back again", async () => {
    const a = await backWith(["two", "/sum the text"]);
    const id = a.chats.activeId()!;
    act(() => a.chats.createSession());
    act(() => a.chats.activateSession(id));
    // A reply in course again, as "Regenerate" makes it.
    act(() => void a.chats.activeStore().retryLast());
    await waitFor(() => expect(a.sent).toHaveLength(2));
    enter();
    expect(queue()).toEqual(["two\n\nSummarize: the text"]);
    stop();
    await settle();
    expect(field().value).toBe("two\n\n/sum the text");
    later();
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(3));
    expect(a.sent[2]!.at(-1)!.content).toBe("two\n\nSummarize: the text");
  });

  it("the field emptied is a new start", async () => {
    const a = await backWith(["two", "/sum the text"]);
    type("");
    type("a note\n\n/sum is a command");
    expect(await sentNext(a)).toBe("a note\n\n/sum is a command");
  });

  it("words that only look like one stay as they are", async () => {
    const a = await backWith(["see", "/etc/hosts is wrong"], "/unknown x");
    expect(await sentNext(a)).toBe("see\n\n/etc/hosts is wrong\n\n/unknown x");
  });
});

describe("an edit belongs to its conversation (MRK-238)", () => {
  /** Ways to leave the chat and come back; `meanwhile` runs while away. */
  const WAYS: [string, (a: ReturnType<typeof app>, meanwhile: () => void) => void][] = [
    ["another tab", (a, meanwhile) => {
      const id = a.chats.activeId()!;
      act(() => a.chats.createSession());
      meanwhile();
      act(() => a.chats.activateSession(id));
    }],
    ["the panel hidden, or the Outline tab", (a, meanwhile) => {
      a.show(false);
      meanwhile();
      a.show(true);
    }],
    ["the chat closed and opened from the history", (a, meanwhile) => {
      const id = a.chats.activeId()!;
      act(() => a.chats.closeSession(id));
      meanwhile();
      act(() => a.chats.openFromHistory(id));
    }],
    ["the chat archived and restored", (a, meanwhile) => {
      const id = a.chats.activeId()!;
      act(() => a.chats.archiveSession(id));
      meanwhile();
      act(() => a.chats.restoreSession(id));
    }],
  ];

  it.each(WAYS)("%s: the edited text, its message and the draft behind are kept", async (_way, leave) => {
    const a = app();
    a.mount();
    await answered(a);
    mention("draft ", "alpha");
    edit(1);
    mention("q2 with ", "beta");
    leave(a, () => {
      expect(editBar()).toBeNull();
      // Nothing of the edit or the draft goes with a message of another chat.
      expect(a.items()).toEqual([]);
      expect(field()?.value ?? "").toBe("");
    });
    expect(field().value).toBe("q2 with @beta.md ");
    expect(pills()).toEqual(["@beta.md"]);
    expect(a.items()).toEqual([idOf(BETA)]);
    expect(editBar()!.textContent).toContain("1 message after it will be replaced");
    enter();
    await a.answer();
    expect(a.chats.activeStore().messages().map((turn) => turn.content)).toEqual([
      "q1", "a1", "q2 with @beta.md", "a3",
    ]);
    expect(field().value).toBe("draft @alpha.md ");
    expect(a.items()).toEqual([idOf(ALPHA)]);
  });

  it("two chats, two edits", async () => {
    const a = app();
    a.mount();
    await answered(a);
    const first = a.chats.activeId()!;
    edit(0);
    type("first edit");
    act(() => a.chats.forkSession(first));
    expect(editBar()).toBeNull();
    edit(1);
    type("second edit");
    act(() => a.chats.activateSession(first));
    expect(field().value).toBe("first edit");
    expect(editBar()!.textContent).toContain("3 messages");
  });

  it("the message is gone on return: the edited text is the draft, before the one behind it", async () => {
    const a = app();
    a.mount();
    await answered(a);
    const id = a.chats.activeId()!;
    mention("draft ", "alpha");
    edit(1);
    mention("q2 with ", "beta");
    act(() => a.chats.createSession());
    act(() => a.chats.storeFor(id)!.restoreCheckpoint(1));
    act(() => a.chats.activateSession(id));
    expect(editBar()).toBeNull();
    expect(field().value).toBe("q2 with @beta.md\n\ndraft @alpha.md ");
    expect(pills()).toEqual(["@beta.md", "@alpha.md"]);
    expect(a.items().sort()).toEqual([idOf(ALPHA), idOf(BETA)].sort());
  });

  it("the message is gone on the screen: Enter sends nothing and keeps both texts", async () => {
    const a = app();
    a.mount();
    await answered(a);
    type("draft");
    edit(1);
    type("q2 changed");
    act(() => a.chats.activeStore().restoreCheckpoint(1));
    enter();
    await settle();
    expect(field().value).toBe("q2 changed\n\ndraft");
    expect(editBar()).toBeNull();
    expect(a.sent).toHaveLength(2);
  });
});

describe("the messages that wait (MRK-238)", () => {
  /** "one" is being answered; "two" with alpha and "three" wait. */
  async function waiting(a: ReturnType<typeof app>): Promise<void> {
    type("one");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    mention("two ", "alpha");
    enter();
    type("three");
    enter();
    expect(queue()).toEqual(["two @alpha.md", "three"]);
    expect(field().value).toBe("");
  }

  it("each is shown, one is removed alone, and the others go in order", async () => {
    const a = app();
    a.mount();
    await waiting(a);
    type("four");
    enter();
    const crosses = screen.getAllByRole("button", { name: "Cancel queued message" });
    expect(crosses).toHaveLength(3);
    act(() => fireEvent.click(crosses[1]!));
    expect(queue()).toEqual(["two @alpha.md", "four"]);
    await a.answer();
    expect(queue()).toEqual(["four"]);
    expect(a.sent[1]!.at(-1)!.content).toContain(textOf(ALPHA));
    await a.answer();
    await a.answer();
    expect(a.asked()).toEqual(["one", "two @alpha.md", "four"]);
    expect(queue()).toEqual([]);
    expect(a.items()).toEqual([]);
  });

  it("an error of the provider, or a change of mode, takes none away", async () => {
    const a = app();
    a.mount();
    await waiting(a);
    act(() => a.state.setAiMode("ask"));
    await a.answer("fails");
    await a.answer("fails");
    await a.answer();
    expect(a.asked()).toEqual(["one", "two @alpha.md", "three"]);
    expect(queue()).toEqual([]);
  });

  it("Stop: their text goes before what is written, with their mentions, and nothing is sent", async () => {
    const a = app();
    a.mount();
    await waiting(a);
    mention("writing ", "beta");
    field().setSelectionRange(2, 2);
    stop();
    await settle();
    expect(queue()).toEqual([]);
    const text = "two @alpha.md\n\nthree\n\nwriting @beta.md ";
    expect(field().value).toBe(text);
    expect(field().selectionStart).toBe(text.indexOf("writing") + 2);
    expect(pills()).toEqual(["@alpha.md", "@beta.md"]);
    expect(a.items()).toEqual([idOf(ALPHA), idOf(BETA)]);
    expect(a.sent).toHaveLength(1);
    // Sent now, it carries both files.
    later();
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(2));
    expect(a.sent[1]!.at(-1)!.content).toContain(textOf(ALPHA));
    expect(a.sent[1]!.at(-1)!.content).toContain(textOf(BETA));
  });

  it("Stop gives a command back as it was typed", async () => {
    const a = app();
    a.mount();
    type("one");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    type("/sum the text");
    enter();
    expect(queue()).toEqual(["Summarize: the text"]);
    stop();
    expect(field().value).toBe("/sum the text");
  });

  it("Stop with the same words for two files keeps them apart", async () => {
    const a = app();
    a.mount();
    type("one");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    mention("", "alpha", 0);
    enter();
    mention("", "alpha", 1);
    stop();
    await settle();
    expect(field().value).toBe("@alpha.md-2\n\n@alpha.md ");
    expect(pills()).toEqual(["@alpha.md-2", "@alpha.md"]);
    // Each word is its own file: without the first, the second stays.
    type("@alpha.md ");
    expect(a.items()).toEqual([idOf(TWIN)]);
  });

  it("Stop gives back the words, and not the file, of a mention removed while it waited", async () => {
    const a = app();
    act(() => {
      const pane = a.state.paneManager.activePane();
      pane.setSelectedFile({ name: "beta.md", path: "beta.md", kind: "file" });
      pane.setSelectedRootId("r");
    });
    a.mount();
    type("one");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    mention("two ", "beta");
    enter();
    // The chip of the open document stands for its mention too.
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove beta.md from the message" })));
    stop();
    await settle();
    expect(field().value).toBe("two @beta.md ");
    expect(pills()).toEqual([]);
    expect(a.items()).toEqual([]);
  });

  it("Stop after the panel was hidden and shown keeps the files of the mentions", async () => {
    const a = app();
    a.mount();
    await waiting(a);
    a.show(false);
    a.show(true);
    stop();
    await settle();
    expect(field().value).toBe("two @alpha.md\n\nthree");
    expect(a.items()).toEqual([idOf(ALPHA)]);
  });

  it.each(["on the screen", "behind another tab", "with the panel hidden"])(
    "the chat closed %s: opened again, it has their text before its draft",
    async (where) => {
      const a = app();
      a.mount();
      await waiting(a);
      type("draft");
      const id = a.chats.activeId()!;
      if (where === "behind another tab") act(() => a.chats.createSession());
      if (where === "with the panel hidden") a.show(false);
      act(() => a.chats.closeSession(id));
      await settle();
      expect(a.items()).toEqual([]);
      expect(field()?.value ?? "").toBe("");
      if (where === "with the panel hidden") a.show(true);
      act(() => a.chats.openFromHistory(id));
      expect(field().value).toBe("two @alpha.md\n\nthree\n\ndraft");
      expect(pills()).toEqual(["@alpha.md"]);
      expect(a.items()).toEqual([idOf(ALPHA)]);
      expect(a.sent).toHaveLength(1);
    },
  );

  it("the last chat closed with its panel leaving at the same time loses nothing", async () => {
    const a = app();
    a.mount();
    await waiting(a);
    type("draft");
    const id = a.chats.activeId()!;
    a.chats.closeSession(id);
    a.show(false);
    await settle();
    act(() => a.chats.openFromHistory(id));
    a.show(true);
    expect(field().value).toBe("two @alpha.md\n\nthree\n\ndraft");
  });

  it("a message with no provider to send it stays in the field, with its mention", async () => {
    const a = app();
    a.mount();
    a.disconnect();
    mention("hello ", "alpha");
    enter();
    await settle();
    expect(field().value).toBe("hello @alpha.md ");
    expect(pills()).toEqual(["@alpha.md"]);
    expect(a.items()).toEqual([idOf(ALPHA)]);
    expect(a.chats.activeStore().messages()).toEqual([]);
    expect(a.chats.activeStore().error()).toEqual({ code: "no_provider" });
  });
});

describe("the context usage counts what is sent (MRK-246)", () => {
  const LABELS = {
    system: "System prompt",
    tools: /^Tool definitions/,
    attached: "Attached context",
    conversation: "Conversation",
    total: "Total (estimated)",
  } as const;
  const trigger = () => screen.getByRole("button", { name: "Context usage" });
  const percent = () => trigger().textContent;
  async function open(): Promise<void> {
    act(() => trigger().focus());
    act(() => fireEvent.click(trigger()));
    await waitFor(() => screen.getByText(LABELS.total));
  }
  const row = (name: keyof typeof LABELS) => screen.getByText(LABELS[name]).nextElementSibling!.textContent;
  const tool = (name: string, chars = 10): AITool => ({
    name,
    description: "d".repeat(chars),
    inputSchema: {},
    execute: async () => null,
  });
  const big = (state: ReturnType<typeof app>["state"], id: string, chars: number) =>
    state.addAiContext({ id, kind: "selection", label: id, content: "x".repeat(chars) });

  it("the attached text is counted as it is sent, in its own line, and the total is the sum", async () => {
    const a = app({ instructions: () => "i".repeat(400) });
    a.mount();
    act(() => big(a.state, "one", 2000));
    await settle();
    await open();
    type("hi");
    enter();
    await waitFor(() => expect(a.sent).toHaveLength(1));
    const preamble = a.sent[0]![0]!.content.slice(0, -"\n\nhi".length);
    expect(preamble).toContain("x".repeat(2000));
    expect(row("attached")).toBe(String(Math.ceil(preamble.length / 4)));
    expect(row("system")).toBe("100");
    // "hi" is in the conversation now: 2 characters, one token.
    expect(row("conversation")).toBe("1");
    expect(row("total")).toBe(String(100 + Math.ceil(preamble.length / 4) + 1));
    await a.answer();
  });

  it("changes at once, with the box closed: item, mention, mode, server, model, conversation", async () => {
    const [servers, setServers] = createSignal(1);
    const a = app({
      tools: async () => Array.from({ length: servers() }, (_, i) => tool(`t${i}`, 4000)),
    });
    a.mount();
    act(() => a.setLimit(10_000));
    await settle();
    // One tool: about 1000 tokens of 10,000.
    expect(percent()).toBe("10% context");
    act(() => big(a.state, "one", 8000));
    expect(percent()).toBe("30% context");
    act(() => a.state.removeAiContext("one"));
    expect(percent()).toBe("10% context");
    // A server connects, and leaves.
    act(() => setServers(3));
    await settle();
    expect(percent()).toBe("30% context");
    act(() => setServers(1));
    await settle();
    expect(percent()).toBe("10% context");
    // Plan has no tools, and has its own prompt.
    act(() => a.state.setAiMode("plan"));
    await settle();
    expect(percent()).toBe("1% context");
    act(() => a.state.setAiMode("build"));
    await settle();
    // Another model.
    act(() => a.setLimit(5_000));
    expect(percent()).toBe("20% context");
    // Another conversation, with a long message.
    const first = a.chats.activeId()!;
    type("y".repeat(4000));
    enter();
    await a.answer();
    expect(percent()).toBe("40% context");
    act(() => a.chats.createSession());
    await settle();
    expect(percent()).toBe("20% context");
    act(() => a.chats.activateSession(first));
    await settle();
    expect(percent()).toBe("40% context");
  });

  it("a mention counts when its text arrives, and leaves with its word", async () => {
    let arrive = () => {};
    const a = app({
      mention: (_file, land) => void (arrive = land),
    });
    a.mount();
    act(() => a.setLimit(50));
    await settle();
    expect(percent()).toBe("0% context");
    mention("", "alpha");
    expect(percent()).toBe("0% context");
    act(() => arrive());
    const counted = parseInt(percent()!, 10);
    expect(counted).toBeGreaterThan(50);
    type("");
    expect(percent()).toBe("0% context");
  });

  it("the button and the open box always say the same", async () => {
    const a = app({ tools: () => [tool("t", 4000)] });
    a.mount();
    act(() => a.setLimit(4_000));
    await settle();
    await open();
    const box = () => {
      const used = row("total")!;
      return used.endsWith("k") ? Number(used.slice(0, -1)) * 1000 : Number(used);
    };
    for (const chars of [0, 4000, 8000]) {
      if (chars) act(() => big(a.state, `s${chars}`, chars));
      expect(Math.abs((box() / 4_000) * 100 - parseInt(percent()!, 10))).toBeLessThan(3);
    }
    expect(parseInt(percent()!, 10)).toBeGreaterThan(90);
  });

  it("a late list of tools of the state before is not used", async () => {
    let endSlow = () => {};
    const slow = new Promise<void>((resolve) => (endSlow = resolve));
    const a = app({
      tools: async () => {
        await slow;
        return [tool("t", 4000)];
      },
    });
    a.mount();
    act(() => a.setLimit(10_000));
    act(() => a.state.setAiMode("plan"));
    await settle();
    const plan = percent();
    endSlow();
    await settle();
    expect(percent()).toBe(plan);
  });

  it("a skill named in the field counts, and the calls of a finished reply do not", async () => {
    const a = app({ skill: (text) => (text.includes("$big") ? "s".repeat(4000) : undefined) });
    a.mount();
    act(() => a.setLimit(10_000));
    await settle();
    type("$big");
    expect(percent()).toBe("10% context");
    type("");
    expect(percent()).toBe("0% context");
    type("q");
    enter();
    await a.answer("only a call");
    // It is on the screen, but only words go back to the model.
    expect(a.chats.activeStore().messages()[1]!.tools).toHaveLength(1);
    expect(percent()).toBe("0% context");
  });

  it("a conversation longer than the engine sends counts as cut", async () => {
    const a = app();
    a.mount();
    act(() => a.setLimit(1_000_000));
    for (let n = 0; n < 5; n += 1) {
      type("z".repeat(150_000));
      enter();
      await a.answer();
    }
    // 400,000 characters at most, and a short summary of the rest.
    expect(percent()).toBe("8% context");
  });

  it("the reply in course counts with its calls, and only its words stay after it", async () => {
    const a = app();
    a.mount();
    act(() => a.setLimit(10_000));
    await settle();
    type("q");
    enter();
    await a.answer("a call, then waits");
    await open();
    // 4000 characters of words, 4000 and 8000 of the call: 4k tokens.
    await waitFor(() => expect(row("conversation")).toBe("4k"));
    expect(percent()).toBe("40% context");
    await a.answer();
    expect(row("conversation")).toBe("1k");
    expect(percent()).toBe("10% context");
  });

  it("a tool counts what the model gets of it, not what the app keeps", async () => {
    const plain = tool("t", 4000);
    const [found, setFound] = createSignal<AITool[]>([plain]);
    const a = app({ tools: () => found() });
    a.mount();
    await settle();
    await open();
    const before = row("tools");
    expect(before).toBe("1k");
    act(() => setFound([{ ...plain, source: "s".repeat(4000), approval: "prompt" }]));
    await settle();
    expect(row("tools")).toBe(before);
  });

  it("with a subscription: no tools and the whole conversation, as its request has; a key changes it back", async () => {
    const requests: { messages: AIMessage[]; system?: string }[] = [];
    const subscription = createProvider(
      "claude-cli",
      {
        id: "claude-sub/m",
        providerId: "claude-sub",
        modelId: "m",
        provider: { kind: "claude-cli", name: "Claude", models: { m: { name: "m" } } },
        model: { name: "m" },
      },
      async () => undefined,
      {
        cliHost: {
          streamChat: async (request, onEvent) => {
            requests.push(request);
            onEvent({ type: "done" });
          },
        },
      },
    );
    const [subscribed, setSubscribed] = createSignal(true);
    const a = app({
      tools: () => [tool("t", 40_000)],
      provider: () => (subscribed() ? subscription : undefined),
    });
    a.mount();
    act(() => a.setLimit(1_000_000));
    for (let n = 0; n < 4; n += 1) {
      type("z".repeat(150_000));
      enter();
      await waitFor(() => expect(requests).toHaveLength(n + 1));
      await waitFor(() => expect(a.chats.activeStore().streaming()).toBe(false));
      await settle();
    }
    await open();
    const sent = requests.at(-1)!.messages.reduce((n, message) => n + message.content.length, 0);
    expect(sent).toBe(600_000);
    expect(screen.getByText("Tool definitions (0)")).not.toBeNull();
    expect(row("conversation")).toBe(`${sent / 4000}k`);
    expect(percent()).toBe("15% context");
    // The same conversation with a key: the tools go, and the history is cut.
    act(() => setSubscribed(false));
    await settle();
    expect(screen.getByText("Tool definitions (1)")).not.toBeNull();
    expect(parseInt(row("conversation")!, 10)).toBeLessThan(102);
    act(() => setSubscribed(true));
    await settle();
    expect(screen.getByText("Tool definitions (0)")).not.toBeNull();
    expect(percent()).toBe("15% context");
  });
});
