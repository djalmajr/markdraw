import { describe, expect, it } from "bun:test";
import {
  buildWatchRequest,
  nextWatchRequest,
  onDemandPaths,
  watchOpenedPaths,
  watchRequestKey,
  withoutFocused,
  type WatchRequest,
  type WatchRequestInputs,
} from "./watch-request.ts";

function fixture() {
  const entries = [
    { path: "docs", kind: "directory", children: [{ path: "docs/note.md", kind: "file" }] },
    { path: ".git", kind: "directory", unread: true },
    { path: "node_modules", kind: "directory", unread: true },
    { path: ".git/objects", kind: "directory", onDemand: true },
  ];
  const expanded = new Set<string>(["docs"]);
  const inputs = (): WatchRequestInputs => ({
    paths: ["/ws"],
    includeHiddenEntries: false,
    respectGitignore: true,
    opened: watchOpenedPaths(
      [{ id: "r1", entries }],
      () => "/ws",
      () => expanded,
    ),
    documents: ["/ws/docs/note.md"],
  });
  return { entries, expanded, inputs };
}

/** Drive the selection exactly as the page's effect does: recompute on every
 *  state change and send only what `nextWatchRequest` returns. */
function sends(inputs: () => WatchRequestInputs) {
  const sent: WatchRequest[] = [];
  let key: string | undefined;
  for (let i = 0; i < 100; i++) {
    const next = nextWatchRequest(key, buildWatchRequest(inputs()));
    if (next) {
      key = next.key;
      sent.push(next.request);
    }
  }
  return sent;
}

describe("watch request selection", () => {
  it("100 keystrokes in a document make no watch_dirs call", () => {
    const f = fixture();
    expect(sends(f.inputs)).toHaveLength(1);
    expect(sends(f.inputs).map((r) => r.documents)).toEqual([["/ws/docs/note.md"]]);
  });

  it("opening and closing an ordinary folder makes no watch_dirs call", () => {
    const f = fixture();
    let key: string | undefined;
    key = nextWatchRequest(key, buildWatchRequest(f.inputs()))!.key;
    f.expanded.add("docs/sub");
    expect(nextWatchRequest(key, buildWatchRequest(f.inputs()))).toBeUndefined();
    f.expanded.delete("docs/sub");
    expect(nextWatchRequest(key, buildWatchRequest(f.inputs()))).toBeUndefined();
  });

  it("opening a closed folder makes exactly one watch_dirs call, and closing it makes one", () => {
    const f = fixture();
    let key: string | undefined;
    key = nextWatchRequest(key, buildWatchRequest(f.inputs()))!.key;
    f.expanded.add(".git");
    const opened = nextWatchRequest(key, buildWatchRequest(f.inputs()));
    expect(opened?.request.opened).toEqual(["/ws/.git"]);
    key = opened!.key;
    expect(nextWatchRequest(key, buildWatchRequest(f.inputs()))).toBeUndefined();
    f.expanded.delete(".git");
    const closed = nextWatchRequest(key, buildWatchRequest(f.inputs()));
    expect(closed?.request.opened).toEqual([]);
  });

  it("opening a folder read one level at a time asks for it too", () => {
    const f = fixture();
    f.expanded.add(".git/objects");
    expect(buildWatchRequest(f.inputs()).opened).toEqual(["/ws/.git", "/ws/.git/objects"]);
    expect(onDemandPaths(f.entries)).toEqual(new Set([".git", "node_modules", ".git/objects"]));
  });

  it("changed options, roots or parked documents do ask again", () => {
    const f = fixture();
    const initial = buildWatchRequest(f.inputs());
    const key = watchRequestKey(initial);
    expect(nextWatchRequest(key, buildWatchRequest({ ...f.inputs(), respectGitignore: false }))).toBeDefined();
    expect(nextWatchRequest(key, buildWatchRequest({ ...f.inputs(), includeHiddenEntries: true }))).toBeDefined();
    expect(nextWatchRequest(key, buildWatchRequest({ ...f.inputs(), paths: ["/ws", "/other"] }))).toBeDefined();
    expect(nextWatchRequest(key, buildWatchRequest({
      ...f.inputs(),
      documents: ["/ws/docs/note.md", "/ws/.git/parked.md"],
    }))).toBeDefined();
  });

  it("tab order and duplicate documents do not ask again", () => {
    const f = fixture();
    const base = buildWatchRequest(f.inputs());
    const key = watchRequestKey(base);
    const reordered = buildWatchRequest({
      ...f.inputs(),
      documents: ["/ws/docs/note.md", "/ws/docs/note.md"],
    });
    expect(nextWatchRequest(key, reordered)).toBeUndefined();
  });
});

describe("D9: scoped tree reads", () => {
  it("100 keys read no entry, and one expanded folder reads only the levels on its way", () => {
    let reads = 0;
    const deep = {
      path: "a/b/c",
      get unread() { reads++; return true; },
      get onDemand() { reads++; return undefined; },
      get children() { reads++; return undefined; },
    };
    const b = {
      path: "a/b",
      get unread() { reads++; return false; },
      get onDemand() { reads++; return undefined; },
      get children() { reads++; return [deep]; },
    };
    const a = {
      path: "a",
      get unread() { reads++; return false; },
      get onDemand() { reads++; return undefined; },
      get children() { reads++; return [b]; },
    };
    const padded = Array.from({ length: 279_997 }, (_, i) => ({
      path: `other-${i}`,
      get unread() { reads++; return false; },
      get onDemand() { reads++; return undefined; },
      get children() { reads++; return [{ path: `other-${i}/child` }]; },
    }));
    const entries = [a, ...padded];
    const expanded = new Set(["a/b/c"]);
    let opened: string[] = [];
    const openedMemo = () => {
      opened = watchOpenedPaths(
        [{ id: "r1", entries }],
        () => "/ws",
        () => expanded,
      );
      return opened;
    };
    const inputs = (): WatchRequestInputs => ({
      paths: ["/ws"],
      includeHiddenEntries: false,
      respectGitignore: true,
      opened: openedMemo(),
      documents: ["/ws/docs/note.md"],
    });
    // First selection reads only the three nodes on the way to "a/b/c".
    const first = buildWatchRequest(inputs());
    expect(first.opened).toEqual(["/ws/a/b/c"]);
    expect(reads).toBeLessThan(100);
    const afterFirst = reads;
    // 100 keys: no entry read at all (opened memo is not recomputed).
    const key = watchRequestKey(first);
    for (let i = 0; i < 100; i++) {
      const next = nextWatchRequest(key, buildWatchRequest({
        paths: ["/ws"],
        includeHiddenEntries: false,
        respectGitignore: true,
        opened,
        documents: ["/ws/docs/note.md"],
      }));
      expect(next).toBeUndefined();
    }
    expect(reads).toBe(afterFirst);
  });
});

describe("the document in front", () => {
  it("is heard once, however the folder is written", () => {
    const changed = ["C:/Users/a/ws/.git/open.md", "C:/Users/a/ws/.git/other.md"];
    expect(withoutFocused(changed, ["C:\\Users\\a\\ws/.git/open.md"])).toEqual(["C:/Users/a/ws/.git/other.md"]);
    expect(withoutFocused(changed, ["c:/Users/a/ws/.git/open.md"])).toEqual(["C:/Users/a/ws/.git/other.md"]);
    expect(withoutFocused(["/ws/a.md"], ["/ws/a.md"])).toEqual([]);
    expect(withoutFocused(["/ws/a.md"], [])).toEqual(["/ws/a.md"]);
  });
});
