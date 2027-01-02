import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, flush, getOwner, runWithOwner, type Owner } from "solid-js";
import type { AIProvider } from "@markdraw/ai/types.ts";
import { getChatMessages, getChatSessionsIndex, setChatMessages, setChatStorage } from "@markdraw/core/ai-chat-sessions.ts";
import { createAiChatSessions, deriveAiChatTitle } from "./create-ai-chat-sessions.ts";
import { getAiDraftRegistry, resetAiDraftRegistry } from "./create-ai-drafts.ts";

/** Replays a fixed stream. */
function stubProvider(text = "ok"): AIProvider {
  return {
    async *chat() {
      yield { type: "text-delta", text };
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

/** Streams "A", pauses on a manual gate, then "B" + done — unless aborted. */
function gatedProvider(): { provider: AIProvider; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    release: () => release(),
    provider: {
      async *chat(_messages, opts) {
        yield { type: "text-delta", text: "A" };
        await gate;
        if (opts?.signal?.aborted) {
          yield { type: "error", code: "aborted", message: "aborted" };
          return;
        }
        yield { type: "text-delta", text: "B" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Poll (bounded) until the gated provider has streamed up to its pause. */
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await tick();
};

/** Yields the given stream parts, then pauses on a manual gate (aborted → error). */
function gatedParts(parts: Array<Record<string, unknown>>): { provider: AIProvider; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    release: () => release(),
    provider: {
      async *chat(_messages, opts) {
        for (const p of parts) yield p as never;
        await gate;
        if (opts?.signal?.aborted) {
          yield { type: "error", code: "aborted", message: "aborted" };
          return;
        }
        yield { type: "text-delta", text: "done-text" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    },
  };
}

/** Keep a disposable owner for the manager's signals and per-session effects,
 *  but run the test body (where the lifecycle methods write state) outside that
 *  owned scope — Solid 2 forbids writes from a component/computation body.
 *  `create` is the only callback that runs under the owner. */
function withRoot<T>(fn: (create: <R>(init: () => R) => R) => Promise<T> | T): Promise<T> {
  let owner!: Owner;
  let dispose!: () => void;
  createRoot((d) => {
    dispose = d;
    owner = getOwner()!;
  });
  const create = <R>(init: () => R): R => runWithOwner(owner, init);
  return Promise.resolve()
    .then(() => fn(create))
    .then(
      (v) => {
        dispose();
        return v;
      },
      (e) => {
        dispose();
        throw e;
      },
    );
}

beforeEach(() => {
  localStorage.clear();
  // The draft registry is a module-level singleton: start each test bare.
  resetAiDraftRegistry();
});

describe("deriveAiChatTitle", () => {
  it("collapses whitespace and truncates over 40 chars", () => {
    expect(deriveAiChatTitle("  hello   world  ")).toBe("hello world");
    expect(deriveAiChatTitle("x".repeat(60))).toHaveLength(40); // 39 + ellipsis
    expect(deriveAiChatTitle("   ")).toBe("");
  });
});

describe("createAiChatSessions — debounced saves", () => {
  it("drops a pending save when the manager is disposed", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      mgr.createSession();
      flush();
    });
    // The index save was scheduled 500 ms after createSession; the owner is
    // gone now, so it must never run (in a torn-down test environment it would
    // throw "localStorage is not defined").
    await new Promise((r) => setTimeout(r, 650));
    expect(localStorage.getItem("markdraw-ai-chat-sessions")).toBeNull();
  });
});

describe("createAiChatSessions — lifecycle", () => {
  it("createSession adds an open session and activates it", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const id = mgr.createSession();
      flush();
      expect(mgr.activeId()).toBe(id);
      expect(mgr.sessions().map((s) => s.id)).toEqual([id]);
      expect(mgr.activeStore()).toBe(mgr.storeFor(id));
    });
  });

  it("closing the active chat activates the nearest neighbor", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const a = mgr.createSession();
      const b = mgr.createSession();
      const c = mgr.createSession();
      flush();
      mgr.activateSession(b);
      flush();
      mgr.closeSession(b);
      flush();
      // Neighbor at clamped index → c (the one that took b's slot).
      expect(mgr.activeId()).toBe(c);
      expect(mgr.sessions().map((s) => s.id)).toEqual([a, c]);
      // b survives in history as closed.
      expect(mgr.allSessions().find((s) => s.id === b)?.isOpen).toBe(false);
    });
  });

  it("closing the last chat clears active and yields the empty store", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const a = mgr.createSession();
      flush();
      mgr.closeSession(a);
      flush();
      expect(mgr.activeId()).toBeNull();
      expect(mgr.sessions()).toEqual([]);
      // activeStore() must not throw and must be a usable store.
      expect(typeof mgr.activeStore().messages).toBe("function");
      expect(mgr.activeStore().messages()).toEqual([]);
    });
  });

  it("archive removes from the strip but keeps the session in history", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const a = mgr.createSession();
      flush();
      mgr.archiveSession(a);
      flush();
      expect(mgr.sessions()).toEqual([]);
      expect(mgr.allSessions().find((s) => s.id === a)?.isArchived).toBe(true);
      expect(mgr.storeFor(a)).toBeUndefined(); // live store disposed
    });
  });

  it("openFromHistory reopens a closed chat with its persisted messages", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      // Seed a closed session's messages directly in storage.
      setChatMessages("old", [{ role: "user", content: "remember me" }]);
      mgr.hydrate({
        sessions: [{ id: "old", title: "Old", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: false }],
        activeId: null,
      });
      flush();
      expect(mgr.sessions()).toEqual([]); // closed → not in strip
      mgr.openFromHistory("old");
      flush();
      expect(mgr.activeId()).toBe("old");
      expect(mgr.storeFor("old")!.messages()).toEqual([{ role: "user", content: "remember me" }]);
    });
  });

  it("deleteSession aborts, removes the session and its messages", async () => {
    await withRoot(async (create) => {
      const { provider, release } = gatedProvider();
      const mgr = create(() => createAiChatSessions({ getProvider: () => provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await tick();
      expect(mgr.storeFor(a)!.streaming()).toBe(true);
      mgr.deleteSession(a);
      flush();
      release();
      await pending.catch(() => {});
      expect(mgr.allSessions().find((s) => s.id === a)).toBeUndefined();
      expect(localStorage.getItem("markdraw-ai-chat-msgs-" + a)).toBeNull();
    });
  });

  it("deleteSession drops the session's parked draft; close keeps it for reopen-from-history", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const registry = getAiDraftRegistry();
      const a = mgr.createSession();
      flush();
      const store = mgr.storeFor(a)!;
      // A draft parked under the session's conversation id (the panel parks
      // it; the test plays the panel's half).
      registry.set(store.sessionId, { text: "draft", tokens: [], items: [] });
      // Close + reopen from history: a NEW store, the SAME conversation id —
      // the draft is still there (keyed by session id, not by store object).
      mgr.closeSession(a);
      mgr.openFromHistory(a);
      flush();
      const reopened = mgr.storeFor(a)!;
      expect(reopened).not.toBe(store);
      expect(reopened.sessionId).toBe(store.sessionId);
      expect(registry.take(reopened.sessionId)?.text).toBe("draft");
      // Park again, then DELETE: the draft must be gone.
      registry.set(store.sessionId, { text: "draft2", tokens: [], items: [] });
      mgr.deleteSession(a);
      flush();
      expect(registry.take(store.sessionId)).toBeUndefined();
    });
  });
});

