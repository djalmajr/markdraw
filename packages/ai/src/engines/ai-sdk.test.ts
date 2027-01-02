import { describe, expect, it, spyOn } from "bun:test";
import {
  DEFAULT_MAX_STEPS,
  FINAL_STEP_INSTRUCTION,
  FINAL_STEP_VIOLATION_MESSAGE,
  STREAM_INACTIVITY_MESSAGE,
  STREAM_INACTIVITY_MS,
  TOOL_RESULT_MAX_CHARS,
  aiSdkEngine,
  capToolResult,
  isOpenCodeGoBaseURL,
  mapFullStream,
  reasoningProviderOptions,
  sourcePartsFrom,
  toSourcePart,
  withInactivityTimeout,
} from "./ai-sdk.ts";
import { DIGEST_HEADER, MAX_CONTEXT_MESSAGES } from "../compaction.ts";
import { NUDGE_INSTRUCTION } from "../completion.ts";
import { DEFAULT_TOOL_CALL_LIMIT, TOOL_LIMIT_INSTRUCTION } from "../tool-limits.ts";
import type { AIEngineOptions, FetchImpl } from "../engine.ts";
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

  it("emits one incomplete/length right before usage and done when the last step cut", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "The answer goes on and on until it is" },
          { type: "finish", finishReason: "length", usage: { inputTokens: 3, outputTokens: 512 } },
        ]),
      ),
    );
    expect(out).toEqual([
      { type: "text-delta", text: "The answer goes on and on until it is" },
      { type: "incomplete", reason: "length" },
      { type: "usage", inputTokens: 3, outputTokens: 512 },
      { type: "done", usage: { inputTokens: 3, outputTokens: 512 } },
    ]);
  });

  it("the last end counts: a normal end after a cut is a whole reply", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "part" },
          { type: "finish", finishReason: "length" },
          { type: "text-delta", text: " then whole" },
          { type: "finish", finishReason: "stop" },
        ]),
      ),
    );
    expect(out.some((p) => p.type === "incomplete")).toBe(false);
    expect(out.at(-1)?.type).toBe("done");
  });

  it("the last end counts: a cut after a normal end is told as cut", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "part" },
          { type: "finish", finishReason: "stop" },
          { type: "text-delta", text: " then cut" },
          { type: "finish", finishReason: "length", usage: { inputTokens: 3, outputTokens: 512 } },
        ]),
      ),
    );
    expect(out.filter((p) => p.type === "incomplete")).toEqual([{ type: "incomplete", reason: "length" }]);
  });

  it("a normal stop stays whole: no incomplete part on finish", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "text-delta", text: "hi" }, { type: "finish", finishReason: "stop" }])),
    );
    expect(out.some((p) => p.type === "incomplete")).toBe(false);
  });

  it("an unknown or missing finishReason is as today: no incomplete part", async () => {
    for (const finish of [{ type: "finish", finishReason: "other" }, { type: "finish" }] as Part[]) {
      const out = await collect(mapFullStream(gen([{ type: "text-delta", text: "hi" }, finish])));
      expect(out.some((p) => p.type === "incomplete")).toBe(false);
    }
  });

  it("an error wins over a cut: a stream that errors never tells length", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          { type: "text-delta", text: "partial" },
          { type: "error", error: { statusCode: 500, message: "boom" } },
          { type: "finish", finishReason: "length" }, // never seen: stream terminated
        ]),
      ),
    );
    expect(out.some((p) => p.type === "incomplete")).toBe(false);
    expect(out.at(-1)).toEqual({ type: "error", code: "unknown", message: "boom" });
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

  it("maps reasoning-delta and ignores other non-mapped part types", async () => {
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
      { type: "reasoning-delta", text: "thinking" },
      { type: "text-delta", text: "hi" },
      { type: "usage", inputTokens: 1, outputTokens: 1 },
      { type: "done", usage: { inputTokens: 1, outputTokens: 1 } },
    ]);
  });

  it("maps reasoning-delta from the delta field too", async () => {
    const out = await collect(
      mapFullStream(gen([{ type: "reasoning-delta", delta: "hmm" }])),
    );
    expect(out[0]).toEqual({ type: "reasoning-delta", text: "hmm" });
  });

  it("maps url sources and drops document sources", async () => {
    const out = await collect(
      mapFullStream(
        gen([
          {
            type: "source",
            sourceType: "url",
            id: "s1",
            url: "https://example.com/a",
            title: "A",
          },
          {
            type: "source",
            sourceType: "document",
            id: "d1",
            mediaType: "application/pdf",
            title: "Doc",
          },
          { type: "text-delta", text: "hi" },
        ]),
      ),
    );
    expect(out).toEqual([
      { type: "source", id: "s1", url: "https://example.com/a", title: "A" },
      { type: "text-delta", text: "hi" },
      { type: "done", usage: { inputTokens: 0, outputTokens: 0 } },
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
  tools?: Array<{ function?: { name?: string } }>;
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
    // The per-tool default budget (8) would stop this repetitive tool long
    // before step 30, so raise it: this test isolates the step budget.
    await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readTool],
      toolCallLimits: { app__read: 100 },
    });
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
      source: "app",
      inApp: true, // in-process app tool -> auto tier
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

  it("asks for the tool of a server named \"app\", and marks only the app's own calls", async () => {
    const run = async (inApp: boolean) => {
      const { fetchImpl } = createFakeFetch([
        toolCallResponse("app__read", { path: "a.md" }),
        completionResponse("done"),
      ]);
      let asked = 0;
      let executed = 0;
      const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
        tools: [
          {
            name: "app__read",
            inputSchema: { type: "object" },
            execute: async () => ++executed,
            source: "app",
            ...(inApp ? { inApp: true as const } : {}),
          },
        ],
        onApprovalRequest: async () => {
          asked++;
          return false;
        },
      });
      const call = parts.find((p) => p.type === "tool-call") as { inApp?: true };
      return { asked, executed, mark: call.inApp };
    };
    expect(await run(false)).toEqual({ asked: 1, executed: 0, mark: undefined });
    expect(await run(true)).toEqual({ asked: 0, executed: 1, mark: true });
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

// ── Completion nudge (buffered), tool-result cap, per-tool limits,
// reasoning/sources, inactivity timeout ────────────────────────────────────

function textOf(parts: AIStreamPart[]): string {
  return parts
    .filter((p) => p.type === "text-delta")
    .map((p) => (p as { text: string }).text)
    .join("");
}

const readToolFixture: AITool = {
  name: "app__read",
  inputSchema: { type: "object" },
  execute: async () => "contents",
  source: "app",
};

const systemTextOf = (body: RequestBody): string =>
  body.messages
    .filter((m) => m.role === "system")
    .map((m) => String(m.content))
    .join("\n");

describe("ai-sdk engine completion nudge (buffered)", () => {
  it("nudges once when a tool run ends with a promise, and the nudge text becomes the answer", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me check the weather.", { completion_tokens: 2, prompt_tokens: 2 }),
      completionResponse("It is sunny.", { completion_tokens: 3, prompt_tokens: 3 }),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    expect(systemTextOf(requests[2])).toContain(NUDGE_INSTRUCTION);
    // The nudge continues from the run's response messages: the tool
    // result the model saw is in the nudge request.
    expect(JSON.stringify(requests[2].messages)).toContain("contents");
    // The pending promise text is NOT the answer on the buffered path.
    expect(textOf(parts)).toBe("It is sunny.");
    // Usage sums both calls (1/1 + 2/2 + 3/3).
    expect(parts.find((p) => p.type === "usage")).toEqual({
      type: "usage",
      inputTokens: 6,
      outputTokens: 6,
      toolCalls: 1,
    });
    expect(parts.at(-1)?.type).toBe("done");
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
  });

  it("seeds the buffered nudge with the original user ask, before the tool call and result", async () => {
    const ask = "What is the weather in Recife today?";
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me check the weather."),
      completionResponse("It is sunny in Recife."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: ask }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    // The nudge request carries the user's original turn (1-message
    // history), ahead of the assistant tool call and its result.
    expect(
      requests[2].messages.some((m) => m.role === "user" && m.content === ask),
    ).toBe(true);
    const nudgeMessages = JSON.stringify(requests[2].messages);
    const askIdx = nudgeMessages.indexOf("Recife today");
    const callIdx = nudgeMessages.indexOf("app__read");
    const resultIdx = nudgeMessages.indexOf("contents");
    expect(askIdx).toBeGreaterThanOrEqual(0);
    expect(callIdx).toBeGreaterThan(askIdx);
    expect(resultIdx).toBeGreaterThan(callIdx);
    // The main call's first request held only the ask — no tool result yet.
    const mainMessages = JSON.stringify(requests[0].messages);
    expect(mainMessages).toContain("Recife today");
    expect(mainMessages).not.toContain("contents");
    expect(textOf(parts)).toBe("It is sunny in Recife.");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("the buffered nudge carries no assistant message without text and without a call (MRK-252)", async () => {
    const thoughtOnly = completionResponse("");
    thoughtOnly.choices = [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "", reasoning_content: "only a thought" },
      },
    ];
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      thoughtOnly,
      completionResponse("It is sunny."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    // The call and its result still go; the thought alone does not.
    expect(requests[2].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(requests[2].messages[2])).toContain("app__read");
    // The screen still gets the thought, the call and the answer.
    expect(
      parts.filter((p) => p.type === "reasoning-delta").map((p) => (p as { text: string }).text).join(""),
    ).toBe("only a thought");
    expect(parts.filter((p) => p.type === "tool-call" || p.type === "tool-result")).toHaveLength(2);
    expect(textOf(parts)).toBe("It is sunny.");
  });

  it("does not mutate the main call's message list when seeding the buffered nudge", async () => {
    // Spy on the SDK entry the engine imports lazily, capturing the exact
    // array the main call received: seeding the nudge must spread it, not
    // push the response messages onto it.
    const aiModule = (await import("ai")) as unknown as Record<string, unknown>;
    const original = aiModule.generateText as (args: { messages: unknown[] }) => unknown;
    const seen: Array<{ ref: unknown[]; lenAtCall: number }> = [];
    const spy = spyOn(aiModule, "generateText").mockImplementation(((
      args: { messages: unknown[] },
    ) => {
      seen.push({ ref: args.messages, lenAtCall: args.messages.length });
      return original(args);
    }) as never);
    try {
      const { fetchImpl, requests } = createFakeFetch([
        toolCallResponse("app__read", {}),
        completionResponse("Let me check the weather."),
        completionResponse("It is sunny in Recife."),
      ]);
      const parts = await chatThrough(
        fetchImpl,
        [{ role: "user", content: "What is the weather in Recife today?" }],
        { tools: [readToolFixture] },
      );
      expect(requests).toHaveLength(3);
      expect(textOf(parts)).toBe("It is sunny in Recife.");
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(2); // main call + nudge call
    expect(seen[0].lenAtCall).toBe(1);
    expect(seen[0].ref).toHaveLength(seen[0].lenAtCall);
  });

  it("nudges when a tool run ends empty", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse(""),
      completionResponse("found it"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    expect(textOf(parts)).toBe("found it");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("emits incomplete/pending before usage when the nudge still only promises", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me check."),
      completionResponse("I'll check again in a moment."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3); // exactly one nudge
    expect(textOf(parts)).toBe("I'll check again in a moment.");
    const incIdx = parts.findIndex((p) => p.type === "incomplete");
    expect(parts[incIdx]).toEqual({ type: "incomplete", reason: "pending" });
    expect(parts[incIdx + 1]?.type).toBe("usage");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("emits incomplete/empty when the nudge is still empty", async () => {
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse(""),
      completionResponse(""),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(parts.find((p) => p.type === "incomplete")).toEqual({
      type: "incomplete",
      reason: "empty",
    });
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("never nudges a run without tools, even when it ends with a promise", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      completionResponse("Let me check that for you."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }]);
    expect(requests).toHaveLength(1);
    expect(textOf(parts)).toBe("Let me check that for you.");
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("nudges after a maxSteps: 2 run whose final step only promises", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me look."),
      completionResponse("Here it is."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
      maxSteps: 2,
    });
    expect(requests).toHaveLength(3);
    expect(requests[1].tool_choice).toBe("none"); // final step
    expect(requests[2].tool_choice).toBe("none"); // nudge
    expect(textOf(parts)).toBe("Here it is.");
  });

  it("does not nudge a maxSteps: 1 run (violation salvage still applies)", async () => {
    const { fetchImpl, requests } = createFakeFetch([toolCallResponse("app__read", {})]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
      maxSteps: 1,
    });
    expect(requests).toHaveLength(1);
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "unknown",
      message: FINAL_STEP_VIOLATION_MESSAGE,
    });
  });

  it("salvages a nudge that ignores toolChoice none into the readable violation error", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me check."),
      toolCallResponse("app__read", {}), // nudge ignores tool_choice "none"
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "unknown",
      message: FINAL_STEP_VIOLATION_MESSAGE,
    });
    expect(parts.some((p) => p.type === "done")).toBe(false);
  });
});

