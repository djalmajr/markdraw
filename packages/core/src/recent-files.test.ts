import { beforeEach, describe, expect, it } from "bun:test";
import {
  addRecentFile,
  clearRecentFiles,
  getRecentFiles,
  moveRecentFiles,
  removeRecentFile,
  removeRecentFilesAt,
} from "./recent-files.ts";

function createLocalStorageMock() {
  const store = new Map<string, string>();

  return {
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    get length() {
      return store.size;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  } satisfies Storage;
}

const localStorageMock = createLocalStorageMock();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: localStorageMock,
});

describe("recent-files", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("should add items to the top, deduplicate by rootPath + path, and keep max size", () => {
    for (let index = 0; index < 12; index += 1) {
      addRecentFile({
        name: `Doc ${index}`,
        path: `docs/file-${index}.adoc`,
        rootName: `repo-${index}`,
        rootPath: `/tmp/repo-${index}`,
      });
    }

    addRecentFile({
      name: "Readme A",
      path: "README.md",
      rootName: "repo-a",
      rootPath: "/tmp/repo-a",
    });

    addRecentFile({
      name: "Readme A updated",
      path: "README.md",
      rootName: "repo-a",
      rootPath: "/tmp/repo-a",
    });

    addRecentFile({
      name: "Readme B",
      path: "README.md",
      rootName: "repo-b",
      rootPath: "/tmp/repo-b",
    });

    const files = getRecentFiles();
    expect(files.length).toBe(10);
    expect(files[0]?.rootPath).toBe("/tmp/repo-b");
    expect(files[1]?.name).toBe("Readme A updated");
    expect(
      files.filter((file) => {
        return file.path === "README.md" && file.rootPath === "/tmp/repo-a";
      }).length
    ).toBe(1);
  });

  it("should remove an item by rootPath + path", () => {
    addRecentFile({
      name: "Guide A",
      path: "guide.adoc",
      rootName: "repo-a",
      rootPath: "/tmp/repo-a",
    });
    addRecentFile({
      name: "Guide B",
      path: "guide.adoc",
      rootName: "repo-b",
      rootPath: "/tmp/repo-b",
    });

    const updated = removeRecentFile("guide.adoc", "/tmp/repo-a");
    expect(updated.length).toBe(1);
    expect(updated[0]?.rootPath).toBe("/tmp/repo-b");
  });

  describe("a file that changes place", () => {
    const add = (rootPath: string, ...paths: string[]) => {
      for (const path of paths) {
        addRecentFile({ name: path.split("/").pop()!, path, rootName: rootPath.split("/").pop()!, rootPath });
      }
    };
    const list = () => getRecentFiles().map((file) => [file.name, file.path, file.rootName, file.rootPath].join(" "));
    const notes = { rootName: "notes", rootPath: "/w/notes" };

    it("is there once when two open folders hold it", () => {
      add("/w", "notes/a.md", "b.md");
      add("/w/notes", "a.md");
      expect(list()).toEqual(["a.md a.md notes /w/notes", "b.md b.md w /w"]);
    });

    it("keeps its place with the new name, and a file with a longer name is another one", () => {
      add("/w/notes", "c.md", "a.md", "a.md.bak", "b.md");
      expect(moveRecentFiles("/w/notes/a.md", "/w/notes/sub/new.md", notes)).toEqual(getRecentFiles());
      expect(list()).toEqual([
        "b.md b.md notes /w/notes", "a.md.bak a.md.bak notes /w/notes",
        "new.md sub/new.md notes /w/notes", "c.md c.md notes /w/notes",
      ]);
    });

    it("follows its folder, to another workspace too", () => {
      add("/w/old", "dir/a.md", "directory.md");
      moveRecentFiles("/w/old/dir", "/w/notes/dir", notes);
      expect(list()).toEqual(["directory.md directory.md old /w/old", "a.md dir/a.md notes /w/notes"]);
    });

    it("opened from a folder that was renamed inside another one, is opened from the new folder", () => {
      add("/w/old", "sub/a.md");
      add("/w/old/sub", "b.md");
      moveRecentFiles("/w/old", "/w/new", { rootName: "w", rootPath: "/w" });
      expect(list()).toEqual(["b.md b.md sub /w/new/sub", "a.md sub/a.md new /w/new"]);
    });

    it("takes the place of an older entry of the new name", () => {
      add("/w/notes", "a.md", "b.md");
      moveRecentFiles("/w/notes/a.md", "/w/notes/b.md", notes);
      expect(list()).toEqual(["b.md b.md notes /w/notes"]);
    });

    it("leaves the list with its folder, and only it", () => {
      add("/w/notes", "dir/a.md", "dir.md", "dir/sub/b.md");
      add("/w/notes/dir", "c.md");
      expect(removeRecentFilesAt("/w/notes/dir")).toEqual(getRecentFiles());
      expect(list()).toEqual(["dir.md dir.md notes /w/notes"]);
      removeRecentFilesAt("/w/notes/dir.md");
      expect(list()).toEqual([]);
    });
  });

  it("puts a file before the first one that is older, and keeps ten", () => {
    const file = (name: string) => ({ name, path: name, rootName: "w", rootPath: "/w" });
    const names = () => getRecentFiles().map(({ name }) => name);
    for (const name of ["a", "b", "c"]) addRecentFile(file(name));
    addRecentFile(file("x"), ({ name }) => name <= "b");
    expect(names()).toEqual(["c", "x", "b", "a"]);
    addRecentFile(file("last"), () => false);
    expect(names()).toEqual(["c", "x", "b", "a", "last"]);
    for (const name of ["1", "2", "3", "4", "5"]) addRecentFile(file(name));
    addRecentFile(file("late"), () => false);
    expect(names()).toEqual(["5", "4", "3", "2", "1", "c", "x", "b", "a", "last"]);
  });

  it("should clear all recent files", () => {
    addRecentFile({
      name: "Doc",
      path: "doc.adoc",
      rootName: "repo",
      rootPath: "/tmp/repo",
    });

    clearRecentFiles();
    expect(getRecentFiles()).toEqual([]);
  });

  it("should discard legacy storage key", () => {
    localStorage.setItem(
      "markdraw-recent-files",
      JSON.stringify([
        {
          name: "Legacy",
          path: "legacy.adoc",
          rootName: "legacy-root",
        },
      ]),
    );

    const files = getRecentFiles();
    expect(files).toEqual([]);
    expect(localStorage.getItem("markdraw-recent-files")).toBeNull();
  });
});
