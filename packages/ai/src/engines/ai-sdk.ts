// Vercel AI SDK engine (DJA-11F). Maps the AIProvider contract onto the AI SDK
// `streamText`, lazily importing the SDK + the per-`kind` adapter so nothing is
// bundled until this engine is actually used. Runs in the webview; the API key
// is resolved just-in-time via `getApiKey` and never held longer than a request.
//
// CORS: WKWebView blocks direct cross-origin fetches to provider APIs, so the
// host injects a `fetch` that routes through Rust (Tauri HTTP plugin).
//
// Errors: `streamText` does NOT throw on the `textStream` — failures surface on
// the full event `stream` as `{type:"error"}`. We iterate that stream so auth /
// network / rate-limit errors reach the UI instead of a silent empty reply.

import type { EmbeddingModel, LanguageModel, ModelMessage } from "ai";
import { withApproval } from "../approval-policy.ts";
import { NUDGE_INSTRUCTION, classifyCompletion } from "../completion.ts";
import {
  TOOL_LIMIT_INSTRUCTION,
  activeToolsAfterLimits,
} from "../tool-limits.ts";
import { MAX_CONTEXT_MESSAGES, compactMessages } from "../compaction.ts";
import type { AIEngine, AIEngineOptions, CredentialResolver } from "../engine.ts";
import type { ResolvedModel } from "../resolve-model.ts";
import type {
  AIErrorCode,
  AIMessage,
  AIProvider,
  AIStreamPart,
  ChatOptions,
  CompleteOptions,
  ToolApprovalRequest,
} from "../types.ts";
import { NotSupportedError } from "../types.ts";

/** False for an assistant message with neither text nor a call: a step that
 *  ended with only a thought. Some providers refuse it, and the extra request
 *  that asks for the answer would fail. */
function saysSomething(message: ModelMessage): boolean {
  if (message.role !== "assistant") return true;
  if (typeof message.content === "string") return message.content.trim() !== "";
  return message.content.some((part) =>
    part.type === "text" ? part.text.trim() !== "" : !part.type.startsWith("reasoning"),
  );
}

/** Steps in one tool-calling run when the caller sets no `maxSteps`. Eight
 *  was too few: a search across a workspace spent all of them on tool calls. */
export const DEFAULT_MAX_STEPS = 30;

/** Error name the AI SDK gives a tool call on a step whose `toolChoice` is
 *  `"none"`: here, a model that ignores the final, tool-less step. */
const TOOL_CHOICE_VIOLATION = "AI_ToolChoiceViolationError";

/** Replaces the SDK's internal message for that error. The run's tool
 *  activity is still reported before it. */
export const FINAL_STEP_VIOLATION_MESSAGE =
  "The model kept calling tools after its tool budget ran out, so it gave no final answer. " +
  "Ask it to continue, or to answer with what it found.";

/** Sent on the last step of the budget, which runs without tools. */
export const FINAL_STEP_INSTRUCTION =
  "You have used every tool call available for this request. Do not call any tool. " +
  "Answer the user now with what you found, and say what is still missing, if anything.";

/** Cap on one tool result's serialized length, in chars, before the model
 *  sees it. The SDK resends every result on every step, so one huge result
 *  floods the context for the rest of the run. */
export const TOOL_RESULT_MAX_CHARS = 12_000;

/** Streaming path only: abort the run when no stream part arrives for this
 *  long. The buffered path (a single non-streaming request behind the
 *  Tauri HTTP plugin) gets no inactivity timeout. */
export const STREAM_INACTIVITY_MS = 60_000;

/** Terminal error message when the inactivity timer fires. */
export const STREAM_INACTIVITY_MESSAGE =
  "The model stopped responding (no output for a while), so the request was stopped. Ask it to continue.";

/** Engine options for the ai-sdk engine: the shared {@link AIEngineOptions}
 *  plus a test seam for the streaming inactivity timeout, so tests do not
 *  wait a minute. Production callers omit it and get STREAM_INACTIVITY_MS. */
export interface AiSdkEngineOptions extends AIEngineOptions {
  streamInactivityMs?: number;
}

function streamInactivityMs(opts?: AIEngineOptions): number {
  const value = (opts as AiSdkEngineOptions | undefined)?.streamInactivityMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : STREAM_INACTIVITY_MS;
}

/** Cap one tool result before the model sees it: serialize (strings as-is,
 *  otherwise JSON); past TOOL_RESULT_MAX_CHARS return a preview envelope
 *  `{preview, truncated, omittedChars}`. Under the cap the value passes
 *  through unchanged (same value, not re-serialized). A value JSON cannot
 *  serialize (circular, BigInt) falls back to `String(output)` instead of
 *  crashing the run. */
export function capToolResult(output: unknown): unknown {
  let serialized: string | undefined;
  try {
    serialized = typeof output === "string" ? output : JSON.stringify(output);
  } catch {
    serialized = String(output);
    if (serialized.length <= TOOL_RESULT_MAX_CHARS) return serialized;
    return {
      preview: serialized.slice(0, TOOL_RESULT_MAX_CHARS),
      truncated: true,
      omittedChars: serialized.length - TOOL_RESULT_MAX_CHARS,
    };
  }
  if (serialized === undefined || serialized.length <= TOOL_RESULT_MAX_CHARS) return output;
  return {
    preview: serialized.slice(0, TOOL_RESULT_MAX_CHARS),
    truncated: true,
    omittedChars: serialized.length - TOOL_RESULT_MAX_CHARS,
  };
}