// ── Reply cut by the model's size limit (MRK-426) ─────────────────────────
// The wire fixture is the OpenAI-compatible `finish_reason: "length"` the
// provider sends when a reply hits the model's output-size limit; the SDK
// surfaces it as the last step's `finishReason`.

function completionResponseCut(content: string): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [
      { index: 0, message: { role: "assistant", content }, finish_reason: "length" },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 512, total_tokens: 513 },
  };
}

describe("ai-sdk engine reply cut by the size limit (buffered)", () => {
  it("a cut reply is told as one incomplete/length right before usage and done", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      completionResponseCut("The answer goes on and on until it is"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }]);
    expect(requests).toHaveLength(1);
    const incIdx = parts.findIndex((p) => p.type === "incomplete");
    expect(parts[incIdx]).toEqual({ type: "incomplete", reason: "length" });
    // One part, told right before usage/done, with the text kept on screen.
    expect(parts.filter((p) => p.type === "incomplete")).toHaveLength(1);
    expect(textOf(parts)).toBe("The answer goes on and on until it is");
    expect(parts.slice(incIdx + 1).map((p) => p.type)).toEqual(["usage", "done"]);
  });

  it("a run cut with no answer text at all still says length (the limit went in the reasoning)", async () => {
    const { fetchImpl } = createFakeFetch([completionResponseCut("")]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }]);
    expect(parts.some((p) => p.type === "incomplete" && p.reason === "length")).toBe(true);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a cut reply gets no completion nudge: it is neither empty nor a promise", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponseCut("Let me check."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    // The pending-looking text ended by `length`: run ends with the cut step.
    expect(requests).toHaveLength(2);
    expect(systemTextOf(requests[1])).not.toContain(NUDGE_INSTRUCTION);
    expect(parts.some((p) => p.type === "incomplete" && p.reason === "length")).toBe(true);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a nudge that itself gets cut is told as length, not as the promise it answers", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("Let me check."),
      completionResponseCut("The weather in Recife is sunny with"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    const incomplete = parts.filter((p) => p.type === "incomplete");
    expect(incomplete).toEqual([{ type: "incomplete", reason: "length" }]);
    expect(textOf(parts)).toBe("The weather in Recife is sunny with");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a normal stop after tools stays whole: no incomplete part", async () => {
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("It is sunny in Recife."),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
    });
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });
});

