import { beforeEach, describe, expect, it, mock } from "bun:test";

const calls: { command: string; args: Record<string, unknown>; end: (error?: string) => void }[] = [];
mock.module("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ command, args, end: (error) => (error ? reject(error) : resolve()) });
    }),
}));

const { movePath, renameFile, trashPath, writeFile } = await import("./fs.ts");

const GONE = "The file was renamed, moved or deleted before it was saved";
const sent = () => calls.map(({ command, args }) => [command, args.path ?? args.oldRelative ?? args.srcRelative ?? args.relative]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => { calls.length = 0; });

describe("writeFile", () => {
  it("is sent at once, in the order of the calls", () => {
    void writeFile("/ws/a.md", "1");
    void writeFile("/ws/a.md", "2");
    expect(calls.map(({ args }) => args)).toEqual([
      { path: "/ws/a.md", content: "1" },
      { path: "/ws/a.md", content: "2" },
    ]);
  });

  // The backend has finished and the page does not know yet: a write sent now
  // would bring the old name back.
  for (const [name, remove] of [
    ["rename", () => renameFile("/ws", "docs/a.md", "docs/b.md")],
    ["rename of its folder", () => renameFile("/ws", "docs", "other")],
    ["move", () => movePath("/ws", "docs/a.md", "/other", "a.md")],
    ["delete", () => trashPath("/ws", "docs/a.md")],
  ] as const) {
    it(`is refused, and not sent, when a ${name} called before it took the file away`, async () => {
      const removed = remove();
      const written = writeFile("/ws/docs/a.md", "text").then(() => "saved", (error: Error) => error.message);
      await settle();
      expect(calls).toHaveLength(1);
      calls[0]!.end();
      await removed;
      expect(await written).toBe(GONE);
      expect(calls).toHaveLength(1);
    });

    it(`is sent when the ${name} called before it fails`, async () => {
      const removed = remove().then(() => "done", () => "failed");
      const written = writeFile("/ws/docs/a.md", "text");
      calls[0]!.end("no");
      expect(await removed).toBe("failed");
      await settle();
      expect(sent().at(-1)).toEqual(["write_file", "/ws/docs/a.md"]);
      calls[1]!.end();
      await written;
    });
  }

  it("is refused when a second rename, called while it waited for one that failed, took the file away", async () => {
    const first = renameFile("/ws", "docs/a.md", "docs/b.md").catch(() => {});
    const written = writeFile("/ws/docs/a.md", "text").then(() => "saved", (error: Error) => error.message);
    const second = renameFile("/ws", "docs/a.md", "docs/c.md");
    calls[0]!.end("no");
    await first;
    await settle();
    expect(sent().map(([command]) => command)).toEqual(["rename_file", "rename_file"]);
    calls[1]!.end();
    await second;
    expect(await written).toBe(GONE);
    expect(calls).toHaveLength(2);
  });

  it("does not wait for a rename of another file", () => {
    void renameFile("/ws", "docs/a.md", "docs/b.md");
    void writeFile("/ws/docs/a.md.bak", "text");
    void writeFile("/ws/docs/b.md", "text");
    expect(sent().slice(1)).toEqual([["write_file", "/ws/docs/a.md.bak"], ["write_file", "/ws/docs/b.md"]]);
  });

  it("creates the old name again once the page knows about the rename", async () => {
    const renamed = renameFile("/ws", "a.md", "b.md");
    calls[0]!.end();
    await renamed;
    void writeFile("/ws/a.md", "a new draft");
    expect(sent().at(-1)).toEqual(["write_file", "/ws/a.md"]);
  });
});