describe("createAiChatSessions — fork", () => {
  it("forkSession copies the messages into a new active session that evolves separately", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
      const a = mgr.createSession();
      flush();
      await mgr.storeFor(a)!.sendMessage("hello");
      flush();
      const fork = mgr.forkSession(a);
      flush();
      expect(fork).not.toBeNull();
      expect(fork).not.toBe(a);
      // The fork opens active with the source's turns copied over…
      expect(mgr.activeId()).toBe(fork);
      expect(mgr.storeFor(fork!)!.messages()).toEqual([
        { role: "user", content: "hello" },
        { role: "assistant", content: "ok" },
      ]);
      // …in its OWN store (no shared state with the source).
      expect(mgr.storeFor(fork!)).not.toBe(mgr.storeFor(a));
      // Title carries over from the source.
      expect(mgr.allSessions().find((s) => s.id === fork)?.title).toBe("hello");
      // Separate evolution: a send on the fork must not touch the source.
      const sourceBefore = mgr.storeFor(a)!.messages();
      await mgr.storeFor(fork!)!.sendMessage("only in fork");
      expect(mgr.storeFor(a)!.messages()).toEqual(sourceBefore);
      expect(mgr.storeFor(fork!)!.messages()).toHaveLength(4);
      // Persistence: the index gains the new session and the copied turns are
      // durable immediately (no debounce window).
      expect(mgr.snapshot().sessions.map((s) => s.id)).toContain(fork);
      expect(getChatMessages(fork!).map((msg) => msg.content)).toEqual(
        expect.arrayContaining(["hello", "ok"]),
      );
    });
  });

  it("forkSession returns null for an unknown id", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      expect(mgr.forkSession("nope")).toBeNull();
      expect(mgr.allSessions()).toEqual([]);
    });
  });
});

