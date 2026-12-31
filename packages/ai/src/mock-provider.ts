// A canned AIProvider used throughout M1 so every AI surface (sidebar chat,
// inline overlay, diagram-from-text) can be built and tested before any real
// engine, API key, or network exists. It emits the EXACT stream shape the real
// adapters will (`text-delta`* then a terminal `done`, or `error` on abort), so
// UI built against it doesn't break when a real engine is swapped in (DJA-11F).
//
// Scripted DEV markers (e2e walkthroughs): without a marker, behavior and
// output are byte-identical to the plain canned reply. Markers are read from
// the LAST user message only, and only from the text the user typed there:
// the host prepends a context preamble (attached-document `<context>`
// blocks and/or an `[Agent skills]` block, see typedUserText below) and
// marker text inside that injected preamble must never fire:
//   - `#mock-tool <toolName> <json-args>` — issue that tool call through the
//     same execution path a real provider uses: the tool is looked up in
//     `ChatOptions.tools`, gated via `withApproval` when the host supplied
//     `ChatOptions.onApprovalRequest` (prompt-tier tools ask first, exactly
//     like engines/ai-sdk.ts), then executed for real. Several markers run
//     in order; a short summary text follows. Invalid JSON / unknown tool /
//     a throwing tool yield an error `tool-result`, never a crash.
//   - `#mock-error` — stream the first text chunk, then end the turn with a
//     non-abort `error` part (the UI error banner + Retry). `retryLast()`
//     re-runs the same message, so a retry also fails; intended.
//   - `#mock-cut` — stream the first text chunk, then end the turn like a
//     model that hit its reply size limit: `incomplete` with `"length"`,
//     `usage` and `done` (the UI "cut" mark + Regenerate). Same rules as
//     `#mock-error`; the error marker still wins over it.
//   - Plan mode (system prompt contains "You are in PLAN mode", the prompt
//     create-app-state sends with no tools): stream a structured Markdown
//     plan as text — the chat store accumulates it and `onPlanComplete`
//     saves it as the plan artifact via savePlanArtifact.

import type {
  AIMessage,
  AIProvider,
  AIStreamPart,
  AITool,
  ChatOptions,
  CompleteOptions,
} from "./types.ts";
import { NotSupportedError } from "./types.ts";
import { withApproval } from "./approval-policy.ts";

export interface MockProviderOptions {
  /** Produce the reply text from the conversation. Defaults to a fixed notice. */
  reply?: (messages: AIMessage[]) => string;
  /** Delay between chunks (ms) to simulate streaming. 0 for instant (tests). */
  chunkDelayMs?: number;
  /** Whitespace-delimited tokens per emitted chunk. */
  chunkSize?: number;
}

const DEFAULT_REPLY =
  "This is a mock AI response. Configure a provider in Settings to get live answers.";

const MOCK_TOOL_MARKER = "#mock-tool";
const MOCK_ERROR_MARKER = "#mock-error";
const MOCK_CUT_MARKER = "#mock-cut";
/** Prefix of the PLAN_SYSTEM_PROMPT create-app-state sends in Plan mode
 *  (packages/ui/src/composables/create-app-state.ts). */
const PLAN_SYSTEM_MARKER = "You are in PLAN mode";
const CONTEXT_BLOCK_OPEN = "<context";
const CONTEXT_BLOCK_CLOSE = "</context>";
const SKILL_CONTEXT_OPEN = "[Agent skills]";
const SKILL_CONTEXT_CLOSE = "[/Agent skills]";
/** Header `buildContextPreamble` (packages/ui/src/composables/ai-context.ts)
 *  puts before the attached-document blocks. */
const ATTACHED_CONTEXT_HEADER =
  "The user attached the following context — use it when relevant:";

/** End (exclusive) of the LAST `close` tag that can end an injected block:
 *  the host joins preamble and typed text with exactly `\n\n`, so a real
 *  block close is followed by `\n\n` or end-of-text. Returns -1 when the
 *  tag never occurs. */
function lastInjectedBlockEnd(text: string, close: string): number {
  let from = text.length;
  for (;;) {
    const idx = text.lastIndexOf(close, from);
    if (idx === -1) return -1;
    const end = idx + close.length;
    if (end === text.length || text.startsWith("\n\n", end)) return end;
    from = idx - 1;
  }
}

