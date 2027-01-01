import { beforeEach, describe, expect, it } from "vitest";
import { flush } from "solid-js";
import type { AIMessage, AIProvider, AIStreamPart } from "@markdraw/ai/types.ts";
import { createAiChatStore } from "./create-ai-chat-store.ts";
import { getAiDraftRegistry, resetAiDraftRegistry } from "./create-ai-drafts.ts";

beforeEach(() => resetAiDraftRegistry());

/** A controllable provider that replays a fixed list of stream parts. */
function stubProvider(parts: AIStreamPart[]): AIProvider {
  return {
    async *chat() {
      for (const part of parts) yield part;
    },
    async complete() {
      return "";
    },
    async embed() {
      return [];
    },
  };
}

/** A provider that pauses mid-stream so a test can abort between chunks. */
function pausingProvider(): AIProvider {
  return {
    async *chat(_messages, opts) {
      yield { type: "text-delta", text: "par" };
      await new Promise((r) => setTimeout(r, 5));
      if (opts?.signal?.aborted) {
        yield { type: "error", code: "aborted", message: "aborted" };
        return;
      }
      yield { type: "text-delta", text: "tial" };
      yield { type: "done" };
    },
    async complete() {
      return "";
    },
    async embed() {
      return [];
    },
  };
}

describe("createAiChatStore", () => {
  it("accumulates text-delta and consolidates into a message on done", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "text-delta", text: "Hello " },
          { type: "text-delta", text: "world" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages()).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello world" },
    ]);
    expect(store.streamingText()).toBe("");
    expect(store.streaming()).toBe(false);
    expect(store.error()).toBeNull();
  });

  it("replaces cumulative text-delta snapshots instead of duplicating them", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "text-delta", text: "Hel" },
          { type: "text-delta", text: "Hello" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)).toEqual({ role: "assistant", content: "Hello" });
  });

  it("surfaces a non-aborted error", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "text-delta", text: "partial" },
          { type: "error", code: "network", message: "offline" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.error()).toEqual({ code: "network", message: "offline" });
    expect(store.streaming()).toBe(false);
  });

  it("only a whole reply is told to who saves it: not a failed, a cut or a stopped one (MRK-424)", async () => {
    const told: string[] = [];
    const reply = async (parts: Parameters<typeof stubProvider>[0]) => {
      const store = createAiChatStore({ getProvider: () => stubProvider(parts), onAssistantTurn: (text) => told.push(text) });
      await store.sendMessage("hi");
      expect(store.messages().at(-1)!.content).not.toBe("");
    };
    await reply([{ type: "text-delta", text: "failed" }, { type: "error", code: "network", message: "offline" }]);
    await reply([{ type: "text-delta", text: "cut" }, { type: "incomplete", reason: "pending" }, { type: "done" }]);
    const store = createAiChatStore({ getProvider: () => pausingProvider(), onAssistantTurn: (text) => told.push(text) });
    const pending = store.sendMessage("hi");
    store.cancel();
    await pending;
    expect(store.messages().at(-1)).toEqual({ role: "assistant", content: "par" });
    expect(told).toEqual([]);
    await reply([{ type: "text-delta", text: "whole" }, { type: "done" }]);
    expect(told).toEqual(["whole"]);
  });

  it("does nothing and reports a friendly error when no provider is configured", async () => {
    const store = createAiChatStore({ getProvider: () => null });
    expect(store.providerReady()).toBe(false);
    await store.sendMessage("hi");
    expect(store.messages()).toEqual([]);
    expect(store.error()).toEqual({ code: "no_provider" });
  });

  it("ignores blank input and re-entrant sends", async () => {
    const store = createAiChatStore({
      getProvider: () => stubProvider([{ type: "done" }]),
    });
    await store.sendMessage("   ");
    expect(store.messages()).toEqual([]);
  });

  it("keeps the partial reply on cancel and surfaces no error", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = store.sendMessage("hi");
    store.cancel();
    await pending;
    expect(store.messages()).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "par" },
    ]);
    expect(store.error()).toBeNull();
    expect(store.streaming()).toBe(false);
  });

  it("steering: a message sent while streaming queues, then auto-sends; its promise settles only after its turn ran", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = store.sendMessage("first");
    flush();
    // Mid-stream: the second send must queue, not interleave a turn.
    let steeredSettled = false;
    const steered = store.sendMessage("second").then(() => {
      steeredSettled = true;
    });
    flush();
    expect(store.queued().map((q) => q.text)).toEqual(["second"]);
    // The steering sender must NOT settle at queue time — callers release the
    // message's context (mention chips) on settlement, and the context
    // preamble is only read when the queued turn actually runs.
    await Promise.resolve();
    await Promise.resolve();
    expect(steeredSettled).toBe(false);
    await pending;
    flush();
    // The queue drained into a full second turn after the first settled.
    expect(store.queued()).toEqual([]);
    await steered;
    expect(steeredSettled).toBe(true);
    expect(store.messages().map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(store.messages()[2]).toEqual({ role: "user", content: "second" });
  });

  it("steering: cancelQueued drops the pending message and settles its sender; Stop clears it too", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = store.sendMessage("first");
    flush();
    const dropped = store.sendMessage("queued-then-dropped");
    flush();
    store.cancelQueued(store.queued()[0]!.id);
    flush();
    expect(store.queued()).toEqual([]);
    // The dropped sender's promise settles on cancellation — its turn will
    // never run, and an unsettled promise would leak the caller's cleanup.
    await dropped;
    await pending;
    expect(store.messages()).toHaveLength(2);

    const second = store.sendMessage("again");
    flush();
    const stopped = store.sendMessage("queued-then-stopped");
    flush();
    expect(store.queued().map((q) => q.text)).toEqual(["queued-then-stopped"]);
    store.cancel(); // Stop aborts the turn AND the queue
    flush();
    await stopped;
    await second;
    flush();
    expect(store.queued()).toEqual([]);
  });

  it("steering: messages sent while others wait all run, in order, one turn each; one leaves without the others", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const settled: string[] = [];
    const send = (text: string) => store.sendMessage(text).then(() => settled.push(text));
    const first = send("first");
    flush();
    const others = ["two", "dropped", "three"].map(send);
    flush();
    expect(store.queued().map((q) => q.text)).toEqual(["two", "dropped", "three"]);
    store.cancelQueued(store.queued()[1]!.id);
    flush();
    expect(store.queued().map((q) => q.text)).toEqual(["two", "three"]);
    await Promise.all([first, ...others]);
    flush();
    expect(store.queued()).toEqual([]);
    expect(store.messages().map((t) => `${t.role}: ${t.content}`)).toEqual([
      "user: first",
      "assistant: partial",
      "user: two",
      "assistant: partial",
      "user: three",
      "assistant: partial",
    ]);
    // The dropped one settles at once, a waiting one after its own turn.
    expect(settled.indexOf("dropped")).toBe(0);
    expect(settled.indexOf("two")).toBeLessThan(settled.indexOf("three"));
  });

  describe("a waiting message that cannot be sent (MRK-238)", () => {
    const given = () => getAiDraftRegistry().take("s1")?.text;

    it("a failure in the reply of one, and one whose context cannot be read, do not take the ones behind", async () => {
      const asked: string[] = [];
      const store = createAiChatStore({
        sessionId: "s1",
        getContext: ({ userMessage }) => {
          if (userMessage === "unreadable") throw new Error("no context");
          return undefined;
        },
        getProvider: () => ({
          ...stubProvider([]),
          async *chat(messages) {
            const text = messages.at(-1)!.content;
            asked.push(text);
            await Promise.resolve();
            if (text === "fails") yield { type: "error", code: "network", message: "offline" };
            else yield { type: "done" };
          },
        }),
      });
      const first = store.sendMessage("first");
      flush();
      const others = ["fails", "unreadable", "last"].map((text) =>
        store.sendMessage(text, { draft: { text: `${text} as typed`, tokens: [], items: [] } }),
      );
      await Promise.all([first, ...others]);
      flush();
      expect(asked).toEqual(["first", "fails", "last"]);
      expect(store.messages().filter((t) => t.role === "user").map((t) => t.content)).toEqual([
        "first",
        "fails",
        "last",
      ]);
      expect(given()).toBe("unreadable as typed");
    });

    it("two whose context cannot be read come back in the order they were written, after the rest was sent", async () => {
      let reading = true;
      const store = createAiChatStore({
        sessionId: "s1",
        getContext: ({ userMessage }) => {
          if (!reading && userMessage.startsWith("bad")) throw new Error("no context");
          return undefined;
        },
        getProvider: () => pausingProvider(),
      });
      const first = store.sendMessage("first");
      flush();
      const others = ["bad two", "good", "bad four"].map((text) => store.sendMessage(text));
      reading = false;
      await first;
      await Promise.all(others);
      flush();
      expect(given()).toBe("bad two\n\nbad four");
      expect(store.queued()).toEqual([]);
      expect(store.messages().filter((t) => t.role === "user").map((t) => t.content)).toEqual(["first", "good"]);
      expect(store.error()).toEqual({ code: "unknown", message: "no context" });
    });

    it("with the provider gone, all come back in their order and none is sent", async () => {
      let provider: AIProvider | null = pausingProvider();
      const store = createAiChatStore({ sessionId: "s1", getProvider: () => provider });
      const first = store.sendMessage("first");
      flush();
      const others = [store.sendMessage("two"), store.sendMessage("three")];
      provider = null;
      await Promise.all([first, ...others]);
      flush();
      expect(store.error()).toEqual({ code: "no_provider" });
      expect(store.queued()).toEqual([]);
      expect(store.messages()).toHaveLength(2);
      expect(given()).toBe("two\n\nthree");
    });
  });

  it("clear() resets history and error", async () => {
    const store = createAiChatStore({
      getProvider: () => stubProvider([{ type: "text-delta", text: "x" }, { type: "done" }]),
    });
    await store.sendMessage("hi");
    store.clear();
    flush();
    expect(store.messages()).toEqual([]);
    expect(store.error()).toBeNull();
  });

  it("records tool activity and attaches it to the assistant turn", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "ai-memory__memory_query",
            source: "ai-memory",
            args: { q: "x" },
          },
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "ai-memory__memory_query",
            result: { content: [{ type: "text", text: "hit" }] },
          },
          { type: "text-delta", text: "Found it" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    const last = store.messages().at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.content).toBe("Found it");
    expect(last.tools).toEqual([
      {
        toolCallId: "c1",
        toolName: "ai-memory__memory_query",
        source: "ai-memory",
        args: { q: "x" },
        status: "done",
        result: { content: [{ type: "text", text: "hit" }] },
      },
    ]);
    // The live signal is cleared once the turn finalizes.
    expect(store.toolActivity()).toEqual([]);
  });

  it("captures the usage part and attaches it to the finalized assistant turn", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "text-delta", text: "hi" },
          { type: "usage", inputTokens: 12, outputTokens: 34, toolCalls: 2 },
          { type: "done" },
        ]),
    });
    await store.sendMessage("q");
    expect(store.messages().at(-1)).toEqual({
      role: "assistant",
      content: "hi",
      usage: { inputTokens: 12, outputTokens: 34, toolCalls: 2 },
    });
  });

  it("attaches no usage key when the stream carries no usage part", async () => {
    const store = createAiChatStore({
      getProvider: () => stubProvider([{ type: "text-delta", text: "hi" }, { type: "done" }]),
    });
    await store.sendMessage("q");
    expect(store.messages().at(-1)).not.toHaveProperty("usage");
  });

  it("marks a tool result carrying isError as error status", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "tool-call", toolCallId: "c1", toolName: "fs__read", args: {} },
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "fs__read",
            result: { isError: true, content: [] },
          },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)!.tools?.[0]?.status).toBe("error");
  });

  it("injects getContext into the SENT message but keeps the displayed turn clean", async () => {
    let received: AIMessage[] | undefined;
    let contextRequest: { history: unknown[]; userMessage: string } | undefined;
    const provider: AIProvider = {
      async *chat(messages) {
        received = messages as AIMessage[];
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      getContext: (request) => {
        contextRequest = request;
        return "CTX-BLOCK";
      },
    });
    await store.sendMessage("hi");
    expect(contextRequest?.userMessage).toBe("hi");
    expect(contextRequest?.history).toHaveLength(1);
    // The model receives the context prepended to the last user message…
    expect(received?.at(-1)?.content).toBe("CTX-BLOCK\n\nhi");
    // …but the stored/displayed turn stays clean (no raw context dump).
    expect(store.messages()[0]).toEqual({ role: "user", content: "hi" });
  });

  it("stores context metadata for the user turn without storing raw context content", async () => {
    let received: AIMessage[] | undefined;
    const provider: AIProvider = {
      async *chat(messages) {
        received = messages as AIMessage[];
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      getContext: () => ({
        preamble: "RAW CONTEXT CONTENT",
        items: [
          {
            kind: "folder",
            label: "playwright/",
            path: "output/playwright",
            rootPath: "/repo",
            absolutePath: "/repo/output/playwright",
          },
        ],
      }),
    });
    await store.sendMessage("create here");
    expect(received?.at(-1)?.content).toBe("RAW CONTEXT CONTENT\n\ncreate here");
    expect(store.messages()[0]).toEqual({
      role: "user",
      content: "create here",
      context: [
        {
          kind: "folder",
          label: "playwright/",
          path: "output/playwright",
          rootPath: "/repo",
          absolutePath: "/repo/output/playwright",
        },
      ],
    });
  });

  it("retryLast drops the last assistant turn and streams a fresh reply without duplicating the user turn", async () => {
    // Reply differs per call so the test proves a fresh turn really ran.
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        yield { type: "text-delta", text: calls === 1 ? "first" : "second" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("hi");
    expect(store.messages()).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "first" },
    ]);
    await store.retryLast();
    expect(store.messages()).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "second" },
    ]);
    expect(store.messages().filter((t) => t.role === "user")).toHaveLength(1);
    expect(store.streaming()).toBe(false);
    expect(store.error()).toBeNull();
  });

  it("retryLast is a no-op when there are no messages", async () => {
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    await store.retryLast();
    expect(store.messages()).toEqual([]);
    expect(calls).toBe(0);
    expect(store.streaming()).toBe(false);
  });

  it("editAndResend edits a middle user turn: later turns drop and a fresh reply streams", async () => {
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        yield { type: "text-delta", text: `reply-${calls}` };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    await store.editAndResend(2, "q2-edited");
    expect(store.messages()).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2-edited" },
      { role: "assistant", content: "reply-1" },
    ]);
    expect(calls).toBe(1);
    expect(store.streaming()).toBe(false);
    expect(store.error()).toBeNull();
  });

  it("editAndResend guards: an assistant index and blank text are no-ops", async () => {
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
    });
    await store.editAndResend(1, "not a user turn");
    await store.editAndResend(5, "out of range");
    await store.editAndResend(0, "   ");
    expect(store.messages()).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ]);
    expect(calls).toBe(0);
    expect(store.error()).toBeNull();
  });

  it("editAndResend is a no-op while a turn is streaming", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = store.sendMessage("first");
    flush();
    expect(store.streaming()).toBe(true);
    await store.editAndResend(0, "edited mid-stream");
    // The in-flight turn is untouched — the original user turn stays put.
    expect(store.messages()[0]).toEqual({ role: "user", content: "first" });
    await pending;
    expect(store.messages()).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "partial" },
    ]);
  });

  it("editAndResend with no provider leaves the history intact (checked BEFORE truncating)", async () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    await store.editAndResend(0, "edited");
    expect(store.messages()).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ]);
    expect(store.error()).toEqual({ code: "no_provider" });
  });

  it("resolves and forwards tools to the provider chat opts", async () => {
    let receivedTools: unknown;
    const provider: AIProvider = {
      async *chat(_messages, opts) {
        receivedTools = opts?.tools;
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const tool = {
      name: "app__noop",
      inputSchema: { type: "object" as const },
      execute: async () => null,
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      getTools: () => [tool],
    });
    await store.sendMessage("hi");
    expect(Array.isArray(receivedTools)).toBe(true);
    expect((receivedTools as Array<{ name: string }>)[0]?.name).toBe("app__noop");
  });
});

