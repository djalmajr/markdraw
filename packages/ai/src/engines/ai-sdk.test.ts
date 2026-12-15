import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MAX_STEPS,
  FINAL_STEP_INSTRUCTION,
  FINAL_STEP_VIOLATION_MESSAGE,
  MAX_CONTEXT_MESSAGES,
  aiSdkEngine,
  isOpenCodeGoBaseURL,
  mapFullStream,
  reasoningProviderOptions,
} from "./ai-sdk.ts";
import { DIGEST_HEADER } from "../compaction.ts";
import type { FetchImpl } from "../engine.ts";
import type { ResolvedModel } from "../resolve-model.ts";
import type {
  AIMessage,
  AITool,
  AIStreamPart,
  ChatOptions,
  ToolApprovalRequest,
} from "../types.ts";

type Part = { type: string } & Record<string, unknown>;

async function* gen(parts: Part[]): AsyncIterable<Part> {
  for (const p of parts) yield p;
}

async function collect(stream: AsyncIterable<AIStreamPart>): Promise<AIStreamPart[]> {
  const out: AIStreamPart[] = [];
  for await (const part of stream) out.push(part);
  return out;
}

describe("mapFullStream", () => {
  it("maps text-delta parts and ends with a done carrying usage", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "Hel" },
          { type: "text-delta", text: "lo" },
          { type: "finish", usage: { inputTokens: 3, outputTokens: 5 } },
        ]),
      ),
    );
    expect(out).toEqual([
      { type: "text-delta", text: "Hel" },
      { type: "text-delta", text: "lo" },
      { type: "usage", inputTokens: 3, outputTokens: 5 },
      { type: "done", usage: { inputTokens: 3, outputTokens: 5 } },
    ]);
  });

  it("supports the legacy textDelta field", async () => {
    const out = await collect(mapFullStream(gen([{ type: "text-delta", textDelta: "x" }])));
    expect(out[0]).toEqual({ type: "text-delta", text: "x" });
  });

  it("supports the AI SDK delta field", async () => {
    const out = await collect(mapFullStream(gen([{ type: "text-delta", delta: "x" }])));
    expect(out[0]).toEqual({ type: "text-delta", text: "x" });
  });

  it("maps tool-call (with source) and tool-result", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "tool-call", toolCallId: "c1", toolName: "ai-memory__q", input: { a: 1 } },
          { type: "tool-result", toolCallId: "c1", toolName: "ai-memory__q", output: { ok: true } },
          { type: "finish" },
        ]),
        new Map([["ai-memory__q", "ai-memory"]]),
      ),
    );
    expect(out[0]).toEqual({
      type: "tool-call",
      toolCallId: "c1",
      toolName: "ai-memory__q",
      source: "ai-memory",
      args: { a: 1 },
    });
    expect(out[1]).toEqual({
      type: "tool-result",
      toolCallId: "c1",
      toolName: "ai-memory__q",
      result: { ok: true },
    });
  });

  it("maps tool-error to a tool-result with isError", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "tool-error", toolCallId: "c1", toolName: "t", error: "boom" }])),
    );
    expect(out[0]).toEqual({
      type: "tool-result",
      toolCallId: "c1",
      toolName: "t",
      result: "boom",
      isError: true,
    });
  });

  it("emits a classified error and STOPS (no trailing done)", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "partial" },
          { type: "error", error: { statusCode: 401, message: "nope" } },
          { type: "finish" }, // must be ignored — stream already terminated
        ]),
      ),
    );
    expect(out).toEqual([
      { type: "text-delta", text: "partial" },
      { type: "error", code: "auth", message: "nope" },
    ]);
  });

  it("maps tool-output-denied to a tool-result with isError", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "tool-output-denied", toolCallId: "c1", toolName: "t" }, { type: "finish" }])),
    );
    expect(out[0]).toEqual({
      type: "tool-result",
      toolCallId: "c1",
      toolName: "t",
      result: { rejected: true },
      isError: true,
    });
  });

  it("maps an abort part to an aborted error and stops", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "abort" }, { type: "finish" }])),
    );
    expect(out).toEqual([{ type: "error", code: "aborted", message: "Request aborted" }]);
  });

  it("ignores non-mapped part types", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "start" },
          { type: "start-step" },
          { type: "reasoning-delta", text: "thinking" },
          { type: "tool-input-delta", delta: "{" },
          { type: "text-delta", text: "hi" },
          { type: "finish-step" },
          { type: "finish", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      ),
    );
    expect(out).toEqual([
      { type: "text-delta", text: "hi" },
      { type: "usage", inputTokens: 1, outputTokens: 1 },
      { type: "done", usage: { inputTokens: 1, outputTokens: 1 } },
    ]);
  });

  it("emits a done with zero usage when finish carries none", async () => {
    const out = await collect(mapFullStream(gen([{ type: "text-delta", text: "x" }])));
    expect(out[out.length - 1]).toEqual({
      type: "done",
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    // No usage telemetry either — nothing finite was reported and no tool ran.
    expect(out.find((p) => p.type === "usage")).toBeUndefined();
  });

  it("emits a usage part counting tool calls before the done", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "tool-call", toolCallId: "c1", toolName: "t", input: {} },
          { type: "tool-result", toolCallId: "c1", toolName: "t", output: 1 },
          { type: "finish", usage: { inputTokens: 10, outputTokens: 20 } },
        ]),
      ),
    );
    expect(out[out.length - 2]).toEqual({
      type: "usage",
      inputTokens: 10,
      outputTokens: 20,
      toolCalls: 1,
    });
    expect(out[out.length - 1]?.type).toBe("done");
  });

  it("emits no usage part after a terminal error", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "error", error: { statusCode: 401, message: "nope" } }])),
    );
    expect(out).toEqual([{ type: "error", code: "auth", message: "nope" }]);
  });
});

