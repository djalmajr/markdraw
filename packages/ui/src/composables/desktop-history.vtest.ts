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
  function setup(visited: string[], listed: FSEntry[]) {
    const opened: string[] = [];
    const state = createRoot((dispose) => {
      disposers.push(dispose);
      return createAppState({
      applyTheme: () => {}, getStoredTheme: () => "system",
      convertAdoc: async () => ({ html: "", frontmatter: null }), convertMarkdown: async () => ({ html: "", frontmatter: null }),
      });
    });
    state.addRoot({ id: "/w", name: "w", collapsed: false, entries: listed });
    flush();
    for (const path of visited) {
      state.pushNavHistory({ entry: file(path), rootId: "/w" });
      flush();
    }
    const navigation = createNavigation({
      loadFileContent: async (entry) => { opened.push(entry.path); },
      rootPaths: () => new Map([["/w", "/w"]]),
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
    await navigation.lookAtHistory();
    flush();
    expect(state.canGoBack()).toBe(false);
    slow.resolve(there());
    await turns();
    expect(state.canGoBack()).toBe(false);
    // Only the file that no tree lists is asked about.
    expect(followed.map(({ links }) => links)).toEqual([["/w/x.md"], ["/w/x.md"]]);
    destinations = [there()];
    await navigation.lookAtHistory();
    flush();
    expect(state.canGoBack()).toBe(true);
  });
});
