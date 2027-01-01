// MRK-68: several calls of one event, on the build of Solid that the app runs.
//
// There a write waits for the flush, and a read of the same event does not see
// it. `bun test` takes the server build, where every write is at once, so these
// cases cannot fail in create-tab-store.test.ts. No test here flushes between
// the calls of one event.
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createPaneStore, type PaneStore } from "./create-pane-store.ts";

const file = (path: string): FSEntry => ({ kind: "file", name: path, path });
const NEW_TAB: FSEntry = { kind: "file", name: "New Tab", path: "" };

let pane: PaneStore;
let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  createRoot((end) => { dispose = end; pane = createPaneStore(); });
});
afterEach(() => { dispose(); localStorage.clear(); });

/** One event: what it calls, and then the flush that shows the result. */
function event(...calls: (() => unknown)[]) {
  for (const call of calls) call();
  flush();
}
const click = (path: string, root = "r") => () => pane.tabs.loadInActiveTab(file(path), root);
const openPinned = (path: string, root = "r") => () => pane.tabs.openTab(file(path), root);
const plus = () => pane.tabs.openTab(NEW_TAB, "r");
/** The tabs of the bar: "*" is the one on the screen, "~" a temporary one. */
const bar = () => pane.tabs.tabs().map((tab) =>
  `${tab.id === pane.tabs.activeTabId() ? "*" : ""}${tab.isPinned ? "" : "~"}${tab.id}`);

describe("calls of one event see what the ones before them wrote (MRK-68)", () => {
  it("\"Open in New Tab\" and the click of the row under it: one tab, fixed, on the screen", () => {
    event(click("b.md"));
    event(openPinned("a.md"), click("a.md"));
    expect(bar()).toEqual(["~r::b.md", "*r::a.md"]);
  });

  it("in the other order, too", () => {
    event(openPinned("b.md"));
    event(click("a.md"), openPinned("a.md"));
    expect(bar()).toEqual(["r::b.md", "*r::a.md"]);
  });

  it("two files opened together sit in the order they were opened", () => {
    event(openPinned("a.md"));
    event(openPinned("b.md"), openPinned("c.md"));
    expect(bar()).toEqual(["r::a.md", "r::b.md", "*r::c.md"]);
  });

  it("in an empty pane, a click after another file keeps both", () => {
    event(openPinned("a.md"), click("b.md"));
    expect(bar()).toEqual(["r::a.md", "*~r::b.md"]);
  });

  it("two clicks on one file, and on two files, use one temporary tab", () => {
    event(click("a.md"), click("a.md"));
    expect(bar()).toEqual(["*~r::a.md"]);
    event(click("b.md"), click("c.md"));
    expect(bar()).toEqual(["*~r::c.md"]);
  });

  it("a tab just opened becomes a fixed one", () => {
    event(click("a.md"), () => pane.tabs.pinTab("r::a.md"));
    expect(bar()).toEqual(["*r::a.md"]);
  });

  it("the same path in two folders is two tabs", () => {
    event(openPinned("a.md", "r"), openPinned("a.md", "s"), click("a.md", "r"));
    expect(bar()).toEqual(["*r::a.md", "s::a.md"]);
  });

  it("with the tab of \"+\" on the screen: the file takes one tab only", () => {
    event(openPinned("b.md"));
    event(plus);
    event(openPinned("a.md"), click("a.md"));
    expect(bar()).toEqual(["r::b.md", "r::", "*r::a.md"]);
  });

  it("\"+\" and a click: the file takes the place of the empty tab, and stays", () => {
    event(openPinned("b.md"));
    event(plus, click("a.md"));
    expect(bar()).toEqual(["r::b.md", "*r::a.md"]);
  });

  it("\"+\" and a click on a file that is open: the empty tab goes", () => {
    event(click("a.md"));
    event(plus, click("a.md"));
    expect(bar()).toEqual(["*r::a.md"]);
  });

  it("two clicks from the tab of \"+\": the first stays, the second gets the temporary tab", () => {
    event(plus);
    event(click("a.md"), click("b.md"));
    expect(bar()).toEqual(["r::a.md", "*~r::b.md"]);
  });

  it("a file opened in the background comes to the screen with its click", () => {
    event(openPinned("b.md"));
    event(() => pane.tabs.openTab(file("a.md"), "r", { background: true }), click("a.md"));
    expect(bar()).toEqual(["r::b.md", "*r::a.md"]);
  });

  it("a renamed file is found by its new name", () => {
    event(click("a.md"));
    event(() => pane.tabs.updateTabFile("r::a.md", "new.md", "new.md"), click("new.md"));
    expect(bar()).toEqual(["*~r::new.md"]);
  });

  it("a tab just opened takes a new name", () => {
    event(openPinned("a.md"), () => pane.tabs.updateTabFile("r::a.md", "new.md", "new.md"));
    expect(bar()).toEqual(["*r::new.md"]);
  });

  it("a closed file that is opened and asked back is there once", () => {
    event(openPinned("b.md"));
    event(openPinned("a.md"));
    event(() => pane.tabs.closeTab("r::a.md"));
    event(openPinned("a.md"), () => pane.tabs.reopenClosedTab());
    expect(bar()).toEqual(["r::b.md", "*r::a.md"]);
  });

  it("the same file closed twice and asked back twice is there once", () => {
    event(openPinned("a.md"));
    event(() => pane.tabs.closeTab("r::a.md"));
    event(openPinned("a.md"));
    event(() => pane.tabs.closeTab("r::a.md"));
    event(() => pane.tabs.reopenClosedTab(), () => pane.tabs.reopenClosedTab());
    expect(bar()).toEqual(["*r::a.md"]);
  });
});

