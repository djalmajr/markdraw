// The keeper of the files asked from outside: startup keeps every file
// of the command line in order, and a file asked twice opens once.
import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";

const invoked: Array<{ cmd: string; args?: unknown }> = [];
let startupArgs: string[] = [];
let sentFiles: Array<{ path: string; tried: boolean }> = [];
let fileOpenedFails = false;

mock.module("./chaos-invoke.ts", () => ({
  invoke: async <T>(cmd: string, args?: unknown): Promise<T> => {
    invoked.push({ cmd, args });
    if (cmd === "get_startup_args") return startupArgs as T;
    if (cmd === "files_sent_to_open") return sentFiles as T;
    if (cmd === "file_opened") {
      if (fileOpenedFails) throw new Error("ipc down");
      return undefined as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  },
}));

const { createFilesToOpen } = await import("./files-to-open.ts");

describe("files to open", () => {
  beforeEach(() => {
    invoked.length = 0;
    startupArgs = [];
    sentFiles = [];
    fileOpenedFails = false;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("startup gives every argument in command-line order, refused types included", async () => {
    // Rust drops flags and empty arguments; the type rule is not applied
    // here, so a refused type reaches the opener and is told there.
    startupArgs = ["/café notes/a.md", "/b.html", "/c.bin", "/d.excalidraw"];
    const files = createFilesToOpen(async () => {});
    expect(await files.startup()).toEqual(["/café notes/a.md", "/b.html", "/c.bin", "/d.excalidraw"]);
  });

  it("startup is empty when the command line had no argument", async () => {
    startupArgs = [];
    const files = createFilesToOpen(async () => {});
    expect(await files.startup()).toEqual([]);
  });

  it("the same file asked twice opens once", async () => {
    const opened: string[] = [];
    const files = createFilesToOpen(async (path) => { opened.push(path); });
    await Promise.all([files.open("/a.md"), files.open("/a.md")]);
    expect(opened).toEqual(["/a.md"]);
    // The settle (the `file_opened` tell) waits a second, after the save.
  });

  it("a failed file_opened tell still frees the file for the next ask", async () => {
    jest.useFakeTimers();
    fileOpenedFails = true;
    const opened: string[] = [];
    const files = createFilesToOpen(async (path) => { opened.push(path); });
    await files.open("/a.md");
    const originalError = console.error;
    console.error = () => {};
    try {
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
    } finally {
      console.error = originalError;
    }
    // The tell failed, but the file is not stuck in `seen` for ever.
    await files.open("/a.md");
    expect(opened).toEqual(["/a.md", "/a.md"]);
  });

  it("sent drops the files this page already opened", async () => {
    sentFiles = [{ path: "/a.md", tried: false }, { path: "/b.md", tried: false }];
    const files = createFilesToOpen(async () => {});
    await files.open("/a.md");
    expect(await files.sent()).toEqual([{ path: "/b.md", tried: false }]);
  });
});