describe("ai-sdk engine tool-result cap", () => {
  it("capToolResult: exactly at the cap passes through unchanged (same value)", () => {
    const atCap = "x".repeat(TOOL_RESULT_MAX_CHARS);
    expect(capToolResult(atCap)).toBe(atCap);
    const obj = { ok: true };
    expect(capToolResult(obj)).toBe(obj);
    expect(TOOL_RESULT_MAX_CHARS).toBe(12_000);
  });

  it("capToolResult: one char over the cap returns the preview envelope", () => {
    const over = capToolResult("x".repeat(TOOL_RESULT_MAX_CHARS + 1)) as {
      preview: string;
      truncated: boolean;
      omittedChars: number;
    };
    expect(over.truncated).toBe(true);
    expect(over.preview).toHaveLength(TOOL_RESULT_MAX_CHARS);
    expect(over.omittedChars).toBe(1);
  });

  it("capToolResult: a circular value falls back to String(output) instead of throwing", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(capToolResult(circular)).toBe("[object Object]");
  });

  it("caps a huge tool result before the model sees it (and in the tool-result part)", async () => {
    const huge = "x".repeat(TOOL_RESULT_MAX_CHARS + 1);
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => huge,
      source: "app",
    };
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("done"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
    });
    const result = parts.find((p) => p.type === "tool-result") as {
      result: { preview: string; truncated: boolean; omittedChars: number };
    };
    expect(result.result.truncated).toBe(true);
    expect(result.result.omittedChars).toBe(1);
    expect(result.result.preview).toHaveLength(TOOL_RESULT_MAX_CHARS);
    expect(JSON.stringify(requests[1].messages)).toContain("\\\"truncated\\\":true");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("passes a result exactly at the cap through unchanged in the tool-result part", async () => {
    const atCap = "y".repeat(TOOL_RESULT_MAX_CHARS);
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => atCap,
      source: "app",
    };
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("done"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
    });
    const result = parts.find((p) => p.type === "tool-result") as { result: string };
    expect(result.result).toBe(atCap);
  });

  it("does not crash on a circular tool result", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => circular,
      source: "app",
    };
    const { fetchImpl } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("done"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
    });
    const result = parts.find((p) => p.type === "tool-result") as { result: unknown };
    expect(result.result).toBe("[object Object]");
    expect(parts.at(-1)?.type).toBe("done");
  });
});

