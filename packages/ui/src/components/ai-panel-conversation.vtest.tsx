// MRK-236, MRK-61, MRK-65, MRK-154: the conversation and the composer of the
// AI panel, on the mounted panel with the real store (and the real app state
// where the context is sent).
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import type { AIMessage, AIProvider, AIStreamPart } from "@markdraw/ai/types.ts";
import { createAiChatStore, type ChatTurn } from "../composables/create-ai-chat-store.ts";
import { createAppState, type ThemeMode } from "../composables/create-app-state.ts";
import { resetAiDraftRegistry } from "../composables/create-ai-drafts.ts";
import { AiPanel, type AiMentionEntry, type AiSkillEntry } from "./ai-panel.tsx";

beforeEach(() => {
  localStorage.clear();
  resetAiDraftRegistry();
});
afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
});

const act = (run: () => unknown): void => {
  run();
  flush();
};

function provider(script: (messages: AIMessage[]) => AsyncIterable<AIStreamPart>): AIProvider {
  return {
    chat: (messages) => script(messages),
    complete: async () => "",
    embed: async () => [],
  };
}

const composer = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;

function type(value: string): HTMLTextAreaElement {
  const field = composer();
  field.value = value;
  field.setSelectionRange(value.length, value.length);
  act(() => fireEvent.input(field));
  return field;
}

const HISTORY: ChatTurn[] = [
  { role: "user", content: "q1" },
  { role: "assistant", content: "a1" },
  { role: "user", content: "q2" },
  { role: "assistant", content: "a2" },
];

function quietStore(initialMessages: ChatTurn[] = [], openFile?: (file: unknown) => void) {
  return createAiChatStore({
    getProvider: () =>
      provider(async function* () {
        yield { type: "text-delta", text: "ok" };
        yield { type: "done" };
      }),
    initialMessages,
    ...(openFile ? { openFile } : {}),
  });
}

describe("the message of the person", () => {
  it("keeps the lines as typed", () => {
    render(() => <AiPanel store={quietStore([{ role: "user", content: "one\n  two\n\nthree" }])} />);
    const bubble = document.querySelector('[data-slot="bubble-content"]')!;
    expect(bubble.textContent).toBe("one\n  two\n\nthree");
    // happy-dom does not lay out: the e2e measures the lines.
    expect(bubble.classList.contains("whitespace-pre-wrap")).toBe(true);
  });
});

