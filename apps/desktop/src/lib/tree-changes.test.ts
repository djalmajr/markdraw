import { describe, expect, it } from "bun:test";
import type { FSEntry } from "@markdraw/core/types.ts";
import { applyTreeChanges, type TreeChangesAnswer } from "./tree-changes.ts";

const file = (name: string, path = name): FSEntry => ({ kind: "file", name, path });
const dir = (name: string, path: string, children: FSEntry[]): FSEntry => ({
  kind: "directory", name, path, children,
});
const unread = (name: string, path = name): FSEntry => ({
  kind: "directory", name, path, unread: true,
});

/** The shape of the JSON test of `tree_changes.rs`: `kept` only when true. */
const kept = (name: string, path = name) => ({ kind: "directory" as const, name, path, kept: true });

const tree = (): FSEntry[] => [
  dir("a", "a", [file("x.md", "a/x.md"), dir("deep", "a/deep", [file("d.md", "a/deep/d.md")])]),
  dir("b", "b", [file("y.md", "b/y.md")]),
  file("root.md"),
  unread("huge", "huge"),
];

describe("applyTreeChanges", () => {
  it("replaces one answered folder and keeps the rest by identity", () => {
    const old = tree();
    const answer: TreeChangesAnswer = {
      whole: false,
      folders: [{ path: "a", entries: [file("x.md", "a/x.md"), file("new.md", "a/new.md"), kept("deep", "a/deep")] }],
    };
    const next = applyTreeChanges(old, answer)!;
    expect(next).not.toBe(old);
    expect(next[1]).toBe(old[1]);
    expect(next[2]).toBe(old[2]);
    expect(next[3]).toBe(old[3]);
    const a = next[0]!;
    expect(a.children!.map((e) => e.name)).toEqual(["x.md", "new.md", "deep"]);
    // The unchanged file and the kept folder keep their old objects.
    expect(a.children![0]).toBe(old[0]!.children![0]);
    expect(a.children![2]).toBe(old[0]!.children![1]);
    expect(a.children![2].children).toBe(old[0]!.children![1].children);
  });

  it("returns the same tree when nothing changed", () => {
    const old = tree();
    const answer: TreeChangesAnswer = {
      whole: false,
      folders: [{ path: "a", entries: [file("x.md", "a/x.md"), { kind: "directory", name: "deep", path: "a/deep", children: [file("d.md", "a/deep/d.md")] }] }],
    };
    expect(applyTreeChanges(old, answer)).toBe(old);
  });

  it("applies a root answer and keeps kept folders", () => {
    const old = tree();
    const answer: TreeChangesAnswer = {
      whole: false,
      folders: [{ path: "", entries: [kept("a", "a"), file("root.md"), file("added.md"), unread("huge", "huge")] }],
    };
    const next = applyTreeChanges(old, answer)!;
    expect(next[0]).toBe(old[0]);
    expect(next.map((e) => e.name)).toEqual(["a", "root.md", "added.md", "huge"]);
  });

  it("applies a child answer before the parent list around it", () => {
    const old = tree();
    const answer: TreeChangesAnswer = {
      whole: false,
      folders: [
        { path: "a", entries: [file("x.md", "a/x.md"), kept("deep", "a/deep")] },
        { path: "a/deep", entries: [file("d.md", "a/deep/d.md"), file("e.md", "a/deep/e.md")] },
      ],
    };
    const next = applyTreeChanges(old, answer)!;
    const deep = next[0]!.children![1]!;
    expect(deep.children!.map((e) => e.name)).toEqual(["d.md", "e.md"]);
    expect(deep.children![0]).toBe(old[0]!.children![1].children![0]);
  });

  it("a whole answer asks for a whole read", () => {
    expect(applyTreeChanges(tree(), { whole: true, folders: [] })).toBeNull();
  });

  it("an empty answer keeps the tree", () => {
    const old = tree();
    expect(applyTreeChanges(old, { whole: false, folders: [] })).toBe(old);
  });

  it("an answered folder that is not in the tree asks for a whole read", () => {
    expect(applyTreeChanges(tree(), {
      whole: false,
      folders: [{ path: "gone", entries: [] }],
    })).toBeNull();
  });

  it("an answered folder that is a file asks for a whole read", () => {
    expect(applyTreeChanges(tree(), {
      whole: false,
      folders: [{ path: "root.md", entries: [] }],
    })).toBeNull();
  });

  it("an answered folder that is unread asks for a whole read", () => {
    // Unread with children on purpose: the `unread` mark alone must
    // fall back, not only the missing children.
    const old = [{ kind: "directory" as const, name: "huge", path: "huge", unread: true, children: [file("x.md", "huge/x.md")] }];
    expect(applyTreeChanges(old, {
      whole: false,
      folders: [{ path: "huge", entries: [] }],
    })).toBeNull();
  });

  it("a kept folder the page does not have asks for a whole read", () => {
    expect(applyTreeChanges(tree(), {
      whole: false,
      folders: [{ path: "", entries: [kept("newdir", "newdir")] }],
    })).toBeNull();
  });

  it("a kept folder that is unread asks for a whole read", () => {
    // Unread with children on purpose: the `unread` mark alone must
    // fall back, not only the missing children.
    const old = [{ kind: "directory" as const, name: "huge", path: "huge", unread: true, children: [file("x.md", "huge/x.md")] }];
    expect(applyTreeChanges(old, {
      whole: false,
      folders: [{ path: "", entries: [kept("huge", "huge")] }],
    })).toBeNull();
  });

  it("a kept folder inside a complete entry follows the same rule", () => {
    expect(applyTreeChanges(tree(), {
      whole: false,
      folders: [{ path: "", entries: [{ kind: "directory", name: "a", path: "a", children: [kept("missing", "a/missing")] }] }],
    })).toBeNull();
  });

  it("a folder that became a file in the answer replaces the old folder", () => {
    const old = tree();
    const next = applyTreeChanges(old, {
      whole: false,
      folders: [{ path: "", entries: [file("a", "a"), kept("b", "b"), file("root.md"), unread("huge", "huge")] }],
    })!;
    expect(next[0]).toEqual({ kind: "file", name: "a", path: "a" });
    expect(next[1]).toBe(old[1]);
  });

  it("takes a change of the root and one deep inside of a folder that the root keeps", () => {
    const old = tree();
    const next = applyTreeChanges(old, {
      whole: false,
      folders: [
        { path: "", entries: [kept("a"), kept("b"), file("new.md"), file("root.md"), unread("huge")] },
        { path: "a/deep", entries: [file("d.md", "a/deep/d.md"), file("e.md", "a/deep/e.md")] },
      ],
    })!;
    expect(next.map(({ name }) => name)).toEqual(["a", "b", "new.md", "root.md", "huge"]);
    expect(next[0]!.children![1]!.children!.map(({ name }) => name)).toEqual(["d.md", "e.md"]);
    expect([next[1], next[0]!.children![0]]).toEqual([old[1], old[0]!.children![0]]);
  });

  it("takes the answer of a deep folder alone, with nothing about the folders above it", () => {
    const old = tree();
    const entries = [file("d.md", "a/deep/d.md"), file("e.md", "a/deep/e.md")];
    const next = applyTreeChanges(old, { whole: false, folders: [{ path: "a/deep", entries }] })!;
    expect(next[0]!.children![1]!.children).toEqual(entries);
    expect(next[0]!.children![0]).toBe(old[0]!.children![0]!);
    expect(next[1]).toBe(old[1]!);
  });

  it("a folder that is read on demand now, or no more, takes the new state", () => {
    const plain = dir("a", "a", [file("x.md", "a/x.md")]);
    const onDemand: FSEntry = { ...plain, onDemand: true };
    for (const [before, after] of [[plain, onDemand], [onDemand, plain]]) {
      expect(applyTreeChanges([before!], { whole: false, folders: [{ path: "", entries: [after!] }] })).toEqual([after!]);
    }
  });

  it("random changes at every depth give the tree of a whole read", () => {
    type Disk = { [name: string]: Disk | null };
    let seed = 7;
    const below = (limit: number) => (seed = (seed * 1664525 + 1013904223) >>> 0) % limit;
    const at = (disk: Disk, path: string): Disk | null | undefined =>
      path.split("/").filter(Boolean).reduce<Disk | null | undefined>((folder, name) => folder?.[name], disk);
    const above = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
    /** What `read_dir` gives; folders that are not `asked` are `kept`, when there is such a list. */
    const read = (folder: Disk, path: string, asked?: Set<string>): TreeChangesAnswer["folders"][0]["entries"] =>
      Object.keys(folder).sort().map((name) => {
        const own = path ? `${path}/${name}` : name;
        if (folder[name] === null) return file(name, own);
        if (asked && !asked.has(own)) return kept(name, own);
        return { kind: "directory", name, path: own, children: read(folder[name]!, own) };
      });
    for (let round = 0; round < 300; round += 1) {
      const disk: Disk = {};
      const folders = [""];
      for (let i = 0; i < 12; i += 1) {
        const folder = folders[below(folders.length)]!;
        const name = `n${i}`;
        const isFolder = below(2) === 0;
        at(disk, folder)![name] = isFolder ? {} : null;
        if (isFolder) folders.push(folder ? `${folder}/${name}` : name);
      }
      let page = read(disk, "") as FSEntry[];
      for (let step = 0; step < 4; step += 1) {
        const changed = new Set<string>();
        for (let n = 1 + below(4); n > 0; n -= 1) {
          const places = folders.filter((path) => at(disk, path));
          const folder = places[below(places.length)]!;
          const list = at(disk, folder)!;
          const name = below(2) === 0 && Object.keys(list).length > 0 ? Object.keys(list)[below(Object.keys(list).length)]! : `x${below(99)}`;
          // Gone, a file, or a folder with something in it, whatever was there.
          const what = below(3);
          if (what === 0) delete list[name];
          else list[name] = what === 1 ? null : { inner: { "deep.md": null } };
          changed.add(folder ? `${folder}/${name}` : name);
        }
        // As `tree_changes.rs`: the folder that holds each one, or the nearest that is
        // there; a folder that changed comes complete, and nothing in it is apart.
        const holders = new Set([...changed].map((path) => {
          let holder = above(path);
          while (holder && !at(disk, holder)) holder = above(holder);
          return holder;
        }));
        const isInChanged = (path: string) => [...changed].some((one) => path === one || path.startsWith(`${one}/`));
        const answered = [...holders].filter((path) => !isInChanged(path));
        page = applyTreeChanges(page, {
          whole: false,
          folders: answered.map((path) => ({ path, entries: read(at(disk, path)!, path, changed) })),
        })!;
        expect(page).toEqual(read(disk, "") as FSEntry[]);
      }
    }
  });

  it("cost: one new file in a folder of 20 does not rebuild the 40,000", () => {
    // 40,000 files: 2,000 folders of 20. The answer touches one folder.
    const folders: FSEntry[] = [];
    for (let i = 0; i < 2_000; i += 1) {
      const files: FSEntry[] = [];
      for (let j = 0; j < 20; j += 1) files.push(file(`f${j}.md`, `d${i}/f${j}.md`));
      folders.push(dir(`d${i}`, `d${i}`, files));
    }
    const target = folders[1000]!.children!;
    const answer: TreeChangesAnswer = {
      whole: false,
      folders: [{ path: "d1000", entries: [...target.map((f) => ({ ...f })), file("new.md", "d1000/new.md")] }],
    };
    const next = applyTreeChanges(folders, answer)!;
    // Every folder but the answered one is the same object.
    for (let i = 0; i < 2_000; i += 1) {
      if (i !== 1000) expect(next[i]).toBe(folders[i]);
    }
    const children = next[1000]!.children!;
    expect(children).toHaveLength(21);
    for (let j = 0; j < 20; j += 1) expect(children[j]).toBe(target[j]);
    expect(children[20]).toEqual(file("new.md", "d1000/new.md"));
  });
});