// ── Fake-model harness: drives the real engine (buffered generateText path)
// through an injected fetch that replays canned OpenAI-compatible chat
// completions and records every request body the SDK sends.

interface RequestBody {
  messages: Array<{ content: unknown; role: string }>;
  reasoning_effort?: string;
  tool_choice?: unknown;
}

function resolvedModel(): ResolvedModel {
  return {
    id: "test/m",
    providerId: "test",
    modelId: "m",
    provider: {
      kind: "openai-compatible",
      name: "Test",
      options: { baseURL: "http://fake.test/v1" },
      models: { m: { name: "m" } },
    },
    model: { name: "m" },
  };
}

/** Replays `payloads` in order (last one repeats) and captures request bodies. */
function createFakeFetch(payloads: Array<Record<string, unknown>>): {
  fetchImpl: FetchImpl;
  requests: RequestBody[];
} {
  const requests: RequestBody[] = [];
  let call = 0;
  const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    requests.push(JSON.parse(String(init?.body)) as RequestBody);
    const payload = payloads[Math.min(call, payloads.length - 1)];
    call++;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  // Bun's fetch type carries a `preconnect` member — provide a no-op so the
  // fake satisfies FetchImpl structurally.
  const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
  return { fetchImpl, requests };
}

function completionResponse(
  content: string,
  usage: { completion_tokens: number; prompt_tokens: number } = { completion_tokens: 1, prompt_tokens: 1 },
): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [
      { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
    },
  };
}

