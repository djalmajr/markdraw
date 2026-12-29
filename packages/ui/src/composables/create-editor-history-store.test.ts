import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createPaneStore } from "./create-pane-store.ts";
import { createEditorHistoryStore, type EditorHistoryEntry } from "./create-editor-history-store.ts";

installLocalStorageMock();

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

const entry = (path: string): FSEntry => ({ kind: "file", path, name: path.split("/").pop()! });
const historyEntry = (lineage: string): EditorHistoryEntry => ({ lineage, json: { doc: lineage } });

describe("createEditorHistoryStore", () => {
  it("saves and loads an entry under its tab id, and drops it on demand", () => {
    const pane = createPaneStore("pane-0");
    const tabId = pane.tabs.openTab(entry("a.md"), "root");
    const store = createEditorHistoryStore();
    const history = store.forPane(pane);

    flush();
    expect(history.load(tabId)).toBeUndefined();
    history.save(tabId, historyEntry("saved-a"));
    flush();
    expect(history.load(tabId)).toEqual({ lineage: "saved-a", json: { doc: "saved-a" } });
    // A second save replaces the previous entry (the newest buffer wins).
    history.save(tabId, historyEntry("saved-a-2"));
    flush();
    expect(history.load(tabId)?.lineage).toBe("saved-a-2");
    history.drop(tabId);
    flush();
    expect(history.load(tabId)).toBeUndefined();
    // Drop/load of an unknown tab is a no-op, not a throw.
    history.drop("never-opened");
    flush();
    expect(history.load("never-opened")).toBeUndefined();
  });

  it("keeps one pane's entries out of another pane — twins never share", () => {
    const pane0 = createPaneStore("pane-0");
    const pane1 = createPaneStore("pane-1");
    // Both panes open the same file: the tab id strings are equal, the
    // buffers (and histories) are not.
    const tabId0 = pane0.tabs.openTab(entry("doc.md"), "root");
    flush();
    const tabId1 = pane1.tabs.openTab(entry("doc.md"), "root");
    flush();
    expect(tabId0).toBe(tabId1);
    const store = createEditorHistoryStore();
    store.forPane(pane0).save(tabId0, historyEntry("buffer-0"));
    flush();
    store.forPane(pane1).save(tabId1, historyEntry("buffer-1"));

    flush();
    expect(store.forPane(pane0).load(tabId0)?.lineage).toBe("buffer-0");
    expect(store.forPane(pane1).load(tabId1)?.lineage).toBe("buffer-1");
    store.forPane(pane0).drop(tabId0);
    flush();
    expect(store.forPane(pane1).load(tabId1)?.lineage).toBe("buffer-1");
  });

  it("refuses a late save for a tab that is no longer live", () => {
    // MRK-126 case 5: the outgoing save of a close (unmount cleanup or a
    // key change in the same flush) must not re-seed the closed tab.
    const pane = createPaneStore("pane-0");
    const tabId = pane.tabs.openTab(entry("a.md"), "root");
    const store = createEditorHistoryStore();
    const history = store.forPane(pane);
    flush();
    history.save(tabId, historyEntry("before-close"));
    flush();
    pane.tabs.closeTab(tabId);
    flush();
    expect(pane.tabs.getTab(tabId)).toBeUndefined();

    history.save(tabId, historyEntry("after-close"));
    // The late save was refused: the pre-close entry stands (the host's
    // prune is what removes it), and nothing re-seeded it.
    flush();
    expect(history.load(tabId)?.lineage).toBe("before-close");
    store.prunePane(pane, new Set(pane.tabs.tabs().map((tab) => tab.id)));
    flush();
    expect(history.load(tabId)).toBeUndefined();
  });

  it("reopening a closed tab starts empty — the close pruned its entry", () => {
    const pane = createPaneStore("pane-0");
    const tabId = pane.tabs.openTab(entry("a.md"), "root");
    const store = createEditorHistoryStore();
    const history = store.forPane(pane);
    flush();
    history.save(tabId, historyEntry("before-close"));

    flush();
    pane.tabs.closeTab(tabId);
    // The host prunes against live tab ids (create-app-state's effect);
    // the store's own prune is the mechanism it calls.
    flush();
    store.prunePane(pane, new Set(pane.tabs.tabs().map((tab) => tab.id)));
    flush();
    expect(history.load(tabId)).toBeUndefined();

    const reopened = pane.tabs.reopenClosedTab();
    flush();
    expect(reopened?.id).toBe(tabId);
    expect(history.load(tabId)).toBeUndefined();
  });

  it("prunePane drops only the entries whose tab left the live list", () => {
    const pane = createPaneStore("pane-0");
    const keep = pane.tabs.openTab(entry("keep.md"), "root", { background: true });
    flush();
    const drop = pane.tabs.openTab(entry("drop.md"), "root", { background: true });
    const store = createEditorHistoryStore();
    // Both entries are saved while their tabs are live; `drop` then leaves
    // the list and the prune must take its entry with it (a save after the
    // close would be refused by the liveness gate — that is the other test).
    flush();
    store.forPane(pane).save(keep, historyEntry("keep"));
    flush();
    store.forPane(pane).save(drop, historyEntry("drop"));
    flush();
    pane.tabs.closeTab(drop);

    flush();
    store.prunePane(pane, new Set(pane.tabs.tabs().map((tab) => tab.id)));
    flush();
    expect(store.forPane(pane).load(keep)?.lineage).toBe("keep");
    expect(store.forPane(pane).load(drop)).toBeUndefined();
  });

  it("dropPane removes the pane's entries and leaves other panes alone", () => {
    const pane0 = createPaneStore("pane-0");
    const pane1 = createPaneStore("pane-1");
    const tab0 = pane0.tabs.openTab(entry("a.md"), "root");
    flush();
    const tab1 = pane1.tabs.openTab(entry("a.md"), "root");
    const store = createEditorHistoryStore();
    flush();
    store.forPane(pane0).save(tab0, historyEntry("zero"));
    flush();
    store.forPane(pane1).save(tab1, historyEntry("one"));

    flush();
    store.dropPane(pane0);
    flush();
    expect(store.forPane(pane0).load(tab0)).toBeUndefined();
    expect(store.forPane(pane1).load(tab1)?.lineage).toBe("one");
    // A pane with no entries at all is inert.
    store.prunePane(createPaneStore("pane-2"), new Set());
  });
});
describe("createEditorHistoryStore — rekey and transfer (MRK-126 stage 2)", () => {
  it("rekeyPane moves the entry to the new id and needs no live tab", () => {
    // A rename kills the old id before the rekey runs — the move must still
    // happen (the prune is what drops records left behind without a rekey).
    const pane = createPaneStore("pane-0");
    flush();
    const oldId = pane.tabs.openTab(entry("a.md"), "root");
    const store = createEditorHistoryStore();
    flush();
    store.forPane(pane).save(oldId, historyEntry("saved-a"));
    flush();
    pane.tabs.closeTab(oldId); // dead: a save under it would be refused

    flush();
    store.rekeyPane(pane, oldId, "root::renamed.md");
    flush();
    expect(store.forPane(pane).load(oldId)).toBeUndefined();
    expect(store.forPane(pane).load("root::renamed.md")?.lineage).toBe("saved-a");
    // Absent old id and same-id rekey are no-ops.
    store.rekeyPane(pane, "never", "other");
    flush();
    store.rekeyPane(pane, "root::renamed.md", "root::renamed.md");
    flush();
    expect(store.forPane(pane).load("root::renamed.md")?.lineage).toBe("saved-a");
  });

  it("transferPane moves the entry across panes and empties the source", () => {
    const from = createPaneStore("pane-0");
    const to = createPaneStore("pane-1");
    const oldId = from.tabs.openTab(entry("a.md"), "root");
    flush();
    const otherId = from.tabs.openTab(entry("b.md"), "root", { background: true });
    const store = createEditorHistoryStore();
    flush();
    store.forPane(from).save(oldId, historyEntry("moved"));
    flush();
    store.forPane(from).save(otherId, historyEntry("stays"));

    flush();
    store.transferPane(from, to, oldId, "root::a.md");
    flush();
    expect(store.forPane(from).load(oldId)).toBeUndefined();
    expect(store.forPane(to).load("root::a.md")?.lineage).toBe("moved");
    // The source's other entries are untouched; an absent source entry is a
    // no-op; same-pane transfer is a no-op.
    expect(store.forPane(from).load(otherId)?.lineage).toBe("stays");
    store.transferPane(from, to, "never", "x");
    flush();
    store.transferPane(from, from, oldId, "y");
    flush();
    expect(store.forPane(from).load("y")).toBeUndefined();
  });
});
