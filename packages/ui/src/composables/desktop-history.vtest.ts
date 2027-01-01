// MRK-356: "Go back" and "Go forward" over a file that no tree lists, by what the
// disk says and by when it answers. The real state and navigation, without the
// screen, which is in components/desktop-folders-apart.vtest.tsx.
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createNavigation } from "../../../../apps/desktop/src/lib/navigation.ts";
import { createAppState } from "./create-app-state.ts";

/** What was asked of `reply_link_destination`, and its next answers. */
let followed: Record<string, unknown>[];
let destinations: unknown[];
const disposers: (() => void)[] = [];

describe("the history over a file that no tree lists", () => {
  const there = (more = {}) => ({ path: "", folder: false, exists: true, looked: true, inside: true, spelled: null, place: null, ...more });
  const file = (path: string): FSEntry => ({ name: path.split("/").pop()!, path, kind: "file" });

  beforeEach(() => {
    localStorage.clear();
    followed = [];
    destinations = [];
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (command: string, args: Record<string, unknown>) => {
        if (command !== "reply_link_destination") throw new Error(command);
        followed.push(args);
        const next = destinations.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    });
  });
  afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  /** Every file in `visited` was opened, and the last one is on the screen. */
  function setup(visited: string[], listed: FSEntry[], other: string[] = []) {
    const opened: string[] = [];
    const state = createRoot((dispose) => {
      disposers.push(dispose);
      return createAppState({
      applyTheme: () => {}, getStoredTheme: () => "system",
      convertAdoc: async () => ({ html: "", frontmatter: null }), convertMarkdown: async () => ({ html: "", frontmatter: null }),
      });
    });
    state.addRoot({ id: "/w", name: "w", collapsed: false, entries: listed });
    if (other.length > 0) state.addRoot({ id: "/other", name: "other", collapsed: false, entries: [] });
    flush();
    for (const [rootId, paths] of [["/other", other], ["/w", visited]] as const) {
      for (const path of paths) {
        state.pushNavHistory({ entry: file(path), rootId });
        flush();
      }
    }
    const navigation = createNavigation({
      loadFileContent: async (entry) => { opened.push(entry.path); },
      rootPaths: () => new Map([...state.roots().keys()].map((id) => [id, id])),
      state,
      onOpenFile: (entry) => { opened.push(entry.path); },
    });
    const turns = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); flush(); };
    return { navigation, opened, state, turns };
  }

  it("asks the disk for that file alone, and opens it", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "../out/s.md", "b.md"], [file("a.md"), file("b.md")]);
    destinations = [there({ inside: false })];
    navigation.handleGoBack();
    await turns();
    expect([opened, state.navIndex()]).toEqual([["../out/s.md"], 1]);
    expect(followed).toEqual([{ roots: ["/w"], base: 0, links: ["/w/../out/s.md"], approved: [] }]);
  });

  it.each([
    ["on a drive that nobody looked at", there({ exists: false, looked: false })],
    ["on a disk that fails", there({ exists: false, failed: true })],
    ["when the disk does not answer", new Error("no answer")],
  ])("opens it %s: the reading tells", async (_, answer) => {
    const { navigation, opened, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md")]);
    destinations = [answer];
    vi.spyOn(console, "error").mockImplementation(() => {});
    navigation.handleGoBack();
    await turns();
    expect(opened).toEqual(["x.md"]);
  });

  it.each([
    ["listed", [{ name: "x.md", path: "x.md", kind: "directory", children: [] } as FSEntry], []],
    ["not listed", [], [there({ folder: true })]],
  ])("a folder that has the name now, %s, is not the file", async (_, folders, found) => {
    const { navigation, opened, state, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md"), ...folders]);
    destinations = [...found];
    navigation.handleGoBack();
    await turns();
    expect([opened, state.navIndex()]).toEqual([["a.md"], 0]);
  });

  it("stays where it is when nothing is left, and the button knows it from then on", async () => {
    const { navigation, opened, state, turns } = setup(["x.md", "y.md", "b.md"], [file("b.md")]);
    destinations = [there({ exists: false }), there({ exists: false })];
    expect(state.canGoBack()).toBe(true);
    navigation.handleGoBack();
    await turns();
    expect([opened, state.navIndex(), state.canGoBack()]).toEqual([[], 2, false]);
  });

  it("a rename in the app while the disk is asked: the file opens by its new name", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md")]);
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise, there()];
    navigation.handleGoBack();
    state.moveNavHistory(({ path, rootId }) => path === "x.md" ? { path: "new.md", rootId } : undefined);
    flush();
    slow.resolve(there({ exists: false }));
    await turns();
    expect([opened, state.navIndex()]).toEqual([["new.md"], 1]);
  });

  it("a click after the person went elsewhere does not wait for a disk that does not answer", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md"), file("c.md")]);
    destinations = [new Promise(() => {})];
    navigation.handleGoBack();
    await turns();
    for (const path of ["c.md", "a.md"]) {
      state.pushNavHistory({ entry: file(path), rootId: "/w" });
      flush();
    }
    navigation.handleGoBack();
    flush();
    expect([opened, state.navIndex()]).toEqual([["c.md"], 3]);
  });

  it("two clicks, and then another file opened: neither of them takes it away", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md"), file("c.md")]);
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise];
    navigation.handleGoBack();
    navigation.handleGoBack();
    state.pushNavHistory({ entry: file("c.md"), rootId: "/w" });
    flush();
    slow.resolve(there());
    await turns();
    expect([opened, state.navIndex()]).toEqual([[], 3]);
  });

  it("a file opened from the middle of the history stays, although as many entries are left", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "x.md", "b.md", "c.md"], [file("a.md"), file("b.md"), file("c.md"), file("d.md")]);
    navigation.handleGoBack();
    flush();
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise];
    navigation.handleGoBack();
    state.pushNavHistory({ entry: file("d.md"), rootId: "/w" });
    flush();
    slow.resolve(there());
    await turns();
    expect([opened, state.navIndex()]).toEqual([["b.md"], 3]);
  });

  it("clicks while the disk is asked are one step each, in their order", async () => {
    const { navigation, opened, state, turns } = setup(["a.md", "b.md", "x.md", "c.md"], [file("a.md"), file("b.md"), file("c.md")]);
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise, there()];
    navigation.handleGoBack();
    navigation.handleGoBack();
    navigation.handleGoBack();
    navigation.handleGoForward();
    await turns();
    expect(opened).toEqual([]);
    slow.resolve(there());
    await turns();
    expect([opened, state.navIndex()]).toEqual([["x.md", "b.md", "a.md", "b.md"], 1]);
  });

  it("asks only the disk of the folder of the entry", async () => {
    const { navigation, turns } = setup(["x.md", "b.md"], [file("b.md")], ["o.md"]);
    destinations = [there()];
    navigation.handleGoBack();
    await turns();
    expect(followed.map(({ links, roots }) => [links, roots])).toEqual([[["/w/x.md"], ["/w"]]]);
  });

  it("a folder closed while its disk is asked: its file does not open, and the walk goes on", async () => {
    const { navigation, opened, state, turns } = setup(["b.md"], [file("a.md"), file("b.md")], ["o.md"]);
    // The history is a, o of the other folder, b.
    state.setNavStack([{ path: "a.md", rootId: "/w", paneId: "pane-0" }, ...state.navStack()]);
    state.setNavIndex(2);
    flush();
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise];
    navigation.handleGoBack();
    state.removeRoot("/other");
    flush();
    slow.resolve(there());
    await turns();
    expect([opened, state.navIndex()]).toEqual([["a.md"], 0]);
  });

  it("looks only for the entries that are new, or that the change names", async () => {
    const { navigation, state, turns } = setup(["x.md", "y.md", "b.md"], [file("b.md")], ["o.md", "p.md"]);
    const asked = async (look: Promise<void>) => {
      await look;
      await turns();
      return followed.splice(0).map(({ links }) => (links as string[])[0]);
    };
    const gone = () => Array.from({ length: 4 }, () => there({ exists: false }));
    destinations = gone();
    expect(await asked(navigation.lookAtHistory())).toEqual(["/other/o.md", "/other/p.md", "/w/x.md", "/w/y.md"]);
    expect(await asked(navigation.lookAtHistory())).toEqual([]);
    state.pushNavHistory({ entry: file("z.md"), rootId: "/w" });
    flush();
    destinations = [there()];
    expect(await asked(navigation.lookAtHistory())).toEqual(["/w/z.md"]);
    destinations = gone();
    expect(await asked(navigation.lookAtHistory(({ path, rootId }) => rootId === "/other" && path === "p.md"))).toEqual(["/other/p.md"]);
    // One that the tree lists again is there, without a question.
    state.updateRootEntries("/w", [file("b.md"), file("x.md")]);
    flush();
    expect(await asked(navigation.lookAtHistory())).toEqual([]);
    expect(state.canGoBack()).toBe(true);
  });

  it("a link followed meanwhile owns the screen, and so does \"Go back\" after a link", async () => {
    const { navigation, opened, turns } = setup(["a.md", "x.md", "b.md"], [file("a.md"), file("b.md")]);
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise];
    navigation.handleGoBack();
    await navigation.handleNavigate("a.md");
    slow.resolve(there());
    await turns();
    expect(opened).toEqual(["a.md"]);

    const other = setup(["a.md", "b.md"], [file("a.md"), file("b.md")]);
    const link = Promise.withResolvers<unknown>();
    destinations = [link.promise];
    const following = other.navigation.handleNavigate("slow.md");
    other.navigation.handleGoBack();
    link.resolve(there());
    await following;
    await other.turns();
    expect(other.opened).toEqual(["a.md"]);
  });

  it("looks again when the trees change: an older answer that comes later says nothing", async () => {
    const { navigation, state, turns } = setup(["x.md", "b.md"], [file("b.md")]);
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise, there({ exists: false })];
    void navigation.lookAtHistory();
    await navigation.lookAtHistory(({ rootId }) => rootId === "/w");
    flush();
    expect(state.canGoBack()).toBe(false);
    slow.resolve(there());
    await turns();
    expect(state.canGoBack()).toBe(false);
    // Only the file that no tree lists is asked about.
    expect(followed.map(({ links }) => links)).toEqual([["/w/x.md"], ["/w/x.md"]]);
    destinations = [there()];
    await navigation.lookAtHistory(({ rootId }) => rootId === "/w");
    flush();
    expect(state.canGoBack()).toBe(true);
  });
});