describe("a reply that failed", () => {
  const failingOnce = () => {
    let calls = 0;
    return createAiChatStore({
      getProvider: () =>
        provider(async function* () {
          calls += 1;
          yield { type: "text-delta", text: calls === 1 ? "half" : "whole" };
          if (calls === 1) yield { type: "error", code: "network", message: "offline" };
          else yield { type: "done" };
        }),
    });
  };

  it("stays marked, with its reason, after the next send", async () => {
    const store = failingOnce();
    render(() => <AiPanel store={store} />);
    await store.sendMessage("one");
    flush();
    // Said once, by the reply, and announced.
    expect(document.querySelectorAll(".ai-error")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toBe("offline");

    await store.sendMessage("two");
    flush();
    const marks = document.querySelectorAll(".ai-error");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe("offline");
    const reply = marks[0]!.closest('[data-slot="message"]')!;
    expect(reply.textContent).toContain("half");
    expect(reply.textContent).toContain("Response failed.");
    expect(screen.getAllByText("Response failed.")).toHaveLength(1);
    expect(reply.textContent).not.toContain("whole");
    // Not announced again, and only the last reply offers another try.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reply.querySelector('[aria-label="Regenerate"]')).toBeNull();
    expect(screen.getAllByRole("button", { name: "Regenerate" })).toHaveLength(1);
  });

  it("is shown when the chat is opened from the history, in the language of the moment", () => {
    const failed: ChatTurn = { role: "assistant", content: "", error: { code: "unknown", message: "" } };
    render(() => <AiPanel store={quietStore([{ role: "user", content: "q" }, failed])} />);
    expect(document.querySelector(".ai-error")!.textContent).toBe(
      "Something went wrong. Please try again.",
    );
    expect(screen.getByText("Response failed.")).toBeTruthy();
    act(() => switchLocale("pt-BR"));
    expect(document.querySelector(".ai-error")!.textContent).toBe("Algo deu errado. Tente novamente.");
    expect(screen.getByText("A resposta falhou.")).toBeTruthy();
  });

  it("a send that no provider can answer still shows its banner", async () => {
    const store = createAiChatStore({ getProvider: () => null });
    render(() => <AiPanel store={store} />);
    await store.sendMessage("one");
    flush();
    expect(screen.getByRole("alert").textContent).toBe("No AI provider configured");
  });
});

describe("the row of a file of the assistant", () => {
  const call = (id: string, name: string, path: string, more: object = {}) => ({
    toolCallId: id,
    toolName: `app__${name}`,
    source: "app",
    status: "done" as const,
    args: { path },
    file: { rootPath: `/w/${path.split("/")[0]}`, path: path.split("/").slice(1).join("/") },
    ...more,
  });

  it("opens its own file, by a name that tells two files apart", () => {
    const openFile = vi.fn();
    const store = quietStore(
      [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "",
          tools: [call("1", "create_file", "one/notes.md"), call("2", "edit_file", "two/notes.md")],
        },
      ],
      openFile,
    );
    render(() => <AiPanel store={store} />);
    const first = screen.getByRole("button", { name: "Open one/notes.md (Added)" });
    const second = screen.getByRole("button", { name: "Open two/notes.md (Modified)" });
    // A real button in the tab order: the keyboard opens it (e2e: Enter).
    expect(second.tagName).toBe("BUTTON");
    expect(second.tabIndex).toBe(0);
    act(() => fireEvent.click(second));
    expect(openFile.mock.calls).toEqual([[{ rootPath: "/w/two", path: "notes.md" }]]);
    act(() => fireEvent.click(first));
    expect(openFile.mock.calls[1]).toEqual([{ rootPath: "/w/one", path: "notes.md" }]);
    act(() => switchLocale("es"));
    expect(screen.getByRole("button", { name: "Abrir two/notes.md (Modificado)" })).toBeTruthy();
  });

  it.each([
    ["a file that the app does not place", { file: undefined, source: "disk" }],
    ["a chat kept before the place was recorded", { file: undefined }],
    ["a kept place that leads out of its folder", { file: { rootPath: "/w/one", path: "../secret.md" } }],
  ])("%s is text, not a button", (_, more) => {
    const openFile = vi.fn();
    const reply: ChatTurn = { role: "assistant", content: "", tools: [call("1", "edit_file", "one/notes.md", more)] };
    render(() => <AiPanel store={quietStore([{ role: "user", content: "q" }, reply], openFile)} />);
    expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    const row = document.querySelector('[data-status="modified"]')!;
    expect(row.textContent).toBe("Modifiednotes.md");
    act(() => fireEvent.click(row));
    expect(openFile).not.toHaveBeenCalled();
  });

  it("the same path of two servers is two rows, and only the known one opens", () => {
    const openFile = vi.fn();
    const reply: ChatTurn = {
      role: "assistant",
      content: "",
      tools: [
        call("1", "edit_file", "one/notes.md", { file: undefined, source: "disk", toolName: "disk__edit_file" }),
        call("2", "edit_file", "one/notes.md"),
        call("3", "edit_file", "./one//notes.md", { file: { rootPath: "/w/one", path: "notes.md" } }),
      ],
    };
    render(() => <AiPanel store={quietStore([{ role: "user", content: "q" }, reply], openFile)} />);
    expect(document.querySelectorAll('[data-status="modified"]')).toHaveLength(2);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Open one/notes.md (Modified)" })));
    expect(openFile.mock.calls).toEqual([[{ rootPath: "/w/one", path: "notes.md" }]]);
  });

  it("a created folder and a creation that did not happen offer nothing to open", () => {
    const store = quietStore(
      [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "",
          tools: [
            call("1", "create_folder", "one/drafts"),
            call("2", "create_file", "one/taken.md", { result: { status: "error", message: "exists" } }),
          ],
        },
      ],
      vi.fn(),
    );
    render(() => <AiPanel store={store} />);
    expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    const files = document.querySelectorAll('[data-status="added"], [data-status="modified"]');
    expect(files).toHaveLength(1);
    expect(files[0]!.textContent).toContain("drafts");
    expect(document.body.textContent).toContain("Failed to create one/taken.md");
  });
});

