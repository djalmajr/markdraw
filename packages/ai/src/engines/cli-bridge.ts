// CLI subscription engine — Claude Code / Codex via Rust-spawned local binaries.
// Parses JSONL stdout into AIStreamPart deltas; no API key or AI SDK involved.

import type {
  AIEngine,
  AIEngineOptions,
  CliHost,
  CliStreamEvent,
  CredentialResolver,
} from "../engine.ts";
import { CLI_REQUEST, type CliProviderKind } from "../cli-providers.ts";
import type { ResolvedModel } from "../resolve-model.ts";
import type {
  AIMessage,
  AIProvider,
  AIStreamPart,
  ChatOptions,
  CompleteOptions,
} from "../types.ts";
import { NotSupportedError } from "../types.ts";

function extractClaudeText(obj: Record<string, unknown>): string | null {
  if (obj.type === "stream_event") {
    const event = obj.event as Record<string, unknown> | undefined;
    if (event?.type === "content_block_delta") {
      const delta = event.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        return delta.text;
      }
    }
    return null;
  }
  if (obj.type === "assistant") {
    const message = obj.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) return null;
    const text = content
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("");
    return text || null;
  }
  return null;
}

function extractCodexText(obj: Record<string, unknown>): string | null {
  if (obj.type !== "item.completed") return null;
  const item = obj.item as Record<string, unknown> | undefined;
  if (item?.type === "agent_message" && typeof item.text === "string") {
    return item.text;
  }
  return null;
}

// Grok `--output-format streaming-json` emits one self-contained event per line.
// `{"type":"text","data":"chunk"}` carries an incremental chunk (not cumulative),
// `thought` is reasoning we skip, and `end` is metadata-only.
function extractGrokText(obj: Record<string, unknown>): string | null {
  if (obj.type === "text" && typeof obj.data === "string") {
    return obj.data;
  }
  return null;
}

function extractUsage(
  kind: CliProviderKind,
  obj: Record<string, unknown>,
): { inputTokens?: number; outputTokens?: number } | null {
  if (kind === "claude-cli" && obj.type === "result") {
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (!usage) return null;
    return {
      inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
      outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
    };
  }
  if (kind === "codex-cli" && obj.type === "turn.completed") {
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (!usage) return null;
    return {
      inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
      outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
    };
  }
  return null;
}

/** Why Claude Code says that a message, or the whole reply, stopped. A
 *  message of a helper agent (it has a `parent_tool_use_id`) says how the helper ended,
 *  not the reply. */
function extractStopReason(obj: Record<string, unknown>): string | null {
  if (obj.parent_tool_use_id) return null;
  const from = obj.type === "assistant" ? (obj.message as Record<string, unknown> | undefined) : obj.type === "result" ? obj : undefined;
  return typeof from?.stop_reason === "string" ? from.stop_reason : null;
}