describe("ai-sdk engine per-tool limits", () => {
  it("stops a repetitive tool at the default limit, then runs a tool-less step with the budget instruction", async () => {
    let executed = 0;
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => {
        executed += 1;
        return "contents";
      },
      source: "app",
    };
    const { fetchImpl, requests } = createFakeFetch([toolCallResponse("app__read", {})]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
    });
    expect(executed).toBe(DEFAULT_TOOL_CALL_LIMIT);
    expect(requests).toHaveLength(DEFAULT_TOOL_CALL_LIMIT + 1);
    expect(requests.at(-1)?.tool_choice).toBe("none");
    expect(systemTextOf(requests.at(-1)!)).toContain(TOOL_LIMIT_INSTRUCTION);
    expect(systemTextOf(requests.at(-1)!)).not.toContain(FINAL_STEP_INSTRUCTION);
    // The fake ignores tool_choice "none" on that step: readable error, no crash.
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "unknown",
      message: FINAL_STEP_VIOLATION_MESSAGE,
    });
  });

  it("honours a configured per-tool limit and ends with an answer", async () => {
    let executed = 0;
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => {
        executed += 1;
        return "contents";
      },
      source: "app",
    };
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      toolCallResponse("app__read", {}),
      completionResponse("here is what I found"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
      maxSteps: 10,
      toolCallLimits: { app__read: 2 },
    });
    expect(executed).toBe(2);
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    expect(systemTextOf(requests[2])).toContain(TOOL_LIMIT_INSTRUCTION);
    expect(textOf(parts)).toBe("here is what I found");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("leaves only the non-exhausted tools active", async () => {
    const read: AITool = { ...readToolFixture };
    const write: AITool = {
      name: "app__write",
      inputSchema: { type: "object" },
      execute: async () => "written",
      source: "app",
    };
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      toolCallResponse("app__write", {}),
      completionResponse("all done"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [read, write],
      toolCallLimits: { app__read: 1 },
    });
    const toolNames = (requests[1].tools ?? []).map((t) => t.function?.name);
    expect(toolNames).toEqual(["app__write"]);
    expect(requests[1].tool_choice).not.toBe("none");
    expect(textOf(parts)).toBe("all done");
  });

  it("final step wins over the per-tool limit when both apply", async () => {
    const { fetchImpl, requests } = createFakeFetch([
      toolCallResponse("app__read", {}),
      completionResponse("the answer"),
    ]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
      maxSteps: 2,
      toolCallLimits: { app__read: 1 },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].tool_choice).toBe("none");
    expect(systemTextOf(requests[1])).toContain(FINAL_STEP_INSTRUCTION);
    expect(systemTextOf(requests[1])).not.toContain(TOOL_LIMIT_INSTRUCTION);
    expect(textOf(parts)).toBe("the answer");
  });

  it("limit 0 disables the tool from step one (not the final step when maxSteps > 1)", async () => {
    let executed = 0;
    const tool: AITool = {
      name: "app__read",
      inputSchema: { type: "object" },
      execute: async () => {
        executed += 1;
        return "contents";
      },
      source: "app",
    };
    const { fetchImpl, requests } = createFakeFetch([completionResponse("answered without tools")]);
    const parts = await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [tool],
      maxSteps: 5,
      toolCallLimits: { app__read: 0 },
    });
    expect(executed).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].tool_choice).toBe("none");
    expect(systemTextOf(requests[0])).toContain(TOOL_LIMIT_INSTRUCTION);
    expect(textOf(parts)).toBe("answered without tools");
  });

  it("limit 0 with maxSteps: 1 still runs the final-step rule", async () => {
    const { fetchImpl, requests } = createFakeFetch([completionResponse("final answer")]);
    await chatThrough(fetchImpl, [{ role: "user", content: "go" }], {
      tools: [readToolFixture],
      maxSteps: 1,
      toolCallLimits: { app__read: 0 },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].tool_choice).toBe("none");
    expect(systemTextOf(requests[0])).toContain(FINAL_STEP_INSTRUCTION);
    expect(systemTextOf(requests[0])).not.toContain(TOOL_LIMIT_INSTRUCTION);
  });
});