/** The text the user actually typed in a host-composed last user message.
 *  The store sends `${preamble}\n\n${typed}` (create-ai-chat-store.ts) and
 *  the preamble is `[skillContext, attachedContext]` joined by `\n\n`
 *  (create-app-state.ts): an `[Agent skills]…[/Agent skills]` block and/or
 *  the attached header plus `<context …>…</context>` blocks carrying
 *  document contents. When the message starts with that preamble, typed
 *  text is everything after the LAST injected-block close — taking the
 *  last close (not the first) means marker text in a document that itself
 *  contains a fake `</context>` stays inside the stripped preamble.
 *  Without a recognized preamble prefix, injected blocks embedded before
 *  the first marker-ish token are stripped the same way, while anything
 *  from the first marker on (e.g. a `<context>` literal inside tool JSON
 *  args) is left untouched. */
function typedUserText(text: string): string {
  if (
    text.startsWith(ATTACHED_CONTEXT_HEADER) ||
    text.startsWith(SKILL_CONTEXT_OPEN) ||
    text.startsWith(CONTEXT_BLOCK_OPEN)
  ) {
    const end = Math.max(
      lastInjectedBlockEnd(text, CONTEXT_BLOCK_CLOSE),
      lastInjectedBlockEnd(text, SKILL_CONTEXT_CLOSE),
    );
    if (end !== -1) return text.slice(end).replace(/^\n\n/, "");
    // Header-like text with no injected block to strip: fall through.
  }
  const firstMarker = text.indexOf("#mock-");
  const head = firstMarker === -1 ? text : text.slice(0, firstMarker);
  const tail = firstMarker === -1 ? "" : text.slice(firstMarker);
  const strippedHead = head
    .replace(/<context\b[^>]*>[\s\S]*?<\/context>/g, "")
    .replace(/\[Agent skills\][\s\S]*?\[\/Agent skills\]/g, "");
  return strippedHead + tail;
}

/** Split into chunks of `perChunk` tokens, preserving the original whitespace so
 *  newlines (e.g. in a generated mermaid block) survive the streaming. */
function chunkText(text: string, perChunk: number): string[] {
  const tokens = text.split(/(\s+)/).filter((t) => t.length > 0);
  const chunks: string[] = [];
  for (let i = 0; i < tokens.length; i += perChunk) {
    chunks.push(tokens.slice(i, i + perChunk).join(""));
  }
  return chunks.length > 0 ? chunks : [text];
}

interface MockToolMarker {
  toolName: string;
  args: unknown;
  /** Raw args text, shown as the tool-call args when JSON parsing failed. */
  rawArgs: string;
  /** Set when the marker itself is malformed (missing name / invalid JSON). */
  argsError?: string;
  /** [start, end) span of the raw args in the scanned text, so a
   *  `#mock-error` inside the args JSON is not mistaken for the marker. */
  argsSpan: readonly [number, number];
}

/** Extract the balanced `{...}`/`[...]` starting at `start` (string-aware).
 *  Returns the end index (exclusive), or -1 when it never closes. */
function balancedJsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Parse every `#mock-tool <toolName> <json-args>` marker, in order. The
 *  JSON args may contain whitespace, so an object/array is consumed as one
 *  balanced span; anything else is parsed as a single JSON token. Malformed
 *  markers are returned with `argsError` instead of throwing. */
function parseMockToolMarkers(text: string): MockToolMarker[] {
  const markers: MockToolMarker[] = [];
  let from = 0;
  for (;;) {
    const idx = text.indexOf(MOCK_TOOL_MARKER, from);
    if (idx === -1) return markers;
    const afterMarker = idx + MOCK_TOOL_MARKER.length;
    // `#mock-tools` (or similar) is not a marker.
    if (afterMarker < text.length && !/\s/.test(text[afterMarker])) {
      from = afterMarker;
      continue;
    }
    const rest = text.slice(afterMarker);
    const nameMatch = rest.match(/^\s+(\S+)/);
    if (!nameMatch) {
      markers.push({
        toolName: "",
        args: null,
        rawArgs: "",
        argsError: "Missing tool name after #mock-tool",
        argsSpan: [idx, afterMarker],
      });
      return markers;
    }
    const toolName = nameMatch[1];
    let cursor = afterMarker + nameMatch[0].length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (cursor >= text.length) {
      markers.push({
        toolName,
        args: null,
        rawArgs: "",
        argsError: `Missing JSON args for "${toolName}"`,
        argsSpan: [cursor, cursor],
      });
      return markers;
    }
    const first = text[cursor];
    if (first === "{" || first === "[") {
      const end = balancedJsonEnd(text, cursor);
      const rawArgs = end === -1 ? text.slice(cursor) : text.slice(cursor, end);
      try {
        if (end === -1) throw new Error("unterminated JSON args");
        markers.push({
          toolName,
          args: JSON.parse(rawArgs) as unknown,
          rawArgs,
          argsSpan: [cursor, end],
        });
      } catch (e) {
        markers.push({
          toolName,
          args: rawArgs,
          rawArgs,
          argsError: `Invalid JSON args for "${toolName}": ${e instanceof Error ? e.message : String(e)}`,
          argsSpan: [cursor, end === -1 ? text.length : end],
        });
      }
      from = end === -1 ? text.length : end;
      continue;
    }
    // Bare JSON token (string/number/boolean/null) up to the next whitespace.
    const token = text.slice(cursor).match(/^\S+/)?.[0] ?? "";
    try {
      markers.push({
        toolName,
        args: JSON.parse(token) as unknown,
        rawArgs: token,
        argsSpan: [cursor, cursor + token.length],
      });
    } catch (e) {
      markers.push({
        toolName,
        args: token,
        rawArgs: token,
        argsError: `Invalid JSON args for "${toolName}": ${e instanceof Error ? e.message : String(e)}`,
        argsSpan: [cursor, cursor + token.length],
      });
    }
    from = cursor + token.length;
  }
}

