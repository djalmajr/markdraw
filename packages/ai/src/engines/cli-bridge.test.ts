import { describe, expect, it } from "bun:test";
import { createProvider } from "../adapter.ts";
import type { CliStreamEvent } from "./cli-bridge.ts";
import {
  antigravityCliEngine,
  claudeCliEngine,
  codexCliEngine,
  grokCliEngine,
} from "./cli-bridge.ts";
import type { ResolvedModel } from "../resolve-model.ts";
import type { AIStreamPart } from "../types.ts";

const resolved: ResolvedModel = {
  id: "claude-sub/claude-sonnet-4-6",
  providerId: "claude-sub",
  modelId: "claude-sonnet-4-6",
  provider: {
    kind: "claude-cli",
    name: "Claude (subscription)",
    models: { "claude-sonnet-4-6": { name: "Claude Sonnet 4.6" } },
  },
  model: { name: "Claude Sonnet 4.6" },
};

describe("cli-bridge", () => {
  it("says what its request has not: no tools, and no cut of a long history (MRK-246)", async () => {
    for (const id of ["claude-cli", "codex-cli", "grok-cli", "antigravity-cli"] as const) {
      const requests: { messages: unknown[] }[] = [];
      const provider = createProvider(id, resolved, async () => undefined, {
        cliHost: {
          streamChat: async (request, onEvent) => {
            requests.push(request);
            onEvent({ type: "done" });
          },
        },
      });
      const messages = Array.from({ length: 301 }, () => ({ role: "user" as const, content: "x" }));
      const tools = [{ name: "a_tool", inputSchema: {}, execute: async () => null }];
      for await (const _ of provider.chat(messages, { tools })) { /* to its end */ }
      expect(requests).toHaveLength(1);
      expect(requests[0]!.messages).toHaveLength(301);
      expect(JSON.stringify(requests[0])).not.toContain("a_tool");
      expect(provider).toMatchObject({ ignoresTools: true, keepsWholeHistory: true });
    }
    const withKey = createProvider("ai-sdk", resolved, async () => undefined);
    expect(withKey.ignoresTools).toBeUndefined();
    expect(withKey.keepsWholeHistory).toBeUndefined();
  });

  it("parses Claude assistant JSONL into text deltas", async () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "text", text: "Hello" }],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    ];
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) {
            onEvent({ type: "line", line });
          }
          onEvent({ type: "done" });
        },
      },
    });

    const parts = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) {
      parts.push(part);
    }
    expect(parts.some((p) => p.type === "text-delta" && p.text === "Hello")).toBe(true);
    expect(parts.some((p) => p.type === "done")).toBe(true);
  });

  it("a reply cut by the size limit is told as one incomplete/length before usage and done", async () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "text", text: "cut here" }],
          stop_reason: "max_tokens",
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 4, output_tokens: 512 },
      }),
    ];
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });
    const parts: AIStreamPart[] = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) {
      parts.push(part);
    }
    expect(parts.some((p) => p.type === "text-delta" && p.text === "cut here")).toBe(true);
    const incIdx = parts.findIndex((p) => p.type === "incomplete");
    expect(parts[incIdx]).toEqual({ type: "incomplete", reason: "length" });
    expect(parts.filter((p) => p.type === "incomplete")).toHaveLength(1);
    expect(parts.slice(incIdx + 1).map((p) => p.type)).toEqual(["usage", "done"]);
  });

  it("a normal end_turn stays whole, and the LAST assistant message decides the reason", async () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "A" }], stop_reason: "max_tokens" },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "AB" }], stop_reason: "end_turn" },
      }),
      JSON.stringify({ type: "result", subtype: "success" }),
    ];
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });
    const parts: AIStreamPart[] = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) {
      parts.push(part);
    }
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a helper agent's message does not say how the reply ended", async () => {
    // The main reply ends whole; a subagent message (parent_tool_use_id)
    // that was cut arrives after it and must not flip the reply to cut.
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "AB" }], stop_reason: "end_turn" },
      }),
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: "toolu_helper",
        message: { content: [{ type: "text", text: "helper" }], stop_reason: "max_tokens" },
      }),
      JSON.stringify({ type: "result", subtype: "success" }),
    ];
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });
    const parts: AIStreamPart[] = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) parts.push(part);
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("a main message with a null parent_tool_use_id still says how the reply ended", async () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" },
      }),
      JSON.stringify({ type: "result", subtype: "success" }),
    ];
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });
    const parts: AIStreamPart[] = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) parts.push(part);
    expect(parts.filter((p) => p.type === "incomplete")).toEqual([{ type: "incomplete", reason: "length" }]);
  });

  it.each([
    ["the result says that it was cut, and the message says nothing", null, "max_tokens", true],
    ["the result says that the reply is whole, after a message that was cut", "max_tokens", "end_turn", false],
    ["the result says nothing: the message rules", "max_tokens", null, true],
  ])("%s", async (_, ofMessage, ofResult, cut) => {
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          const message = { content: [{ type: "text", text: "some words" }], stop_reason: ofMessage };
          onEvent({ type: "line", line: JSON.stringify({ type: "assistant", message }) });
          onEvent({ type: "line", line: JSON.stringify({ type: "result", subtype: "success", stop_reason: ofResult }) });
          onEvent({ type: "done" });
        },
      },
    });
    const parts: AIStreamPart[] = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) parts.push(part);
    expect(parts.filter((part) => part.type === "incomplete")).toEqual(cut ? [{ type: "incomplete", reason: "length" }] : []);
  });

  it("surfaces CLI transport errors", async () => {
    const provider = claudeCliEngine.createProvider(resolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          onEvent({ type: "error", message: "CLI exited" } satisfies CliStreamEvent);
        },
      },
    });
    const parts = [];
    for await (const part of provider.chat([{ role: "user", content: "hi" }])) {
      parts.push(part);
    }
    expect(parts.some((p) => p.type === "error" && p.message === "CLI exited")).toBe(true);
  });

  it("parses Grok streaming-json chunks into incremental text deltas", async () => {
    const grokResolved: ResolvedModel = {
      id: "grok-sub/grok-composer-2.5-fast",
      providerId: "grok-sub",
      modelId: "grok-composer-2.5-fast",
      provider: {
        kind: "grok-cli",
        name: "Grok (subscription)",
        models: { "grok-composer-2.5-fast": { name: "Grok Composer 2.5 Fast" } },
      },
      model: { name: "Grok Composer 2.5 Fast" },
    };
    const lines = [
      JSON.stringify({ type: "text", data: "Hello" }),
      JSON.stringify({ type: "thought", data: "thinking..." }),
      JSON.stringify({ type: "text", data: " world" }),
      JSON.stringify({ type: "end", stopReason: "EndTurn", sessionId: "abc123" }),
    ];
    const provider = grokCliEngine.createProvider(grokResolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });

    const text = await provider.complete("hi");
    expect(text).toBe("Hello world");
  });

  it("separates multiple Codex completed agent messages", async () => {
    const codexResolved: ResolvedModel = {
      id: "codex-sub/gpt-5.5",
      providerId: "codex-sub",
      modelId: "gpt-5.5",
      provider: {
        kind: "codex-cli",
        name: "Codex (subscription)",
        models: { "gpt-5.5": { name: "GPT-5.5" } },
      },
      model: { name: "GPT-5.5" },
    };
    const lines = [
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "First" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Second" },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } }),
    ];
    const provider = codexCliEngine.createProvider(codexResolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });

    const text = await provider.complete("hi");
    expect(text).toBe("First\n\nSecond");
  });

  it("parses Antigravity plain-text stdout lines into the response", async () => {
    const agyResolved: ResolvedModel = {
      id: "antigravity-sub/Gemini 3.5 Flash (Medium)",
      providerId: "antigravity-sub",
      modelId: "Gemini 3.5 Flash (Medium)",
      provider: {
        kind: "antigravity-cli",
        name: "Antigravity (subscription)",
        models: { "Gemini 3.5 Flash (Medium)": { name: "Gemini 3.5 Flash (Medium)" } },
      },
      model: { name: "Gemini 3.5 Flash (Medium)" },
    };
    // agy --print emits PLAIN text (not JSON) — each stdout line is response text.
    const lines = ["Hello,", "world."];
    const provider = antigravityCliEngine.createProvider(agyResolved, async () => undefined, {
      cliHost: {
        streamChat: async (_req, onEvent) => {
          for (const line of lines) onEvent({ type: "line", line });
          onEvent({ type: "done" });
        },
      },
    });

    const text = await provider.complete("hi");
    expect(text).toBe("Hello,\nworld.\n");
  });
});