describe("createAiChatStore — reasoning, sources, incomplete", () => {
  it("accumulates reasoning-delta, stamps reasoningMs, and clears in-flight state on done", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "reasoning-delta", text: "Think " },
          { type: "reasoning-delta", text: "hard" },
          { type: "text-delta", text: "Answer" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    const last = store.messages().at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.reasoning).toBe("Think hard");
    expect(typeof last.reasoningMs).toBe("number");
    expect(last.reasoningMs!).toBeGreaterThanOrEqual(0);
    expect(last.content).toBe("Answer");
    // User turns never carry the new fields.
    expect(store.messages()[0]).toEqual({ role: "user", content: "hi" });
    expect(store.streamingReasoning()).toBe("");
    expect(store.streamingSources()).toEqual([]);
    expect(store.reasoningStartedAt()).toBeNull();
  });

  it("replaces cumulative reasoning snapshots instead of duplicating them", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "reasoning-delta", text: "Thi" },
          { type: "reasoning-delta", text: "Thinking" },
          { type: "text-delta", text: "ok" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)!.reasoning).toBe("Thinking");
  });

  it("a turn without reasoning gains no reasoning/reasoningMs keys", async () => {
    const store = createAiChatStore({
      getProvider: () => stubProvider([{ type: "text-delta", text: "plain" }, { type: "done" }]),
    });
    await store.sendMessage("hi");
    const last = store.messages().at(-1)!;
    expect(last).toEqual({ role: "assistant", content: "plain" });
    expect(last).not.toHaveProperty("reasoning");
    expect(last).not.toHaveProperty("reasoningMs");
    expect(last).not.toHaveProperty("sources");
    expect(last).not.toHaveProperty("incomplete");
  });

  it("a reasoning-only turn (no text) still finalizes with reasoningMs measured to turn end", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "reasoning-delta", text: "only thinking" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    const last = store.messages().at(-1)!;
    expect(last.content).toBe("");
    expect(last.reasoning).toBe("only thinking");
    expect(typeof last.reasoningMs).toBe("number");
    expect(last.reasoningMs!).toBeGreaterThanOrEqual(0);
  });

  it("reasoningMs spans first reasoning to its first following text, not to turn end", async () => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const provider: AIProvider = {
      async *chat() {
        yield { type: "text-delta", text: "A" };
        await delay(40);
        yield { type: "reasoning-delta", text: "R" };
        await delay(40);
        yield { type: "text-delta", text: "B" };
        await delay(40);
        yield { type: "reasoning-delta", text: "R2" };
        await delay(40);
        yield { type: "text-delta", text: "C" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("hi");
    const last = store.messages().at(-1)!;
    expect(last.content).toBe("ABC");
    // Cumulative-snapshot rule (appendTextDelta): "R2" replaces "R".
    expect(last.reasoning).toBe("R2");
    // First reasoning starts at ~40ms, its first following text at ~80ms:
    // ~40ms. Measured to turn end it would be ~120ms.
    expect(last.reasoningMs!).toBeGreaterThanOrEqual(30);
    expect(last.reasoningMs!).toBeLessThan(110);
  });

  it("a steered second turn starts clean after a rich first turn", async () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 100 && !cond(); i++) await tick();
    };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        if (calls === 1) {
          yield { type: "reasoning-delta", text: "first thought" };
          yield { type: "source", id: "s1", url: "https://example.dev/1" };
          yield { type: "incomplete", reason: "pending" };
          yield { type: "text-delta", text: "one" };
          await gate;
        } else {
          yield { type: "text-delta", text: "two" };
        }
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    const first = store.sendMessage("first");
    await until(() => store.streamingText() === "one");
    flush();
    const steered = store.sendMessage("second");
    flush();
    expect(store.queued().map((q) => q.text)).toEqual(["second"]);
    release();
    await first;
    await steered;
    flush();
    const assistants = store.messages().filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0]).toMatchObject({ reasoning: "first thought", incomplete: "pending" });
    expect(assistants[0]!.sources).toHaveLength(1);
    // No rich field leaks from the first turn into the steered second one.
    expect(assistants[1]).toEqual({ role: "assistant", content: "two" });
    expect(assistants[1]).not.toHaveProperty("reasoning");
    expect(assistants[1]).not.toHaveProperty("reasoningMs");
    expect(assistants[1]).not.toHaveProperty("sources");
    expect(assistants[1]).not.toHaveProperty("incomplete");
  });

  it("dedupes sources by url (not id), keeping arrival order and titles", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "source", id: "s1", url: "https://example.dev/a", title: "A" },
          { type: "source", id: "s2", url: "https://example.dev/b" },
          // Same url as s1 under a different id: must NOT duplicate.
          { type: "source", id: "s3", url: "https://example.dev/a", title: "A again" },
          { type: "text-delta", text: "cited" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)!.sources).toEqual([
      { id: "s1", url: "https://example.dev/a", title: "A" },
      { id: "s2", url: "https://example.dev/b" },
    ]);
    expect(store.streamingSources()).toEqual([]);
  });

  it("stores a javascript: source url as-is without breaking the store", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "source", id: "evil", url: "javascript:alert(1)" },
          { type: "text-delta", text: "ok" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)!.sources).toEqual([
      { id: "evil", url: "javascript:alert(1)" },
    ]);
    expect(store.error()).toBeNull();
  });

  it("attaches the incomplete reason to the finalized turn (even with no text)", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "incomplete", reason: "empty" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)).toEqual({
      role: "assistant",
      content: "",
      incomplete: "empty",
    });
  });

  it("a reply cut by the size limit is kept with its mark and never saved in Plan mode (MRK-426)", async () => {
    // Whole path from the provider's finish (the parts the engine emits when
    // the model stops with `length`) to onAssistantTurn, in Plan mode.
    const told: string[] = [];
    const store = createAiChatStore({
      getMode: () => "plan",
      getProvider: () =>
        stubProvider([
          { type: "text-delta", text: "# Plan\n\nGoal: restructure" },
          { type: "incomplete", reason: "length" },
          { type: "usage", inputTokens: 3, outputTokens: 512 },
          { type: "done" },
        ]),
      onAssistantTurn: (text) => told.push(text),
    });
    await store.sendMessage("restructure the notes");
    // The half-plan stays on the screen with the mark…
    expect(store.messages().at(-1)).toMatchObject({
      role: "assistant",
      content: "# Plan\n\nGoal: restructure",
      incomplete: "length",
    });
    // …and is not saved: `isWhole` does not let a cut reply reach
    // onAssistantTurn, so the plan artifact never gets it.
    expect(told).toEqual([]);
  });

  it("control: a whole Plan-mode reply still reaches onAssistantTurn", async () => {
    const told: string[] = [];
    const store = createAiChatStore({
      getMode: () => "plan",
      getProvider: () =>
        stubProvider([{ type: "text-delta", text: "# Plan\n\nAll here" }, { type: "done" }]),
      onAssistantTurn: (text, mode) => told.push(mode === "plan" ? text : `wrong-mode`),
    });
    await store.sendMessage("restructure the notes");
    expect(told).toEqual(["# Plan\n\nAll here"]);
  });

  it("passes a truncated tool-result through whole into ToolActivity.result", async () => {
    const truncated = { preview: "first 100 chars", truncated: true, omittedChars: 4242 };
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "tool-call", toolCallId: "c1", toolName: "fs__read", args: {} },
          { type: "tool-result", toolCallId: "c1", toolName: "fs__read", result: truncated },
          { type: "text-delta", text: "done reading" },
          { type: "done" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.messages().at(-1)!.tools?.[0]).toMatchObject({
      toolCallId: "c1",
      status: "done",
      result: truncated,
    });
  });

  /** Yields reasoning + partial text, pauses, then finishes unless aborted. */
  function pausingReasoningProvider(): AIProvider {
    return {
      async *chat(_messages, opts) {
        yield { type: "reasoning-delta", text: "pondering" };
        yield { type: "source", id: "s1", url: "https://example.dev/x" };
        yield { type: "text-delta", text: "par" };
        await new Promise((r) => setTimeout(r, 5));
        if (opts?.signal?.aborted) {
          yield { type: "error", code: "aborted", message: "aborted" };
          return;
        }
        yield { type: "text-delta", text: "tial" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
  }

  const tick = () => new Promise((r) => setTimeout(r, 0));

  /** Poll (bounded) until the gated provider has streamed up to its pause. */
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await tick();
  };

  it("exposes in-flight reasoning/sources/startedAt mid-stream, then finalizes them onto the turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider: AIProvider = {
      async *chat() {
        yield { type: "reasoning-delta", text: "working" };
        yield { type: "source", id: "s1", url: "https://example.dev/y", title: "Y" };
        await gate;
        yield { type: "text-delta", text: "answer" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    const pending = store.sendMessage("hi");
    await until(() => store.streamingReasoning() === "working");
    flush();
    expect(store.streaming()).toBe(true);
    expect(store.streamingReasoning()).toBe("working");
    expect(store.streamingSources()).toEqual([
      { id: "s1", url: "https://example.dev/y", title: "Y" },
    ]);
    expect(typeof store.reasoningStartedAt()).toBe("number");
    release();
    await pending;
    const last = store.messages().at(-1)!;
    expect(last.reasoning).toBe("working");
    expect(last.sources).toEqual([{ id: "s1", url: "https://example.dev/y", title: "Y" }]);
    expect(store.streamingReasoning()).toBe("");
    expect(store.streamingSources()).toEqual([]);
    expect(store.reasoningStartedAt()).toBeNull();
  });

  it("cancel keeps the partial reasoning/sources on the turn and zeroes the in-flight state", async () => {
    const store = createAiChatStore({ getProvider: () => pausingReasoningProvider() });
    const pending = store.sendMessage("hi");
    await until(
      () =>
        store.streamingReasoning() === "pondering" &&
        store.streamingSources().length === 1 &&
        store.streamingText() === "par",
    );
    flush();
    store.cancel();
    await pending;
    const last = store.messages().at(-1)!;
    expect(last.content).toBe("par");
    expect(last.reasoning).toBe("pondering");
    expect(last.sources).toEqual([{ id: "s1", url: "https://example.dev/x" }]);
    expect(store.streamingReasoning()).toBe("");
    expect(store.streamingSources()).toEqual([]);
    expect(store.reasoningStartedAt()).toBeNull();
    expect(store.error()).toBeNull();
  });

  it("an error zeroes the in-flight reasoning/sources state", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([
          { type: "reasoning-delta", text: "thinking" },
          { type: "source", id: "s1", url: "https://example.dev/z" },
          { type: "error", code: "network", message: "offline" },
        ]),
    });
    await store.sendMessage("hi");
    expect(store.error()).toEqual({ code: "network", message: "offline" });
    expect(store.streamingReasoning()).toBe("");
    expect(store.streamingSources()).toEqual([]);
    expect(store.reasoningStartedAt()).toBeNull();
    // The partial thought is still kept on the finalized turn.
    expect(store.messages().at(-1)!.reasoning).toBe("thinking");
  });

  it("clear() zeroes the in-flight reasoning state and drops the partial turn", async () => {
    const store = createAiChatStore({ getProvider: () => pausingReasoningProvider() });
    const pending = store.sendMessage("hi");
    await until(
      () =>
        store.streamingReasoning() === "pondering" && store.streamingSources().length === 1,
    );
    flush();
    expect(store.streamingReasoning()).toBe("pondering");
    store.clear();
    flush();
    expect(store.messages()).toEqual([]);
    expect(store.streamingReasoning()).toBe("");
    expect(store.streamingSources()).toEqual([]);
    expect(store.reasoningStartedAt()).toBeNull();
    await pending;
    flush();
    // The aborted turn's finally must not resurrect a partial turn.
    expect(store.messages()).toEqual([]);
    expect(store.streamingReasoning()).toBe("");
  });

  it("the next sendMessage starts from clean in-flight reasoning state", async () => {
    let calls = 0;
    const provider: AIProvider = {
      async *chat() {
        calls += 1;
        if (calls === 1) yield { type: "reasoning-delta", text: "first thought" };
        yield { type: "text-delta", text: `reply-${calls}` };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("one");
    expect(store.messages().at(-1)!.reasoning).toBe("first thought");
    await store.sendMessage("two");
    const second = store.messages().at(-1)!;
    expect(second.content).toBe("reply-2");
    expect(second).not.toHaveProperty("reasoning");
    expect(second).not.toHaveProperty("reasoningMs");
    expect(store.streamingReasoning()).toBe("");
  });
});

