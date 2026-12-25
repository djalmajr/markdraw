import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { FSEntry } from "@markdraw/core/types.ts";
import { NameRefusal } from "@markdraw/core/entry-name.ts";
import { createEntryHandler } from "./create-entry.ts";

const errors = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => { errors.mockClear(); });

function host(refusal?: string, open: () => unknown = () => {}) {
  const calls: string[] = [];
  const act = (what: string) => async (parent: string, name: string, rootId: string) => {
    calls.push(`${what} ${rootId} ${parent} ${name}`);
    // Tauri rejects with the plain string of the backend.
    if (refusal) throw refusal;
    return `${parent}/${name}.md`;
  };
  const create = createEntryHandler({
    folder: { handleCreateFile: act("file"), handleCreateFolder: act("folder") },
    findEntry: (path): FSEntry => ({ kind: "file", name: path, path }),
    open: (entry, rootId) => {
      calls.push(`open ${rootId} ${entry.path}`);
      return open();
    },
  });
  return { calls, create };
}

describe("createEntryHandler", () => {
  it("creates a file and opens it, and creates a folder and opens nothing", async () => {
    const { calls, create } = host();
    await create("docs", "idea", "file", "/one");
    await create("docs", "drafts", "folder", "/one");
    expect(calls).toEqual(["file /one docs idea", "open /one docs/idea.md", "folder /one docs drafts"]);
  });

  it.each([
    ["file", "file already exists", "exists", "notes.md"],
    ["folder", "directory already exists", "exists", "notes"],
    ["file", "Permission denied (os error 13)", "denied", "notes.md"],
  ] as const)("a refused %s rejects with the reason and the name on disk: %s", async (kind, message, reason, name) => {
    const { calls, create } = host(message);
    const refusal = await create("", "notes", kind, "/one").then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(NameRefusal);
    expect(refusal).toMatchObject({ reason, entryName: name });
    expect(calls).toEqual([`${kind} /one  notes`]);
  });

  it("a refused path keeps its folders in the name", async () => {
    const refusal = await host("file already exists").create("docs", "a/b/idea", "file", "/one").then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ reason: "exists", entryName: "a/b/idea.md" });
  });

  it("does not wait for the file to load", async () => {
    const { create } = host(undefined, () => new Promise(() => {}));
    expect(await create("", "idea", "file", "/one")).toBeUndefined();
  });

  it("a new file that does not open is not a refused name", async () => {
    const { create } = host(undefined, () => Promise.reject(new Error("unreadable")));
    expect(await create("", "idea", "file", "/one")).toBeUndefined();
    await Promise.resolve();
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