describe("the tab on the screen is one of the bar", () => {
  it("a file opens and the one before it closes", () => {
    event(openPinned("a.md"));
    event(openPinned("b.md"), () => pane.tabs.closeTab("r::a.md"));
    expect(bar()).toEqual(["*r::b.md"]);
  });

  it("a file opens and closes: the one before it is back", () => {
    event(openPinned("a.md"));
    event(openPinned("b.md"), () => pane.tabs.closeTab("r::b.md"));
    expect(bar()).toEqual(["*r::a.md"]);
  });

  it("a closed tab is not selected again", () => {
    event(openPinned("a.md"));
    event(openPinned("b.md"));
    event(() => pane.tabs.closeTab("r::a.md"), () => pane.tabs.activateTab("r::a.md"));
    expect(bar()).toEqual(["*r::b.md"]);
  });

  it("the bulk commands count the tab that was just opened", () => {
    event(openPinned("a.md"));
    event(openPinned("b.md"), () => pane.tabs.closeOtherTabs("r::a.md"));
    expect(bar()).toEqual(["*r::a.md"]);
    event(openPinned("b.md"), () => pane.tabs.closeTabsToRight("r::a.md"));
    expect(bar()).toEqual(["*r::a.md"]);
    event(openPinned("b.md"), () => pane.tabs.closeTabsByRoot("r"));
    expect(bar()).toEqual([]);
  });
});