describe("createAiChatSessions — streaming isolation", () => {
  it("a background chat keeps streaming after switching away", async () => {
    await withRoot(async (create) => {
      const { provider, release } = gatedProvider();
      const mgr = create(() => createAiChatSessions({ getProvider: () => provider }));
      const a = mgr.createSession();
      flush();
      const pendingA = mgr.storeFor(a)!.sendMessage("hi");
      await tick();
      expect(mgr.storeFor(a)!.streaming()).toBe(true);

      // Switch to a fresh chat — must NOT abort A.
      const b = mgr.createSession();
      flush();
      expect(mgr.activeId()).toBe(b);
      expect(mgr.storeFor(a)!.streaming()).toBe(true);

      release();
      await pendingA;
      expect(mgr.storeFor(a)!.messages().at(-1)).toEqual({ role: "assistant", content: "AB" });
      expect(mgr.storeFor(b)!.messages()).toEqual([]); // B untouched
    });
  });
});

describe("createAiChatSessions — titles", () => {
  it("derives the title from the first user message, once; rename wins", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const a = mgr.createSession();
      flush();
      expect(mgr.allSessions()[0]!.title).toBe(""); // untitled
      await mgr.storeFor(a)!.sendMessage("Plan the release");
      flush();
      expect(mgr.allSessions()[0]!.title).toBe("Plan the release");
      mgr.renameSession(a, "Release notes");
      flush();
      await mgr.storeFor(a)!.sendMessage("another message");
      flush();
      expect(mgr.allSessions()[0]!.title).toBe("Release notes"); // not overwritten
    });
  });

  it.each(["", "   "])("an empty name (%j) gives back the one of the first message, open or closed (MRK-425)", async (empty) => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const title = (id: string) => mgr.allSessions().find((s) => s.id === id)!.title;
      const [written, unwritten] = [mgr.createSession(), mgr.createSession()];
      flush();
      await mgr.storeFor(written)!.sendMessage("Plan the release");
      await mgr.storeFor(written)!.sendMessage("another message");
      flush();
      for (const id of [written, unwritten]) {
        mgr.renameSession(id, "Release notes");
        flush();
        mgr.renameSession(id, empty);
        flush();
      }
      expect([title(written), title(unwritten)]).toEqual(["Plan the release", ""]);
      mgr.renameSession(written, "Release notes");
      mgr.closeSession(written);
      flush();
      mgr.renameSession(written, empty);
      flush();
      expect(title(written)).toBe("Plan the release");
    });
  });
});