/** OpenCode Go is the two builtin providers (`/zen/go/...`) plus any custom
 *  provider pointed at the same service (`/inference/go/...`). Anything else
 *  on opencode.ai — notably Zen's `/zen/v1` — is NOT Go. A missing or invalid
 *  baseURL is simply not Go and never throws. */
export function isOpenCodeGoBaseURL(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    const url = new URL(baseURL);
    if (url.origin !== "https://opencode.ai") return false;
    const path = url.pathname.replace(/\/+$/, "");
    return (
      path === "/zen/go" ||
      path.startsWith("/zen/go/") ||
      path === "/inference/go" ||
      path.startsWith("/inference/go/")
    );
  } catch {
    return false;
  }
}

/** The AI SDK appends its own library/runtime suffix to a `user-agent` header
 *  supplied with a generate/stream call. For Go we want the client to identify
 *  with exactly the host's agent, so set it at the last hop, on the request the
 *  injected (or global) fetch actually sends. No-op for non-Go providers. */
function withGoUserAgent(
  fetchImpl: AIEngineOptions["fetch"],
  userAgent: string | undefined,
): AIEngineOptions["fetch"] | undefined {
  if (!userAgent) return fetchImpl;
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("User-Agent", userAgent);
    return (fetchImpl ?? globalThis.fetch)(input, { ...init, headers });
  };
}

async function buildModel(
  resolved: ResolvedModel,
  apiKey: string | undefined,
  fetchImpl: AIEngineOptions["fetch"],
  userAgent?: string,
): Promise<LanguageModel> {
  const { modelId, providerId, provider } = resolved;
  const baseURL = provider.options?.baseURL;
  const headers = provider.options?.headers;
  const actualFetch = isOpenCodeGoBaseURL(baseURL)
    ? withGoUserAgent(fetchImpl, userAgent)
    : fetchImpl;
  // The AI SDK's FetchFunction is structurally the global fetch; the Tauri HTTP
  // plugin fetch is compatible at runtime.
  const fetch = actualFetch as Parameters<typeof import("@ai-sdk/openai-compatible").createOpenAICompatible>[0]["fetch"];
  const fetchOpt = actualFetch ? { fetch } : {};

  switch (provider.kind) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      return createAnthropic({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
        ...fetchOpt,
        // Required for direct browser/webview calls to the Anthropic API.
        headers: {
          "anthropic-dangerous-direct-browser-access": "true",
          ...(headers ?? {}),
        },
      })(modelId);
    }
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      return createOpenAI({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
        ...(headers ? { headers } : {}),
        ...fetchOpt,
      })(modelId);
    }
    case "openai-compatible": {
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      return createOpenAICompatible({
        name: providerId,
        baseURL: baseURL ?? "",
        ...(apiKey ? { apiKey } : {}),
        ...(headers ? { headers } : {}),
        ...fetchOpt,
      })(modelId);
    }
    default:
      throw new Error(`ai-sdk engine does not support provider kind: ${provider.kind}`);
  }
}

/** Build a text-embedding model for the "Full" workspace index. Only OpenAI and
 *  OpenAI-compatible providers expose embeddings; Anthropic (and the CLI kinds,
 *  which never reach this engine) have no embeddings API — they throw
 *  NotSupportedError so the indexer degrades to keyword-only. Same lazy-import +
 *  injected-fetch (CORS) pattern as buildModel. */
async function buildEmbeddingModel(
  resolved: ResolvedModel,
  apiKey: string | undefined,
  fetchImpl: AIEngineOptions["fetch"],
): Promise<EmbeddingModel> {
  const { modelId, providerId, provider } = resolved;
  const baseURL = provider.options?.baseURL;
  const headers = provider.options?.headers;
  const fetch = fetchImpl as Parameters<typeof import("@ai-sdk/openai-compatible").createOpenAICompatible>[0]["fetch"];
  const fetchOpt = fetchImpl ? { fetch } : {};

  switch (provider.kind) {
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      return createOpenAI({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
        ...(headers ? { headers } : {}),
        ...fetchOpt,
      }).embeddingModel(modelId);
    }
    case "openai-compatible": {
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      return createOpenAICompatible({
        name: providerId,
        baseURL: baseURL ?? "",
        ...(apiKey ? { apiKey } : {}),
        ...(headers ? { headers } : {}),
        ...fetchOpt,
      }).embeddingModel(modelId);
    }
    default:
      throw new NotSupportedError("embed");
  }
}

/** `providerOptions` as the AI SDK call settings accept it (the `ai` package
 *  does not re-export the type, so it is derived the same way FetchFunction is
 *  above). Resolves to `Record<string, JSONObject>` (SharedV3ProviderOptions). */
type ProviderOptions = NonNullable<
  Parameters<typeof import("ai").generateText>[0]["providerOptions"]
>;

/** Anthropic has no enum effort — extended thinking takes an explicit token
 *  budget (API minimum 1024). These map each effort label onto a budget. "max"
 *  stays under a 64k output cap (the built-in Claude models' output limit); the
 *  generic "thinking" label (MiniMax-style on/off) maps to the medium budget. */
const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  minimal: 2048,
  low: 4096,
  medium: 12288,
  high: 24576,
  xhigh: 32768,
  max: 49152,
};