function toolCallResponse(name: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function chatThrough(
  fetchImpl: FetchImpl,
  messages: AIMessage[],
  opts?: Parameters<ReturnType<typeof aiSdkEngine.createProvider>["chat"]>[1],
): Promise<AIStreamPart[]> {
  const provider = aiSdkEngine.createProvider(resolvedModel(), async () => "key", {
    fetch: fetchImpl,
  });
  return collect(provider.chat(messages, opts));
}

function turns(count: number): AIMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${i}`,
  }));
}

describe("ai-sdk engine context compaction", () => {
  it("sends the full history when under MAX_CONTEXT_MESSAGES", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("ok")]);
    const messages = turns(5);
    await chatThrough(fetchImpl, messages);
    expect(requests[0].messages).toHaveLength(5);
    expect(requests[0].messages[0].content).toBe("turn 0");
  });

  it("caps an oversized history at MAX_CONTEXT_MESSAGES and digests the oldest", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("ok")]);
    const total = MAX_CONTEXT_MESSAGES + 50;
    const messages = turns(total);
    await chatThrough(fetchImpl, messages);
    const sent = requests[0].messages;
    // One digest message replaces the 50 dropped turns, ahead of the window.
    expect(sent).toHaveLength(MAX_CONTEXT_MESSAGES + 1);
    expect(sent[0].role).toBe("user");
    expect(sent[0].content).toContain(DIGEST_HEADER);
    expect(sent[1].content).toBe("turn 50");
    expect(sent[sent.length - 1].content).toBe(`turn ${total - 1}`); // latest kept
  });

  it("always keeps a leading system message when compacting", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("ok")]);
    const messages: AIMessage[] = [
      { role: "system", content: "rules" },
      ...turns(MAX_CONTEXT_MESSAGES + 29),
    ];
    await chatThrough(fetchImpl, messages);
    const sent = requests[0].messages;
    expect(sent).toHaveLength(MAX_CONTEXT_MESSAGES + 1);
    expect(sent[0]).toEqual({ role: "system", content: "rules" });
    // The digest comes right after the pinned system message, then the
    // newest 199 turns of the 229 supplied.
    expect(sent[1].content).toContain(DIGEST_HEADER);
    expect(sent[2].content).toBe("turn 30");
    expect(sent[sent.length - 1].content).toBe("turn 228");
  });
});

describe("ai-sdk engine reasoning effort", () => {
  it("forwards reasoningEffort as reasoning_effort in an openai-compatible request body", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("ok")]);
    const provider = aiSdkEngine.createProvider(resolvedModel(), async () => "key", {
      fetch: fetchImpl,
      reasoningEffort: "medium",
    });
    await collect(provider.chat([{ role: "user", content: "hi" }]));
    expect(requests[0].reasoning_effort).toBe("medium");
  });

  it("leaves the request body untouched when the option is omitted (off)", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("ok")]);
    await chatThrough(fetchImpl, [{ role: "user", content: "hi" }]);
    expect(requests[0].reasoning_effort).toBeUndefined();
  });
});

describe("ai-sdk engine per-run usage telemetry (buffered path)", () => {
  it("emits a usage part from the SDK usage right before the done", async () => {
    const { fetchImpl } = createFakeFetch([
      completionResponse("ok", { completion_tokens: 9, prompt_tokens: 7 }),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "hi" }]);
    const usageIdx = parts.findIndex((p) => p.type === "usage");
    expect(parts[usageIdx]).toEqual({ type: "usage", inputTokens: 7, outputTokens: 9 });
    expect(parts[usageIdx + 1]?.type).toBe("done");
  });

  it("counts tool calls across steps and sums token usage over the loop", async () => {
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("read it", { completion_tokens: 3, prompt_tokens: 2 }),
    ]);
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => "contents",
      source: "app",
    };
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], { tools: [tool] });
    // AI SDK v7 usage sums both steps: 1+2 prompt, 1+3 completion (toolCallResponse uses 1/1).
    expect(parts.find((p) => p.type === "usage")).toEqual({
      type: "usage",
      inputTokens: 3,
      outputTokens: 4,
      toolCalls: 1,
    });
  });
});

describe("ai-sdk engine step budget", () => {
  const readTool: AITool = {
    name: "app__read",
    inputSchema: { type: "object" },
    execute: async () => "contents",
    source: "app",
  };
  const systemText = (body: RequestBody): string =>
    body.messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content))
      .join("\n");

  it("runs the last step without tools so the run ends with an answer", async () => {
    // The fake model would keep calling tools forever; only the forced final
    // step (tool_choice "none") gets the text answer.
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      toolCallResponse("app__read", {}),
      completionResponse("here is what I found"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readTool],
      maxSteps: 3,
      system: "be brief",
    });
    expect(requests).toHaveLength(3);
    expect(requests[0].tool_choice).not.toBe("none");
    expect(requests[1].tool_choice).not.toBe("none");
    expect(requests[2].tool_choice).toBe("none");
    expect(systemText(requests[0])).not.toContain(FINAL_STEP_INSTRUCTION);
    expect(systemText(requests[2])).toContain("be brief");
    expect(systemText(requests[2])).toContain(FINAL_STEP_INSTRUCTION);
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => (p as { text: string }).text)
      .join("");
    expect(text).toBe("here is what I found");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("allows DEFAULT_MAX_STEPS steps when the caller sets none", async () => {
    const { fetchImpl, requests } = createFakeFetch([toolCallResponse("app__read", {})]);
    await chatThrough(fetchImpl, [{ role: "user", content: "go" }], { tools: [readTool] });
    expect(DEFAULT_MAX_STEPS).toBeGreaterThan(8);
    expect(requests).toHaveLength(DEFAULT_MAX_STEPS);
    expect(requests.at(-1)?.tool_choice).toBe("none");
    expect(requests.at(-2)?.tool_choice).not.toBe("none");
  });

  it("keeps the tool activity when the model still calls a tool on the final step", async () => {
    // A model that ignores tool_choice "none": the SDK throws on the last
    // step. The two steps before it ran their tools; they must still show.
    const { fetchImpl } = createFakeFetch([toolCallResponse("app__read", {})]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readTool],
      maxSteps: 3,
    });
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(2);
    expect(parts.filter((p) => p.type === "tool-result")).toHaveLength(2);
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "unknown",
      message: FINAL_STEP_VIOLATION_MESSAGE,
    });
  });

  it("forces an answer on the streaming path too", async () => {
    // Every streamed step answers with a tool call, as SSE chunks.
    const requests: RequestBody[] = [];
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "c",
        object: "chat.completion.chunk",
        created: 0,
        model: "m",
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      requests.push(JSON.parse(String(init?.body)) as RequestBody);
      const body =
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${requests.length}`,
                type: "function",
                function: { name: "app__read", arguments: "{}" },
              },
            ],
          },
          null,
        ) +
        chunk({}, "tool_calls") +
        "data: [DONE]\n\n";
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
    const provider = aiSdkEngine.createProvider(resolvedModel(), async () => "key", {
      fetch: fetchImpl,
      streaming: true,
    });
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readTool], maxSteps: 2 }),
    );
    expect(requests).toHaveLength(2);
    expect(requests[0].tool_choice).not.toBe("none");
    // The fake ignores tool_choice "none": the first step's tool activity is
    // kept and the run ends with the readable error, not the SDK's own.
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
    expect(parts.filter((p) => p.type === "tool-result")).toHaveLength(1);
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "unknown",
      message: FINAL_STEP_VIOLATION_MESSAGE,
    });
    expect(requests.at(-1)?.tool_choice).toBe("none");
  });
});

