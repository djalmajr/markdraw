import { describe, expect, it } from "vitest";
import { createAiChatFiles } from "./create-ai-chat-files.ts";
import type { ChatFileLocation } from "./create-ai-chat-store.ts";

/** A disk (absolute paths) and the open folders. `log` is what the person sees. */
function host(disk: string[], open: string[]) {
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
    isGone: async ({ rootPath, path }) => !disk.includes(`${rootPath}/${path}`),
    openFolder: async (path) => {
      log.push(`folder ${path}`);
      roots.set(`id:${path}`, path);
      return true;
    },
    openFile: (path, rootId) => void log.push(`open ${rootId} ${path}`),
    onGone: (path) => void log.push(`gone ${path}`),
  });
  return { files, log, roots };
}

describe("createAiChatFiles", () => {
  it("opens the file of its own folder when two folders have the same name", async () => {
    const h = host(["/w/one/notes.md", "/w/two/notes.md"], ["/w/one", "/w/two"]);
    const file = h.files.locate("two/notes.md", "app")!;
    await h.files.open("two/notes.md", file);
    expect(h.log).toEqual(["open id:/w/two notes.md"]);
  });

  it("says that the file is gone, and never opens the one of the same name elsewhere", async () => {
    const h = host(["/w/one/notes.md"], ["/w/one", "/w/two"]);
    await h.files.open("two/notes.md", { rootPath: "/w/two", path: "notes.md" });
    expect(h.log).toEqual(["gone notes.md"]);
  });

  it("opens the folder again when it was closed after the reply", async () => {
    const h = host(["/w/one/notes.md", "/w/two/notes.md"], ["/w/one"]);
    await h.files.open("notes.md", { rootPath: "/w/two", path: "notes.md" });
    expect(h.log).toEqual(["folder /w/two", "open id:/w/two notes.md"]);
  });

  it("a chat without the place: the only candidate opens, two are no answer", async () => {
    const one = host(["/w/two/a.md"], ["/w/one", "/w/two"]);
    await one.files.open("a.md");
    expect(one.log).toEqual(["open id:/w/two a.md"]);
    const both = host(["/w/one/a.md", "/w/two/a.md"], ["/w/one", "/w/two"]);
    await both.files.open("a.md");
    expect(both.log).toEqual(["gone a.md"]);
  });

  it("reads an absolute path of another server in the innermost open folder", () => {
    const h = host([], ["/w", "/w/one"]);
    expect(h.files.locate("/w/one/docs/a.md", "disk")).toEqual({ rootPath: "/w/one", path: "docs/a.md" });
    expect(h.files.locate("/other/a.md", "disk")).toEqual({ rootPath: "/other", path: "a.md" });
    // Nobody knows what a relative path of another server counts from.
    expect(h.files.locate("a.md", "disk")).toBeNull();
  });

  it("two quick clicks open only the last one", async () => {
    const h = host(["/w/one/a.md", "/w/one/b.md"], ["/w/one"]);
    const place = (path: string): ChatFileLocation => ({ rootPath: "/w/one", path });
    await Promise.all([h.files.open("a.md", place("a.md")), h.files.open("b.md", place("b.md"))]);
    expect(h.log).toEqual(["open id:/w/one b.md"]);
  });
});
