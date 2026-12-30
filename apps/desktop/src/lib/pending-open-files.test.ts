// That the question of the app is open from its first moment to its answer, and that the
// answer calls `replay` once, is in packages/ui/src/components/confirm-dialog.vtest.tsx.
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { createPendingOpenFiles } from "./pending-open-files.ts";

describe("files that wait to be opened", () => {
  let opened: string[];
  let isDialogOpen: boolean;
  let quiet: number;
  /** Ends the opening of the first file that is still opening. */
  let opening: (() => void)[];
  let isSlow: boolean;
  let onOpen: (path: string) => void;
  let files: ReturnType<typeof createPendingOpenFiles>;
  const turns = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

  beforeEach(() => {
    opened = [];
    opening = [];
    isDialogOpen = false;
    isSlow = false;
    quiet = 0;
    onOpen = () => {};
    files = createPendingOpenFiles({
      open: (path) => {
        opened.push(path);
        onOpen(path);
        return isSlow ? new Promise<void>((done) => opening.push(done)) : undefined;
      },
      isDialogOpen: () => isDialogOpen,
      onQuiet: () => { quiet += 1; },
    });
  });
  afterEach(() => { jest.useRealTimers(); });

  it("opens a file at once when there is no question", async () => {
    files.request("/a.md");
    await turns();
    expect(opened).toEqual(["/a.md"]);
  });

  it("opens nothing for an empty request, nor when nothing waits", async () => {
    for (const path of [null, undefined, ""]) files.request(path);
    await files.replay();
    expect(opened).toEqual([]);
  });

  it("keeps the files that come behind a question, and opens them in order after its answer", async () => {
    isDialogOpen = true;
    files.request("/a.md");
    files.request("/b.md");
    await files.replay();
    expect(opened).toEqual([]);
    isDialogOpen = false;
    await files.replay();
    expect(opened).toEqual(["/a.md", "/b.md"]);
  });

  it("stops when a file brings a question up, and goes on after its answer", async () => {
    onOpen = (path) => { isDialogOpen = path === "/a.md"; };
    files.request("/a.md");
    files.request("/b.md");
    await turns();
    expect(opened).toEqual(["/a.md"]);
    isDialogOpen = false;
    await files.replay();
    expect(opened).toEqual(["/a.md", "/b.md"]);
  });

  it("opens one at a time, in the order in which they came", async () => {
    isSlow = true;
    files.request("/a.md");
    files.request("/b.md");
    await turns();
    // Comes while the first one opens.
    files.request("/c.md");
    let isDone = false;
    void files.replay().then(() => { isDone = true; });
    for (const expected of [["/a.md"], ["/a.md", "/b.md"], ["/a.md", "/b.md", "/c.md"]]) {
      await turns();
      expect(opened).toEqual(expected);
      expect(isDone).toBe(false);
      opening.shift()!();
    }
    await turns();
    expect(isDone).toBe(true);
  });

  it("opens a file that comes in any turn after the last one", async () => {
    for (let wait = 0; wait < 8; wait += 1) {
      opened = [];
      files.request("/a.md");
      for (let i = 0; i < wait; i += 1) await Promise.resolve();
      files.request("/b.md");
      await turns();
      expect(opened).toEqual(["/a.md", "/b.md"]);
    }
  });

  it("opens the files behind one that fails", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    onOpen = (path) => { if (path === "/a.md") throw new Error("boom"); };
    files.request("/a.md");
    files.request("/b.md");
    await turns();
    expect(opened).toEqual(["/a.md", "/b.md"]);
    error.mockRestore();
  });

  it("is quiet 300 ms after the last file, once", async () => {
    jest.useFakeTimers();
    files.request("/a.md");
    await turns();
    jest.advanceTimersByTime(200);
    files.request("/b.md");
    await turns();
    jest.advanceTimersByTime(299);
    expect(quiet).toBe(0);
    jest.advanceTimersByTime(1);
    expect(quiet).toBe(1);
    jest.advanceTimersByTime(10_000);
    expect(quiet).toBe(1);
  });

  it("is not quiet while a file waits for the answer to a question", async () => {
    jest.useFakeTimers();
    onOpen = (path) => { isDialogOpen = path === "/a.md"; };
    files.request("/a.md");
    files.request("/b.md");
    await turns();
    jest.advanceTimersByTime(10_000);
    expect(quiet).toBe(0);
    isDialogOpen = false;
    await files.replay();
    jest.advanceTimersByTime(300);
    expect(quiet).toBe(1);
  });
});