describe("ai-sdk engine-level tool approval", () => {
  const promptTool = (executed: unknown[]): AITool => ({
    name: "danger",
    description: "a prompt-tier tool",
    inputSchema: { type: "object", properties: { x: { type: "number" } } },
    execute: async (args) => {
      executed.push(args);
      return { ok: true };
    },
    source: "some-mcp", // MCP/unknown source -> prompt tier by default
  });

  it("executes an approved prompt-tier call and surfaces the real result", async () => {
    const executed: unknown[] = [];
    const seen: ToolApprovalRequest[] = [];
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("danger", { x: 1 }),
      completionResponse("did it"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [promptTool(executed)],
      onApprovalRequest: async (req) => {
        seen.push(req);
        return true;
      },
    });
    expect(executed).toEqual([{ x: 1 }]);
    expect(seen).toHaveLength(1);
    expect(seen[0].toolName).toBe("danger");
    expect(seen[0].source).toBe("some-mcp");
    expect(seen[0].args).toEqual({ x: 1 });
    const result = parts.find((p) => p.type === "tool-result");
    expect(result).toMatchObject({ toolName: "danger", result: { ok: true } });
  });

  it("resolves a denied call with the rejected-marker result, without executing", async () => {
    const executed: unknown[] = [];
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("danger", { x: 1 }),
      completionResponse("understood"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [promptTool(executed)],
      onApprovalRequest: async () => false,
    });
    expect(executed).toEqual([]);
    const result = parts.find((p) => p.type === "tool-result");
    // Must match withApproval's deny shape exactly — the chat store UI keys on it.
    expect(result).toMatchObject({
      toolName: "danger",
      result: { rejected: true, error: 'User rejected the "danger" tool call.' },
    });
    // The refusal is round-tripped to the model in the follow-up request.
    expect(JSON.stringify(requests[1].messages)).toContain("rejected");
  });

  it("never asks for auto-tier tools", async () => {
    const executed: unknown[] = [];
    let asked = 0;
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("read it"),
    ]);
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async (args) => {
        executed.push(args);
        return "contents";
      },
      source: "app", // in-process app tool -> auto tier
    };
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
      onApprovalRequest: async () => {
        asked++;
        return false;
      },
    });
    expect(asked).toBe(0);
    expect(executed).toHaveLength(1);
    const result = parts.find((p) => p.type === "tool-result");
    expect(result).toMatchObject({ toolName: "app__read", result: "contents" });
  });

  it("does not gate when onApprovalRequest is absent (backward compat: hosts pre-wrap)", async () => {
    const executed: unknown[] = [];
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("danger", { x: 2 }),
      completionResponse("done"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [promptTool(executed)],
    });
    // Prompt-tier tool, but no engine gate requested -> runs exactly as given.
    expect(executed).toEqual([{ x: 2 }]);
    const result = parts.find((p) => p.type === "tool-result");
    expect(result).toMatchObject({ toolName: "danger", result: { ok: true } });
  });
});

