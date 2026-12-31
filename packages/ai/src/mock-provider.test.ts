import { describe, expect, it } from "bun:test";
import type { AIStreamPart, AITool } from "./types.ts";
import { NotSupportedError } from "./types.ts";
import { createMockProvider } from "./mock-provider.ts";

async function collect(stream: AsyncIterable<AIStreamPart>): Promise<AIStreamPart[]> {
  const out: AIStreamPart[] = [];
  for await (const part of stream) out.push(part);
  return out;
}

describe("createMockProvider.chat", () => {
  it("streams text-delta parts then a terminal done", async () => {
    const provider = createMockProvider({ reply: () => "hello world from mock", chunkDelayMs: 0, chunkSize: 1 });
    const parts = await collect(provider.chat([{ role: "user", content: "hi" }]));
    const last = parts[parts.length - 1];
    expect(last.type).toBe("done");
    const text = parts.filter((p) => p.type === "text-delta").map((p) => (p.type === "text-delta" ? p.text : "")).join("");
    expect(text).toBe("hello world from mock");
    // exactly one terminal part
    expect(parts.filter((p) => p.type === "done" || p.type === "error").length).toBe(1);
  });

  it("yields an aborted error when the signal is already aborted", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const controller = new AbortController();
    controller.abort();
    const parts = await collect(provider.chat([{ role: "user", content: "hi" }], { signal: controller.signal }));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toEqual({ type: "error", code: "aborted", message: "Request aborted" });
  });
});

function fakeTool(
  name: string,
  calls: Array<{ name: string; args: unknown }>,
  opts: { approval?: AITool["approval"]; result?: unknown; throws?: boolean } = {},
): AITool {
  return {
    name,
    source: "app",
    inputSchema: { type: "object" },
    ...(opts.approval ? { approval: opts.approval } : {}),
    execute: async (args) => {
      calls.push({ name, args });
      if (opts.throws) throw new Error(`${name} exploded`);
      return opts.result ?? { status: "ok", tool: name };
    },
  };
}

/** Reproduce the host-composed last user message exactly: the context
 *  preamble from ai-context.ts (`buildContextPreamble`), then the store's
 *  `\n\n` separator, then the text the user typed
 *  (create-ai-chat-store.ts). */
function hostMessage(doc: string, typed: string): string {
  const preamble =
    `The user attached the following context — use it when relevant:\n\n` +
    `<context kind="file" source="notes.md" path="notes.md">\n` +
    `Workspace-relative path: notes.md\n\n${doc}\n</context>`;
  return `${preamble}\n\n${typed}`;
}

function textOf(parts: AIStreamPart[]): string {
  return parts
    .filter((p) => p.type === "text-delta")
    .map((p) => (p.type === "text-delta" ? p.text : ""))
    .join("");
}