describe("ai-sdk engine reasoning and sources (buffered)", () => {
  it("emits buffered reasoningText chunked before the answer text", async () => {
    const impl = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          id: "msg",
          type: "message",
          role: "assistant",
          model: "m",
          content: [
            { type: "thinking", thinking: "Let me consider this", signature: "sig" },
            { type: "text", text: "the answer" },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
    const provider = aiSdkEngine.createProvider(goModel("anthropic"), async () => "key", {
      fetch: fetchImpl,
    });
    const parts = await collect(provider.chat([{ role: "user", content: "hi" }]));
    const reasoning = parts
      .filter((p) => p.type === "reasoning-delta")
      .map((p) => (p as { text: string }).text)
      .join("");
    expect(reasoning).toBe("Let me consider this");
    const reasoningIdx = parts.findIndex((p) => p.type === "reasoning-delta");
    const textIdx = parts.findIndex((p) => p.type === "text-delta");
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(reasoningIdx).toBeLessThan(textIdx);
    expect(textOf(parts)).toBe("the answer");
  });

  it("sourcePartsFrom maps url sources and drops document/invalid ones", () => {
    expect(
      sourcePartsFrom([
        { type: "source", sourceType: "url", id: "s1", url: "https://a.test", title: "A" },
        { type: "source", sourceType: "document", id: "d1", title: "Doc" },
        null,
        { nope: true },
      ]),
    ).toEqual([{ type: "source", id: "s1", url: "https://a.test", title: "A" }]);
    expect(sourcePartsFrom(undefined)).toEqual([]);
    expect(toSourcePart({ sourceType: "url", url: "https://b.test" })).toEqual({
      type: "source",
      id: "https://b.test",
      url: "https://b.test",
    });
  });
});

describe("withInactivityTimeout", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("ends the iteration and fires onTimeout when the source stalls", async () => {
    let timeouts = 0;
    async function* source(): AsyncGenerator<number> {
      yield 1;
      await sleep(60);
      yield 2;
    }
    const out: number[] = [];
    for await (const value of withInactivityTimeout(source(), 15, () => {
      timeouts += 1;
    })) {
      out.push(value);
    }
    expect(out).toEqual([1]);
    expect(timeouts).toBe(1);
    expect(STREAM_INACTIVITY_MS).toBe(60_000);
  });

  it("clears the timer on natural completion (no late timeout)", async () => {
    let timeouts = 0;
    async function* source(): AsyncGenerator<number> {
      yield 1;
      yield 2;
    }
    const out: number[] = [];
    for await (const value of withInactivityTimeout(source(), 15, () => {
      timeouts += 1;
    })) {
      out.push(value);
    }
    await sleep(40);
    expect(out).toEqual([1, 2]);
    expect(timeouts).toBe(0);
  });

  it("clears every timer it arms before the generator ends", async () => {
    // Spy on the globals: after natural completion AND after an early
    // break, every armed timer id must have been passed to clearTimeout.
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const armed = new Set<unknown>();
    const cleared = new Set<unknown>();
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = realSetTimeout(handler, ms, ...args);
      armed.add(id);
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) cleared.add(id);
      realClearTimeout(id);
    }) as unknown as typeof clearTimeout;
    try {
      async function* immediate(): AsyncGenerator<number> {
        yield 1;
        yield 2;
      }
      for await (const _value of withInactivityTimeout(immediate(), 60_000, () => {})) {
        // drain to natural completion
      }
      async function* hanging(): AsyncGenerator<number> {
        yield 1;
        await new Promise(() => {});
        yield 2;
      }
      for await (const _value of withInactivityTimeout(hanging(), 60_000, () => {})) {
        break; // early break: the finally path must clear its timer too
      }
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
    expect(armed.size).toBeGreaterThanOrEqual(2);
    for (const id of armed) expect(cleared.has(id)).toBe(true);
  });

  it("clears the timer when the consumer breaks early", async () => {
    let timeouts = 0;
    async function* source(): AsyncGenerator<number> {
      yield 1;
      await sleep(60);
      yield 2;
    }
    for await (const value of withInactivityTimeout(source(), 15, () => {
      timeouts += 1;
    })) {
      expect(value).toBe(1);
      break;
    }
    await sleep(40);
    expect(timeouts).toBe(0);
  });
});