describe("reasoningProviderOptions", () => {
  it('omits the option for unset / "default" effort', () => {
    expect(reasoningProviderOptions("anthropic", undefined)).toBeUndefined();
    expect(reasoningProviderOptions("anthropic", "default")).toBeUndefined();
    expect(reasoningProviderOptions("openai-compatible", "default")).toBeUndefined();
  });

  it("maps anthropic effort to a thinking budget, and 'none' to disabled", () => {
    expect(reasoningProviderOptions("anthropic", "high")).toEqual({
      anthropic: { thinking: { budgetTokens: 24576, type: "enabled" } },
    });
    expect(reasoningProviderOptions("anthropic", "max")).toEqual({
      anthropic: { thinking: { budgetTokens: 49152, type: "enabled" } },
    });
    expect(reasoningProviderOptions("anthropic", "none")).toEqual({
      anthropic: { thinking: { type: "disabled" } },
    });
    // The generic on-toggle ("thinking", e.g. MiniMax) falls back to the medium budget.
    expect(reasoningProviderOptions("anthropic", "thinking")).toEqual({
      anthropic: { thinking: { budgetTokens: 12288, type: "enabled" } },
    });
  });

  it("forwards the label verbatim for openai and openai-compatible", () => {
    expect(reasoningProviderOptions("openai", "xhigh")).toEqual({
      openai: { reasoningEffort: "xhigh" },
    });
    expect(reasoningProviderOptions("openai-compatible", "max")).toEqual({
      openaiCompatible: { reasoningEffort: "max" },
    });
  });
});

// ── OpenCode Go session + user-agent headers ─────────────────────────────────
// The Go endpoints refuse chat requests without x-opencode-session and ask
// clients to identify with their own user agent. These tests drive the real
// engine through a fake fetch and read the headers of the actual HTTP request.

type GoKind = "anthropic" | "openai-compatible";

const GO_BASE_URL = "https://opencode.ai/zen/go/v1";

function goModel(kind: GoKind, baseURL: string | undefined = GO_BASE_URL): ResolvedModel {
  return {
    id: "test/m",
    providerId: "test",
    modelId: "m",
    provider: {
      kind,
      name: "Test",
      ...(baseURL ? { options: { baseURL } } : {}),
      models: { m: { name: "m" } },
    },
    model: { name: "m" },
  };
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function openAiSse(): string {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  return (
    chunk({ role: "assistant", content: "ok" }, null) +
    chunk({}, "stop") +
    "data: [DONE]\n\n"
  );
}

function anthropicSse(): string {
  return (
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    sseEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    sseEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }) +
    sseEvent("message_stop", { type: "message_stop" })
  );
}

function anthropicCompletion(): Record<string, unknown> {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

/** Captures the headers of every request the SDK actually makes. */
function headerCapture(kind: GoKind, streaming: boolean): {
  fetchImpl: FetchImpl;
  captured: Headers[];
} {
  const captured: Headers[] = [];
  const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    captured.push(new Headers(init?.headers));
    const contentType = streaming ? "text/event-stream" : "application/json";
    const body = streaming
      ? kind === "anthropic"
        ? anthropicSse()
        : openAiSse()
      : kind === "anthropic"
        ? JSON.stringify(anthropicCompletion())
        : JSON.stringify(completionResponse("ok"));
    return new Response(body, { status: 200, headers: { "content-type": contentType } });
  };
  return { fetchImpl: Object.assign(impl, { preconnect: () => {} }), captured };
}

function runGoChat(
  model: ResolvedModel,
  fetchImpl: FetchImpl,
  options: { streaming?: boolean; userAgent?: string } = {},
  chatOpts?: ChatOptions,
): Promise<AIStreamPart[]> {
  const provider = aiSdkEngine.createProvider(model, async () => "key", {
    fetch: fetchImpl,
    ...(options.streaming ? { streaming: true } : {}),
    ...(options.userAgent ? { userAgent: options.userAgent } : {}),
  });
  return collect(provider.chat([{ role: "user", content: "hi" }], chatOpts));
}