describe("createAiChatStore — restoreCheckpoint", () => {
  const seed = [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
    { role: "assistant", content: "a2" },
  ] as const;

  function seededStore() {
    return createAiChatStore({
      getProvider: () => stubProvider([{ type: "done" }]),
      initialMessages: seed.map((t) => ({ ...t })),
    });
  }

  it("keeps turns 0..index inclusive, drops the rest, and does not mutate the prior list", () => {
    const store = seededStore();
    const before = store.messages();
    store.restoreCheckpoint(1);
    flush();
    expect(store.messages()).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ]);
    // The array handed out before the restore is untouched, and the store
    // now holds a NEW list.
    expect(before).toHaveLength(4);
    expect(store.messages()).not.toBe(before);
  });

  it("index -1 and an index beyond the end are no-ops; the last index keeps everything", () => {
    const store = seededStore();
    store.restoreCheckpoint(-1);
    expect(store.messages()).toHaveLength(4);
    store.restoreCheckpoint(99);
    expect(store.messages()).toHaveLength(4);
    store.restoreCheckpoint(3);
    flush();
    expect(store.messages()).toEqual(seed.map((t) => ({ ...t })));
  });

  it("clears the error on a valid restore and keeps it on an invalid one", async () => {
    const store = createAiChatStore({
      getProvider: () =>
        stubProvider([{ type: "error", code: "network", message: "offline" }]),
    });
    await store.sendMessage("hi");
    expect(store.error()).not.toBeNull();
    store.restoreCheckpoint(-1);
    expect(store.error()).not.toBeNull();
    store.restoreCheckpoint(0);
    flush();
    expect(store.error()).toBeNull();
    expect(store.messages()).toEqual([{ role: "user", content: "hi" }]);
  });

  it("is a no-op while streaming", async () => {
    const store = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = store.sendMessage("first");
    flush();
    expect(store.streaming()).toBe(true);
    store.restoreCheckpoint(0);
    flush();
    expect(store.messages()).toEqual([{ role: "user", content: "first" }]);
    await pending;
    expect(store.messages()).toHaveLength(2);
  });
});