describe("createAiChatSessions — hydrate", () => {
  it("rebuilds only open sessions and restores the active id", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      setChatMessages("open1", [{ role: "user", content: "x" }]);
      const restored = mgr.hydrate({
        sessions: [
          { id: "open1", title: "Open", createdAt: 1, lastActiveAt: 5, isArchived: false, isOpen: true },
          { id: "arch1", title: "Arch", createdAt: 1, lastActiveAt: 2, isArchived: true, isOpen: false },
        ],
        activeId: "open1",
      });
      flush();
      expect(restored.sessions.map((s) => s.id)).toEqual(["open1"]);
      expect(restored.activeId).toBe("open1");
      expect(mgr.sessions().map((s) => s.id)).toEqual(["open1"]);
      expect(mgr.allSessions()).toHaveLength(2);
      expect(mgr.activeId()).toBe("open1");
      expect(mgr.storeFor("open1")!.messages()).toEqual([{ role: "user", content: "x" }]);
      expect(mgr.storeFor("arch1")).toBeUndefined();
    });
  });

  it("drops a dangling activeId that is not open", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      mgr.hydrate({
        sessions: [{ id: "c", title: "Closed", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: false }],
        activeId: "c",
      });
      flush();
      expect(mgr.activeId()).toBeNull();
    });
  });

  it("returns exactly the rebuilt open sessions and nulls a non-live active id", async () => {
    await withRoot((create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      const restored = mgr.hydrate({
        sessions: [
          { id: "open2", title: "Open 2", createdAt: 1, lastActiveAt: 6, isArchived: false, isOpen: true },
          { id: "closed", title: "Closed", createdAt: 1, lastActiveAt: 5, isArchived: false, isOpen: false },
          { id: "archived", title: "Archived", createdAt: 1, lastActiveAt: 4, isArchived: true, isOpen: true },
          { id: "open1", title: "Open 1", createdAt: 1, lastActiveAt: 3, isArchived: false, isOpen: true },
        ],
        activeId: "closed", // persisted, but no record was built for it
      });
      flush();
      expect(restored.sessions.map((s) => s.id)).toEqual(["open2", "open1"]);
      expect(restored.activeId).toBeNull();
      expect(restored.sessions).toEqual(mgr.sessions());
      expect(restored.activeId).toBe(mgr.activeId());
      expect(restored.sessions.every((s) => mgr.storeFor(s.id) !== undefined)).toBe(true);
      expect(mgr.storeFor("closed")).toBeUndefined();
      expect(mgr.storeFor("archived")).toBeUndefined();
    });
  });
});

describe("createAiChatSessions — reasoning/sources/incomplete turns", () => {
  /** Replays reasoning + source + incomplete, then text. */
  function richProvider(): AIProvider {
    return {
      async *chat() {
        yield { type: "reasoning-delta", text: "deep thought" };
        yield { type: "source", id: "s1", url: "https://example.dev/a", title: "A" };
        yield { type: "incomplete", reason: "pending" };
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
  }

  it("a fork carries reasoning/sources/incomplete/reasoningMs into the new session's store", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => richProvider() }));
      const a = mgr.createSession();
      flush();
      await mgr.storeFor(a)!.sendMessage("hello");
      flush();
      const source = mgr.storeFor(a)!.messages().at(-1)!;
      expect(source.reasoning).toBe("deep thought");
      expect(typeof source.reasoningMs).toBe("number");
      expect(source.sources).toEqual([{ id: "s1", url: "https://example.dev/a", title: "A" }]);
      expect(source.incomplete).toBe("pending");
      const fork = mgr.forkSession(a)!;
      flush();
      const forked = mgr.storeFor(fork)!.messages().at(-1)!;
      expect(forked.reasoning).toBe("deep thought");
      expect(forked.reasoningMs).toBe(source.reasoningMs);
      expect(forked.sources).toEqual(source.sources);
      expect(forked.incomplete).toBe("pending");
    });
  });

  it("reasoning/sources/incomplete survive a real persist → close → reopen round-trip through the core schema", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => richProvider() }));
      const a = mgr.createSession();
      flush();
      await mgr.storeFor(a)!.sendMessage("hello");
      flush();
      const before = mgr.storeFor(a)!.messages();
      expect(before.at(-1)!.reasoning).toBe("deep thought");
      // Closing flushes messages through setChatMessages (core schema +
      // capMessages); reopening rehydrates through getChatMessages.
      mgr.closeSession(a);
      flush();
      mgr.openFromHistory(a);
      flush();
      expect(mgr.storeFor(a)!.messages()).toEqual(before);
      const reopened = mgr.storeFor(a)!.messages().at(-1)!;
      expect(reopened.reasoning).toBe("deep thought");
      expect(reopened.reasoningMs).toBe(before.at(-1)!.reasoningMs);
      expect(reopened.sources).toEqual([
        { id: "s1", url: "https://example.dev/a", title: "A" },
      ]);
      expect(reopened.incomplete).toBe("pending");
    });
  });

  it("old persisted sessions without the new fields open identically", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider() }));
      // Raw old-format blob, as written before reasoning/sources existed.
      localStorage.setItem(
        "markdraw-ai-chat-msgs-legacy",
        JSON.stringify([
          { role: "user", content: "remember me" },
          { role: "assistant", content: "sure", usage: { inputTokens: 3 } },
        ]),
      );
      mgr.hydrate({
        sessions: [
          { id: "legacy", title: "Legacy", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true },
        ],
        activeId: "legacy",
      });
      flush();
      expect(mgr.storeFor("legacy")!.messages()).toEqual([
        { role: "user", content: "remember me" },
        { role: "assistant", content: "sure", usage: { inputTokens: 3 } },
      ]);
    });
  });
});