/** Whether the typed text carries a real marker of this exact name: the same
 *  word-boundary discipline as `#mock-tool` (`#mock-errors`,
 *  `#mock-error-handler`, `#mock-cutoff` do not count — the next char must
 *  not be a word char or `-`), and occurrences inside a `#mock-tool` args
 *  span (e.g. a file content about the mock itself) do not count either. */
function hasMockMarker(
  text: string,
  markers: readonly MockToolMarker[],
  marker: string,
): boolean {
  let from = 0;
  for (;;) {
    const idx = text.indexOf(marker, from);
    if (idx === -1) return false;
    const after = idx + marker.length;
    const next = text[after];
    const insideToolArgs = markers.some(
      (m) => idx >= m.argsSpan[0] && idx < m.argsSpan[1],
    );
    if (!insideToolArgs && (next === undefined || !/[\w-]/.test(next))) return true;
    from = after;
  }
}

/** A tool result counts as succeeded unless it errored, was denied by the
 *  approval gate, or the tool itself reported a `status: "error"` payload
 *  (the shape in-process app tools return). */
function toolSucceeded(result: unknown, isError: boolean): boolean {
  if (isError) return false;
  if (typeof result === "object" && result !== null) {
    const r = result as Record<string, unknown>;
    if (r.rejected === true || r.status === "error") return false;
  }
  return true;
}

/** The structured Markdown plan streamed in Plan mode: the chat store's
 *  accumulated text is what `onPlanComplete` persists as the artifact. */
function planText(request: string): string {
  const goal = request.replace(/\s+/g, " ").trim().slice(0, 240) || "Implement the requested change";
  return [
    "# Plan",
    "",
    `Goal: ${goal}`,
    "",
    "## Steps",
    "1. Review the current implementation and attached context.",
    "2. Implement the change.",
    "3. Verify with the project's tests and typecheck.",
    "",
    "## Files to touch",
    "- Files identified during implementation.",
    "",
    "## Risks",
    "- Scope changes during implementation.",
    "",
  ].join("\n");
}

