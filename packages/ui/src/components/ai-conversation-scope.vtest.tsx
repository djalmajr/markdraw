// MRK-237, MRK-242: the request that waits for a decision and the chat mode
// belong to one conversation. On the mounted AppShell, with the real app state
// and the scripted mock provider, which runs the tools through the same gate as
// the engine. The approval slot is wired as in apps/desktop/src/app.tsx.
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createRoot, flush } from "solid-js";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import { withApproval } from "@markdraw/ai/approval-policy.ts";
import { aiSdkEngine } from "@markdraw/ai/engines/ai-sdk.ts";
import { createMockProvider } from "@markdraw/ai/mock-provider.ts";
import type { AIProvider, AITool, ChatOptions } from "@markdraw/ai/types.ts";
import { setChatMessages, setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { resetAiDraftRegistry } from "../composables/create-ai-drafts.ts";
import { AiToolApproval } from "./ai-tool-approval.tsx";
import { AppShell } from "./app-shell.tsx";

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

const mark = (id: string) => document.querySelector(`[data-rp-tab="chat:${id}"] .rp-tab-awaiting`);
const card = () => screen.queryByRole("button", { name: "Accept" });
/** The arguments that the card on screen shows. */
const asked = () => document.querySelector('[role="group"][aria-label="Details"]')?.textContent ?? null;
const rows = () =>
  [...document.querySelectorAll('.ai-messages-wrap [data-slot="trace-title"]')].map((row) => row.textContent);

const ask = (path: string) => `#mock-tool app__write ${JSON.stringify({ path })}`;

function app(
  over: {
    provider?: AIProvider;
    onPlan?: (text: string) => void;
    onExport?: (markdown: string) => void;
    /** The tool is of a server whose id is "app", not of the app. */
    ofServer?: boolean;
  } = {},
) {
  /** The paths that the tool really wrote. */
  const wrote: string[] = [];
  /** What the provider got on each turn. */
  const turns: ChatOptions[] = [];
  const inner = over.provider ?? createMockProvider({ chunkDelayMs: 0 });
  const provider: AIProvider = {
    ...inner,
    chat: (messages, options) => {
      turns.push(options ?? {});
      return inner.chat(messages, options);
    },
  };
  const write: AITool = {
    name: "app__write",
    source: "app",
    ...(over.ofServer ? {} : { inApp: true as const }),
    inputSchema: { type: "object" },
    execute: async (args) => {
      wrote.push((args as { path: string }).path);
      return { status: "created" };
    },
  };
  let state!: ReturnType<typeof createAppState>;
  // Outside the render: the state outlives the panel, as in the app.
  const dispose = createRoot((stop) => {
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
      createAIProvider: () => provider,
      getAITools: () => [write],
      onExportChat: ({ markdown }) => over.onExport?.(markdown),
      ...(over.onPlan ? { onPlanComplete: over.onPlan } : {}),
    });
    return stop;
  });
  flush();
  for (const id of ["/one", "/two"]) {
    act(() => state.addRoot({ id, name: id.slice(1), collapsed: false, entries: [] }));
  }
  act(() => state.setTocVisible(true));
  render(() => (
    <AppShell
      state={state}
      showToolbar
      showWindowControls={false}
      windowFrameToolbar
      hasRoot={state.roots().size > 0}
      showEditorTabs
      showNavButtons
      showSidebar={false}
      toolbarFilePath={null}
      toolbarRootName=""
      onGoBack={vi.fn()}
      onGoForward={vi.fn()}
      onLoadFile={vi.fn()}
      onNavigate={vi.fn()}
      aiApproval={
        <AiToolApproval toolRequest={state.aiApprovals.pendingFor(state.aiSessions.activeId())} />
      }
    />
  ));
  flush();
  onTestFinished(() => {
    cleanup();
    dispose();
  });
  const first = state.aiSessions.activeId()!;
  /** A new chat in this mode, with this message sent in it. */
  const chat = (text: string, mode: "ask" | "build" | "plan" = "ask") => {
    let id = "";
    act(() => (id = state.newChat()));
    act(() => state.setAiMode(mode));
    const reply = state.aiSessions.storeFor(id)!.sendMessage(text);
    flush();
    return { id, reply };
  };
  const waitsIn = (id: string) => waitFor(() => expect(mark(id)).not.toBeNull());
  const show = (id: string) =>
    act(() => fireEvent.click(document.querySelector(`[data-rp-tab="chat:${id}"]`)!));
  const press = (name: string) => act(() => fireEvent.click(screen.getByRole("button", { name })));
  return { state, first, wrote, turns, chat, waitsIn, show, press };
}