describe("the bar of a message being edited", () => {
  const edit = (index: number) =>
    act(() => fireEvent.click(document.querySelectorAll('[aria-label="Edit and resend"]')[index]!));
  const bar = () => document.querySelector(".ai-editing-bar")!.textContent;

  it("says how many messages the resend replaces, in the language of the moment", () => {
    render(() => <AiPanel store={quietStore(HISTORY)} />);
    edit(0);
    expect(bar()).toBe("Edit and resend3 messages after it will be replaced");
    act(() => switchLocale("pt-BR"));
    expect(bar()).toBe("Editar e reenviar3 mensagens depois dela serão substituídas");
    act(() => switchLocale("es"));
    expect(bar()).toBe("Editar y reenviarSe reemplazarán 3 mensajes posteriores");
  });

  it("uses the singular for one and says nothing for none", () => {
    render(() => <AiPanel store={quietStore([...HISTORY, { role: "user", content: "q3" }])} />);
    edit(2);
    expect(bar()).toBe("Edit and resend");
    cleanup();
    render(() => <AiPanel store={quietStore(HISTORY)} />);
    edit(1);
    expect(bar()).toBe("Edit and resend1 message after it will be replaced");
    act(() => switchLocale("pt-BR"));
    expect(bar()).toBe("Editar e reenviar1 mensagem depois dela será substituída");
    act(() => switchLocale("es"));
    expect(bar()).toBe("Editar y reenviarSe reemplazará 1 mensaje posterior");
  });
});

const SKILL: AiSkillEntry = { id: "s", name: "agile-proto", scope: "global" };
const FILE: AiMentionEntry = { label: "notes.md", path: "notes.md", rootId: "r" };

describe("Escape in the composer", () => {
  it.each(["/zz", "$zz", "see @zz", "a plain draft"])("keeps the text %j", (text) => {
    render(() => (
      <AiPanel
        store={quietStore()}
        skills={[SKILL]}
        mentionFiles={() => [FILE]}
        slashCommands={[{ name: "review", template: "r" } as never]}
      />
    ));
    const field = type(text);
    act(() => fireEvent.keyDown(field, { key: "Escape" }));
    expect(field.value).toBe(text);
    act(() => fireEvent.keyDown(field, { key: "Escape" }));
    expect(field.value).toBe(text);
  });

  it("closes the search first, and only then leaves the edit", () => {
    render(() => <AiPanel store={quietStore(HISTORY)} mentionFiles={() => [FILE]} />);
    act(() => fireEvent.click(document.querySelector('[aria-label="Edit and resend"]')!));
    const field = type("q1 @zz");
    act(() => fireEvent.keyDown(field, { key: "Escape" }));
    expect(field.value).toBe("q1 @zz");
    expect(document.querySelector(".ai-editing-bar")).not.toBeNull();
    act(() => fireEvent.keyDown(field, { key: "Escape" }));
    expect(document.querySelector(".ai-editing-bar")).toBeNull();
  });

  it("a search closed by Escape does not open when the skills arrive", () => {
    const [skills, setSkills] = createSignal<AiSkillEntry[]>([]);
    render(() => <AiPanel store={quietStore()} skills={skills()} />);
    const field = type("$ag");
    act(() => fireEvent.keyDown(field, { key: "Escape" }));
    act(() => setSkills([SKILL]));
    expect(document.querySelectorAll(".ai-skill-item")).toHaveLength(0);
  });
});