describe("ai-sdk engine streaming completion nudge and inactivity", () => {
  function sseChunk(delta: Record<string, unknown>, finish: string | null): string {
    return `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  }
  function sseTextBody(text: string): string {
    return (
      sseChunk({ role: "assistant", content: text }, null) +
      sseChunk({}, "stop") +
      "data: [DONE]\n\n"
    );
  }
  function sseToolBody(callId: string): string {
    return (
      sseChunk(
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name: "app__read", arguments: "{}" },
            },
          ],
        },
        null,
      ) +
      sseChunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    );
  }
  function streamingProvider(
    bodies: string[],
    extra?: { streamInactivityMs?: number },
  ): { provider: ReturnType<typeof aiSdkEngine.createProvider>; requests: RequestBody[] } {
    const requests: RequestBody[] = [];
    const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      requests.push(JSON.parse(String(init?.body)) as RequestBody);
      const body = bodies[Math.min(requests.length - 1, bodies.length - 1)];
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
    const opts = {
      fetch: fetchImpl,
      streaming: true,
      ...(extra ?? {}),
    } as unknown as AIEngineOptions;
    return { provider: aiSdkEngine.createProvider(resolvedModel(), async () => "key", opts), requests };
  }

  it("streams the nudge text as text-delta on the streaming path", async () => {
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseTextBody("Let me check the calendar."),
      sseTextBody("Your appointment is at 3pm."),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readToolFixture] }),
    );
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    const streamed = textOf(parts);
    expect(streamed).toContain("Let me check the calendar.");
    expect(streamed).toContain("Your appointment is at 3pm.");
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("seeds the streaming nudge with the original user ask, before the tool call and result", async () => {
    const ask = "What is the weather in Recife today?";
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseTextBody("Let me check the weather."),
      sseTextBody("It is sunny in Recife."),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: ask }], { tools: [readToolFixture] }),
    );
    expect(requests).toHaveLength(3);
    expect(requests[2].tool_choice).toBe("none");
    expect(
      requests[2].messages.some((m) => m.role === "user" && m.content === ask),
    ).toBe(true);
    const nudgeMessages = JSON.stringify(requests[2].messages);
    const askIdx = nudgeMessages.indexOf("Recife today");
    const callIdx = nudgeMessages.indexOf("app__read");
    const resultIdx = nudgeMessages.indexOf("contents");
    expect(askIdx).toBeGreaterThanOrEqual(0);
    expect(callIdx).toBeGreaterThan(askIdx);
    expect(resultIdx).toBeGreaterThan(callIdx);
    const mainMessages = JSON.stringify(requests[0].messages);
    expect(mainMessages).toContain("Recife today");
    expect(mainMessages).not.toContain("contents");
    expect(textOf(parts)).toContain("It is sunny in Recife.");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("the streaming nudge carries no assistant message without text and without a call (MRK-252)", async () => {
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseChunk({ role: "assistant", reasoning_content: "only a thought" }, null) +
        sseChunk({}, "stop") +
        "data: [DONE]\n\n",
      sseTextBody("It is sunny."),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readToolFixture] }),
    );
    expect(requests).toHaveLength(3);
    expect(requests[2].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(requests[2].messages[2])).toContain("app__read");
    expect(
      parts.filter((p) => p.type === "reasoning-delta").map((p) => (p as { text: string }).text).join(""),
    ).toBe("only a thought");
    expect(parts.filter((p) => p.type === "tool-call" || p.type === "tool-result")).toHaveLength(2);
    expect(textOf(parts)).toBe("It is sunny.");
  });

  it("does not mutate the main call's message list when seeding the streaming nudge", async () => {
    const aiModule = (await import("ai")) as unknown as Record<string, unknown>;
    const original = aiModule.streamText as (args: { messages: unknown[] }) => unknown;
    const seen: Array<{ ref: unknown[]; lenAtCall: number }> = [];
    const spy = spyOn(aiModule, "streamText").mockImplementation(((
      args: { messages: unknown[] },
    ) => {
      seen.push({ ref: args.messages, lenAtCall: args.messages.length });
      return original(args);
    }) as never);
    try {
      const { provider, requests } = streamingProvider([
        sseToolBody("call_1"),
        sseTextBody("Let me check the weather."),
        sseTextBody("It is sunny in Recife."),
      ]);
      const parts = await collect(
        provider.chat([{ role: "user", content: "What is the weather in Recife today?" }], {
          tools: [readToolFixture],
        }),
      );
      expect(requests).toHaveLength(3);
      expect(textOf(parts)).toContain("It is sunny in Recife.");
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(2); // main call + nudge call
    expect(seen[0].lenAtCall).toBe(1);
    expect(seen[0].ref).toHaveLength(seen[0].lenAtCall);
  });

  it("emits incomplete/pending on the streaming path when the nudge still promises", async () => {
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseTextBody("Let me check."),
      sseTextBody("I'll check again."),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readToolFixture] }),
    );
    expect(requests).toHaveLength(3);
    const incIdx = parts.findIndex((p) => p.type === "incomplete");
    expect(parts[incIdx]).toEqual({ type: "incomplete", reason: "pending" });
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("aborts with the network inactivity error when the stream stalls (seam: streamInactivityMs)", async () => {
    const encoder = new TextEncoder();
    const impl = async (): Promise<Response> =>
      new Response(
        new ReadableStream({
          start(streamController) {
            streamController.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "Hel" }, null)));
            // Never closes: the model stalls after the first chunk.
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
    const opts = { fetch: fetchImpl, streaming: true, streamInactivityMs: 30 } as unknown as AIEngineOptions;
    const provider = aiSdkEngine.createProvider(resolvedModel(), async () => "key", opts);
    const parts = await collect(provider.chat([{ role: "user", content: "go" }]));
    expect(parts.at(-1)).toEqual({
      type: "error",
      code: "network",
      message: STREAM_INACTIVITY_MESSAGE,
    });
    expect(parts.some((p) => p.type === "done")).toBe(false);
    expect(STREAM_INACTIVITY_MESSAGE).toContain("stopped responding");
  });
});

describe("ai-sdk engine reply cut by the size limit (streaming)", () => {
  function sseChunk(delta: Record<string, unknown>, finish: string | null): string {
    return `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  }
  /** A step whose stream stops by the size limit: text, then `length`. */
  function sseCutBody(text: string): string {
    return (
      sseChunk({ role: "assistant", content: text }, null) +
      sseChunk({}, "length") +
      "data: [DONE]\n\n"
    );
  }
  function sseTextBody(text: string): string {
    return (
      sseChunk({ role: "assistant", content: text }, null) +
      sseChunk({}, "stop") +
      "data: [DONE]\n\n"
    );
  }
  function sseToolBody(callId: string): string {
    return (
      sseChunk(
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name: "app__read", arguments: "{}" },
            },
          ],
        },
        null,
      ) +
      sseChunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    );
  }
  function streamingProvider(
    bodies: string[],
  ): { provider: ReturnType<typeof aiSdkEngine.createProvider>; requests: RequestBody[] } {
    const requests: RequestBody[] = [];
    const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      requests.push(JSON.parse(String(init?.body)) as RequestBody);
      const body = bodies[Math.min(requests.length - 1, bodies.length - 1)];
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const fetchImpl: FetchImpl = Object.assign(impl, { preconnect: () => {} });
    const opts = { fetch: fetchImpl, streaming: true } as unknown as AIEngineOptions;
    return { provider: aiSdkEngine.createProvider(resolvedModel(), async () => "key", opts), requests };
  }

  it("a cut reply streams its text, then one incomplete/length before done", async () => {
    const { provider, requests } = streamingProvider([
      sseCutBody("The answer goes on and on until it is"),
    ]);
    const parts = await collect(provider.chat([{ role: "user", content: "go" }]));
    expect(requests).toHaveLength(1);
    expect(textOf(parts)).toBe("The answer goes on and on until it is");
    const incomplete = parts.filter((p) => p.type === "incomplete");
    expect(incomplete).toEqual([{ type: "incomplete", reason: "length" }]);
    expect(parts.slice(parts.length - 2).map((p) => p.type)).toEqual(["incomplete", "done"]);
  });

  it("a streaming run cut on a promise-like text gets no nudge", async () => {
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseCutBody("Let me check."),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readToolFixture] }),
    );
    // The cut step ends the run: no third (nudge) request was ever made.
    expect(requests).toHaveLength(2);
    expect(systemTextOf(requests[1])).not.toContain(NUDGE_INSTRUCTION);
    expect(parts.some((p) => p.type === "incomplete" && p.reason === "length")).toBe(true);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a streaming nudge that itself gets cut is told as length", async () => {
    const { provider, requests } = streamingProvider([
      sseToolBody("call_1"),
      sseTextBody("Let me check."),
      sseCutBody("The weather in Recife is sunny with"),
    ]);
    const parts = await collect(
      provider.chat([{ role: "user", content: "go" }], { tools: [readToolFixture] }),
    );
    expect(requests).toHaveLength(3);
    const incomplete = parts.filter((p) => p.type === "incomplete");
    expect(incomplete).toEqual([{ type: "incomplete", reason: "length" }]);
    expect(textOf(parts)).toContain("The weather in Recife is sunny with");
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a streaming run cut with no answer text at all still says length", async () => {
    // The whole budget went into reasoning: the SSE step carries no content.
    const { provider, requests } = streamingProvider([
      sseChunk({}, "length") + "data: [DONE]\n\n",
    ]);
    const parts = await collect(provider.chat([{ role: "user", content: "go" }]));
    expect(requests).toHaveLength(1);
    expect(parts.filter((p) => p.type === "incomplete")).toEqual([
      { type: "incomplete", reason: "length" },
    ]);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a normal streamed stop stays whole: no incomplete part", async () => {
    const { provider } = streamingProvider([sseTextBody("All here.")]);
    const parts = await collect(provider.chat([{ role: "user", content: "go" }]));
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });
});