function createCliProvider(
  kind: CliProviderKind,
  resolved: ResolvedModel,
  opts?: AIEngineOptions,
): AIProvider {
  if (!opts?.cliHost) {
    throw new Error("CLI host not configured — desktop must inject cliHost");
  }
  const host = opts.cliHost;

  async function* chat(
    messages: AIMessage[],
    chatOpts?: ChatOptions,
  ): AsyncIterable<AIStreamPart> {
    const signal = chatOpts?.signal;
    let emittedLen = 0;
    let codexAgentMessages = 0;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    // Only Claude Code says why a reply stopped, in the message and in the result
    // (https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage).
    let cutByLength = false;
    const queue: AIStreamPart[] = [];
    let done = false;
    let failed: AIStreamPart | null = null;
    let resolveWait: (() => void) | null = null;

    const wake = () => {
      resolveWait?.();
      resolveWait = null;
    };

    const onEvent = (event: CliStreamEvent) => {
      if (event.type === "line") {
        // Antigravity (`agy --print`) emits PLAIN TEXT, not JSON — each stdout
        // line is response text. Emit it verbatim (re-adding the stripped \n).
        if (kind === "antigravity-cli") {
          queue.push({ type: "text-delta", text: `${event.line}\n` });
          wake();
          return;
        }
        try {
          const obj = JSON.parse(event.line) as Record<string, unknown>;
          const text =
            kind === "claude-cli"
              ? extractClaudeText(obj)
              : kind === "codex-cli"
                ? extractCodexText(obj)
                : extractGrokText(obj);
          if (text) {
            // Claude's `assistant` events carry the full text-so-far, so we
            // diff against what we've emitted. Codex reports completed agent
            // messages, so separate multiple ones; Grok streams genuine
            // incremental chunks and stays verbatim.
            if (kind === "claude-cli") {
              const delta = text.slice(emittedLen);
              emittedLen = text.length;
              if (delta) queue.push({ type: "text-delta", text: delta });
            } else if (kind === "codex-cli") {
              const separator =
                codexAgentMessages > 0 && !/^\s/.test(text) ? "\n\n" : "";
              codexAgentMessages += 1;
              queue.push({ type: "text-delta", text: `${separator}${text}` });
            } else {
              queue.push({ type: "text-delta", text });
            }
          }
          const u = extractUsage(kind, obj);
          if (u) usage = u;
          const stopReason = kind === "claude-cli" ? extractStopReason(obj) : null;
          if (stopReason) cutByLength = stopReason === "max_tokens";
        } catch {
          // ignore non-JSON lines (hooks, stderr leakage)
        }
      } else if (event.type === "error") {
        failed = { type: "error", code: "unknown", message: event.message };
        done = true;
      } else if (event.type === "done") {
        done = true;
      }
      wake();
    };

    const run = host.streamChat(
      {
        provider: kind,
        model: resolved.modelId,
        system: chatOpts?.system,
        messages,
        pathOverride: opts?.cliPathOverride,
      },
      onEvent,
      signal,
    );

    run.catch((e: unknown) => {
      failed = {
        type: "error",
        code: signal?.aborted ? "aborted" : "unknown",
        message: e instanceof Error ? e.message : String(e),
      };
      done = true;
      wake();
    });

    while (!done || queue.length > 0) {
      while (queue.length > 0) {
        yield queue.shift()!;
      }
      if (done) break;
      await new Promise<void>((r) => {
        resolveWait = r;
      });
    }

    if (failed) {
      yield failed;
      return;
    }
    if (cutByLength) yield { type: "incomplete", reason: "length" };
    if (usage) {
      yield {
        type: "usage",
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      };
    }
    yield {
      type: "done",
      usage:
        usage?.inputTokens != null && usage?.outputTokens != null
          ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
          : undefined,
    };
  }

  async function complete(prompt: string, completeOpts?: CompleteOptions): Promise<string> {
    let text = "";
    for await (const part of chat([{ role: "user", content: prompt }], {
      system: completeOpts?.system,
      signal: completeOpts?.signal,
    })) {
      if (part.type === "text-delta") text += part.text;
      if (part.type === "error") throw new Error(part.message);
    }
    return text;
  }

  async function embed(): Promise<number[][]> {
    throw new NotSupportedError("embed");
  }

  return { chat, complete, embed, ...CLI_REQUEST };
}

export const claudeCliEngine: AIEngine = {
  id: "claude-cli",
  createProvider(resolved, _getApiKey: CredentialResolver, opts?: AIEngineOptions) {
    return createCliProvider("claude-cli", resolved, opts);
  },
};

export const codexCliEngine: AIEngine = {
  id: "codex-cli",
  createProvider(resolved, _getApiKey: CredentialResolver, opts?: AIEngineOptions) {
    return createCliProvider("codex-cli", resolved, opts);
  },
};

export const grokCliEngine: AIEngine = {
  id: "grok-cli",
  createProvider(resolved, _getApiKey: CredentialResolver, opts?: AIEngineOptions) {
    return createCliProvider("grok-cli", resolved, opts);
  },
};

export const antigravityCliEngine: AIEngine = {
  id: "antigravity-cli",
  createProvider(resolved, _getApiKey: CredentialResolver, opts?: AIEngineOptions) {
    return createCliProvider("antigravity-cli", resolved, opts);
  },
};

export type { CliHost, CliStreamEvent };