describe("the text of each tab stays its own", () => {
  /** Shows `path` with a text of the person that is not saved. */
  function typed(path: string, text: string) {
    event(openPinned(path));
    event(() => pane.setSavedContent(""), () => pane.setEditorContent(text));
  }
  const texts = () => Object.fromEntries(pane.tabs.tabs().map((tab) => [tab.id,
    tab.id === pane.tabs.activeTabId() ? pane.editorContent() : tab.editorContent]));

  it("a tab with unsaved text keeps it when another file opens twice in one event", () => {
    typed("a.md", "typed in a");
    event(openPinned("b.md"), click("b.md"));
    expect(bar()).toEqual(["r::a.md", "*r::b.md"]);
    expect(texts()["r::a.md"]).toBe("typed in a");
  });

  it("to go to another tab and back in one event shows the same text", () => {
    typed("b.md", "typed in b");
    typed("a.md", "typed in a");
    event(() => pane.tabs.activateTab("r::b.md"), () => pane.tabs.activateTab("r::a.md"));
    expect([bar(), texts()]).toEqual([["r::b.md", "*r::a.md"], { "r::a.md": "typed in a", "r::b.md": "typed in b" }]);
  });

  it("a tab that opens and closes takes no text of the one on the screen", () => {
    typed("a.md", "typed in a");
    event(openPinned("b.md"), () => pane.tabs.closeTab("r::b.md"));
    event(() => pane.tabs.reopenClosedTab());
    expect([bar(), texts()]).toEqual([["r::a.md", "*r::b.md"], { "r::a.md": "typed in a", "r::b.md": "" }]);
  });

  it("the tab that closes goes to the history with the text of the screen", () => {
    typed("a.md", "typed in a");
    event(openPinned("b.md"), () => pane.tabs.closeTab("r::a.md"));
    const kept: string[] = [];
    pane.tabs.setReopenResolver((closed) => { kept.push(closed.editorContent); return null; });
    event(openPinned("a.md"), () => pane.tabs.reopenClosedTab());
    expect(kept).toEqual(["typed in a"]);
  });

  it("a tab closed by Discard goes to the history with no text, so reopening it asks nothing", () => {
    typed("a.md", "typed in a");
    event(openPinned("b.md"), () => pane.tabs.closeTabs(["r::a.md"], { discard: true }));
    const kept: string[] = [];
    pane.tabs.setReopenResolver((closed) => { kept.push(closed.editorContent); return null; });
    event(openPinned("a.md"), () => pane.tabs.reopenClosedTab());
    expect(kept).toEqual([]);
    expect(bar()).toEqual(["r::b.md", "*r::a.md"]);
  });
});

it("of two tabs that took the name of one file, the one on the screen is found", () => {
  for (const path of ["n.md", "x.md", "y.md"]) event(openPinned(path));
  event(() => pane.tabs.activateTab("r::n.md"));
  for (const path of ["x.md", "y.md"]) event(() => pane.tabs.updateTabFile(`r::${path}`, "n.md", "n.md", undefined, undefined, () => null));
  event(() => pane.tabs.closeTab("r::n.md"));
  const ids = pane.tabs.tabs().map((tab) => tab.id);
  expect(ids).toHaveLength(2);
  for (const id of ids) {
    event(() => pane.tabs.activateTab(id));
    expect(pane.tabs.findTabByFile("n.md", "r")?.id).toBe(id);
  }
});

describe("the mode of the tab on the screen is saved as the person changes it (MRK-395)", () => {
  const KEY = "markdraw-tab-session-undefined"; // the key of `createPaneStore()` with no pane id
  const savedMode = (id: string) =>
    (JSON.parse(localStorage.getItem(KEY)!).tabs as { id: string; editorMode: string }[])
      .find((tab) => tab.id === id)?.editorMode;
  const waitSave = () => new Promise((resolve) => setTimeout(resolve, 700)); // longer than the wait of the save

  it("one change of mode, with no other action, writes the session once with the new mode", async () => {
    event(openPinned("a.md"));
    await waitSave();
    const writes = vi.spyOn(localStorage, "setItem");
    event(() => pane.setEditorMode("edit"));
    await waitSave();
    expect(pane.editorMode()).toBe("edit");
    expect(savedMode("r::a.md")).toBe("edit"); // the session carries the mode on the screen
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockRestore();
  });

  it("two changes in a row write once, with the mode the person ended on", async () => {
    event(openPinned("a.md"));
    await waitSave();
    const writes = vi.spyOn(localStorage, "setItem");
    event(() => pane.setEditorMode("edit"), () => pane.setEditorMode("split"));
    await waitSave();
    expect(savedMode("r::a.md")).toBe("split");
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockRestore();
  });

  it("a change on the tab of the screen does not move the mode of a background one", async () => {
    event(openPinned("a.md"), openPinned("b.md"));
    await waitSave();
    event(() => pane.setEditorMode("edit")); // b.md is the one on the screen
    await waitSave();
    expect(savedMode("r::a.md")).toBe("preview");
    expect(savedMode("r::b.md")).toBe("edit");
  });
});