// MRK-237: what the tools do is told while the run is open, in both modes.
describe.each([
  ["buffered", false],
  ["streaming", true],
] as const)("ai-sdk engine tool activity while the run is open (%s)", (_, streaming) => {
  type Call = { id: string; name?: string; args?: string };
  /** One answer of the model per entry; "hang" never ends, "offline" fails. */
  function provider(steps: (Call[] | "hang" | "offline")[], streamInactivityMs?: number) {
    let n = 0;
    const impl = async (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      const step = steps[n++];
      if (step === "offline") throw new TypeError("fetch failed");
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const sse = { headers: { "content-type": "text/event-stream" } };
      if (step === "hang") return new Response(new ReadableStream({}), sse);
      const finish_reason = step ? "tool_calls" : "stop";
      const message = step
        ? {
            role: "assistant",
            content: null,
            tool_calls: step.map(({ id, name = "app__read", args = "{}" }, index) => ({
              index,
              id,
              type: "function",
              function: { name, arguments: args },
            })),
          }
        : { role: "assistant", content: "Here is the answer." };
      const head = { id: "c", created: 0, model: "m" };
      if (!streaming) {
        return Response.json({
          ...head,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      const chunk = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(`${chunk(message, null)}${chunk({}, finish_reason)}data: [DONE]\n\n`, sse);
    };
    return aiSdkEngine.createProvider(resolvedModel(), async () => "key", {
      fetch: Object.assign(impl, { preconnect: () => {} }),
      streaming,
      ...(streamInactivityMs ? { streamInactivityMs } : {}),
    } as AIEngineOptions);
  }
  const tool = (over: Partial<AITool> = {}): AITool => ({
    name: "app__read",
    inputSchema: { type: "object" },
    execute: async () => "contents",
    source: "app",
    inApp: true,
    ...over,
  });
  /** A run whose requests are answered by the test, one by one. */
  function start(steps: Parameters<typeof provider>[0], over: { tools?: AITool[]; limit?: number } = {}) {
    const parts: AIStreamPart[] = [];
    const waiting: ((approved: boolean) => void)[] = [];
    const stop = new AbortController();
    const run = (async () => {
      for await (const part of provider(steps, over.limit).chat([{ role: "user", content: "go" }], {
        tools: over.tools ?? [tool({ approval: "prompt" })],
        signal: stop.signal,
        onApprovalRequest: (req) =>
          new Promise((resolve) => {
            waiting.push(resolve);
            req.signal?.addEventListener("abort", () => resolve(false), { once: true });
          }),
      })) {
        parts.push(part);
      }
    })();
    const asks = async (count: number) => {
      for (let i = 0; i < 200 && waiting.length < count; i++) await sleep(5);
      await sleep(5);
      expect(waiting).toHaveLength(count);
    };
    const tools = () =>
      parts.flatMap((p) =>
        p.type === "tool-call" ? [`call ${p.toolCallId}`]
        : p.type === "tool-result" ? [`result ${p.toolCallId}${p.isError ? " error" : ""}`]
        : [],
      );
    return { parts, waiting, stop, run, asks, tools };
  }
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("tells the calls of a step when they start and each result when it ends, once", async () => {
    const h = start([[{ id: "1" }, { id: "2" }], [{ id: "3" }]]);
    await h.asks(2);
    expect(h.tools()).toEqual(["call 1", "call 2"]);
    h.waiting[1]!(true);
    await sleep(20);
    if (!streaming) expect(h.tools()).toEqual(["call 1", "call 2", "result 2"]);
    h.waiting[0]!(true);
    await h.asks(3);
    expect(h.tools().slice(-1)).toEqual(["call 3"]);
    h.waiting[2]!(true);
    await h.run;
    expect(h.tools().slice(0, 2)).toEqual(["call 1", "call 2"]);
    expect([...h.tools()].sort()).toEqual(["call 1", "call 2", "call 3", "result 1", "result 2", "result 3"]);
    // The activity first, then the answer, the usage and the end.
    const kinds = h.parts.map((p) => p.type).filter((t, i, all) => t !== all[i - 1]);
    expect(kinds.slice(-3)).toEqual(["text-delta", "usage", "done"]);
    expect(kinds.indexOf("text-delta")).toBe(kinds.length - 3);
    expect(h.parts.find((p) => p.type === "usage")).toMatchObject({ toolCalls: 3 });
    expect(textOf(h.parts)).toBe("Here is the answer.");
  });

  it("a Stop, or a lost connection, keeps what was told and ends with the error", async () => {
    const stopped = start([[{ id: "1" }], [{ id: "2" }]]);
    await stopped.asks(1);
    stopped.waiting[0]!(true);
    await stopped.asks(2);
    stopped.stop.abort();
    await stopped.run;
    expect(stopped.tools().slice(0, 3)).toEqual(["call 1", "result 1", "call 2"]);
    expect(stopped.parts.at(-1)).toMatchObject({ type: "error", code: "aborted" });

    const lost = start([[{ id: "1" }], "offline", "offline", "offline"], { tools: [tool()] });
    // The SDK tries again by itself before it gives up; the call is told now.
    await sleep(100);
    expect(lost.tools()).toEqual(["call 1", "result 1"]);
    lost.stop.abort();
    await lost.run;
    expect(lost.tools()).toEqual(["call 1", "result 1"]);
    expect(lost.parts.at(-1)!.type).toBe("error");
  });

  it("a tool that throws, and a call to a tool that does not exist, are told once too", async () => {
    const broken = tool({ execute: async () => Promise.reject(new Error("disk full")) });
    const h = start([[{ id: "1" }, { id: "2", name: "no_such_tool" }]], { tools: [broken] });
    await h.run;
    expect(h.tools().filter((line) => line.endsWith(" 1") || line.includes(" 1 "))).toEqual([
      "call 1",
      "result 1 error",
    ]);
    expect(h.tools().filter((line) => line.includes(" 2"))).toEqual(["call 2", "result 2 error"]);
    const reasons = h.parts.flatMap((p) => (p.type === "tool-result" ? [p.result] : []));
    expect(reasons).toHaveLength(2);
    expect(reasons).toContain("disk full");
    expect(reasons).toContain(
      "AI_NoSuchToolError: Model tried to call unavailable tool 'no_such_tool'. Available tools: app__read.",
    );
    expect(h.parts.at(-1)!.type).toBe("done");

    // The provider numbers the calls of each step from the start.
    const again = start([[{ id: "1" }], [{ id: "1", name: "no_such_tool" }]], { tools: [tool()] });
    await again.run;
    expect(again.tools()).toEqual(["call 1", "result 1", "call 1", "result 1 error"]);
  });

  it("gives a call that repeats an id of its step another one, in both parts", async () => {
    const echo = tool({ execute: async (args) => (args as { n: number }).n });
    const h = start(
      [
        [
          { id: "x", args: '{"n":1}' },
          { id: "x", args: '{"n":2}' },
          { id: "x", name: "no_such_tool" },
        ],
      ],
      { tools: [echo] },
    );
    await h.run;
    if (streaming) return expect(h.tools().filter((line) => line.startsWith("call"))).toHaveLength(3);
    const calls = h.parts.flatMap((p) => (p.type === "tool-call" ? [p] : []));
    const results = h.parts.flatMap((p) => (p.type === "tool-result" ? [p] : []));
    expect(new Set(calls.map((p) => p.toolCallId)).size).toBe(3);
    const resultOf = (args: unknown) => {
      const call = calls.find((p) => JSON.stringify(p.args) === JSON.stringify(args))!;
      return results.filter((p) => p.toolCallId === call.toolCallId).map((p) => p.result);
    };
    expect(resultOf({ n: 1 })).toEqual([1]);
    expect(resultOf({ n: 2 })).toEqual([2]);
    expect(resultOf({})).toEqual([expect.stringContaining("no_such_tool")]);
  });

  it("marks the calls of the app's own tools, and not of a server named \"app\"", async () => {
    for (const inApp of [true, undefined] as const) {
      const h = start([[{ id: "1" }]], { tools: [tool({ approval: "auto", inApp })] });
      await h.run;
      expect(h.parts[0]).toMatchObject({ type: "tool-call", source: "app" });
      expect((h.parts[0] as { inApp?: true }).inApp).toBe(inApp);
    }
  });

  it("the time a request waits is not silence, for the first and for the ones after it", async () => {
    const h = start([[{ id: "1" }, { id: "2" }], [{ id: "3" }]], { limit: 80 });
    await h.asks(2);
    await sleep(200);
    h.waiting[0]!(true);
    await sleep(200);
    h.waiting[1]!(true);
    await h.asks(3);
    await sleep(200);
    h.waiting[2]!(true);
    await h.run;
    expect(h.parts.at(-1)!.type).toBe("done");
  });

  if (streaming) {
    it("after the answer the whole limit counts again, and a provider that hangs ends by it", async () => {
      const h = start([[{ id: "1" }], "hang"], { limit: 150 });
      await h.asks(1);
      await sleep(300);
      const answered = Date.now();
      h.waiting[0]!(true);
      await h.run;
      expect(Date.now() - answered).toBeGreaterThanOrEqual(140);
      expect(Date.now() - answered).toBeLessThan(2_000);
      expect(h.tools()).toEqual(["call 1", "result 1"]);
      expect(h.parts.at(-1)).toEqual({ type: "error", code: "network", message: STREAM_INACTIVITY_MESSAGE });
    });

    it("also when nothing at all comes after the answer", async () => {
      const stuck = tool({ approval: "prompt", execute: () => new Promise(() => {}) });
      const h = start([[{ id: "1" }]], { tools: [stuck], limit: 80 });
      await h.asks(1);
      await sleep(200);
      h.waiting[0]!(true);
      await Promise.race([h.run, sleep(2_000)]);
      expect(h.parts.at(-1)).toEqual({ type: "error", code: "network", message: STREAM_INACTIVITY_MESSAGE });
    });
  }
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