describe("the request belongs to the conversation that asked (MRK-237)", () => {
  it("shows its card there only, and the tab says that a decision waits", async () => {
    const { state, first, chat, waitsIn, show, wrote, press } = app();
    const { id, reply } = chat(ask("a.md"));
    await waitsIn(id);
    expect(asked()).toContain("a.md");

    show(first);
    expect(card()).toBeNull();
    expect(mark(first)).toBeNull();
    expect(screen.getByRole("img", { name: "Waiting for your decision" })).toBe(mark(id));

    act(() => state.newChat());
    expect(card()).toBeNull();
    expect(wrote).toEqual([]);

    show(id);
    expect(asked()).toContain("a.md");
    press("Accept");
    await reply;
    flush();
    expect(wrote).toEqual(["a.md"]);
    expect(mark(id)).toBeNull();
    expect(card()).toBeNull();
  });

  it("two conversations at once: each has its own, and an answer does not touch the other", async () => {
    const { chat, waitsIn, show, press, wrote } = app();
    const a = chat(ask("a.md"));
    await waitsIn(a.id);
    const b = chat(ask("b.md"));
    await waitsIn(b.id);
    expect(mark(a.id)).not.toBeNull();

    expect(asked()).toContain("b.md");
    press("Accept");
    await b.reply;
    flush();
    expect(wrote).toEqual(["b.md"]);
    expect(mark(b.id)).toBeNull();
    expect(mark(a.id)).not.toBeNull();

    show(a.id);
    expect(asked()).toContain("a.md");
    press("Reject");
    await a.reply;
    flush();
    expect(wrote).toEqual(["b.md"]);
    expect(rows().join()).toContain("Rejected a.md");
  });

  /** A model step with two calls, which the engine runs together. */
  const twoInOneStep: AIProvider = {
    async *chat(_messages, options) {
      const tool = withApproval(options!.tools![0]!, options!.onApprovalRequest!);
      await Promise.all(
        ["1.md", "2.md"].map((path) => tool.execute({ path }, { signal: options!.signal })),
      );
      yield { type: "text-delta", text: "ok" };
      yield { type: "done" };
    },
    complete: async () => "",
    embed: async () => [],
  };

  it("two requests in one step keep their order, also with a change of chat between them", async () => {
    const { first, chat, waitsIn, show, press, wrote } = app({ provider: twoInOneStep });
    const { id, reply } = chat("go");
    await waitsIn(id);
    expect(asked()).toContain("1.md");
    press("Accept");
    await waitFor(() => expect(asked()).toContain("2.md"));
    expect(wrote).toEqual(["1.md"]);
    show(first);
    show(id);
    expect(asked()).toContain("2.md");
    press("Reject");
    await reply;
    expect(wrote).toEqual(["1.md"]);
  });

  it("the second click of a double click does not answer the next request", async () => {
    const { chat, waitsIn, press, wrote } = app({ provider: twoInOneStep });
    const { id, reply } = chat("go");
    await waitsIn(id);
    press("Accept");
    await waitFor(() => expect(asked()).toContain("2.md"));
    for (const name of ["Accept", "Reject"]) {
      act(() => fireEvent.click(screen.getByRole("button", { name }), { detail: 2 }));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    expect(asked()).toContain("2.md");
    expect(wrote).toEqual(["1.md"]);
    act(() => fireEvent.click(screen.getByRole("button", { name: "Accept" }), { detail: 1 }));
    await reply;
    expect(wrote).toEqual(["1.md", "2.md"]);
  });

  it("coming back from the history shows the card again", async () => {
    const { state, first, chat, waitsIn, show } = app();
    const { id } = chat(ask("a.md"));
    await waitsIn(id);
    show(first);
    act(() => state.openChatFromHistory(id));
    expect(asked()).toContain("a.md");
  });

  it("a hidden panel is not an answer: the card is there when it opens", async () => {
    const { state, chat, waitsIn, press, wrote } = app();
    const { id, reply } = chat(ask("a.md"));
    await waitsIn(id);
    act(() => state.setTocVisible(false));
    act(() => state.setAiActiveTab("toc"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.aiApprovals.pendingFor(id)).not.toBeNull();
    act(() => state.setTocVisible(true));
    act(() => state.setAiActiveTab(`chat:${id}`));
    press("Accept");
    await reply;
    expect(wrote).toEqual(["a.md"]);
  });

  it.each(["closeChat", "archiveChat", "deleteChat"] as const)(
    "%s is a refusal: the reply ends and nothing runs",
    async (close) => {
      const { state, chat, waitsIn, wrote } = app();
      const kept = chat(ask("kept.md"));
      await waitsIn(kept.id);
      const { id, reply } = chat(ask("a.md"));
      await waitsIn(id);
      act(() => state[close](id));
      await reply;
      flush();
      expect(wrote).toEqual([]);
      expect(state.aiApprovals.pendingFor(id)).toBeNull();
      expect(state.aiApprovals.pendingFor(kept.id)).not.toBeNull();
    },
  );

  it("a request that carries no stop signal is refused too when its conversation closes", async () => {
    const { state, chat } = app();
    const { id } = chat("hi");
    const answer = state.aiApprovals.request(id, { toolName: "t", args: {} });
    await waitFor(() => expect(state.aiApprovals.pendingFor(id)).not.toBeNull());
    act(() => state.closeChat(id));
    expect(await answer).toBe(false);
  });

  it("a request that arrives after its conversation closed is refused and shown nowhere", async () => {
    const { state, chat } = app();
    const { id } = chat("hi");
    const before = state.aiApprovals.lastArrived();
    act(() => state.closeChat(id));
    expect(await state.aiApprovals.request(id, { toolName: "t", args: {} })).toBe(false);
    expect(await state.aiApprovals.request("unknown", { toolName: "t", args: {} })).toBe(false);
    flush();
    expect(state.aiApprovals.lastArrived()).toBe(before);
    expect(card()).toBeNull();
  });

  it("closing a folder that was open at the request refuses it; one opened later does not", async () => {
    const { state, chat, waitsIn, wrote } = app();
    const { id, reply } = chat(ask("one/a.md"));
    await waitsIn(id);
    act(() => state.addRoot({ id: "/later", name: "later", collapsed: false, entries: [] }));
    act(() => state.removeRoot("/later"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    expect(asked()).toContain("one/a.md");
    act(() => state.removeRoot("/one"));
    await reply;
    flush();
    expect(wrote).toEqual([]);
    expect(card()).toBeNull();
    expect(rows().join()).toContain("Rejected one/a.md");
  });
});

describe("a call that never ended (MRK-237)", () => {
  it.each([
    ["en", "Stop", "Interrupted a.md", "Response stopped before it finished."],
    ["pt-BR", "Parar", "Interrompido a.md", "A resposta parou antes do fim."],
  ] as const)("Stop leaves it interrupted, not rejected (%s)", async (locale, stop, row, turn) => {
    const { chat, waitsIn, press, wrote } = app();
    act(() => switchLocale(locale));
    const { id, reply } = chat(ask("a.md"));
    await waitsIn(id);
    press(stop);
    await reply;
    flush();
    expect(wrote).toEqual([]);
    expect(rows()).toEqual([row]);
    expect(screen.getByText(turn)).toBeTruthy();
  });

  it("a call refused before the Stop stays rejected", async () => {
    const { chat, waitsIn, press } = app();
    const { id, reply } = chat(`${ask("a.md")} ${ask("b.md")}`);
    await waitsIn(id);
    press("Reject");
    await waitFor(() => expect(asked()).toContain("b.md"));
    press("Stop");
    await reply;
    flush();
    expect(rows()).toEqual(["Rejected a.md", "Interrupted b.md"]);
  });

  const nothingRuns = () => {
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(document.querySelector('.ai-messages-wrap [data-status="running"]')).toBeNull();
    expect(document.querySelector(".ai-messages-wrap .animate-spin")).toBeNull();
    expect(document.querySelector(".ai-message-waiting")).toBeNull();
  };

  it("closed while it waited and opened again: interrupted, and nothing runs", async () => {
    const { state, chat, waitsIn } = app();
    const { id, reply } = chat(ask("a.md"));
    await waitsIn(id);
    act(() => state.closeChat(id));
    await reply;
    act(() => state.openChatFromHistory(id));
    expect(rows()).toEqual(["Interrupted a.md"]);
    expect(screen.getByText("Response stopped before it finished.")).toBeTruthy();
    expect(card()).toBeNull();
    nothingRuns();
  });

  it("a copy of the chat made while it waited has it interrupted, and the original goes on", async () => {
    const { state, chat, waitsIn, show } = app();
    const { id } = chat(ask("a.md"));
    await waitsIn(id);
    act(() => state.forkChat(id));
    expect(rows()).toEqual(["Interrupted a.md"]);
    expect(card()).toBeNull();
    nothingRuns();
    show(id);
    expect(asked()).toContain("a.md");
  });

  const kept = (id: string, mode?: "ask" | "build" | "plan") => ({
    id,
    title: id,
    createdAt: 1,
    lastActiveAt: 1,
    isArchived: false,
    isOpen: true,
    ...(mode ? { mode } : {}),
  });

  it.each([
    ["one call", ["write"], ["Interrupted a.md"]],
    ["a shell command", ["run"], ["Interrupted ls"]],
  ])("a row that an older version kept as running opens interrupted: %s", (_, names, expected) => {
    setChatSessionsIndex({ sessions: [kept("old")], activeId: "old" });
    setChatMessages("old", [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tools: names.map((name) => ({
          toolCallId: name,
          toolName: `app__${name}`,
          source: "app",
          status: "running" as const,
          argsJson: name === "run" ? '{"command":"ls"}' : '{"path":"a.md"}',
          resultJson: null,
        })),
      },
    ]);
    app();
    expect(rows()).toEqual(expected);
    expect(screen.getByText("Response stopped before it finished.")).toBeTruthy();
    nothingRuns();
  });

  it("a kept group of reads opens interrupted too", () => {
    setChatSessionsIndex({ sessions: [kept("old")], activeId: "old" });
    setChatMessages("old", [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tools: ["a.md", "b.md", "c.md"].map((path) => ({
          toolCallId: path,
          toolName: "app__read_file",
          source: "app",
          status: "running" as const,
          argsJson: JSON.stringify({ path }),
          resultJson: null,
        })),
      },
    ]);
    app();
    act(() => fireEvent.click(document.querySelector('[data-slot="trace-collapsible-trigger"]')!));
    expect(rows().filter((row) => row?.startsWith("Interrupted"))).toEqual([
      "Interrupted a.md",
      "Interrupted b.md",
      "Interrupted c.md",
    ]);
    nothingRuns();
  });
});

describe("a tool of the app and one of a server named \"app\" (MRK-240)", () => {
  it.each([
    ["the app", false, "Markdraw"],
    ["the server", true, "app"],
  ])("the card, the row and the export say that it is of %s, also when opened again", async (_, ofServer, name) => {
    const exported: string[] = [];
    const { state, chat, waitsIn, press } = app({ ofServer, onExport: (text) => exported.push(text) });
    const { id, reply } = chat(ask("a.md"));
    await waitsIn(id);
    expect(screen.getByText(/^Tool: app__write/).textContent).toBe(`Tool: app__write · Source: ${name}`);
    press("Accept");
    await reply;
    flush();
    const says = () => {
      expect(rows()).toEqual([ofServer ? "Ran a.md · app" : "Ran a.md"]);
      act(() => state.exportChat(id));
      expect(exported.pop()).toContain(`- 🛠 \`app__write\` · ${name} — done`);
    };
    says();
    act(() => state.closeChat(id));
    act(() => state.openChatFromHistory(id));
    says();
  });

  it("a call kept by an older version, without the mark, reads and exports as before", () => {
    const tool = { toolCallId: "t", status: "done" as const, argsJson: '{"path":"a.md"}', resultJson: '"ok"' };
    setChatSessionsIndex({
      sessions: [{ id: "old", title: "old", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }],
      activeId: "old",
    });
    setChatMessages("old", [
      {
        role: "assistant",
        content: "",
        tools: [
          { ...tool, toolName: "app__write", source: "app" },
          { ...tool, toolCallId: "u", toolName: "disk__write", source: "disk" },
        ],
      },
    ]);
    const exported: string[] = [];
    const { state } = app({ onExport: (text) => exported.push(text) });
    expect(rows()).toEqual(["Ran a.md", "Ran a.md · disk"]);
    act(() => state.exportChat("old"));
    expect(exported[0]).toContain("- 🛠 `app__write` — done\n- 🛠 `disk__write` · disk — done");
  });
});

describe("each conversation has its mode (MRK-242)", () => {
  it("a change in one does not change the others, also after closing, opening and starting again", async () => {
    const one = app();
    const a = one.chat("hi", "ask");
    const b = one.chat("hi", "plan");
    await Promise.all([a.reply, b.reply]);
    one.show(a.id);
    expect(one.state.aiMode()).toBe("ask");
    act(() => one.state.closeChat(a.id));
    act(() => one.state.openChatFromHistory(a.id));
    expect(one.state.aiMode()).toBe("ask");
    act(() => one.state.setAiMode("build"));
    one.show(b.id);
    expect(one.state.aiMode()).toBe("plan");
    // Started again right after a change: nothing waits for a delayed save.
    one.show(a.id);
    act(() => one.state.setAiMode("ask"));
    cleanup();

    const two = app();
    two.show(a.id);
    expect(two.state.aiMode()).toBe("ask");
    two.show(b.id);
    expect(two.state.aiMode()).toBe("plan");
    // A new one starts with the last mode chosen, not with the one on screen.
    act(() => two.state.newChat());
    expect(two.state.aiMode()).toBe("ask");
  });

  it("a conversation kept without a mode opens with the last one chosen, and then keeps it", () => {
    localStorage.setItem("markdraw-ai-mode", "ask");
    const old = (id: string, isOpen: boolean) => ({
      id, title: id, createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen,
    });
    setChatSessionsIndex({ sessions: [old("open", true), old("other", true), old("closed", false)], activeId: "open" });
    const { state, show } = app();
    expect(state.aiMode()).toBe("ask");
    act(() => state.setAiMode("plan"));
    show("other");
    expect(state.aiMode()).toBe("ask");
    act(() => state.openChatFromHistory("closed"));
    expect(state.aiMode()).toBe("plan");
  });

  it("a copy of a chat has the mode of the chat", async () => {
    const { state, chat, first, show } = app();
    const { id, reply } = chat("hi", "ask");
    await reply;
    show(first);
    act(() => state.setAiMode("build"));
    act(() => state.forkChat(id));
    expect(state.aiMode()).toBe("ask");
  });

  it("the composer shows the mode of the chat on screen", async () => {
    const { chat, first, show } = app();
    const { reply } = chat("hi", "plan");
    await reply;
    expect(document.querySelector(".ai-panel")!.textContent).toContain("Plan");
    show(first);
    expect(document.querySelector(".ai-panel")!.textContent).toContain("Build");
  });

  /** A turn that asks for its tool only when the test lets it. */
  function held() {
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    const provider: AIProvider = {
      async *chat(_messages, options) {
        await gate;
        const tool = options?.tools?.[0];
        if (tool) await withApproval(tool, options!.onApprovalRequest!).execute({ path: "a.md" }, { signal: options!.signal });
        yield { type: "text-delta", text: "the reply" };
        yield { type: "done" };
      },
      complete: async () => "",
      embed: async () => [],
    };
    return { provider, go: () => go() };
  }

  it("a reply that began in Ask asks, also after a change to Build", async () => {
    const { provider, go } = held();
    const { state, turns, chat, waitsIn, press, wrote } = app({ provider });
    const { id, reply } = chat("go", "ask");
    await waitFor(() => expect(turns).toHaveLength(1));
    act(() => state.setAiMode("build"));
    go();
    await waitsIn(id);
    expect(wrote).toEqual([]);
    press("Reject");
    await reply;
    expect(wrote).toEqual([]);
    // The next message is in the new mode.
    await state.aiSessions.storeFor(id)!.sendMessage("again");
    expect(wrote).toEqual(["a.md"]);
  });

  it("a reply that began in Build does not ask after a change to Ask; the next one does", async () => {
    const { provider, go } = held();
    const { state, turns, chat, waitsIn, wrote } = app({ provider });
    const { id, reply } = chat("go", "build");
    await waitFor(() => expect(turns).toHaveLength(1));
    act(() => state.setAiMode("ask"));
    const next = state.aiSessions.storeFor(id)!.sendMessage("queued");
    go();
    await waitsIn(id);
    expect(wrote).toEqual(["a.md"]);
    act(() => state.closeChat(id));
    await Promise.all([reply, next]);
    expect(wrote).toEqual(["a.md"]);
  });

  it("a plan stays a plan after a change to Build, and a Build reply never becomes one", async () => {
    for (const [from, to, plans] of [["plan", "build", ["the reply"]], ["build", "plan", []]] as const) {
      const { provider, go } = held();
      const saved: string[] = [];
      const { state, turns, chat } = app({ provider, onPlan: (text) => saved.push(text) });
      const { reply } = chat("go", from);
      await waitFor(() => expect(turns).toHaveLength(1));
      act(() => state.setAiMode(to));
      go();
      await reply;
      expect(turns[0]!.tools === undefined).toBe(from === "plan");
      expect(turns[0]!.system?.includes("PLAN mode") ?? false).toBe(from === "plan");
      expect(saved).toEqual(plans);
      cleanup();
      localStorage.clear();
    }
  });

  it("the mode is the one of the send, also when the list of tools takes long", async () => {
    const { state, turns, chat } = app();
    const { reply } = chat("go", "ask");
    // The tools are still being listed.
    act(() => state.setAiMode("plan"));
    await reply;
    expect(turns[0]!.system).toBeUndefined();
    expect(turns[0]!.tools!.map((tool) => tool.approval)).toEqual(["prompt"]);
  });
});

/** A call as the model writes it, when a path is not enough. */
interface RawCall {
  id?: string;
  name?: string;
  args: string;
}
interface Sent {
  tools?: unknown[];
  messages: { role: string; content: unknown }[];
}

/** The real engine over a fake network. Each entry of `steps` is one answer of
 *  the model: the paths it asks to write, all in one step; "hang" never ends;
 *  after the last one it answers with text. `hold` keeps the first answer. */
function engine(
  streaming: boolean,
  steps: ((string | RawCall)[] | "hang")[],
  { limit, hold, sameIds }: { limit?: number; hold?: Promise<void>; sameIds?: boolean } = {},
): AIProvider & { requests: Sent[] } {
  const requests: Sent[] = [];
  let ids = 0;
  const network = async (_input: unknown, init?: RequestInit): Promise<Response> => {
    const step = steps[requests.length];
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) await hold;
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (step === "hang") {
      return new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } });
    }
    const message = step
      ? {
          role: "assistant",
          content: null,
          tool_calls: step
            .map((call): RawCall => (typeof call === "string" ? { args: JSON.stringify({ path: call }) } : call))
            .map(({ id, name = "app__write", args }, index) => ({
              index,
              id: id ?? (sameIds ? `call_${index}` : `call_${ids++}`),
              type: "function",
              function: { name, arguments: args },
            })),
        }
      : { role: "assistant", content: "All of it is done." };
    const finish_reason = step ? "tool_calls" : "stop";
    const head = { id: "c", created: 0, model: "m" };
    if (!streaming) {
      return Response.json({ ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason }] });
    }
    const chunk = (delta: unknown, finish: string | null) =>
      `data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return new Response(`${chunk(message, null)}${chunk({}, finish_reason)}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const provider = aiSdkEngine.createProvider(
    {
      id: "test/m",
      providerId: "test",
      modelId: "m",
      model: { name: "m" },
      provider: {
        kind: "openai-compatible",
        name: "Test",
        options: { baseURL: "http://fake.test/v1" },
        models: { m: { name: "m" } },
      },
    },
    async () => "key",
    {
      fetch: Object.assign(network, { preconnect: () => {} }) as unknown as typeof fetch,
      streaming,
      ...(limit ? { streamInactivityMs: limit } : {}),
    } as Parameters<typeof aiSdkEngine.createProvider>[2],
  );
  return Object.assign(provider, { requests });
}