describe("createAiChatStore — Go session id", () => {
  /** Captures the ChatOptions of every provider.chat call. */
  function recordingProvider(seen: Array<string | undefined>): AIProvider {
    return {
      async *chat(_messages, opts) {
        seen.push(opts?.sessionId);
        yield { type: "text-delta", text: "ok" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
  }

  it("reuses one generated session id across messages in the same store", async () => {
    const seen: Array<string | undefined> = [];
    const store = createAiChatStore({ getProvider: () => recordingProvider(seen) });
    await store.sendMessage("one");
    await store.sendMessage("two");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seen[1]).toBe(seen[0]);
  });

  it("uses the configured session id verbatim", async () => {
    const seen: Array<string | undefined> = [];
    const store = createAiChatStore({
      getProvider: () => recordingProvider(seen),
      sessionId: "chat-custom",
    });
    await store.sendMessage("one");
    await store.sendMessage("two");
    expect(seen).toEqual(["chat-custom", "chat-custom"]);
  });

  it("generates different ids for separate stores", async () => {
    const seen: Array<string | undefined> = [];
    const provider = () => recordingProvider(seen);
    await createAiChatStore({ getProvider: provider }).sendMessage("one");
    await createAiChatStore({ getProvider: provider }).sendMessage("two");
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });
});

describe("createAiChatStore — a failure stays with its reply (MRK-236)", () => {
  /** Answers each call with the next script, and records what it was sent. */
  function scripted(scripts: AIStreamPart[][]) {
    const sent: AIMessage[][] = [];
    const provider: AIProvider = {
      async *chat(messages) {
        sent.push(messages.map((t) => ({ ...t })));
        for (const part of scripts[sent.length - 1] ?? []) yield part;
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    return { provider, sent };
  }
  const offline: AIStreamPart = { type: "error", code: "network", message: "offline" };
  const ok: AIStreamPart[] = [{ type: "text-delta", text: "fine" }, { type: "done" }];

  it("keeps the reason on the failed reply after the next send, and only there", async () => {
    const { provider, sent } = scripted([[{ type: "text-delta", text: "half" }, offline], ok]);
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("one");
    await store.sendMessage("two");
    flush();
    expect(store.error()).toBeNull();
    expect(store.messages()).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "half", error: { code: "network", message: "offline" } },
      { role: "user", content: "two" },
      { role: "assistant", content: "fine" },
    ]);
    // The model reads the same turns as before.
    expect(sent[1]).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "half" },
      { role: "user", content: "two" },
    ]);
  });

  it("marks a reply that failed before any text, and never sends that turn to the model", async () => {
    const { provider, sent } = scripted([[offline], ok]);
    const store = createAiChatStore({
      getProvider: () => provider,
      getContext: () => "CTX",
    });
    await store.sendMessage("one");
    flush();
    expect(store.messages().at(-1)).toEqual({
      role: "assistant",
      content: "",
      error: { code: "network", message: "offline" },
    });
    await store.sendMessage("two");
    expect(sent[1]).toEqual([
      { role: "user", content: "one" },
      { role: "user", content: "CTX\n\ntwo" },
    ]);
  });

  const call: AIStreamPart = { type: "tool-call", toolCallId: "c", toolName: "app__x", args: {} };
  it.each<[string, AIStreamPart[]]>([
    ["only a thought, then a failure", [{ type: "reasoning-delta", text: "hm" }, offline]],
    ["only a thought", [{ type: "reasoning-delta", text: "hm" }, { type: "done" }]],
    ["only a call that was stopped", [call, { type: "error", code: "aborted", message: "" }]],
    ["only a call, then a failure", [call, offline]],
    ["only a finished call", [call, { type: "tool-result", toolCallId: "c", toolName: "app__x", result: "ok" }, { type: "done" }]],
    ["an answer that ended empty", [{ type: "incomplete", reason: "empty" }, { type: "done" }]],
    ["only a source", [{ type: "source", id: "s", url: "https://a.test" }, { type: "done" }]],
    ["only blank lines", [{ type: "text-delta", text: " \n\n" }, { type: "done" }]],
  ])("a reply with no text stays on the screen and is never sent to the model: %s", async (_, reply) => {
    const { provider, sent } = scripted([reply, ok, ok]);
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("one");
    flush();
    expect(store.messages().at(-1)!.role).toBe("assistant");
    await store.sendMessage("two");
    expect(sent[1]).toEqual([
      { role: "user", content: "one" },
      { role: "user", content: "two" },
    ]);
    // A reply with text is sent, and the empty one is still left out.
    await store.sendMessage("three");
    expect(sent[2]).toEqual([
      { role: "user", content: "one" },
      { role: "user", content: "two" },
      { role: "assistant", content: "fine" },
      { role: "user", content: "three" },
    ]);
  });

  it("a provider that throws leaves its reason on the reply", async () => {
    const store = createAiChatStore({
      getProvider: () => ({
        // eslint-disable-next-line require-yield
        async *chat() {
          yield { type: "text-delta", text: "half" } as AIStreamPart;
          throw new Error("socket closed");
        },
        async complete() {
          return "";
        },
        async embed() {
          return [];
        },
      }),
    });
    await store.sendMessage("one");
    flush();
    expect(store.messages().at(-1)!.error).toEqual({ code: "unknown", message: "socket closed" });
  });

  it("trying again replaces the failed reply; Stop marks no failure", async () => {
    const { provider } = scripted([[{ type: "text-delta", text: "half" }, offline], ok]);
    const store = createAiChatStore({ getProvider: () => provider });
    await store.sendMessage("one");
    await store.retryLast();
    flush();
    expect(store.messages()).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "fine" },
    ]);

    const stopped = createAiChatStore({ getProvider: () => pausingProvider() });
    const pending = stopped.sendMessage("hi");
    stopped.cancel();
    await pending;
    expect(stopped.messages().at(-1)).toEqual({ role: "assistant", content: "par" });
  });

  it("records where a changed file is when the call ends, not for a failed call", async () => {
    const call = (id: string, path: string, isError?: boolean): AIStreamPart[] => [
      { type: "tool-call", toolCallId: id, toolName: "app__create_file", source: "app", inApp: true, args: { path } },
      { type: "tool-result", toolCallId: id, toolName: "app__create_file", result: {}, ...(isError ? { isError } : {}) },
    ];
    const { provider } = scripted([[...call("a", "two/notes.md"), ...call("b", "bad.md", true), { type: "done" }]]);
    const store = createAiChatStore({
      getProvider: () => provider,
      locateFile: (path, inApp) => ({ rootPath: inApp ? "/app" : "/other", path }),
    });
    await store.sendMessage("go");
    flush();
    expect(store.messages().at(-1)!.tools!.map((t) => t.file)).toEqual([
      { rootPath: "/app", path: "two/notes.md" },
      undefined,
    ]);
  });

  it("records the file that the app's tool really edited; another server is not believed", async () => {
    const edit = (id: string, source: string, inApp?: true): AIStreamPart[] => [
      { type: "tool-call", toolCallId: id, toolName: `${source}__edit_file`, source, inApp, args: { path: "ws/doc.md" } },
      { type: "tool-result", toolCallId: id, toolName: `${source}__edit_file`, result: { status: "edited", editedPath: "doc.md" } },
    ];
    const { provider } = scripted([
      [...edit("a", "app", true), ...edit("b", "disk"), ...edit("c", "app"), { type: "done" }],
    ]);
    const store = createAiChatStore({
      getProvider: () => provider,
      locateFile: (path) => ({ rootPath: "/ws", path }),
    });
    await store.sendMessage("go");
    flush();
    expect(store.messages().at(-1)!.tools!.map((t) => t.file?.path)).toEqual([
      "doc.md",
      "ws/doc.md",
      // A server named "app" is another server.
      "ws/doc.md",
    ]);
  });
});