describe("createAiChatSessions — in-flight partial durability", () => {
  it("a reasoning-only partial survives close and reopen", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([{ type: "reasoning-delta", text: "pondering" }]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streamingReasoning() === "pondering");
      mgr.closeSession(a);
      flush();
      g.release();
      await pending.catch(() => {});
      mgr.openFromHistory(a);
      flush();
      expect(mgr.storeFor(a)!.messages()).toEqual([
        { role: "user", content: "hi" },
        { role: "assistant", content: "", reasoning: "pondering" },
      ]);
    });
  });

  it("a sources-only partial survives close and reopen", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([{ type: "source", id: "s1", url: "https://example.dev/x" }]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streamingSources().length === 1);
      mgr.closeSession(a);
      flush();
      g.release();
      await pending.catch(() => {});
      mgr.openFromHistory(a);
      flush();
      expect(mgr.storeFor(a)!.messages()).toEqual([
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          sources: [{ id: "s1", url: "https://example.dev/x" }],
        },
      ]);
    });
  });

  it("a reasoning-only partial survives archive and restore", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([{ type: "reasoning-delta", text: "pondering" }]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streamingReasoning() === "pondering");
      mgr.archiveSession(a);
      flush();
      g.release();
      await pending.catch(() => {});
      mgr.openFromHistory(a);
      flush();
      expect(mgr.storeFor(a)!.messages()).toEqual([
        { role: "user", content: "hi" },
        { role: "assistant", content: "", reasoning: "pondering" },
      ]);
    });
  });

  it("an empty in-flight partial (nothing streamed yet) stays out on close", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streaming() === true);
      mgr.closeSession(a);
      flush();
      g.release();
      await pending.catch(() => {});
      mgr.openFromHistory(a);
      flush();
      expect(mgr.storeFor(a)!.messages()).toEqual([{ role: "user", content: "hi" }]);
    });
  });

  it("a fork during a reasoning-only partial carries that reasoning, without duplicating the source turn", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([{ type: "reasoning-delta", text: "pondering" }]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streamingReasoning() === "pondering");
      const fork = mgr.forkSession(a)!;
      flush();
      expect(mgr.storeFor(fork)!.messages()).toEqual([
        { role: "user", content: "hi" },
        { role: "assistant", content: "", reasoning: "pondering" },
      ]);
      expect(getChatMessages(fork).at(-1)).toMatchObject({ role: "assistant", reasoning: "pondering" });
      // The source turn then finishes: exactly one assistant turn, no duplicate.
      g.release();
      await pending;
      flush();
      const assistants = mgr.storeFor(a)!.messages().filter((m) => m.role === "assistant");
      expect(assistants).toHaveLength(1);
      expect(assistants[0]).toMatchObject({ content: "done-text", reasoning: "pondering" });
      // The fork keeps its own single partial turn, untouched.
      expect(mgr.storeFor(fork)!.messages()).toHaveLength(2);
    });
  });

  it("switching sessions mid-reasoning keeps the in-flight partial in its own store", async () => {
    await withRoot(async (create) => {
      const g = gatedParts([{ type: "reasoning-delta", text: "pondering" }]);
      const mgr = create(() => createAiChatSessions({ getProvider: () => g.provider }));
      const a = mgr.createSession();
      flush();
      const pending = mgr.storeFor(a)!.sendMessage("hi");
      await until(() => mgr.storeFor(a)!.streamingReasoning() === "pondering");
      const b = mgr.createSession();
      flush();
      mgr.activateSession(a);
      flush();
      expect(mgr.storeFor(a)!.streamingReasoning()).toBe("pondering");
      expect(mgr.storeFor(b)!.streamingReasoning()).toBe("");
      g.release();
      await pending;
      expect(mgr.storeFor(a)!.messages().at(-1)).toMatchObject({
        content: "done-text",
        reasoning: "pondering",
      });
    });
  });
});

