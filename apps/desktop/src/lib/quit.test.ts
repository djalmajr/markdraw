import { describe, expect, it } from "bun:test";
import { createQuit, type QuitDeps } from "./quit.ts";

function deps(over: Partial<QuitDeps> = {}): QuitDeps {
  return {
    panes: () => [],
    activePane: () => ({}) as never,
    scratchHasContent: () => false,
    rootPathOf: () => undefined,
    rootNameOf: () => "",
    disk: {
      read: async () => ({ error: "none", missing: true, notText: false }),
      isOurs: () => true,
      wrote: () => {},
      holdBack: () => {},
      settled: async () => {},
      asking: () => () => {},
    },
    ask: async () => false,
    isDialogOpen: () => false,
    showWindow: async () => {},
    isInstalling: () => false,
    exit: async () => {},
    ...over,
  };
}

describe("the chats on the way out", () => {
  it("quit flushes the chats before it leaves, within the documents' limit", async () => {
    const calls: number[] = [];
    const leaving = createQuit(deps({
      chats: { flush: async (limitMs) => void calls.push(limitMs) },
    }));
    await leaving.quit();
    expect(calls).toEqual([2_000]);
  });

  it("lastSave flushes the chats too, when the system ends the app", async () => {
    const calls: number[] = [];
    const leaving = createQuit(deps({
      chats: { flush: async (limitMs) => void calls.push(limitMs) },
    }));
    await leaving.lastSave(async () => true);
    expect(calls).toEqual([2_000]);
  });

  it("a chat flush that fails does not stop the quit", async () => {
    const leaving = createQuit(deps({
      chats: { flush: async () => { throw new Error("disk refused"); } },
    }));
    await expect(leaving.quit()).resolves.toBeUndefined();
  });

  it("without a chats dep, quit is unchanged", async () => {
    await expect(createQuit(deps()).quit()).resolves.toBeUndefined();
  });
});
