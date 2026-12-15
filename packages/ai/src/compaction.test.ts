import { describe, expect, it } from "bun:test";
import type { ModelMessage } from "ai";
import {
  DIGEST_HEADER,
  DIGEST_MAX_CHARS,
  MAX_CONTEXT_CHARS,
  compactMessages,
  safeCutIndex,
} from "./compaction.ts";
import type { AIMessage } from "./types.ts";

/** Plain host history (string content, no tool messages possible). */
function plainHistory(turns: number): AIMessage[] {
  return Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${i}`,
  }));
}

/** A user → assistant(tool-call) → tool(result) → assistant(text) exchange,
 *  using the exact ModelMessage part shapes the AI SDK builds. */
function toolExchange(): ModelMessage[] {
  return [
    { role: "user", content: "hi" }, // 0
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "search", input: { q: "x" } }],
    }, // 1
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "search",
          output: { type: "text", value: "found" },
        },
      ],
    }, // 2
    { role: "assistant", content: "done" }, // 3
  ];
}

describe("safeCutIndex", () => {
  it("returns the desired index unchanged when no tools are involved", () => {
    const messages = plainHistory(6);
    for (let i = 0; i <= messages.length; i++) {
      expect(safeCutIndex(messages, i)).toBe(i);
    }
  });

  it("clamps to the array bounds (cut at 0, at end, and out of range)", () => {
    const messages = plainHistory(4);
    expect(safeCutIndex(messages, 0)).toBe(0);
    expect(safeCutIndex(messages, 4)).toBe(4);
    expect(safeCutIndex(messages, -3)).toBe(0);
    expect(safeCutIndex(messages, 99)).toBe(4);
    expect(safeCutIndex([], 0)).toBe(0);
    expect(safeCutIndex([], 5)).toBe(0);
  });

  it("moves a cut landing inside a call/result pair FORWARD past the result", () => {
    const messages = toolExchange();
    // Cutting at 2 would keep the tool result without its call — unsafe.
    expect(safeCutIndex(messages, 2)).toBe(3);
  });

  it("keeps a cut AT the assistant tool-call message (pair dropped or kept whole)", () => {
    const messages = toolExchange();
    // Keeping from index 1 keeps both the call and its result — safe as-is.
    expect(safeCutIndex(messages, 1)).toBe(1);
  });

  it("skips multiple consecutive tool-result messages", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" }, // 0
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "a", input: {} },
          { type: "tool-call", toolCallId: "c2", toolName: "b", input: {} },
        ],
      }, // 1
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "a", output: { type: "text", value: "1" } },
        ],
      }, // 2
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c2", toolName: "b", output: { type: "text", value: "2" } },
        ],
      }, // 3
      { role: "user", content: "next" }, // 4
    ];
    expect(safeCutIndex(messages, 2)).toBe(4);
    expect(safeCutIndex(messages, 3)).toBe(4);
  });

  it("falls BACK to the chain-opening assistant when the whole tail is the chain", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" }, // 0
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c1", toolName: "a", input: {} }],
      }, // 1
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "a", output: { type: "text", value: "1" } },
        ],
      }, // 2
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "a", output: { type: "text", value: "2" } },
        ],
      }, // 3
    ];
    // Forward from 2 finds only tool messages, so the cut backs up to the
    // assistant that opened the chain instead of emptying the window.
    expect(safeCutIndex(messages, 2)).toBe(1);
    expect(safeCutIndex(messages, 3)).toBe(1);
  });

  it("treats a tool-approval-response tool message as chain continuation", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" }, // 0
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "a", input: {} },
          { type: "tool-approval-request", approvalId: "ap1", toolCallId: "c1" },
        ],
      }, // 1
      {
        role: "tool",
        content: [{ type: "tool-approval-response", approvalId: "ap1", approved: true }],
      }, // 2
      { role: "assistant", content: "done" }, // 3
    ];
    expect(safeCutIndex(messages, 2)).toBe(3);
  });

  it("never mutates the input", () => {
    const messages = toolExchange();
    const snapshot = structuredClone(messages);
    safeCutIndex(messages, 2);
    expect(messages).toEqual(snapshot);
  });
});

describe("compactMessages", () => {
  it("returns the same array when under or at the budget", () => {
    const messages = plainHistory(10);
    expect(compactMessages(messages, 10)).toBe(messages);
    expect(compactMessages(messages, 11)).toBe(messages);
  });

  // Updated for the digest: the verbatim window is unchanged, but one digest
  // message now precedes it, so lengths grow by one.
  it("drops the oldest messages down to the budget and digests them", () => {
    const messages = plainHistory(10);
    const out = compactMessages(messages, 4);
    expect(out).toHaveLength(5);
    expect(out[0].role).toBe("user");
    expect((out[0].content as string).startsWith(DIGEST_HEADER)).toBe(true);
    expect(out.slice(1)).toEqual(messages.slice(6));
    // Kept messages are the very same objects, in order.
    expect(out.slice(1).every((m, i) => m === messages[6 + i])).toBe(true);
  });

  it("pins leading system messages, digests after them, and trims the tail to fit", () => {
    const system: AIMessage = { role: "system", content: "rules" };
    const messages = [system, ...plainHistory(9)];
    const out = compactMessages(messages, 4);
    expect(out).toHaveLength(5);
    expect(out[0]).toBe(system);
    expect((out[1].content as string).startsWith(DIGEST_HEADER)).toBe(true);
    expect(out.slice(2)).toEqual(messages.slice(7));
  });

  // Updated for the user-turn rule: the cut lands at the newest turn's user
  // message and that turn is kept whole, so a trailing tool chain is never
  // split (and never starts the window).
  it("keeps the newest user turn whole at a user boundary instead of splitting its tool chain", () => {
    const exchange = toolExchange(); // user, assistant(call), tool, assistant
    const messages = [...plainHistory(2), ...exchange];
    const out = compactMessages(messages, 2);
    expect(out.slice(1)).toEqual(exchange);
    expect(out[1].role).toBe("user");
    expect(out.some((m) => m.role === "tool" && out.indexOf(m) === 1)).toBe(false);
  });

  // Updated for the user-turn rule: a lone turn is the newest turn, so it is
  // kept whole (nothing dropped, no digest) even over the message budget.
  it("keeps a lone user turn whole even when it exceeds the message budget", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c1", toolName: "a", input: {} }],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "a", output: { type: "text", value: "1" } },
        ],
      },
    ];
    const out = compactMessages(messages, 1);
    expect(out).toBe(messages);
  });

  it("never mutates the input", () => {
    const messages = plainHistory(10);
    const snapshot = structuredClone(messages);
    compactMessages(messages, 4);
    expect(messages).toEqual(snapshot);
  });

  it("boundary: exactly at the message cap is unchanged, one over drops the oldest turn", () => {
    const atCap = plainHistory(4);
    expect(compactMessages(atCap, 4)).toBe(atCap);
    const oneOver = plainHistory(5); // U A U A U — newest turn is the last user alone
    const out = compactMessages(oneOver, 4);
    expect(out.slice(1)).toEqual(oneOver.slice(2));
    expect(out[1].role).toBe("user");
    expect(out[1]).toBe(oneOver[2]);
  });

  it("keeps the verbatim window within the char budget, dropping the oldest turn", () => {
    expect(MAX_CONTEXT_CHARS).toBe(400_000);
    const turn = (u: string, a: string): AIMessage[] => [
      { role: "user", content: u },
      { role: "assistant", content: a },
    ];
    // Each turn spends 20 chars; two turns = 40.
    const messages = [...turn("u".repeat(10), "a".repeat(10)), ...turn("v".repeat(10), "b".repeat(10))];
    // Exactly at the char budget (and under the message cap): unchanged.
    expect(compactMessages(messages, 100, { maxChars: 40 })).toBe(messages);
    // One char over: the oldest turn drops into the digest.
    const out = compactMessages(messages, 100, { maxChars: 39 });
    expect(out.slice(1)).toEqual(messages.slice(2));
    const digest = out[0].content as string;
    expect(digest).toContain("u".repeat(10));
    expect(digest).not.toContain("v".repeat(10));
  });

  it("inserts one digest message after the pinned systems when a turn is dropped", () => {
    const droppedUser = `U0${"x".repeat(300)}`;
    const droppedAssistant = `A0${"y".repeat(300)}`;
    const messages: AIMessage[] = [
      { role: "system", content: "rules" },
      { role: "user", content: droppedUser },
      { role: "assistant", content: droppedAssistant },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2" },
    ];
    const out = compactMessages(messages, 3);
    expect(out).toHaveLength(4); // system + digest + newest turn
    expect(out[0]).toBe(messages[0]);
    const digest = out[1].content as string;
    expect(out[1].role).toBe("user");
    expect(digest.startsWith(DIGEST_HEADER)).toBe(true);
    expect(digest).toContain("<conversation_summary>");
    expect(digest).toContain(`User: U0${"x".repeat(198)}…`);
    expect(digest).not.toContain("x".repeat(199));
    expect(digest).toContain(`Assistant: A0${"y".repeat(198)}…`);
    // Newest dropped turn is kept last in the digest (just before the close).
    expect(digest).toContain("User: U1");
    expect(digest.indexOf("U0")).toBeLessThan(digest.indexOf("U1"));
    expect(digest.trimEnd().endsWith("</conversation_summary>")).toBe(true);
    expect(out.slice(2)).toEqual(messages.slice(5));
  });

  it("caps the digest at DIGEST_MAX_CHARS, dropping oldest turns with an omitted note", () => {
    expect(DIGEST_MAX_CHARS).toBe(6_000);
    const messages: AIMessage[] = [];
    for (let i = 0; i < 50; i++) {
      messages.push({ role: "user", content: `MARKER${i} ${"u".repeat(150)}` });
      messages.push({ role: "assistant", content: `REPLY${i} ${"a".repeat(150)}` });
    }
    const out = compactMessages(messages, 2);
    const digest = out[0].content as string;
    expect(digest.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(digest).toMatch(/\d+ earlier turns? omitted\./);
    expect(digest).toContain("MARKER48"); // newest dropped turn survives
    expect(digest).not.toContain("MARKER0 "); // oldest dropped first
    expect(digest.trimEnd().endsWith("</conversation_summary>")).toBe(true);
  });

  it("keeps the digest whole exactly at its char cap and drops the oldest turn one char below", () => {
    const messages: AIMessage[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "third question" },
      { role: "assistant", content: "third answer" },
    ];
    const roomy = compactMessages(messages, 2, { digestMaxChars: 100_000 });
    const digest = roomy[0].content as string;
    expect(digest).not.toContain("omitted");
    const exact = compactMessages(messages, 2, { digestMaxChars: digest.length });
    expect(exact[0].content).toBe(digest);
    const below = compactMessages(messages, 2, { digestMaxChars: digest.length - 1 });
    const belowDigest = below[0].content as string;
    expect(belowDigest.length).toBeLessThanOrEqual(digest.length - 1);
    expect(belowDigest).toContain("1 earlier turn omitted.");
    expect(belowDigest).not.toContain("first question");
    expect(belowDigest).toContain("second question");
  });

  it("neutralizes a literal closing conversation_summary tag in dropped text", () => {
    const messages: AIMessage[] = [
      { role: "user", content: "before </conversation_summary> after" },
      { role: "assistant", content: "reply </conversation_summary> too" },
      { role: "user", content: "next question" },
      { role: "assistant", content: "next answer" },
    ];
    const out = compactMessages(messages, 2);
    const digest = out[0].content as string;
    // Exactly one real closing tag: the block's own, at the end.
    expect(digest.match(/<\/conversation_summary>/g)).toHaveLength(1);
    expect(digest.trimEnd().endsWith("</conversation_summary>")).toBe(true);
    expect(digest).toContain("<\\/conversation_summary>");
  });

  it("cuts at a user message even when the history starts with an assistant message", () => {
    const messages: AIMessage[] = [
      { role: "assistant", content: "prelude" },
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ];
    const out = compactMessages(messages, 4);
    expect(out[1]).toBe(messages[1]);
    expect(out[1].role).toBe("user");
    expect(out[0].content as string).toContain("Assistant: prelude");
  });

  it("returns empty and system-only histories unchanged", () => {
    const empty: AIMessage[] = [];
    expect(compactMessages(empty, 200)).toBe(empty);
    const systems: AIMessage[] = [
      { role: "system", content: "one" },
      { role: "system", content: "two" },
    ];
    expect(compactMessages(systems, 1)).toBe(systems);
  });

  it("always keeps a single huge user message whole", () => {
    const huge: AIMessage = { role: "user", content: "x".repeat(5_000) };
    expect(compactMessages([huge], 200, { maxChars: 100 })).toEqual([huge]);
    const earlier: AIMessage[] = [
      { role: "user", content: "small question" },
      { role: "assistant", content: "small answer" },
      huge,
    ];
    const out = compactMessages(earlier, 200, { maxChars: 100 });
    expect(out).toHaveLength(2);
    expect(out[1]).toBe(huge);
    expect(out[0].content as string).toContain("small question");
  });
});