describe('"$" typed before the skills are loaded', () => {
  function late() {
    const [skills, setSkills] = createSignal<AiSkillEntry[]>([]);
    const onSkillsMenuOpen = vi.fn();
    render(() => <AiPanel store={quietStore()} skills={skills()} onSkillsMenuOpen={onSkillsMenuOpen} />);
    return { arrive: () => act(() => setSkills([SKILL])), onSkillsMenuOpen };
  }
  const items = () => document.querySelectorAll(".ai-skill-item");

  it("asks for them, and opens the list when they arrive, without another key", () => {
    const { arrive, onSkillsMenuOpen } = late();
    type("use $ag");
    expect(onSkillsMenuOpen).toHaveBeenCalledTimes(1);
    expect(items()).toHaveLength(0);
    arrive();
    expect(items()).toHaveLength(1);
    act(() => fireEvent.keyDown(composer(), { key: "Enter" }));
    expect(composer().value).toBe("use $agile-proto ");
  });

  it("does not open it after the $ was erased", () => {
    const { arrive } = late();
    type("$ag");
    type("");
    arrive();
    expect(items()).toHaveLength(0);
  });

  it("does not open it after the caret left the $ word, and Enter sends the message", async () => {
    const [skills, setSkills] = createSignal<AiSkillEntry[]>([]);
    const store = quietStore();
    render(() => <AiPanel store={store} skills={skills()} />);
    const field = type("hello $ag");
    field.setSelectionRange(2, 2);
    act(() => setSkills([SKILL]));
    expect(items()).toHaveLength(0);
    act(() => fireEvent.keyDown(field, { key: "Enter" }));
    await waitFor(() => expect(store.messages()[0]?.content).toBe("hello $ag"));
  });

  it("does not open it after the person left the field", () => {
    const { arrive } = late();
    const field = type("$ag");
    act(() => fireEvent.blur(field));
    arrive();
    expect(items()).toHaveLength(0);
    expect(field.value).toBe("$ag");
  });
});