describe("createAiChatSessions — Go session id", () => {
  it("hands each session its own opaque sessionId, stable across turns, including forks", async () => {
    await withRoot(async (create) => {
      const seen: Array<string | undefined> = [];
      const provider: AIProvider = {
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
      const mgr = create(() => createAiChatSessions({ getProvider: () => provider }));
      const first = mgr.createSession();
      const second = mgr.createSession();
      await mgr.storeFor(first)!.sendMessage("a");
      await mgr.storeFor(first)!.sendMessage("a2");
      await mgr.storeFor(second)!.sendMessage("b");
      const fork = mgr.forkSession(first)!;
      await mgr.storeFor(fork)!.sendMessage("c");
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      expect(seen).toHaveLength(4);
      for (const id of seen) expect(id).toMatch(uuid);
      // Stable across one conversation's turns, distinct across conversations
      // and the fork, and never the local id (it encodes the creation time).
      expect(seen[0]).toBe(seen[1]);
      expect(new Set([seen[0], seen[2], seen[3]]).size).toBe(3);
      for (const local of [first, second, fork]) expect(seen).not.toContain(local);

      // Closing the chat and reopening it from history keeps its id.
      mgr.closeSession(first);
      flush();
      mgr.openFromHistory(first);
      flush();
      await mgr.storeFor(first)!.sendMessage("a3");
      expect(seen[4]).toBe(seen[0]);
    });
  });

  it("keeps every chat past 50: the oldest and the pinned ones are not deleted", async () => {
    await withRoot(async (create) => {
      const provider: AIProvider = {
        async *chat() {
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
      const mgr = create(() => createAiChatSessions({ getProvider: () => provider }));
      const meta = (id: string, lastActiveAt: number, isOpen: boolean) => ({
        id,
        title: id,
        createdAt: lastActiveAt,
        lastActiveAt,
        isArchived: false,
        isOpen,
      });
      const later = Date.now() + 1_000_000;
      const sessions = [
        meta("victim", 0, true),
        meta("pinned-old", 1, false),
        ...Array.from({ length: 49 }, (_, i) => meta(`s${i}`, later + i, false)),
      ];
      mgr.hydrate({ sessions, activeId: "victim" });
      flush();
      await mgr.storeFor("victim")!.sendMessage("first");
      mgr.setPinned("pinned-old", true);
      mgr.activateSession(mgr.createSession()); // 52 sessions: no cap, nothing is evicted
      flush();
      mgr.flushAll();
      expect(mgr.allSessions()).toHaveLength(52);
      expect(mgr.allSessions().some((m) => m.id === "victim")).toBe(true);
      expect(mgr.allSessions().some((m) => m.id === "pinned-old")).toBe(true);
      // The index on storage still lists all of them.
      expect(getChatSessionsIndex()!.sessions).toHaveLength(52);
      expect(getChatMessages("victim").map((m) => m.content)).toContain("first");
    });
  });

  it("flushAll keeps a chat whose file this version cannot read whole", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
      const id = "chat-unreadable";
      // One entry the schema refuses: the store opens with the valid one,
      // but flushing must not rewrite the file and lose the refused entry.
      const raw = JSON.stringify([{ role: "user", content: "kept" }, { role: "bogus", content: "refused" }]);
      localStorage.setItem(`markdraw-ai-chat-msgs-${id}`, raw);
      mgr.hydrate({
        sessions: [{ id, title: "Unreadable", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }],
        activeId: id,
      });
      flush();
      mgr.flushAll();
      expect(localStorage.getItem(`markdraw-ai-chat-msgs-${id}`)).toBe(raw);
    });
  });

  it("flushAll keeps a chat of which this version can read nothing", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
      const raw = JSON.stringify([{ role: "bogus", content: "refused" }]);
      localStorage.setItem("markdraw-ai-chat-msgs-chat-other", raw);
      mgr.hydrate({
        sessions: [{ id: "chat-other", title: "Other", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }],
        activeId: "chat-other",
      });
      flush();
      mgr.flushAll();
      expect(localStorage.getItem("markdraw-ai-chat-msgs-chat-other")).toBe(raw);
    });
  });

  it("flushAll before the chats are on the screen leaves the history as it is", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
      const kept = JSON.stringify({ sessions: [{ id: "chat-a", title: "A", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: false }], activeId: null });
      localStorage.setItem("markdraw-ai-chat-sessions", kept);
      mgr.flushAll();
      expect(localStorage.getItem("markdraw-ai-chat-sessions")).toBe(kept);
    });
  });

  it("flushAll writes a chat made inside the debounce window", async () => {
    await withRoot(async (create) => {
      const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
      const id = mgr.createSession();
      flush();
      await mgr.storeFor(id)!.sendMessage("before the flush");
      mgr.flushAll();
      expect(getChatMessages(id).map((m) => m.content)).toContain("before the flush");
    });
  });

  it("with no room, the list of the chats waits: its timer throws nothing, and a later flush writes it", async () => {
    let isFull = true;
    setChatStorage({
      getItem: (key) => localStorage.getItem(key),
      removeItem: (key) => localStorage.removeItem(key),
      setItem: (key, value) => {
        if (isFull) throw new DOMException("full", "QuotaExceededError");
        localStorage.setItem(key, value);
      },
    });
    vi.useFakeTimers();
    try {
      await withRoot(async (create) => {
        const mgr = create(() => createAiChatSessions({ getProvider: () => stubProvider("ok") }));
        const id = mgr.createSession();
        flush();
        expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
        expect(() => mgr.setMode(id, "plan")).not.toThrow();
        expect(getChatSessionsIndex()).toBeNull();
        isFull = false;
        mgr.flushAll();
        expect(getChatSessionsIndex()!.sessions.map((m) => [m.id, m.mode])).toEqual([[id, "plan"]]);
      });
    } finally {
      vi.useRealTimers();
      setChatStorage(null);
    }
  });
});

