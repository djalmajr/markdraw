// A canned AIProvider used throughout M1 so every AI surface (sidebar chat,
// inline overlay, diagram-from-text) can be built and tested before any real
// engine, API key, or network exists. It emits the EXACT stream shape the real
// adapters will (`text-delta`* then a terminal `done`, or `error` on abort), so
// UI built against it doesn't break when a real engine is swapped in (DJA-11F).
//
// Scripted DEV markers (e2e walkthroughs): without a marker, behavior and
// output are byte-identical to the plain canned reply. Markers are read from
// the LAST user message only:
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
/** Prefix of the PLAN_SYSTEM_PROMPT create-app-state sends in Plan mode
 *  (packages/ui/src/composables/create-app-state.ts). */
const PLAN_SYSTEM_MARKER = "You are in PLAN mode";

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
      markers.push({ toolName: "", args: null, rawArgs: "", argsError: "Missing tool name after #mock-tool" });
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
      });
      return markers;
    }
    const first = text[cursor];
    if (first === "{" || first === "[") {
      const end = balancedJsonEnd(text, cursor);
      const rawArgs = end === -1 ? text.slice(cursor) : text.slice(cursor, end);
      try {
        if (end === -1) throw new Error("unterminated JSON args");
        markers.push({ toolName, args: JSON.parse(rawArgs) as unknown, rawArgs });
      } catch (e) {
        markers.push({
          toolName,
          args: rawArgs,
          rawArgs,
          argsError: `Invalid JSON args for "${toolName}": ${e instanceof Error ? e.message : String(e)}`,
        });
      }
      from = end === -1 ? text.length : end;
      continue;
    }
    // Bare JSON token (string/number/boolean/null) up to the next whitespace.
    const token = text.slice(cursor).match(/^\S+/)?.[0] ?? "";
    try {
      markers.push({ toolName, args: JSON.parse(token) as unknown, rawArgs: token });
    } catch (e) {
      markers.push({
        toolName,
        args: token,
        rawArgs: token,
        argsError: `Invalid JSON args for "${toolName}": ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    from = cursor + token.length;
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
    const lastUserText = lastUser?.content ?? "";
    const isPlan = options?.system?.includes(PLAN_SYSTEM_MARKER) ?? false;
    const baseText = opts.reply
      ? opts.reply(messages)
      : isPlan
        ? planText(lastUserText)
        : DEFAULT_REPLY;

    // #mock-error: first chunk, then a non-abort error. Wins over the other
    // markers — the turn fails before any tool runs or plan completes.
    if (lastUserText.includes(MOCK_ERROR_MARKER)) {
      const completed = yield* streamChunks(baseText, signal, 1);
      if (!completed) return;
      yield {
        type: "error",
        code: "network",
        message: `Mock provider error (${MOCK_ERROR_MARKER})`,
      };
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

    const markers = parseMockToolMarkers(lastUserText);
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
        args: marker.args,
      };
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