describe("one chip for one file", () => {
  /** The real app state with notes.md open in folder "r", and what is sent.
   *  The first reply waits for `hold`. */
  function app(hold?: Promise<void>) {
    const sent: AIMessage[][] = [];
    const { state, dispose } = createRoot((dispose) => ({
      dispose,
      state: createAppState({
        applyTheme: vi.fn(),
        convertAdoc: vi.fn(async () => ({ html: "", frontmatter: null })),
        convertMarkdown: vi.fn(async () => ({ html: "", frontmatter: null })),
        getStoredTheme: () => "system" as ThemeMode,
        createAIProvider: () =>
          provider(async function* (messages) {
            sent.push([...messages]);
            if (sent.length === 1) await hold;
            yield { type: "text-delta", text: "ok" };
            yield { type: "done" };
          }),
      }),
    }));
    onTestFinished(dispose);
    const pane = state.paneManager.activePane();
    act(() => {
      pane.setSelectedFile({ name: "notes.md", path: "notes.md", kind: "file" });
      pane.setSelectedRootId("r");
      pane.setEditorContent("NOTES-TEXT");
    });
    const mention = (file: AiMentionEntry) =>
      state.addFileMention({ content: `${file.rootId}-TEXT`, label: file.label, path: file.path, rootId: file.rootId });
    const mount = (onMention = mention) =>
      render(() => (
        <AiPanel
          store={state.aiSessions.activeStore()}
          activeFileContext={state.activeFileContext()}
          contextItems={state.aiContextItems()}
          sentContextItems={state.sentContextItems}
          mentionFiles={() => [FILE]}
          onMention={onMention}
          onRemoveContext={state.removeAiContext}
          onReorderContext={state.reorderAiContext}
          onDismissActiveFile={state.dismissActiveFileContext}
        />
      ));
    const send = async (text: string) => {
      type(text);
      act(() => fireEvent.keyDown(composer(), { key: "Enter" }));
      await waitFor(() => expect(sent).toHaveLength(1));
      return sent[0]!.at(-1)!.content;
    };
    return { state, mention, mount, send, sent };
  }
  const chips = () => [...document.querySelectorAll(".ai-context-chip-label")].map((chip) => chip.textContent);
  const remove = () => act(() => fireEvent.click(screen.getAllByRole("button", { name: "Remove from context" })[0]!));

  it("active and added from the tree: one chip, sent once; removed, it is not sent", async () => {
    const kept = app();
    act(() => kept.mention(FILE));
    kept.mount();
    expect(chips()).toEqual(["notes.md"]);
    expect((await kept.send("hi")).match(/-TEXT/g)).toHaveLength(1);
    cleanup();

    const removed = app();
    act(() => removed.mention(FILE));
    removed.mount();
    remove();
    expect(chips()).toEqual([]);
    expect(await removed.send("hi")).toBe("hi");
  });

  it("active and mentioned in the text: removed, it is not sent and the words stay", async () => {
    const { mount, send } = app();
    mount();
    type("@notes");
    act(() => fireEvent.mouseDown(document.querySelector(".ai-mention-item")!));
    expect(document.querySelector(".ai-inline-mention")).not.toBeNull();
    remove();
    expect(document.querySelector(".ai-inline-mention")).toBeNull();
    expect(composer().value).toBe("@notes.md ");
    expect(await send("@notes.md hi")).toBe("@notes.md hi");
  });

  it("a mention still being read when it is removed is not sent when it arrives", async () => {
    const { state, mention, mount, send } = app();
    let arrive = () => {};
    mount((file) => void (arrive = () => mention(file)));
    type("@notes");
    act(() => fireEvent.mouseDown(document.querySelector(".ai-mention-item")!));
    remove();
    act(() => arrive());
    expect(state.aiContextItems()).toEqual([]);
    expect(await send("hi")).toBe("hi");
  });

  const enter = () => act(() => fireEvent.keyDown(composer(), { key: "Enter" }));
  const pick = () => {
    type("@notes");
    act(() => fireEvent.mouseDown(document.querySelector(".ai-mention-item")!));
  };

  it.each(["before", "after"])("a queued mention that lands %s its removal from the message is not sent, and a new mention is", async (order) => {
    let finish = () => {};
    const { state, mention, mount, sent } = app(new Promise<void>((resolve) => (finish = resolve)));
    let arrive = () => {};
    mount((file) => void (arrive = () => mention(file)));
    type("one");
    enter();
    await waitFor(() => expect(sent).toHaveLength(1));
    pick();
    enter();
    if (order === "before") act(() => arrive());
    act(() => fireEvent.click(screen.getByRole("button", { name: "Remove notes.md from the message" })));
    // The × of the field is for the next messages only.
    remove();
    if (order === "after") act(() => arrive());
    expect(state.aiContextItems()).toEqual([]);
    finish();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.at(-1)!.content).toBe("@notes.md");
    await waitFor(() => expect(state.aiSessions.activeStore().streaming()).toBe(false));
    // The queued send settles just after its reply, and releases its mention.
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();

    // Nothing is left waiting to take the file out again, from the tree or "@".
    act(() => mention(FILE));
    expect(state.aiContextItems()).toHaveLength(1);
    act(() => state.removeAiContext(state.aiContextItems()[0]!.id));
    pick();
    act(() => arrive());
    expect(state.aiContextItems().map((item) => item.path)).toEqual(["notes.md"]);
    enter();
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]!.at(-1)!.content).toContain("r-TEXT");
  });

  it("a mention whose reading never ended does not take the next one", () => {
    const { state, mention, mount } = app();
    let reads = 0;
    mount((file) => void (++reads === 2 && mention(file)));
    pick();
    type("");
    pick();
    flush();
    expect(state.aiContextItems().map((item) => item.path)).toEqual(["notes.md"]);
  });

  it.each(["fails", "ends without a file"])(
    "a mention taken out while its reading %s does not take the file added again from the tree",
    async (how) => {
      const { state, mention, mount } = app();
      let end = () => {};
      const reading = new Promise<void>((resolve, reject) => {
        end = how === "fails" ? () => reject(new Error("no")) : resolve;
      });
      mount((() => reading) as unknown as typeof mention);
      pick();
      remove();
      end();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flush();
      act(() => mention(FILE));
      expect(state.aiContextItems().map((item) => item.path)).toEqual(["notes.md"]);
    },
  );

  it("a mention taken out while it was read, and read after all, is still taken out", async () => {
    const { state, mention, mount } = app();
    let arrive = () => {};
    const readings = [new Promise<void>((resolve) => (arrive = resolve)).then(() => mention(FILE)), Promise.resolve()];
    mount((() => readings.shift()) as unknown as typeof mention);
    pick();
    type("");
    // Two readings of the same file: the end of one is not the end of the other.
    pick();
    remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    expect(state.aiContextItems()).toEqual([]);
  });

  it("the file goes, a selection of it stays", async () => {
    const { state, mount, send } = app();
    act(() =>
      state.addAiContext({ id: "sel", kind: "selection", label: "notes.md:1-1", path: "notes.md", content: "SELECTED" }),
    );
    mount();
    expect(chips()).toEqual(["notes.md", "notes.md:1-1"]);
    remove();
    expect(chips()).toEqual(["notes.md:1-1"]);
    const content = await send("hi");
    expect(content).toContain("SELECTED");
    expect(content).not.toContain("NOTES-TEXT");
  });

  it("the same path in another folder is another file: it keeps its own chip", () => {
    const { mention, mount, state } = app();
    act(() => mention({ ...FILE, rootId: "other" }));
    mount();
    expect(chips()).toEqual(["notes.md", "notes.md"]);
    remove();
    expect(chips()).toEqual(["notes.md"]);
    expect(state.aiContextItems().map((item) => item.rootId)).toEqual(["other"]);
  });
});