describe("createAiChatSessions — what a reopened chat still says (MRK-236)", () => {
  it("the typed lines, the failure of a reply and the place of its file survive closing and reopening", async () => {
    localStorage.clear();
    const provider: AIProvider = {
      async *chat() {
        yield { type: "tool-call", toolCallId: "t", toolName: "app__create_file", source: "app", args: { path: "a.md" } };
        yield { type: "tool-result", toolCallId: "t", toolName: "app__create_file", result: { status: "created" } };
        yield { type: "text-delta", text: "half" };
        yield { type: "error", code: "network", message: "offline" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const opened: unknown[] = [];
    const { sessions, dispose } = createRoot((dispose) => ({
      dispose,
      sessions: createAiChatSessions({
        getProvider: () => provider,
        locateFile: (path) => ({ rootPath: "/w", path }),
        openFile: (file) => opened.push(file),
      }),
    }));
    try {
      const id = sessions.createSession();
      flush();
      await sessions.storeFor(id)!.sendMessage("first line\n  second line");
      flush();
      sessions.closeSession(id);
      flush();
      expect(sessions.storeFor(id)).toBeUndefined();
      sessions.openFromHistory(id);
      flush();
      const store = sessions.storeFor(id)!;
      const [question, reply] = store.messages();
      expect(question!.content).toBe("first line\n  second line");
      expect(reply!.error).toEqual({ code: "network", message: "offline" });
      expect(reply!.tools![0]!.file).toEqual({ rootPath: "/w", path: "a.md" });
      expect(store.error()).toBeNull();
      store.openFile!(reply!.tools![0]!.file!);
      expect(opened).toEqual([{ rootPath: "/w", path: "a.md" }]);
    } finally {
      dispose();
    }
  });
});
