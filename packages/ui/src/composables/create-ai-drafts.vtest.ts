import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiContextItem } from "./ai-context.ts";
import {
  createAiDraftRegistry,
  getAiDraftRegistry,
  installAiDraftRegistry,
  resetAiDraftRegistry,
  type AiParkedDraft,
} from "./create-ai-drafts.ts";

const ITEM: AiContextItem = {
  content: "sel text",
  id: "selection:doc.md:1",
  kind: "selection",
  label: "doc.md:3-7",
  path: "doc.md",
};

function draft(text = "hello"): AiParkedDraft {
  return { text, tokens: [], items: [] };
}

beforeEach(() => resetAiDraftRegistry());

describe("createAiDraftRegistry", () => {
  it("parks, takes back and drops by session id — entries are isolated per key", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", draft("one"));
    registry.set("s2", draft("two"));
    expect(registry.take("s1")?.text).toBe("one");
    // take() removes the entry — a second take is empty (no stale resurface).
    expect(registry.take("s1")).toBeUndefined();
    expect(registry.take("s2")?.text).toBe("two");
    registry.drop("s2");
    expect(registry.take("s2")).toBeUndefined();
    // drop on an unknown key is a no-op.
    expect(() => registry.drop("nope")).not.toThrow();
  });

  it("take() re-attaches the parked items through the host wiring, in order", () => {
    const addContextItem = vi.fn();
    const registry = createAiDraftRegistry({ addContextItem });
    const second: AiContextItem = { ...ITEM, id: "selection:doc.md:2", label: "doc.md:8-9" };
    registry.set("s1", { text: "t", tokens: [], items: [ITEM, second] });
    const taken = registry.take("s1");
    expect(taken?.items).toEqual([ITEM, second]);
    expect(addContextItem.mock.calls).toEqual([[ITEM], [second]]);
  });

  it("a bare registry (no host wiring) still parks and returns the draft", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", { text: "t", tokens: [], items: [ITEM] });
    expect(registry.take("s1")?.items).toEqual([ITEM]);
  });

  it("set() replaces an earlier entry for the same session", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", draft("old"));
    registry.set("s1", draft("new"));
    expect(registry.take("s1")?.text).toBe("new");
  });
});

describe("the app-level draft registry (install/get/reset)", () => {
  it("getAiDraftRegistry() returns the installed registry until reset", () => {
    const wired = installAiDraftRegistry({ addContextItem: vi.fn() });
    expect(getAiDraftRegistry()).toBe(wired);
    wired.set("s1", draft("x"));
    // A later install replaces it (createAppState creates it once per app
    // state) — the replacement starts empty.
    const second = installAiDraftRegistry();
    expect(getAiDraftRegistry()).toBe(second);
    expect(second.take("s1")).toBeUndefined();
    resetAiDraftRegistry();
    // After reset a bare registry is created on demand.
    const bare = getAiDraftRegistry();
    expect(bare).not.toBe(second);
    expect(bare.take("s1")).toBeUndefined();
  });
});