describe("the card of the context usage right after a send (MRK-127)", () => {
  it("opens while the reply streams and the first count is still running", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    let tools = () => {};
    const slowTools = new Promise<void>((resolve) => (tools = resolve));
    const store = createAiChatStore({
      getProvider: () =>
        provider(async function* () {
          yield { type: "text-delta", text: "par" };
          await held;
          yield { type: "done" };
        }),
      getTools: async () => {
        await slowTools;
        return [];
      },
    });
    render(() => <AiPanel store={store} />);
    type("hi");
    act(() => fireEvent.keyDown(composer(), { key: "Enter" }));
    expect(store.streaming()).toBe(true);
    const trigger = screen.getByRole("button", { name: "Context usage" });
    act(() => fireEvent.pointerEnter(trigger, { pointerType: "mouse" }));
    act(() => fireEvent.mouseEnter(trigger));
    act(() => fireEvent.pointerDown(trigger, { pointerType: "mouse" }));
    act(() => trigger.focus());
    act(() => fireEvent.click(trigger));
    await waitFor(() => expect(screen.getByText("Total (estimated)")).not.toBeNull());
    tools();
    await waitFor(() => expect(store.streamingText()).toBe("par"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    flush();
    expect(screen.queryByText("Total (estimated)")).not.toBeNull();
    finish();
    await waitFor(() => expect(store.streaming()).toBe(false));
  });
});

describe("the × of each bar is named by what it does", () => {
  const nameOf = (selector: string) =>
    (["en", "pt-BR", "es"] as const).map((locale) => {
      act(() => switchLocale(locale));
      return document.querySelector(`${selector} button`)!.getAttribute("aria-label");
    });

  it("the edit bar cancels the edit", () => {
    render(() => <AiPanel store={quietStore(HISTORY)} />);
    act(() => fireEvent.click(document.querySelector('[aria-label="Edit and resend"]')!));
    expect(nameOf(".ai-editing-bar")).toEqual(["Cancel editing", "Cancelar edição", "Cancelar edición"]);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Cancelar edición" })));
    expect(document.querySelector(".ai-editing-bar")).toBeNull();
    expect(composer().value).toBe("");
  });

  it("the queue bar cancels the queued message", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const store = createAiChatStore({
      getProvider: () =>
        provider(async function* () {
          await held;
          yield { type: "done" };
        }),
    });
    render(() => <AiPanel store={store} />);
    const sending = store.sendMessage("one");
    flush();
    act(() => void store.sendMessage("two"));
    expect(nameOf(".ai-queued-bar")).toEqual([
      "Cancel queued message",
      "Cancelar mensagem na fila",
      "Cancelar mensaje en cola",
    ]);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Cancelar mensaje en cola" })));
    expect(document.querySelector(".ai-queued-bar")).toBeNull();
    expect(store.queued()).toEqual([]);
    finish();
    await sending;
    flush();
    expect(store.messages().map((turn) => turn.content)).toEqual(["one"]);
  });

  it("the plan card dismisses the plan", () => {
    const onClearPlan = vi.fn();
    render(() => (
      <AiPanel store={quietStore()} planItems={[{ text: "step", done: false }]} onClearPlan={onClearPlan} />
    ));
    for (const [locale, name] of [["en", "Dismiss plan"], ["pt-BR", "Dispensar plano"], ["es", "Descartar plan"]] as const) {
      act(() => switchLocale(locale));
      expect(screen.getByRole("button", { name }).title).toBe(name);
    }
    act(() => fireEvent.click(screen.getByRole("button", { name: "Descartar plan" })));
    expect(onClearPlan).toHaveBeenCalledTimes(1);
  });
});
