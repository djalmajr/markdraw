import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiContextItem } from "./ai-context.ts";
import {
  createAiDraftRegistry,
  getAiDraftRegistry,
  installAiDraftRegistry,
  joinDrafts,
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

  it("has() tells that text or a token is parked, and takes nothing", () => {
    const addContextItem = vi.fn();
    const registry = createAiDraftRegistry({ addContextItem });
    const token = { token: "@sel", ref: { kind: "item" as const, itemId: ITEM.id } };
    expect(registry.has("s1")).toBe(false);
    registry.set("s1", draft("  "));
    expect(registry.has("s1")).toBe(false);
    registry.set("s1", { text: "", tokens: [token], items: [ITEM] });
    expect(registry.has("s1")).toBe(true);
    expect(registry.has("s2")).toBe(false);
    expect(addContextItem).not.toHaveBeenCalled();
    expect(registry.take("s1")).toEqual({ text: "", tokens: [token], items: [ITEM] });
    registry.set("s1", draft("written"));
    expect(registry.has("s1")).toBe(true);
    registry.drop("s1");
    registry.setEdit("s1", { ...draft("edited"), index: 0, original: "q" });
    expect(registry.has("s1")).toBe(true);
  });

  it("set() replaces an earlier entry for the same session", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", draft("old"));
    registry.set("s1", draft("new"));
    expect(registry.take("s1")?.text).toBe("new");
  });
});

describe("edits, and what comes back unsent (MRK-238)", () => {
  const EDIT = { ...draft("edited"), index: 2, original: "q" };

  it("an edit and the draft behind it are kept apart, per conversation, and dropped together", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", draft("behind"));
    registry.setEdit("s1", EDIT);
    expect(registry.takeEdit("s2", () => true)).toBeUndefined();
    expect(registry.takeEdit("s1", () => true)).toEqual(EDIT);
    expect(registry.take("s1")?.text).toBe("behind");
    registry.set("s1", draft("behind"));
    registry.setEdit("s1", EDIT);
    registry.drop("s1");
    expect(registry.takeEdit("s1", () => true)).toBeUndefined();
    expect(registry.take("s1")).toBeUndefined();
  });

  it("an edit whose message is gone goes before the draft behind it", () => {
    const registry = createAiDraftRegistry();
    registry.set("s1", draft("behind"));
    registry.setEdit("s1", EDIT);
    expect(registry.takeEdit("s1", () => false)).toBeUndefined();
    expect(registry.take("s1")?.text).toBe("edited\n\nbehind");
  });

  it("gives back to the composer on the screen, else before the parked draft", () => {
    const registry = createAiDraftRegistry();
    const receive = vi.fn(() => true);
    const detach = registry.attach("s1", receive);
    expect(registry.giveBack("s1", draft("one"))).toBe(true);
    expect(receive.mock.calls).toEqual([[draft("one")]]);
    expect(registry.take("s1")).toBeUndefined();
    // The newer composer of the same chat stays when the older one leaves.
    registry.attach("s1", () => false);
    detach();
    registry.set("s1", draft("behind"));
    expect(registry.giveBack("s1", draft("two"))).toBe(false);
    expect(registry.take("s1")?.text).toBe("two\n\nbehind");
  });

  it("joins without an empty side, and names apart the same word for two things", () => {
    expect(joinDrafts(draft("a"), draft("  ")).text).toBe("a");
    expect(joinDrafts(draft(""), { ...draft("b"), caret: [1, 1] })).toMatchObject({ text: "b", caret: [1, 1] });
    const word = (itemId: string) => [{ token: "@x", ref: { kind: "item" as const, itemId } }];
    const joined = joinDrafts(
      { text: "@x and @xy", tokens: word("1"), items: [] },
      { text: "@x", tokens: word("2"), items: [] },
    );
    expect(joined.text).toBe("@x-2 and @xy\n\n@x");
    expect(joined.tokens).toEqual([...word("2"), { token: "@x-2", ref: { kind: "item", itemId: "1" } }]);
    expect(joinDrafts({ text: "@x", tokens: word("1"), items: [] }, { text: "@x", tokens: word("1"), items: [] })).toMatchObject({
      text: "@x\n\n@x",
      tokens: word("1"),
    });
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