/**
 * Map `AIEngineOptions.reasoningEffort` (an OpenCode-style label) onto each
 * provider family's native option, verified against the INSTALLED SDK schemas:
 *   - anthropic (@ai-sdk/anthropic 4.0.2): `providerOptions.anthropic.thinking`
 *     takes `{ type: "enabled", budgetTokens }` — effort becomes a budget via
 *     ANTHROPIC_THINKING_BUDGETS; "none" disables thinking (`{ type: "disabled" }`).
 *   - openai (@ai-sdk/openai 4.0.3): `providerOptions.openai.reasoningEffort`
 *     — the label is forwarded verbatim (GPT-5.x accepts none/minimal/.../xhigh;
 *     the per-model picker only offers labels that model supports).
 *   - openai-compatible (@ai-sdk/openai-compatible 3.0.1): the label is
 *     serialized as `reasoning_effort`; backends ignore values they don't support.
 * Returns undefined when effort is unset or "default": the request is unchanged.
 */
export function reasoningProviderOptions(
  kind: ResolvedModel["provider"]["kind"],
  effort: AIEngineOptions["reasoningEffort"],
): ProviderOptions | undefined {
  if (!effort || effort === "default") return undefined;
  switch (kind) {
    case "anthropic":
      if (effort === "none") return { anthropic: { thinking: { type: "disabled" } } };
      return {
        anthropic: {
          thinking: {
            budgetTokens: ANTHROPIC_THINKING_BUDGETS[effort] ?? ANTHROPIC_THINKING_BUDGETS.medium,
            type: "enabled",
          },
        },
      };
    case "openai":
      return { openai: { reasoningEffort: effort } };
    case "openai-compatible":
      return { openaiCompatible: { reasoningEffort: effort } };
  }
}

/** Map an SDK / network error to the AIStreamPart error taxonomy so the UI can
 *  show a dedicated message (esp. "Ollama offline" — a refused connection). */
function classifyError(e: unknown): { code: AIErrorCode; message: string } {
  const err = e as {
    name?: string;
    statusCode?: number;
    status?: number;
    message?: string;
  };
  const name = err?.name ?? "";
  const status = err?.statusCode ?? err?.status;
  const message = err?.message ?? String(e);
  if (name === TOOL_CHOICE_VIOLATION) {
    return { code: "unknown", message: FINAL_STEP_VIOLATION_MESSAGE };
  }
  if (name === "AbortError" || /abort/i.test(message)) {
    return { code: "aborted", message: "Request aborted" };
  }
  if (status === 401 || status === 403) return { code: "auth", message };
  if (status === 429) return { code: "rate_limit", message };
  if (status === 404) return { code: "not_found", message };
  if (/\bcors\b/i.test(message)) return { code: "cors", message };
  if (
    /fetch failed|network|econnrefused|failed to fetch|load failed|connection refused/i.test(
      message,
    )
  ) {
    return { code: "network", message };
  }
  return { code: "unknown", message };
}

/** A loosely-typed AI SDK event stream part — we read only the fields we map. */
type FullStreamPart = { type: string } & Record<string, unknown>;

/** Build the per-run telemetry `usage` part (emitted once, right before
 *  `done`): token totals from the SDK's `usage` (ai@7 reports total run usage
 *  there) plus the tool-call count across steps. Returns undefined unless at
 *  least one number is finite — a turn with no reported usage and no tool calls
 *  emits nothing. */
function buildUsagePart(
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
  toolCalls: number,
): Extract<AIStreamPart, { type: "usage" }> | undefined {
  const part: Extract<AIStreamPart, { type: "usage" }> = { type: "usage" };
  if (typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens)) {
    part.inputTokens = usage.inputTokens;
  }
  if (typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens)) {
    part.outputTokens = usage.outputTokens;
  }
  if (Number.isFinite(toolCalls) && toolCalls > 0) part.toolCalls = toolCalls;
  const hasData =
    part.inputTokens !== undefined || part.outputTokens !== undefined || part.toolCalls !== undefined;
  return hasData ? part : undefined;
}

/** Sum two usage reports (main run + completion nudge). A token count is
 *  present only when at least one side reported a finite number. */
function sumUsage(
  a: { inputTokens?: number; outputTokens?: number } | undefined,
  b: { inputTokens?: number; outputTokens?: number } | undefined,
): { inputTokens?: number; outputTokens?: number } | undefined {
  const sum = (key: "inputTokens" | "outputTokens"): number | undefined => {
    const values = [a?.[key], b?.[key]].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v),
    );
    return values.length > 0 ? values.reduce((n, v) => n + v, 0) : undefined;
  };
  const inputTokens = sum("inputTokens");
  const outputTokens = sum("outputTokens");
  return inputTokens === undefined && outputTokens === undefined
    ? undefined
    : { inputTokens, outputTokens };
}

type SourcePart = Extract<AIStreamPart, { type: "source" }>;

/** Map one SDK source (stream part or buffered `result.sources` entry) onto
 *  our `source` part. URL sources only: a declared non-url `sourceType`
 *  (document) is dropped, as is anything without a string url. */
export function toSourcePart(raw: unknown): SourcePart | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.sourceType !== undefined && record.sourceType !== "url") return undefined;
  if (typeof record.url !== "string" || record.url.length === 0) return undefined;
  const id = typeof record.id === "string" && record.id.length > 0 ? record.id : record.url;
  const title = typeof record.title === "string" && record.title.length > 0 ? record.title : undefined;
  return { type: "source", id, url: record.url, ...(title ? { title } : {}) };
}

/** All URL sources of a buffered result, in order. */
export function sourcePartsFrom(sources: readonly unknown[] | undefined): SourcePart[] {
  if (!sources) return [];
  const parts: SourcePart[] = [];
  for (const raw of sources) {
    const part = toSourcePart(raw);
    if (part) parts.push(part);
  }
  return parts;
}

/** Why a call failed, as its row shows it. An `Error` is told by its message:
 *  as a value it has no field to show, and it is not kept in the history. */
