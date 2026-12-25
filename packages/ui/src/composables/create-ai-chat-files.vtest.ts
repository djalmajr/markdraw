import { describe, expect, it } from "vitest";
import { createAiChatFiles, isInsideItsFolder } from "./create-ai-chat-files.ts";
import type { ChatFileLocation } from "./create-ai-chat-store.ts";

/** A disk (absolute paths) and the open folders. `log` is what the person sees. */
function host(disk: string[], open: string[], slow: Record<string, Promise<void>> = {}) {
  const roots = new Map(open.map((path) => [`id:${path}`, path]));
  const log: string[] = [];
  const files = createAiChatFiles({
    roots: () => roots,
    // The rule of the app's tools: one folder, the path as it is; several, the
    // first segment names the folder.
    resolveToolPath: (path) => {
      const list = [...roots.values()];
      if (list.length === 1) return { rootPath: list[0]!, path };
      const name = path.split("/")[0]!;
      const rootPath = list.find((root) => root.endsWith(`/${name}`));
      return rootPath ? { rootPath, path: path.slice(name.length + 1) } : null;
    },
    isGone: async ({ rootPath, path }) => {
      log.push(`read ${rootPath}/${path}`);
      await slow[path];
      return !disk.includes(`${rootPath}/${path}`);
    },
    openFile: (path, rootId) => void log.push(`open ${rootId} ${path}`),
    onGone: (path) => void log.push(`gone ${path}`),
    onFolderClosed: (path) => void log.push(`closed ${path}`),
  });
  /** What the click showed, without the reads. */
  const shown = () => log.filter((line) => !line.startsWith("read "));
  return { files, log, shown, roots };
}

describe("where a tool path is", () => {
  it("is the folder that the app's tool used, in one spelling", () => {
    const h = host([], ["/w/one", "/w/two"]);
    expect(h.files.locate("two/./docs//notes.md", true)).toEqual({ rootPath: "/w/two", path: "docs/notes.md" });
    expect(h.files.locate("two\\docs\\notes.md", true)).toEqual({ rootPath: "/w/two", path: "docs/notes.md" });
  });

  it("is the innermost open folder for an absolute path of any server", () => {
    const h = host([], ["/w", "/w/one"]);
    expect(h.files.locate("/w/one/docs/a.md", false)).toEqual({ rootPath: "/w/one", path: "docs/a.md" });
  });

  it.each([
    ["an absolute path outside the open folders", "/home/u/.bashrc", false],
    ["a folder whose name only starts like an open one", "/ws2/a.md", false],
    ["an open folder itself", "/ws/", false],
    ["a relative path of another server", "notes.md", false],
    ["a drive letter in a path of the app's tool", "C:/Windows/x.md", true],
    ["an absolute path that goes out with ..", "/ws/../etc/x.md", false],
    ["a path that goes out with .. in the middle", "docs/../../secret.md", true],
    ["a path that starts with ..", "../secret.md", true],
    ["a Windows path that goes out", "docs\\..\\..\\secret.md", true],
  ])("is not known for %s", (_, path, inApp) => {
    expect(host([], ["/ws"]).files.locate(path, inApp)).toBeNull();
  });

  it("a name with two dots in it is a name", () => {
    expect(host([], ["/ws"]).files.locate("a..b/..notes.md", true)).toEqual({ rootPath: "/ws", path: "a..b/..notes.md" });
  });
});