describe("ai-sdk engine OpenCode Go headers", () => {
  for (const kind of ["anthropic", "openai-compatible"] as const) {
    for (const streaming of [false, true]) {
      it(`sends sessionId and userAgent on ${kind} ${streaming ? "streaming" : "buffered"} requests`, async () => {
        const { fetchImpl, captured } = headerCapture(kind, streaming);
        await runGoChat(
          goModel(kind),
          fetchImpl,
          { streaming, userAgent: "Markdraw/1.2.3" },
          { sessionId: "session-abc" },
        );
        expect(captured).toHaveLength(1);
        expect(captured[0].get("x-opencode-session")).toBe("session-abc");
        expect(captured[0].get("user-agent")).toBe("Markdraw/1.2.3");
      });
    }
  }

  it("also sends both headers on the buffered complete() path", async () => {
    const { fetchImpl, captured } = headerCapture("openai-compatible", false);
    const provider = aiSdkEngine.createProvider(goModel("openai-compatible"), async () => "key", {
      fetch: fetchImpl,
      userAgent: "Markdraw/1.2.3",
    });
    expect(await provider.complete("hi", { sessionId: "complete-session" })).toBe("ok");
    expect(captured[0].get("x-opencode-session")).toBe("complete-session");
    expect(captured[0].get("user-agent")).toBe("Markdraw/1.2.3");
  });

  it("generates a fresh UUID session when sessionId is omitted", async () => {
    const { fetchImpl, captured } = headerCapture("openai-compatible", false);
    await runGoChat(goModel("openai-compatible"), fetchImpl, { userAgent: "Markdraw/1.2.3" });
    await runGoChat(goModel("openai-compatible"), fetchImpl, { userAgent: "Markdraw/1.2.3" });
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    expect(captured).toHaveLength(2);
    expect(captured[0].get("x-opencode-session")).toMatch(uuid);
    expect(captured[1].get("x-opencode-session")).toMatch(uuid);
    expect(captured[0].get("x-opencode-session")).not.toBe(captured[1].get("x-opencode-session"));
  });

  it("does not set a Markdraw user agent when userAgent is omitted", async () => {
    const { fetchImpl, captured } = headerCapture("openai-compatible", false);
    await runGoChat(goModel("openai-compatible"), fetchImpl, {}, { sessionId: "session-abc" });
    expect(captured[0].get("x-opencode-session")).toBe("session-abc");
    // The SDK adds its own library suffix; the engine adds none of its own.
    expect(captured[0].get("user-agent") ?? "").not.toContain("Markdraw");
  });

  it("leaves non-Go providers untouched", async () => {
    const noBaseURL: ResolvedModel = {
      id: "test/m",
      providerId: "test",
      modelId: "m",
      provider: { kind: "anthropic", name: "Test", models: { m: { name: "m" } } },
      model: { name: "m" },
    };
    const cases: ResolvedModel[] = [
      { ...resolvedModel(), provider: { ...resolvedModel().provider, options: { baseURL: "http://fake.test/v1" } } },
      noBaseURL,
      goModel("openai-compatible", "https://opencode.ai/zen/v1"),
    ];
    for (const model of cases) {
      const { fetchImpl, captured } = headerCapture(model.provider.kind as GoKind, false);
      await runGoChat(model, fetchImpl, { userAgent: "Markdraw/1.2.3" }, { sessionId: "session-abc" });
      expect(captured).toHaveLength(1);
      expect(captured[0].has("x-opencode-session")).toBe(false);
      expect(captured[0].get("user-agent") ?? "").not.toContain("Markdraw");
    }
  });

  it("treats an invalid baseURL as non-Go without throwing", async () => {
    expect(isOpenCodeGoBaseURL("not a url")).toBe(false);
    const { fetchImpl, captured } = headerCapture("openai-compatible", false);
    const parts = await runGoChat(
      goModel("openai-compatible", "not a url"),
      fetchImpl,
      { userAgent: "Markdraw/1.2.3" },
      { sessionId: "session-abc" },
    );
    // The SDK itself reports the bad URL as an error part; the engine's Go
    // detection neither throws nor adds the Go headers.
    expect(parts.some((p) => p.type === "error")).toBe(true);
    expect(captured).toHaveLength(0);
  });
});