export function createMockProvider(opts: MockProviderOptions = {}): AIProvider {
  const chunkSize = opts.chunkSize ?? 3;
  const delay = opts.chunkDelayMs ?? 12;

  async function* streamChunks(
    text: string,
    signal?: AbortSignal,
    maxChunks?: number,
  ): AsyncGenerator<AIStreamPart, boolean> {
    const chunks = chunkText(text, chunkSize).slice(0, maxChunks);
    for (const chunk of chunks) {
      if (signal?.aborted) {
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return false;
      }
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      yield { type: "text-delta", text: chunk };
    }
    return true;
  }

  async function* chat(
    messages: AIMessage[],
    options?: ChatOptions,
  ): AsyncIterable<AIStreamPart> {
    const signal = options?.signal;
    if (signal?.aborted) {
      yield { type: "error", code: "aborted", message: "Request aborted" };
      return;
    }

    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    // Markers (and the plan goal) are read only from the text the user
    // typed — never from the host-injected context preamble that precedes
    // it in the composed message (see typedUserText).
    const typedText = typedUserText(lastUser?.content ?? "");
    const isPlan = options?.system?.includes(PLAN_SYSTEM_MARKER) ?? false;
    const baseText = opts.reply
      ? opts.reply(messages)
      : isPlan
        ? planText(typedText)
        : DEFAULT_REPLY;
    const markers = parseMockToolMarkers(typedText);

    // #mock-error: first chunk, then a non-abort error. Wins over the other
    // markers — the turn fails before any tool runs or plan completes.
    if (hasMockMarker(typedText, markers, MOCK_ERROR_MARKER)) {
      const completed = yield* streamChunks(baseText, signal, 1);
      if (!completed) return;
      yield {
        type: "error",
        code: "network",
        message: `Mock provider error (${MOCK_ERROR_MARKER})`,
      };
      return;
    }

    // #mock-cut: first chunk, then the reply is told cut by the model's size
    // limit — `incomplete` with "length", `usage` and `done`, the shape the
    // real engines emit on `finishReason: "length"`. Wins over the plan and
    // the tool markers, exactly like #mock-error; an error still wins over it.
    if (hasMockMarker(typedText, markers, MOCK_CUT_MARKER)) {
      const completed = yield* streamChunks(baseText, signal, 1);
      if (!completed) return;
      yield { type: "incomplete", reason: "length" };
      yield { type: "usage", inputTokens: 0, outputTokens: 0 };
      yield { type: "done", usage: { inputTokens: 0, outputTokens: 0 } };
      return;
    }

    // Plan mode runs tool-less in the real path (create-app-state sends no
    // tools), so the mock just streams the plan text; the host accumulates
    // it and persists the artifact. Tool markers are ignored here.
    if (isPlan) {
      const completed = yield* streamChunks(baseText, signal);
      if (!completed) return;
      yield { type: "done", usage: { inputTokens: 0, outputTokens: 0 } };
      return;
    }

    if (markers.length === 0) {
      const completed = yield* streamChunks(baseText, signal);
      if (!completed) return;
      yield { type: "done", usage: { inputTokens: 0, outputTokens: 0 } };
      return;
    }

    // Scripted tool calls through the real execution path: the same
    // `withApproval` gate the ai-sdk engine applies when the host supplies
    // `onApprovalRequest` (engines/ai-sdk.ts), then the tool itself runs.
    const tools = options?.tools ?? [];
    const onApprovalRequest = options?.onApprovalRequest;
    const summary: string[] = [];
    let toolCalls = 0;
    for (const marker of markers) {
      if (signal?.aborted) {
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return;
      }
      toolCalls += 1;
      const toolCallId = `mock-tool-call-${toolCalls}`;
      const tool: AITool | undefined = marker.toolName
        ? tools.find((t) => t.name === marker.toolName)
        : undefined;

      if (marker.argsError) {
        yield {
          type: "tool-call",
          toolCallId,
          toolName: marker.toolName,
          args: marker.rawArgs,
        };
        yield {
          type: "tool-result",
          toolCallId,
          toolName: marker.toolName,
          result: { error: marker.argsError },
          isError: true,
        };
        summary.push(`${marker.toolName || MOCK_TOOL_MARKER} failed`);
        continue;
      }
      if (!tool) {
        yield {
          type: "tool-call",
          toolCallId,
          toolName: marker.toolName,
          args: marker.args,
        };
        yield {
          type: "tool-result",
          toolCallId,
          toolName: marker.toolName,
          result: { error: `Unknown tool "${marker.toolName}"` },
          isError: true,
        };
        summary.push(`${marker.toolName} failed`);
        continue;
      }

      yield {
        type: "tool-call",
        toolCallId,
        toolName: tool.name,
        source: tool.source,
        ...(tool.inApp ? { inApp: true as const } : {}),
        args: marker.args,
      };
      // Recheck after the yield, before execute, for every approval tier:
      // a Stop that landed while the consumer processed the tool-call part
      // must not run the tool (auto-tier tools have no gate pre-check).
      if (signal?.aborted) {
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return;
      }
      const effective = onApprovalRequest ? withApproval(tool, onApprovalRequest) : tool;
      let result: unknown;
      let isError = false;
      try {
        result = await effective.execute(marker.args, { signal });
      } catch (e) {
        result = { error: e instanceof Error ? e.message : String(e) };
        isError = true;
      }
      yield {
        type: "tool-result",
        toolCallId,
        toolName: tool.name,
        result,
        ...(isError ? { isError: true as const } : {}),
      };
      // A Stop during the approval prompt / tool run wins: the gated execute
      // already refused the side effect, and the turn ends aborted.
      if (signal?.aborted) {
        yield { type: "error", code: "aborted", message: "Request aborted" };
        return;
      }
      summary.push(`${tool.name} ${toolSucceeded(result, isError) ? "succeeded" : "failed"}`);
    }

    yield { type: "usage", toolCalls };
    const completed = yield* streamChunks(
      `Ran mock tool calls: ${summary.join("; ")}.`,
      signal,
    );
    if (!completed) return;
    yield { type: "done", usage: { inputTokens: 0, outputTokens: 0 } };
  }

  async function complete(
    prompt: string,
    options?: CompleteOptions,
  ): Promise<string> {
    let out = "";
    for await (const part of chat([{ role: "user", content: prompt }], options)) {
      if (part.type === "text-delta") out += part.text;
    }
    return out;
  }

  return {
    chat,
    complete,
    embed(): Promise<number[][]> {
      return Promise.reject(new NotSupportedError("embed"));
    },
  };
}