function failureReason(error: unknown): unknown {
  return error instanceof Error ? error.message : error;
}

/** Parts told by callbacks of a run, yielded while the run is still open. */
function createLiveParts() {
  const parts: AIStreamPart[] = [];
  let wake: () => void = () => {};
  return {
    push(part: AIStreamPart): void {
      parts.push(part);
      wake();
    },
    /** Yields the parts as they come, all of them before the run's outcome:
     *  its value is returned, its error thrown. */
    async *during<T>(run: Promise<T>): AsyncGenerator<AIStreamPart, T> {
      let ended = false;
      const end = (): void => {
        ended = true;
        wake();
      };
      run.then(end, end);
      for (;;) {
        while (parts.length > 0) yield parts.shift()!;
        if (ended) return await run;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

/** Says when the silence of a run is not the model's (a person decides). */
export interface InactivityPause {
  active: () => boolean;
  /** One listener: the iteration that has a timer now. */
  onChange: (listener: (() => void) | undefined) => void;
}

export function createInactivityPause(): InactivityPause & {
  during: <T>(wait: () => Promise<T>) => Promise<T>;
} {
  let open = 0;
  let listener: (() => void) | undefined;
  return {
    active: () => open > 0,
    onChange: (next) => {
      listener = next;
    },
    async during(wait) {
      open += 1;
      if (open === 1) listener?.();
      try {
        return await wait();
      } finally {
        open -= 1;
        if (open === 0) listener?.();
      }
    },
  };
}

/** Yield `source` parts, but end the iteration when no part arrives for
 *  `ms` (calling `onTimeout` so the caller can abort the upstream run).
 *  The timer is re-armed per part and cleared on every exit — natural end,
 *  consumer break, and timeout — so no timer outlives the generator.
 *  An abandoned in-flight `next()` gets a no-op catch: aborting upstream
 *  may reject it after we have stopped awaiting races on it.
 *  While `pause` is active no timer runs; when it ends, the whole `ms` count
 *  again. */
export async function* withInactivityTimeout<T>(
  source: AsyncIterable<T>,
  ms: number,
  onTimeout?: () => void,
  pause?: InactivityPause,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  try {
    for (;;) {
      const timeout = new Promise<"timeout">((resolve) => {
        const arm = (): void => {
          clearTimeout(timer);
          timer = pause?.active() ? undefined : setTimeout(() => resolve("timeout"), ms);
        };
        pause?.onChange(arm);
        arm();
      });
      const next = iterator.next();
      next.catch(() => {});
      const raced = await Promise.race([
        next.then((result) => ({ kind: "next" as const, result })),
        timeout.then((kind) => ({ kind }) as const),
      ]);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (raced.kind === "timeout") {
        onTimeout?.();
        return;
      }
      if (raced.result.done) {
        finished = true;
        return;
      }
      yield raced.result.value;
    }
  } finally {
    pause?.onChange(undefined);
    if (timer) clearTimeout(timer);
    if (!finished) {
      try {
        void Promise.resolve(iterator.return?.()).catch(() => {});
      } catch {
        // The source is already gone; nothing to close.
      }
    }
  }
}

/**
 * Map an AI SDK `streamText().stream` onto our `AIStreamPart` contract,
 * owning the single terminal emission: an `error`/`abort` part yields one error
 * and STOPS the stream (no trailing `done`); otherwise a `done` is emitted after
 * the loop, carrying usage from the `finish` part. Unknown part types
 * (text-start/-end, reasoning-start/-end, tool-input-*, file, step boundaries,
 * raw, ...) are intentionally ignored. Pure over the input — unit-testable.
 */
export async function* mapFullStream(
  stream: AsyncIterable<FullStreamPart>,
  sourceByName?: Map<string, string | undefined>,
  inAppNames?: ReadonlySet<string>,
): AsyncIterable<AIStreamPart> {
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;
  let toolCalls = 0;
  // The reply reached the size limit of the model.
  let cutByLength = false;
  for await (const part of stream) {
    switch (part.type) {
      case "text-delta": {
        const text = (part.delta ?? part.text ?? part.textDelta) as string | undefined;
        if (text) yield { type: "text-delta", text };
        break;
      }
      case "reasoning-delta": {
        const text = (part.text ?? part.delta) as string | undefined;
        if (text) yield { type: "reasoning-delta", text };
        break;
      }
      case "source": {
        const source = toSourcePart(part);
        if (source) yield source;
        break;
      }
      case "tool-call":
        toolCalls += 1;
        yield {
          type: "tool-call",
          toolCallId: part.toolCallId as string,
          toolName: part.toolName as string,
          source: sourceByName?.get(part.toolName as string),
          ...(inAppNames?.has(part.toolName as string) ? { inApp: true as const } : {}),
          args: part.input,
        };
        break;
      case "tool-result":
        yield {
          type: "tool-result",
          toolCallId: part.toolCallId as string,
          toolName: part.toolName as string,
          result: part.output,
        };
        break;
      case "tool-error":
        yield {
          type: "tool-result",
          toolCallId: part.toolCallId as string,
          toolName: part.toolName as string,
          result: failureReason(part.error),
          isError: true,
        };
        break;
      case "error":
        yield { type: "error", ...classifyError(part.error) };
        return; // own the terminal — no trailing done
      case "abort":
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return;
      case "tool-output-denied":
        // Only emitted if a tool sets the SDK's loop-level `needsApproval`, which
        // Markdraw does NOT (approval is the execute-wrapper in approval-policy.ts,
        // applied by the engine when ChatOptions.onApprovalRequest is set — see
        // the gating note in chat() for why native needsApproval is deferred).
        // Mapped defensively so a denial is never invisible if that ever changes.
        yield {
          type: "tool-result",
          toolCallId: part.toolCallId as string,
          toolName: part.toolName as string,
          result: { rejected: true },
          isError: true,
        };
        break;
      case "finish":
        usage = (part.usage ?? part.totalUsage) as typeof usage;
        // The last end counts.
        cutByLength = part.finishReason === "length";
        break;
      default:
        // Non-mapped parts (text-start/-end, reasoning-start/-end, tool-input-*,
        // file, step boundaries, raw, and tool-approval-request — unreachable as
        // long as approval stays in the execute-wrapper) are intentionally ignored.
        break;
    }
  }
  if (cutByLength) yield { type: "incomplete", reason: "length" };
  const usagePart = buildUsagePart(usage, toolCalls);
  if (usagePart) yield usagePart;
  yield {
    type: "done",
    usage: { inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 },
  };
}

/** Split completed text into ~3-token chunks (whitespace preserved) so the UI
 *  renders it with a live-typing feel even though the HTTP request was
 *  non-streaming. */
function chunkForTyping(text: string, perChunk = 3): string[] {
  const tokens = text.split(/(\s+)/).filter((t) => t.length > 0);
  const chunks: string[] = [];
  for (let i = 0; i < tokens.length; i += perChunk) {
    chunks.push(tokens.slice(i, i + perChunk).join(""));
  }
  return chunks.length > 0 ? chunks : [text];
}

function createProvider(
  resolved: ResolvedModel,
  getApiKey: CredentialResolver,
  opts?: AIEngineOptions,
): AIProvider {
  async function* chat(
    messages: AIMessage[],
    chatOpts?: ChatOptions,
  ): AsyncIterable<AIStreamPart> {
    // The HTTP request is NON-streaming: the Tauri HTTP plugin (used to dodge
    // the WKWebView CORS wall) doesn't surface SSE incrementally. We fetch the
    // full completion, then re-emit it in small chunks for a live-typing feel.
    // When tools are supplied the SDK runs a multi-step tool-calling loop; the
    // tool activity is told while the loop runs, the final text after it.
    let text: string;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    // Buffered-path reasoning/source parts, emitted before the answer text.
    // A completion nudge appends its own reasoning/sources here too.
    const bufferedReasoning: string[] = [];
    const bufferedSources: SourcePart[] = [];
    let incompleteReason: "empty" | "pending" | "length" | undefined;
    // Structural type for the slice of StepResult we read — keeps the SDK out
    // of the contract while staying assignable from `result.steps`.
    type ToolStep = {
      toolCalls: ReadonlyArray<{ toolCallId: string; toolName: string; input: unknown }>;
      /** Holds, among others, a `tool-error` for each call that failed. */
      content: ReadonlyArray<{ type: string }>;
    };
    type ToolErrorPart = { toolCallId: string; toolName: string; input: unknown; error: unknown };
    let steps: ReadonlyArray<ToolStep> = [];
    // Tool activity of the buffered path, as it happens: a call when its tool
    // starts, a result when it ends. The person decides on a call while the
    // run is still open, and a run that is stopped must leave what it did.
    const live = createLiveParts();
    const callPart = (toolCallId: string, toolName: string, args: unknown): AIStreamPart => ({
      type: "tool-call",
      toolCallId,
      toolName,
      source: sourceByName.get(toolName),
      ...(inAppNames.has(toolName) ? { inApp: true as const } : {}),
      args,
    });
    const resultPart = (
      toolCallId: string,
      toolName: string,
      result: unknown,
      isError?: true,
    ): AIStreamPart => ({
      type: "tool-result",
      toolCallId,
      toolName,
      result,
      ...(isError ? { isError } : {}),
    });
    // The ids told in the step that runs now. Not in the whole run: some
    // providers number the calls of each step from the start.
    const toldInStep = new Set<string>();
    /** What the tools of this step threw. */
    const thrownInStep: unknown[] = [];
    /** The id that both parts of a call carry: the provider's, or another one
     *  when a call of this step has it already, so that they stay apart. */
    const ownId = (toolCallId: string): string => {
      let id = toolCallId;
      for (let n = 2; toldInStep.has(id); n += 1) id = `${toolCallId}#${n}`;
      toldInStep.add(id);
      return id;
    };
    /** Tells what a finished step holds and no execution told. */
    const settleStep = (step: ToolStep): void => {
      const known = new Set(toldInStep);
      for (const part of step.content) {
        if (part.type !== "tool-error") continue;
        const failed = part as unknown as ToolErrorPart;
        const thrown = thrownInStep.indexOf(failed.error);
        if (thrown >= 0) {
          thrownInStep.splice(thrown, 1);
          continue;
        }
        // The SDK refused this call (unknown tool, broken input): it never ran.
        known.add(failed.toolCallId);
        const id = ownId(failed.toolCallId);
        live.push(callPart(id, failed.toolName, failed.input));
        live.push(resultPart(id, failed.toolName, failureReason(failed.error), true));
      }
      for (const call of step.toolCalls) {
        if (known.has(call.toolCallId)) continue;
        live.push(callPart(ownId(call.toolCallId), call.toolName, call.input));
      }
      toldInStep.clear();
      thrownInStep.length = 0;
    };
    const toolList = chatOpts?.tools ?? [];
    const sourceByName = new Map(toolList.map((t) => [t.name, t.source]));
    // The last tool of a name is the one that runs (`Object.fromEntries`
    // below), so it is also the one that says whose the name is.
    const lastByName = new Map(toolList.map((t) => [t.name, t]));
    const inAppNames = new Set(
      [...lastByName.values()].filter((t) => t.inApp === true).map((t) => t.name),
    );
    // Engine-level human-in-the-loop (DJA F3): when the host supplies
    // `onApprovalRequest`, the engine gates every prompt-tier tool itself via
    // the same pure `withApproval` wrapper hosts used to apply — auto-tier
    // tools pass through untouched and a denial resolves to the model-visible
    // `{ rejected: true, error }` result the chat UI already renders. Without
    // the callback, tools run exactly as given (hosts that still pre-wrap keep
    // today's behavior; no double-gating).
    //
    // Why not the SDK's native tool approval flow:
    // generateText/streamText HALT the loop with a `tool-approval-request`
    // content part; execution resumes only when the caller appends a tool
    // message carrying a `tool-approval-response` part and issues a NEW
    // generate call (the UI-side `lastAssistantMessageIsCompleteWithApproval
    // Responses` helper exists precisely to drive that resubmission). Our
    // `AIProvider.chat` is a single-call contract over plain-text AIMessages —
    // approval parts cannot round-trip through the host history — and a native
    // denial surfaces as `tool-output-denied` instead of the `{ rejected }`
    // result shape the chat store expects. The in-execute gate is the smaller
    // correct step until the contract carries structured history.
    // The time that a person takes to decide is not silence of the model.
    const pause = createInactivityPause();
    const askPerson = chatOpts?.onApprovalRequest;
    const onApprovalRequest = askPerson
      ? (req: ToolApprovalRequest) => pause.during(() => askPerson(req))
      : undefined;
    const gatedTools = onApprovalRequest
      ? toolList.map((t) => withApproval(t, onApprovalRequest))
      : toolList;
    // Compaction: cap the history BEFORE the provider call, dropping the
    // oldest messages at a boundary that never splits a tool call from its
    // result (and pinning leading system messages). See MAX_CONTEXT_MESSAGES
    // for why the budget is a message count.
    const history = compactMessages(messages, MAX_CONTEXT_MESSAGES);
    const historyInstructions = history
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const instructions = [chatOpts?.system, historyInstructions].filter(Boolean).join("\n\n");
    const modelMessages = history
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));
    try {
      const apiKey = await getApiKey();
      const model = await buildModel(resolved, apiKey, opts?.fetch, opts?.userAgent);
      const ai = await import("ai");
      const tools = gatedTools.length
        ? Object.fromEntries(
            gatedTools.map((t) => [
              t.name,
              ai.dynamicTool({
                description: t.description ?? "",
                inputSchema: ai.jsonSchema(t.inputSchema as Parameters<typeof ai.jsonSchema>[0]),
                execute: async (
                  args: unknown,
                  { abortSignal, toolCallId }: { abortSignal?: AbortSignal; toolCallId: string },
                ) => {
                  const run = async () =>
                    capToolResult(await t.execute(args, { signal: abortSignal }));
                  // The stream of the SDK tells the calls by itself.
                  if (opts?.streaming) return run();
                  const id = ownId(toolCallId);
                  live.push(callPart(id, t.name, args));
                  try {
                    const result = await run();
                    live.push(resultPart(id, t.name, result));
                    return result;
                  } catch (e) {
                    thrownInStep.push(e);
                    live.push(resultPart(id, t.name, failureReason(e), true));
                    throw e;
                  }
                },
              }),
            ]),
          )
        : undefined;
      const providerOptions = reasoningProviderOptions(
        resolved.provider.kind,
        opts?.reasoningEffort,
      );
      // OpenCode Go refuses chat requests without a stable per-conversation
      // session id. Put it on the call (both generateText and streamText) —
      // never on the provider object — so other providers are untouched.
      const goHeaders = isOpenCodeGoBaseURL(resolved.provider.options?.baseURL)
        ? {
            "x-opencode-session": chatOpts?.sessionId || crypto.randomUUID(),
            ...(opts?.userAgent ? { "User-Agent": opts.userAgent } : {}),
          }
        : undefined;
      const maxSteps = Math.max(1, chatOpts?.maxSteps ?? DEFAULT_MAX_STEPS);
      const common = {
        model,
        ...(instructions ? { instructions } : {}),
        ...(goHeaders ? { headers: goHeaders } : {}),
        messages: modelMessages,
        ...(chatOpts?.signal ? { abortSignal: chatOpts.signal } : {}),
        ...(chatOpts?.temperature != null ? { temperature: chatOpts.temperature } : {}),
        ...(tools
          ? {
              tools,
              stopWhen: ai.isStepCount(maxSteps),
              // The last step of the budget may not call tools: without this a
              // run that spends every step on tool calls ends with no answer,
              // and the user has to send another message to get one.
              // Two rules share prepareStep; the final-step rule wins when
              // both apply (it is checked first). The per-tool rule counts
              // calls by tool name over the finished steps: a spent tool
              // leaves activeTools, and when none is left the step runs
              // like the final step (toolChoice "none", tools defined —
              // never activeTools: [], which Anthropic rejects once the
              // history holds tool_use parts).
              prepareStep: ({
                stepNumber,
                steps,
              }: {
                stepNumber: number;
                steps: ReadonlyArray<{
                  toolCalls: ReadonlyArray<{ toolName: string }>;
                }>;
              }) => {
                if (stepNumber >= maxSteps - 1) {
                  return {
                    toolChoice: "none" as const,
                    instructions: [instructions, FINAL_STEP_INSTRUCTION]
                      .filter(Boolean)
                      .join("\n\n"),
                  };
                }
                const allNames = gatedTools.map((t) => t.name);
                const active = activeToolsAfterLimits(allNames, steps, chatOpts?.toolCallLimits);
                if (active.length === allNames.length) return undefined;
                if (active.length > 0) return { activeTools: active };
                return {
                  toolChoice: "none" as const,
                  instructions: [instructions, TOOL_LIMIT_INSTRUCTION]
                    .filter(Boolean)
                    .join("\n\n"),
                };
              },
            }
          : {}),
        ...(providerOptions ? { providerOptions } : {}),
      };

      // Streaming path (opt-in): real incremental deltas via `stream`,
      // smoothed to word boundaries. `mapFullStream` owns the terminal. If the
      // injected fetch doesn't surface SSE incrementally (the A0 question),
      // smoothStream still yields a typing feel; if it hangs, the default
      // buffered path below is the kill-switch.
      if (opts?.streaming) {
        // The run gets its own AbortController: the inactivity timer aborts
        // it (and withInactivityTimeout clears its timer on done, error,
        // abort and before the nudge). A user abort is forwarded into the
        // same controller so the SDK sees one signal.
        const controller = new AbortController();
        const userSignal = chatOpts?.signal;
        const forwardAbort = () => controller.abort();
        if (userSignal) {
          if (userSignal.aborted) controller.abort();
          else userSignal.addEventListener("abort", forwardAbort, { once: true });
        }
        let timedOut = false;
        const inactivityMs = streamInactivityMs(opts);
        try {
          const result = ai.streamText({
            ...common,
            abortSignal: controller.signal,
            experimental_transform: ai.smoothStream({ chunking: "word" }),
          });
          let mainText = "";
          let mainToolCalls = 0;
          let mainUsage: { inputTokens?: number; outputTokens?: number } | undefined;
          let mainDone = false;
          let terminalError = false;
          // Told below, just before `usage`, with what the nudge came to.
          let mainCut = false;
          const mapped = mapFullStream(
            result.stream as AsyncIterable<FullStreamPart>,
            sourceByName,
            inAppNames,
          );
          const onTimeout = (): void => {
            timedOut = true;
            controller.abort();
          };
          for await (const part of withInactivityTimeout(mapped, inactivityMs, onTimeout, pause)) {
            if (part.type === "usage") {
              mainUsage = part;
              continue;
            }
            if (part.type === "incomplete") {
              if (part.reason === "length") mainCut = true;
              continue;
            }
            if (part.type === "done") {
              mainDone = true;
              break;
            }
            if (part.type === "text-delta") mainText += part.text;
            if (part.type === "tool-call") mainToolCalls += 1;
            yield part;
            if (part.type === "error") {
              terminalError = true;
              break;
            }
          }
          if (timedOut) {
            yield userSignal?.aborted
              ? { type: "error", code: "aborted", message: "Request aborted" }
              : { type: "error", code: "network", message: STREAM_INACTIVITY_MESSAGE };
            return;
          }
          if (terminalError || !mainDone) return;

          // Completion nudge: the run called tools but ended empty or with
          // a promise. One extra call continues from the run's response
          // messages with toolChoice "none"; its text streams like the
          // main run's. Usage sums both calls. A run cut by the size limit
          // gets no nudge: it is neither empty nor a promise.
          let nudgeUsage: { inputTokens?: number; outputTokens?: number } | undefined;
          const outcome = classifyCompletion(mainText, mainToolCalls > 0);
          if (
            (outcome === "empty" || outcome === "pending") &&
            mainToolCalls > 0 &&
            !mainCut &&
            !controller.signal.aborted
          ) {
            // The compacted messages the main call sent, followed by the
            // accumulated response messages of the whole run (all steps) —
            // not `result.response.messages`, which is the last step only
            // and would drop the tool calls/results the nudge must see.
            // Spread, never push: `modelMessages` belongs to the main call.
            const responseMessages = await result.responseMessages;
            const nudgeInstructions = [instructions, NUDGE_INSTRUCTION].filter(Boolean).join("\n\n");
            const nudgeResult = ai.streamText({
              model,
              messages: [...modelMessages, ...responseMessages.filter(saysSomething)],
              ...(nudgeInstructions ? { instructions: nudgeInstructions } : {}),
              ...(goHeaders ? { headers: goHeaders } : {}),
              ...(tools ? { tools, toolChoice: "none" as const } : {}),
              ...(chatOpts?.temperature != null ? { temperature: chatOpts.temperature } : {}),
              ...(providerOptions ? { providerOptions } : {}),
              abortSignal: controller.signal,
              experimental_transform: ai.smoothStream({ chunking: "word" }),
            });
            let nudgeText = "";
            let nudgeTerminalError = false;
            let nudgeDone = false;
            let nudgeCut = false;
            const nudgeMapped = mapFullStream(
              nudgeResult.stream as AsyncIterable<FullStreamPart>,
              sourceByName,
              inAppNames,
            );
            for await (const part of withInactivityTimeout(
              nudgeMapped,
              inactivityMs,
              onTimeout,
              pause,
            )) {
              if (part.type === "usage") {
                nudgeUsage = part;
                continue;
              }
              if (part.type === "incomplete") {
                if (part.reason === "length") nudgeCut = true;
                continue;
              }
              if (part.type === "done") {
                nudgeDone = true;
                break;
              }
              if (part.type === "text-delta") nudgeText += part.text;
              yield part;
              if (part.type === "error") {
                nudgeTerminalError = true;
                break;
              }
            }
            if (timedOut) {
              yield userSignal?.aborted
                ? { type: "error", code: "aborted", message: "Request aborted" }
                : { type: "error", code: "network", message: STREAM_INACTIVITY_MESSAGE };
              return;
            }
            if (nudgeTerminalError || !nudgeDone) return;
            const nudgeOutcome = classifyCompletion(nudgeText, true);
            if (nudgeOutcome === "empty" || nudgeOutcome === "pending") {
              incompleteReason = nudgeOutcome;
            }
            if (nudgeCut) incompleteReason = "length";
          }
          if (mainCut) incompleteReason = "length";
          if (incompleteReason) yield { type: "incomplete", reason: incompleteReason };
          const totalUsage = sumUsage(mainUsage, nudgeUsage);
          const usagePart = buildUsagePart(totalUsage, mainToolCalls);
          if (usagePart) yield usagePart;
          yield {
            type: "done",
            usage: {
              inputTokens: totalUsage?.inputTokens ?? 0,
              outputTokens: totalUsage?.outputTokens ?? 0,
            },
          };
        } finally {
          userSignal?.removeEventListener("abort", forwardAbort);
        }
        return;
      }

      const result = yield* live.during(
        ai.generateText({ ...common, onStepFinish: (step: ToolStep) => settleStep(step) }),
      );
      text = result.text;
      // AI SDK v7 reports total run usage across every step in `usage`.
      usage = result.usage;
      steps = result.steps;
      const mainCut = result.finishReason === "length";
      if (result.reasoningText) bufferedReasoning.push(result.reasoningText);
      bufferedSources.push(...sourcePartsFrom(result.sources));
      // Completion nudge: a run that called tools but ended empty or with
      // a promise gets ONE extra call continuing from the run's response
      // messages, tools defined but toolChoice "none". Its text becomes
      // the answer; usage sums both calls. A model that ignores
      // toolChoice "none" here throws the same violation as the final
      // step — the outer catch turns it into the readable error. A run
      // cut by the size limit gets no nudge: it is neither empty nor a
      // promise.
      const ranTools = steps.some((step) => step.toolCalls.length > 0);
      const outcome = classifyCompletion(text, ranTools);
      if (
        (outcome === "empty" || outcome === "pending") &&
        ranTools &&
        tools &&
        !mainCut &&
        !chatOpts?.signal?.aborted
      ) {
        const nudgeInstructions = [instructions, NUDGE_INSTRUCTION].filter(Boolean).join("\n\n");
        const nudge = await ai.generateText({
          model,
          // The compacted messages the main call sent, followed by the
          // response messages accumulated over the whole run;
          // `result.response.messages` is the last step only and would
          // drop the tool context. Spread, never push: `modelMessages`
          // belongs to the main call.
          messages: [...modelMessages, ...result.responseMessages.filter(saysSomething)],
          tools,
          toolChoice: "none" as const,
          ...(nudgeInstructions ? { instructions: nudgeInstructions } : {}),
          ...(goHeaders ? { headers: goHeaders } : {}),
          ...(chatOpts?.signal ? { abortSignal: chatOpts.signal } : {}),
          ...(chatOpts?.temperature != null ? { temperature: chatOpts.temperature } : {}),
          ...(providerOptions ? { providerOptions } : {}),
        });
        text = nudge.text;
        usage = sumUsage(usage, nudge.usage);
        if (nudge.reasoningText) bufferedReasoning.push(nudge.reasoningText);
        bufferedSources.push(...sourcePartsFrom(nudge.sources));
        const nudgeOutcome = classifyCompletion(text, true);
        if (nudgeOutcome === "empty" || nudgeOutcome === "pending") {
          incompleteReason = nudgeOutcome;
        }
        if (nudge.finishReason === "length") incompleteReason = "length";
      }
      if (mainCut) incompleteReason = "length";
    } catch (e) {
      // A Stop, a lost connection, or a model that calls a tool on the final,
      // tool-less step makes the SDK throw. What the tools did before it was
      // already told, so only the error is left to say.
      yield { type: "error", ...classifyError(e) };
      return;
    }

    for (const reasoning of bufferedReasoning) {
      for (const chunk of chunkForTyping(reasoning)) {
        if (chatOpts?.signal?.aborted) {
          yield { type: "error", code: "aborted", message: "Request aborted" };
          return;
        }
        yield { type: "reasoning-delta", text: chunk };
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    for (const source of bufferedSources) {
      yield source;
    }

    for (const chunk of chunkForTyping(text)) {
      if (chatOpts?.signal?.aborted) {
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return;
      }
      yield { type: "text-delta", text: chunk };
      await new Promise((r) => setTimeout(r, 10));
    }
    if (incompleteReason) yield { type: "incomplete", reason: incompleteReason };
    const usagePart = buildUsagePart(
      usage,
      steps.reduce((n, step) => n + step.toolCalls.length, 0),
    );
    if (usagePart) yield usagePart;
    yield {
      type: "done",
      usage: {
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
      },
    };
  }

  async function complete(prompt: string, completeOpts?: CompleteOptions): Promise<string> {
    let out = "";
    for await (const part of chat([{ role: "user", content: prompt }], completeOpts)) {
      if (part.type === "text-delta") out += part.text;
    }
    return out;
  }

  async function embed(text: string | string[]): Promise<number[][]> {
    const inputs = Array.isArray(text) ? text : [text];
    if (inputs.length === 0) return [];
    const apiKey = await getApiKey();
    const model = await buildEmbeddingModel(resolved, apiKey, opts?.fetch);
    const ai = await import("ai");
    const { embeddings } = await ai.embedMany({ model, values: inputs });
    return embeddings;
  }

  return { chat, complete, embed };
}

export const aiSdkEngine: AIEngine = { id: "ai-sdk", createProvider };