const pause = async (ms: number) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  flush();
};
const STOPPED = "Response stopped before it finished.";

describe.each([
  ["buffered, the default", false],
  ["streaming", true],
])("on the real engine, %s", (_, streaming) => {
  // The engine loads the library of the provider at its first request, and on a
  // busy computer that alone takes longer than a `waitFor`.
  beforeAll(() => engine(streaming, []).complete("hi"), 60_000);

  /** The card of this file, and the row that runs behind it. */
  const nextCard = (path: string) =>
    waitFor(() => {
      expect(asked()).toContain(path);
      expect(rows()).toContain(`Running ${path}`);
    });

  it("Stop at the first request: interrupted, with the words, and nothing runs", async () => {
    const { chat, press, wrote } = app({ provider: engine(streaming, [["a.md"]]) });
    const { reply } = chat("go");
    await nextCard("a.md");
    press("Stop");
    await reply;
    flush();
    expect(rows()).toEqual(["Interrupted a.md"]);
    expect(screen.getByText(STOPPED)).toBeTruthy();
    expect(wrote).toEqual([]);
  });

  it("Stop after an accepted step: the file that was written stays as done", async () => {
    const { chat, press, wrote } = app({ provider: engine(streaming, [["a.md"], ["b.md"]]) });
    const { reply } = chat("go");
    await nextCard("a.md");
    press("Accept");
    await nextCard("b.md");
    press("Stop");
    await reply;
    flush();
    expect(rows()).toEqual(["Ran a.md", "Interrupted b.md"]);
    expect(screen.getByText(STOPPED)).toBeTruthy();
    expect(wrote).toEqual(["a.md"]);
  });

  it("three calls in one step ask in order and keep each its own state", async () => {
    const { chat, press, wrote } = app({ provider: engine(streaming, [["a.md", "b.md", "c.md"]]) });
    const { reply } = chat("go");
    await nextCard("a.md");
    press("Reject");
    await nextCard("b.md");
    press("Accept");
    await nextCard("c.md");
    // The states are on the screen while the third one still waits.
    await waitFor(() => expect(rows()).toEqual(["Rejected a.md", "Ran b.md", "Running c.md"]));
    press("Stop");
    await reply;
    flush();
    expect(rows()).toEqual(["Rejected a.md", "Ran b.md", "Interrupted c.md"]);
    expect(wrote).toEqual(["b.md"]);
  });

  it("a reply to its end shows each call once, also when the provider uses an id again", async () => {
    const { state, chat, press, wrote } = app({
      provider: engine(streaming, [["a.md"], ["b.md"]], { sameIds: true }),
    });
    const { id, reply } = chat("go");
    await nextCard("a.md");
    press("Reject");
    await nextCard("b.md");
    press("Accept");
    await reply;
    flush();
    expect(rows()).toEqual(["Rejected a.md", "Ran b.md"]);
    expect(wrote).toEqual(["b.md"]);
    const last = state.aiSessions.storeFor(id)!.messages().at(-1)!;
    expect(last.content).toBe("All of it is done.");
    expect(last.interrupted).toBeUndefined();
    // The mark of the app came with each call.
    expect(last.tools!.map((tool) => tool.inApp)).toEqual([true, true]);
  });

  it("a server named \"app\" is told apart", async () => {
    const { chat, press } = app({ provider: engine(streaming, [["a.md"]]), ofServer: true });
    const { reply } = chat("go");
    await waitFor(() => expect(asked()).toContain("a.md"));
    expect(screen.getByText(/^Tool: app__write/).textContent).toBe("Tool: app__write · Source: app");
    press("Accept");
    await reply;
    flush();
    expect(rows()).toEqual(["Ran a.md · app"]);
  });

  it.each(["closeChat", "archiveChat"] as const)("%s while it waits, opened again: interrupted", async (close) => {
    const { state, chat, wrote } = app({ provider: engine(streaming, [["a.md"]]) });
    const { id, reply } = chat("go");
    await nextCard("a.md");
    act(() => state[close](id));
    await reply;
    act(() => state.openChatFromHistory(id));
    expect(rows()).toEqual(["Interrupted a.md"]);
    expect(screen.getByText(STOPPED)).toBeTruthy();
    expect(wrote).toEqual([]);
  });

  it("two chats ask at once: each has its own card", async () => {
    const { chat, waitsIn, show, press, wrote } = app({ provider: engine(streaming, [["a.md"], ["b.md"]]) });
    const a = chat("go");
    await waitsIn(a.id);
    const b = chat("go");
    await waitsIn(b.id);
    expect(asked()).toContain("b.md");
    show(a.id);
    await nextCard("a.md");
    press("Accept");
    await a.reply;
    flush();
    expect(wrote).toEqual(["a.md"]);
    expect(mark(a.id)).toBeNull();
    expect(mark(b.id)).not.toBeNull();
  });

  it.each([
    ["ask", "build"],
    ["build", "ask"],
    ["plan", "build"],
  ] as const)("a reply that began in %s ends in it after a change to %s", async (from, to) => {
    let go = () => {};
    const hold = new Promise<void>((resolve) => (go = resolve));
    const plans: string[] = [];
    const provider = engine(streaming, from === "plan" ? [] : [["a.md"]], { hold });
    const { state, chat, press, wrote } = app({ provider, onPlan: (text) => plans.push(text) });
    const { reply } = chat("go", from);
    await waitFor(() => expect(provider.requests).toHaveLength(1));
    act(() => state.setAiMode(to));
    go();
    if (from === "ask") {
      await nextCard("a.md");
      expect(wrote).toEqual([]);
      press("Accept");
    }
    await reply;
    flush();
    expect(wrote).toEqual(from === "plan" ? [] : ["a.md"]);
    expect(provider.requests[0]!.tools === undefined).toBe(from === "plan");
    expect(plans).toEqual(from === "plan" ? ["All of it is done."] : []);
  });

  /** Runs `check` now, and after closing and opening the conversation. */
  const nowAndReopened = async (state: ReturnType<typeof app>["state"], id: string, check: () => unknown) => {
    await check();
    act(() => state.closeChat(id));
    act(() => state.openChatFromHistory(id));
    await check();
  };

  it("a reply stopped with no text is not sent with the next message, also when opened again", async () => {
    const provider = engine(streaming, [["a.md"]]);
    const { state, chat, press } = app({ provider });
    const { id, reply } = chat("go");
    await nextCard("a.md");
    press("Stop");
    await reply;
    flush();
    let sends = 0;
    await nowAndReopened(state, id, async () => {
      sends += 1;
      await state.aiSessions.storeFor(id)!.sendMessage(`next ${sends}`);
      flush();
      const { messages } = provider.requests.at(-1)!;
      expect(messages.filter((message) => message.role === "assistant" && !message.content)).toEqual([]);
      expect(messages.slice(0, 2)).toEqual([
        { role: "user", content: "go" },
        { role: "user", content: "next 1" },
      ]);
    });
  });

  it("a call that the engine refuses reads as failed, with its reason", async () => {
    const { state, chat, wrote } = app({
      provider: engine(streaming, [
        [
          { name: "no_such_tool", args: '{"path":"a.md"}' },
          { args: "{broken" },
        ],
      ]),
    });
    const { id, reply } = chat("go", "build");
    await reply;
    flush();
    expect(wrote).toEqual([]);
    await nowAndReopened(state, id, () => {
      expect(rows()).toEqual(["Failed to run a.md", "Failed to run write"]);
      expect(screen.queryByText(STOPPED)).toBeNull();
      for (const row of document.querySelectorAll('.ai-messages-wrap [data-slot="trace-collapsible-trigger"]')) {
        act(() => fireEvent.click(row));
      }
      const said = document.querySelector(".ai-messages-wrap")!.textContent!;
      expect(said).toContain("no_such_tool");
      expect(said).toContain("{broken");
    });
  });

  it("two calls with the same id in one step stay apart", async () => {
    const same = (path: string): RawCall => ({ id: "x", args: JSON.stringify({ path }) });
    const { state, chat, press, wrote } = app({ provider: engine(streaming, [[same("a.md"), same("b.md")]]) });
    const { id, reply } = chat("go");
    await waitFor(() => expect(asked()).toContain("a.md"));
    press("Reject");
    await waitFor(() => expect(asked()).toContain("b.md"));
    press("Accept");
    await reply;
    flush();
    expect(wrote).toEqual(["b.md"]);
    await nowAndReopened(state, id, () => expect(rows()).toEqual(["Rejected a.md", "Ran b.md"]));
  });

  it("a request waits for longer than the limit of silence, and the answer still counts", async () => {
    const { chat, press, wrote } = app({ provider: engine(streaming, [["a.md"]], { limit: 120 }) });
    const { reply } = chat("go");
    await nextCard("a.md");
    await pause(400);
    expect(asked()).toContain("a.md");
    press("Accept");
    await reply;
    flush();
    expect(wrote).toEqual(["a.md"]);
    expect(rows()).toEqual(["Ran a.md"]);
    expect(document.querySelector(".ai-error")).toBeNull();
  });
});
