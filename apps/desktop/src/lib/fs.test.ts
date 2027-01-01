import { beforeEach, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";

const calls: { command: string; args: Record<string, unknown>; end: (error?: string) => void }[] = [];
mock.module("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ command, args, end: (error) => (error ? reject(error) : resolve()) });
    }),
}));

const { movePath, openDirectory, renameFile, saveFileDialog, trashPath, writeFile } = await import("./fs.ts");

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

describe("the file dialogs", () => {
  const ids = () => calls.map(({ args }) => args.callId);

  it("openDirectory carries one id per call, as the guard in Rust reads it", async () => {
    const first = openDirectory();
    const second = openDirectory();
    expect(calls.map(({ command }) => command)).toEqual(["open_directory_dialog", "open_directory_dialog"]);
    for (const id of ids()) {
      // Rust counts an empty id as none, which always runs: a blank id would
      // let the re-sent call open the second window anyway.
      expect(typeof id, "the id must be a string").toBe("string");
      expect(id).not.toBe("");
    }
    expect(ids()[0]).not.toBe(ids()[1]);
    calls.forEach(({ end }) => end());
    await Promise.all([first, second]);
  });

  it("saveFileDialog carries one id per call and the place it was asked for", async () => {
    const first = saveFileDialog("/ws/.markdraw/chats", "chat.md");
    const second = saveFileDialog(null, "note.md");
    expect(calls.map(({ command }) => command)).toEqual(["save_file_dialog", "save_file_dialog"]);
    expect(calls[0]!.args).toMatchObject({ defaultDir: "/ws/.markdraw/chats", defaultName: "chat.md" });
    expect(calls[1]!.args).toMatchObject({ defaultDir: null, defaultName: "note.md" });
    for (const id of ids()) {
      expect(typeof id, "the id must be a string").toBe("string");
      expect(id).not.toBe("");
    }
    expect(ids()[0]).not.toBe(ids()[1]);
    calls.forEach(({ end }) => end());
    await Promise.all([first, second]);
  });

  it("app.tsx asks for every save through the one function", () => {
    // Reading the page as text: the rule is that no site can hold the command
    // to itself and forget the id — only `saveFileDialog` may name it.
    const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
    expect(app).not.toContain('"save_file_dialog"');
  });
});
