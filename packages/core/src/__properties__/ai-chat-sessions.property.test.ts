import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
  type ChatSessionsIndex,
  type ChatStorage,
  type PersistedChatMessage,
  type PersistedChatSessionMeta,
  getChatMessages,
  getChatSessionsIndex,
  groupChatSessions,
  setChatMessages,
  setChatSessionsIndex,
  setChatStorage,
} from "../ai-chat-sessions.ts";
import { installLocalStorageMock } from "../test-utils.ts";

const metaArb: fc.Arbitrary<PersistedChatSessionMeta> = fc.record({
  id: fc.string({ minLength: 1, maxLength: 12 }),
  title: fc.string({ maxLength: 30 }),
  createdAt: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  lastActiveAt: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  isArchived: fc.boolean(),
  isOpen: fc.boolean(),
});

// Unique ids so set-based assertions hold.
const sessionsArb: fc.Arbitrary<PersistedChatSessionMeta[]> = fc
  .array(metaArb, { minLength: 0, maxLength: 80 })
  .map((arr) => {
    const seen = new Set<string>();
    return arr.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
  });

const messageArb: fc.Arbitrary<PersistedChatMessage> = fc.record({
  role: fc.constantFrom("user", "assistant") as fc.Arbitrary<"user" | "assistant">,
  content: fc.string({ maxLength: 40 }),
});

function memoryStorage(): ChatStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

beforeEach(() => {
  installLocalStorageMock();
  localStorage.clear();
});
afterEach(() => setChatStorage(null));

describe("ai-chat-sessions invariants (property)", () => {
  it("an index round-trips through an installed storage, however many sessions", () => {
    fc.assert(
      fc.property(sessionsArb, (sessions) => {
        const storage = memoryStorage();
        setChatStorage(storage);
        const activeId = sessions.length ? sessions[0]!.id : null;
        const index: ChatSessionsIndex = { sessions, activeId };
        setChatSessionsIndex(index);
        expect(getChatSessionsIndex()).toEqual(index);
        // Nothing leaked to localStorage.
        expect(localStorage.getItem("markdraw-ai-chat-sessions")).toBeNull();
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("messages round-trip through an installed storage", () => {
    fc.assert(
      fc.property(fc.array(messageArb, { maxLength: 20 }), (messages) => {
        setChatStorage(memoryStorage());
        setChatMessages("chat-x", messages);
        expect(getChatMessages("chat-x")).toEqual(messages);
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("groupChatSessions partitions exactly — every session lands in one bucket", () => {
    fc.assert(
      fc.property(sessionsArb, fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }), (sessions, now) => {
        const g = groupChatSessions(sessions, now);
        const total = g.today.length + g.yesterday.length + g.previous7Days.length + g.older.length + g.archived.length;
        expect(total).toBe(sessions.length);
        const ids = [...g.today, ...g.yesterday, ...g.previous7Days, ...g.older, ...g.archived].map((s) => s.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids)).toEqual(new Set(sessions.map((s) => s.id)));
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("archived sessions always go to the archived bucket regardless of date", () => {
    fc.assert(
      fc.property(sessionsArb, fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }), (sessions, now) => {
        const g = groupChatSessions(sessions, now);
        const archivedIds = new Set(sessions.filter((s) => s.isArchived).map((s) => s.id));
        expect(new Set(g.archived.map((s) => s.id))).toEqual(archivedIds);
        return true;
      }),
      { numRuns: 100 },
    );
  });
});