describe("a folder of Windows", () => {
  const ROOT = "C:\\Users\\me\\notes";

  it("has the file of an absolute path in any spelling of its folder", () => {
    const place = { rootPath: ROOT, path: "Docs/a.md" };
    for (const path of ["C:\\Users\\me\\notes\\Docs\\a.md", "c:/Users/me/notes/Docs/a.md"]) {
      expect(host([], [ROOT]).files.locate(path, false)).toEqual(place);
    }
    expect(host([], ["\\\\server\\share"]).files.locate("\\\\server\\share\\a.md", false)).toEqual({
      rootPath: "\\\\server\\share",
      path: "a.md",
    });
    expect(host([], [ROOT]).files.locate("C:\\Users\\me\\notes2\\a.md", false)).toBeNull();
    expect(host([], [ROOT]).files.locate("D:\\Users\\me\\notes\\a.md", false)).toBeNull();
  });

  it("opens a kept place whose folder was written in another spelling", async () => {
    const h = host([`${ROOT}/a.md`], [ROOT]);
    await h.files.open({ rootPath: "c:/Users/me/notes", path: "a.md" });
    expect(h.shown()).toEqual([`open id:${ROOT} a.md`]);
  });

  it.each(["C:/Windows/x.md", "C:\\Windows\\x.md", "D:x.md", "./c:/x.md"])(
    "never reads or opens a kept path with a drive letter: %s",
    async (path) => {
      const h = host([`${ROOT}/${path}`], [ROOT]);
      expect(isInsideItsFolder({ rootPath: ROOT, path })).toBe(false);
      await h.files.open({ rootPath: ROOT, path });
      expect(h.log).toEqual([]);
    },
  );

  it("in a folder of another system, a colon in a name is only a name", () => {
    expect(isInsideItsFolder({ rootPath: "/ws", path: "a:b.md" })).toBe(true);
    expect(isInsideItsFolder({ rootPath: "/ws", path: "C:/x.md" })).toBe(false);
  });
});

describe("a click on the row of a file", () => {
  it("opens the file of its own folder when two folders have the same name", async () => {
    const h = host(["/w/one/notes.md", "/w/two/notes.md"], ["/w/one", "/w/two"]);
    await h.files.open(h.files.locate("two/notes.md", true)!);
    expect(h.shown()).toEqual(["open id:/w/two notes.md"]);
  });

  it("says that the file is gone, and never opens the one of the same name elsewhere", async () => {
    const h = host(["/w/one/notes.md"], ["/w/one", "/w/two"]);
    await h.files.open({ rootPath: "/w/two", path: "notes.md" });
    expect(h.shown()).toEqual(["gone notes.md"]);
  });

  it("says that the folder is closed, reads nothing and opens no folder", async () => {
    const h = host(["/w/one/notes.md", "/w/two/notes.md"], ["/w/one"]);
    await h.files.open({ rootPath: "/w/two", path: "notes.md" });
    expect(h.log).toEqual(["closed notes.md"]);
    expect([...h.roots.values()]).toEqual(["/w/one"]);
  });

  it("says that the folder is closed when it closes while the disk answers", async () => {
    let answer = () => {};
    const h = host(["/w/one/a.md"], ["/w/one"], { "a.md": new Promise<void>((resolve) => (answer = resolve)) });
    const opening = h.files.open({ rootPath: "/w/one", path: "a.md" });
    h.roots.clear();
    answer();
    await opening;
    expect(h.shown()).toEqual(["closed a.md"]);
  });

  it("does not trust the kept place: nothing outside an open folder is read or opened", async () => {
    const h = host(["/etc/passwd", "/ws/../etc/passwd"], ["/ws"]);
    await h.files.open({ rootPath: "/etc", path: "passwd" });
    expect(h.log).toEqual(["closed passwd"]);
    await h.files.open({ rootPath: "/ws", path: "../etc/passwd" });
    await h.files.open({ rootPath: "/ws/..", path: "etc/passwd" });
    expect(h.log).toEqual(["closed passwd", "closed etc/passwd"]);
  });

  it("two quick clicks: only the last one shows something, also when the first file is gone", async () => {
    let answer = () => {};
    const slow = { "a.md": new Promise<void>((resolve) => (answer = resolve)) };
    const place = (path: string): ChatFileLocation => ({ rootPath: "/w/one", path });
    for (const disk of [["/w/one/a.md", "/w/one/b.md"], ["/w/one/b.md"]]) {
      const h = host(disk, ["/w/one"], slow);
      const first = h.files.open(place("a.md"));
      await h.files.open(place("b.md"));
      answer();
      await first;
      expect(h.shown()).toEqual(["open id:/w/one b.md"]);
    }
  });
});