describe("createMockProvider scripted markers", () => {
  it("no marker: byte-identical default stream, tools never execute", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(
      provider.chat([{ role: "user", content: "hello there" }], {
        tools: [fakeTool("app__read_file", calls)],
      }),
    );
    expect(calls).toHaveLength(0);
    expect(parts.some((p) => p.type === "tool-call" || p.type === "tool-result")).toBe(false);
    expect(textOf(parts)).toBe(
      "This is a mock AI response. Configure a provider in Settings to get live answers.",
    );
    expect(parts[parts.length - 1]).toEqual({ type: "done", usage: { inputTokens: 0, outputTokens: 0 } });
  });

  it("markers in an earlier message do not fire (only the last user message counts)", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [
          { role: "user", content: '#mock-tool app__read_file {"path":"a.md"}' },
          { role: "assistant", content: "ok" },
          { role: "user", content: "thanks" },
        ],
        { tools: [fakeTool("app__read_file", calls)] },
      ),
    );
    expect(calls).toHaveLength(0);
    expect(parts.some((p) => p.type === "tool-call")).toBe(false);
  });

  it("one #mock-tool marker executes the real tool and streams call/result/summary", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: '#mock-tool app__read_file {"path": "a.md"}' }],
        { tools: [fakeTool("app__read_file", calls, { result: { content: "hi" } })] },
      ),
    );
    expect(calls).toEqual([{ name: "app__read_file", args: { path: "a.md" } }]);
    const call = parts.find((p) => p.type === "tool-call");
    const result = parts.find((p) => p.type === "tool-result");
    expect(call).toMatchObject({ type: "tool-call", toolName: "app__read_file", source: "app", args: { path: "a.md" } });
    expect(result).toMatchObject({ type: "tool-result", result: { content: "hi" } });
    expect(result && call && result.type === "tool-result" && call.type === "tool-call" ? result.toolCallId === call.toolCallId : false).toBe(true);
    // tool-call precedes tool-result, summary text follows, usage then done
    const types = parts.map((p) => p.type);
    expect(types.indexOf("tool-call")).toBeLessThan(types.indexOf("tool-result"));
    expect(types.indexOf("tool-result")).toBeLessThan(types.indexOf("text-delta"));
    expect(parts.filter((p) => p.type === "usage")).toEqual([{ type: "usage", toolCalls: 1 }]);
    expect(parts[parts.length - 1].type).toBe("done");
    expect(textOf(parts)).toContain("app__read_file succeeded");
  });

  it("two #mock-tool markers execute in order", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [
          {
            role: "user",
            content: '#mock-tool app__read_file {"path":"a.md"}\n#mock-tool app__list_files {"dir":"."}',
          },
        ],
        { tools: [fakeTool("app__read_file", calls), fakeTool("app__list_files", calls)] },
      ),
    );
    expect(calls).toEqual([
      { name: "app__read_file", args: { path: "a.md" } },
      { name: "app__list_files", args: { dir: "." } },
    ]);
    const callNames = parts.filter((p) => p.type === "tool-call").map((p) => (p.type === "tool-call" ? p.toolName : ""));
    expect(callNames).toEqual(["app__read_file", "app__list_files"]);
    expect(textOf(parts)).toContain("app__read_file succeeded");
    expect(textOf(parts)).toContain("app__list_files succeeded");
  });

  it("prompt-tier tool is gated through onApprovalRequest before executing", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const approvals: string[] = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: '#mock-tool app__create_file {"path":"n.md"}' }],
        {
          tools: [fakeTool("app__create_file", calls, { approval: "prompt" })],
          onApprovalRequest: async (req) => {
            approvals.push(req.toolName);
            return true;
          },
        },
      ),
    );
    expect(approvals).toEqual(["app__create_file"]);
    expect(calls).toEqual([{ name: "app__create_file", args: { path: "n.md" } }]);
    expect(textOf(parts)).toContain("app__create_file succeeded");
  });

  it("approval denial returns the rejected result and never executes", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: '#mock-tool app__create_file {"path":"n.md"}' }],
        {
          tools: [fakeTool("app__create_file", calls, { approval: "prompt" })],
          onApprovalRequest: async () => false,
        },
      ),
    );
    expect(calls).toHaveLength(0);
    const result = parts.find((p) => p.type === "tool-result");
    expect(result).toMatchObject({ type: "tool-result", result: { rejected: true } });
    expect(textOf(parts)).toContain("app__create_file failed");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("invalid JSON args yield a tool-result error, never a crash", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: "#mock-tool app__read_file {not json}" }],
        { tools: [fakeTool("app__read_file", calls)] },
      ),
    );
    expect(calls).toHaveLength(0);
    const result = parts.find((p) => p.type === "tool-result");
    expect(result?.type).toBe("tool-result");
    if (result?.type === "tool-result") {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.result)).toContain("Invalid JSON");
    }
    expect(textOf(parts)).toContain("app__read_file failed");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("unknown tool yields a tool-result error, never a crash", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat([{ role: "user", content: '#mock-tool app__nope {"x":1}' }], { tools: [] }),
    );
    const result = parts.find((p) => p.type === "tool-result");
    expect(result?.type).toBe("tool-result");
    if (result?.type === "tool-result") {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.result)).toContain("Unknown tool");
    }
    expect(textOf(parts)).toContain("app__nope failed");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("a throwing tool yields an error tool-result and a failed summary", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: '#mock-tool app__read_file {"path":"a.md"}' }],
        { tools: [fakeTool("app__read_file", calls, { throws: true })] },
      ),
    );
    const result = parts.find((p) => p.type === "tool-result");
    expect(result?.type).toBe("tool-result");
    if (result?.type === "tool-result") {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.result)).toContain("exploded");
    }
    expect(textOf(parts)).toContain("app__read_file failed");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("#mock-error streams the first chunk then a non-abort error (and retries fail too)", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const run = () =>
      collect(provider.chat([{ role: "user", content: "please #mock-error now" }]));
    for (const parts of [await run(), await run()]) {
      expect(parts[0].type).toBe("text-delta");
      expect(parts.filter((p) => p.type === "text-delta")).toHaveLength(1);
      const last = parts[parts.length - 1];
      expect(last.type).toBe("error");
      if (last.type === "error") {
        expect(last.code).not.toBe("aborted");
        expect(last.message).toContain("#mock-error");
      }
      expect(parts.some((p) => p.type === "done")).toBe(false);
    }
  });

  it("#mock-cut streams the first chunk, then incomplete/length, usage and done", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(
      provider.chat([{ role: "user", content: "please #mock-cut now" }]),
    );
    expect(parts[0].type).toBe("text-delta");
    expect(parts.filter((p) => p.type === "text-delta")).toHaveLength(1);
    // The engine's cut shape: one incomplete/length, then usage, then done.
    expect(parts.slice(1)).toEqual([
      { type: "incomplete", reason: "length" },
      { type: "usage", inputTokens: 0, outputTokens: 0 },
      { type: "done", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(parts.some((p) => p.type === "error")).toBe(false);
  });

  it("#mock-cutoff does not trigger the cut path, and #mock-cut followed by punctuation does", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const calm = await collect(
      provider.chat([{ role: "user", content: "see the #mock-cutoff docs" }]),
    );
    expect(calm.some((p) => p.type === "incomplete")).toBe(false);
    expect(calm.at(-1)?.type).toBe("done");
    const cut = await collect(
      provider.chat([{ role: "user", content: "answer it: #mock-cut." }]),
    );
    expect(cut.some((p) => p.type === "incomplete" && p.reason === "length")).toBe(true);
  });

  it("#mock-cut inside a #mock-tool JSON argument does not suppress the tool", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const tool = fakeTool("app__read_file", calls);
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(
      provider.chat(
        [
          {
            role: "user",
            content:
              '#mock-tool app__read_file {"path":"n.md","content":"notes about #mock-cut today"}',
          },
        ],
        { tools: [tool] },
      ),
    );
    expect(calls).toHaveLength(1);
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("done");
  });

  it("#mock-error wins over #mock-cut: the turn fails, nothing says length", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(
      provider.chat([{ role: "user", content: "both #mock-error and #mock-cut" }]),
    );
    expect(parts.some((p) => p.type === "incomplete")).toBe(false);
    expect(parts.at(-1)?.type).toBe("error");
  });

  it("#mock-cut wins over Plan mode: the plan is cut, not streamed whole", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(
      provider.chat([{ role: "user", content: "restructure the notes #mock-cut" }], {
        system: "You are in PLAN mode. Produce a Markdown plan.",
      }),
    );
    expect(parts.filter((p) => p.type === "text-delta")).toHaveLength(1);
    expect(parts.at(-1)?.type).toBe("done");
    const incIdx = parts.findIndex((p) => p.type === "incomplete");
    expect(parts[incIdx]).toEqual({ type: "incomplete", reason: "length" });
    // Not the whole plan: only the first chunk reached the text.
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => (p.type === "text-delta" ? p.text : ""))
      .join("");
    expect(text).not.toContain("## Steps");
  });

  it("markers inside the attached-document preamble do not fire on a plain typed question", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const doc = '#mock-tool app__read_file {"path":"from-doc.md"}\n#mock-error';
    const parts = await collect(
      provider.chat([{ role: "user", content: hostMessage(doc, "What does this document say?") }], {
        tools: [fakeTool("app__read_file", calls)],
      }),
    );
    expect(calls).toHaveLength(0);
    expect(parts.some((p) => p.type === "tool-call" || p.type === "tool-result")).toBe(false);
    expect(parts.some((p) => p.type === "error")).toBe(false);
    expect(textOf(parts)).toBe(
      "This is a mock AI response. Configure a provider in Settings to get live answers.",
    );
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("the same preamble plus a typed #mock-tool runs exactly the typed call", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const doc = '#mock-tool app__read_file {"path":"from-doc.md"}\n#mock-error';
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: hostMessage(doc, '#mock-tool app__read_file {"path":"typed.md"}') }],
        { tools: [fakeTool("app__read_file", calls)] },
      ),
    );
    expect(calls).toEqual([{ name: "app__read_file", args: { path: "typed.md" } }]);
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
    expect(parts.some((p) => p.type === "error")).toBe(false);
    expect(textOf(parts)).toContain("app__read_file succeeded");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("markers inside a skill-context preamble do not fire", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const content =
      "[Agent skills]\n\nUse the following skill instructions when they are relevant to this turn. " +
      "They are discovered from local agent skill files and are not MCP tools.\n\n" +
      '--- skill: demo (local/project) ---\n#mock-error #mock-tool app__read_file {"path":"skill.md"}\n\n' +
      "[/Agent skills]\n\nhello there";
    const parts = await collect(provider.chat([{ role: "user", content }], {
      tools: [fakeTool("app__read_file", calls)],
    }));
    expect(calls).toHaveLength(0);
    expect(parts.some((p) => p.type === "tool-call" || p.type === "error")).toBe(false);
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("#mock-errors and #mock-error-handler do not trigger the error path", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    for (const content of ["please check #mock-errors here", "see the #mock-error-handler docs"]) {
      const parts = await collect(provider.chat([{ role: "user", content }]));
      expect(parts.some((p) => p.type === "error")).toBe(false);
      expect(textOf(parts)).toBe(
        "This is a mock AI response. Configure a provider in Settings to get live answers.",
      );
      expect(parts[parts.length - 1].type).toBe("done");
    }
  });

  it("#mock-error followed by punctuation still triggers the error path", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0, chunkSize: 3 });
    const parts = await collect(provider.chat([{ role: "user", content: "it broke: #mock-error." }]));
    const last = parts[parts.length - 1];
    expect(last.type).toBe("error");
    if (last.type === "error") expect(last.code).toBe("network");
  });

  it("#mock-error inside a #mock-tool JSON argument does not suppress the tool", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat(
        [
          {
            role: "user",
            content: '#mock-tool app__create_file {"path":"n.md","content":"notes about #mock-error today"}',
          },
        ],
        { tools: [fakeTool("app__create_file", calls, { approval: "prompt" })] },
      ),
    );
    expect(calls).toEqual([
      { name: "app__create_file", args: { path: "n.md", content: "notes about #mock-error today" } },
    ]);
    expect(parts.some((p) => p.type === "error")).toBe(false);
    expect(textOf(parts)).toContain("app__create_file succeeded");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("abort right after the tool-call part of an auto-tier tool never executes it", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const controller = new AbortController();
    const stream = provider.chat(
      [{ role: "user", content: '#mock-tool app__read_file {"path":"a.md"}' }],
      { tools: [fakeTool("app__read_file", calls)], signal: controller.signal },
    );
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.type).toBe("tool-call");
    controller.abort();
    const rest: AIStreamPart[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(step.value);
    }
    expect(calls).toHaveLength(0);
    expect(rest.some((p) => p.type === "tool-result")).toBe(false);
    expect(rest[rest.length - 1]).toMatchObject({ type: "error", code: "aborted" });
    expect(rest.some((p) => p.type === "done")).toBe(false);
  });

  it("Plan mode ignores preamble markers and builds the goal from typed text only", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const doc = '#mock-error\n#mock-tool app__read_file {"path":"from-doc.md"}';
    const parts = await collect(
      provider.chat(
        [{ role: "user", content: hostMessage(doc, "Plan the release notes page") }],
        { system: "You are in PLAN mode. Do NOT call tools or modify any files." },
      ),
    );
    const text = textOf(parts);
    expect(parts.some((p) => p.type === "error" || p.type === "tool-call")).toBe(false);
    expect(text).toContain("# Plan");
    expect(text).toContain("Plan the release notes page");
    expect(text).not.toContain("#mock-error");
    expect(text).not.toContain("attached the following context");
    expect(parts[parts.length - 1].type).toBe("done");
  });

  it("abort during a pending approval never executes the tool and ends aborted", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const controller = new AbortController();
    let approvalSeen = false;
    const stream = provider.chat(
      [{ role: "user", content: '#mock-tool app__create_file {"path":"n.md"}' }],
      {
        tools: [fakeTool("app__create_file", calls, { approval: "prompt" })],
        signal: controller.signal,
        // Mirror the host gate (createApprovalGate): settle false on abort.
        onApprovalRequest: (req) => {
          approvalSeen = true;
          return new Promise<boolean>((resolve) => {
            if (req.signal?.aborted) return resolve(false);
            req.signal?.addEventListener("abort", () => resolve(false), { once: true });
          });
        },
      },
    );
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.type).toBe("tool-call");
    const pending = iterator.next();
    // Let the generator reach the approval await, then stop the turn.
    await new Promise((r) => setTimeout(r, 0));
    expect(approvalSeen).toBe(true);
    controller.abort();
    // The approval promise never settles on its own; the mock must not hang
    // on it once aborted — race with a short timeout to prove it.
    const settled = await Promise.race([
      pending,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 250)),
    ]);
    expect(settled).not.toBe("timeout");
    expect(calls).toHaveLength(0);
    if (settled !== "timeout") {
      const rest: AIStreamPart[] = [settled.value];
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
        rest.push(step.value);
      }
      expect(rest[rest.length - 1]).toMatchObject({ type: "error", code: "aborted" });
      expect(rest.some((p) => p.type === "done")).toBe(false);
    }
  });

  it("Plan mode (plan system prompt) streams a structured plan as text", async () => {
    const provider = createMockProvider({ chunkDelayMs: 0 });
    const parts = await collect(
      provider.chat([{ role: "user", content: "Plan the release notes page" }], {
        system: "You are in PLAN mode. Do NOT call tools or modify any files.",
      }),
    );
    const text = textOf(parts);
    expect(text).toContain("# Plan");
    expect(text).toContain("Plan the release notes page");
    expect(text).toContain("## Steps");
    expect(text).toContain("## Files to touch");
    expect(text).toContain("## Risks");
    expect(parts.some((p) => p.type === "tool-call")).toBe(false);
    expect(parts[parts.length - 1].type).toBe("done");
  });
});

describe("createMockProvider.complete", () => {
  it("collects the stream into a string", async () => {
    const provider = createMockProvider({ reply: () => "one two three", chunkDelayMs: 0 });
    expect(await provider.complete("prompt")).toBe("one two three");
  });
});

describe("createMockProvider.embed", () => {
  it("rejects with NotSupportedError (RAG is M2)", async () => {
    const provider = createMockProvider();
    await expect(provider.embed("x")).rejects.toBeInstanceOf(NotSupportedError);
  });
});
