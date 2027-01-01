// MRK-68: tab close and bulk operations under duplicate tab ids.
//
// The explore round (docs/ux/usability/explore-2026-12-16-batch-{c,e}.md,
// Close-3/4/5 + PV-13) confirmed on the real app: the app can hold two tabs
// of the same file with the SAME tab id ("twins"); Close Others, Close to the
// Right and Move to Other Pane then act on the wrong tab. This model test
// drives the REAL tab store (via the real pane store and the real app-level
// tab actions: openFile/activateTab/closeTabs/moveTab from
// apps/desktop/src/lib/tab-actions.ts over createPaneManager) through the
// user actions of that finding.
//
// BUILD CONDITION — THE GATE MUST RUN WITH --conditions browser. The
// desktop app runs Solid's BROWSER build (vite.config.ts uses the
// ["development","browser"] conditions); there, signal writes are staged
// until Solid's flush, and a read in the same task can miss a write queued
// earlier in that task. Without --conditions browser, Bun resolves
// solid-js to its SERVER (SSR) build, where every write is synchronous —
// the stale-read window never opens, the test is vacuously green, and the
// MRK-68 regime looks unreachable. That earlier conclusion was an artifact
// of the wrong build (review F1, 2026-12-16): under --conditions browser
// the producer IS inside the store's public action algebra.
//
// WHAT IT FOUND (2026-12-16, browser build): loadInActiveTab decided with the
// published list, which misses the tabs queued earlier in the SAME task, and
// replaced a tab in place by an id that a queued tab already had. Two steps:
// open one file, then openPinnedBubbled another one -> the pane held
// ["r1::a.adoc","r1::a.adoc"]. The store now decides with the list that has the
// queued writes (create-tab-store.ts, latestTabs), so nothing is masked here: a
// repeated id fails the gate, whatever made it. The token in tear.pins.json is
// that two-step reproduction.
//
// Actions (each one user gesture = one task, as the app runtime delivers
// it — one DOM event dispatch is one task and Solid flushes staged writes
// at its own scheduling point, not inside the handler; observe()'s flush()
// mirrors the app's reads landing after the flush, and no flush is inserted
// or removed inside a gesture):
//   open                 tree single click  — tabActions.openFile(entry, root)
//   openPinned           "Open in New Tab" as intended — openFile(entry, root, true)
//   openPinnedBubbled    two opens of one file in ONE task: openFile(pinned) and
//                        openFile, with no flush between them. The menu item of
//                        a row did that while its click also reached the row
//                        (PV-10, until MRK-46). It made the twins of MRK-68.
//   newTab               the "+" of the tab bar — as app.tsx handleNewTab: a
//                        snapshot, then openTab of an entry with no path. The
//                        next open takes the place of that tab.
//   activate             tab bar click — tabActions.activateTab
//   close                tab close button — pane.tabs.closeTabs([id]) (one id)
//   closeOthers          tab context menu — pane.tabs.closeOtherTabs(id)
//   closeToRight         tab context menu — pane.tabs.closeTabsToRight(id)
//   closeByRoot          root close — tabActions.closeRootTabs (active pane)
//   move                 Move to Other Pane — tabActions.moveTab(id, pane)
//   reopen               Ctrl+Shift+T — active pane's reopenClosedTab()
//
// Invariants (named asserts, asserted in every regime):
//   close-exact          closing a tab removes exactly that tab
//   close-active-resolves  after a close, the active tab still resolves to a
//                        live tab (or null) — the PV-13 orphaned-pane half
//   bulk-by-identity     bulk ops keep/remove exactly the intended entries —
//                        never the wrong same-path sibling (and never a
//                        `base#N`-suffixed twin of the intended tab)
//   ids-unique           tab ids are unique within a pane's store
//   opened-once          after openPinnedBubbled the file is on the screen, in a
//                        fixed tab, and no tab of it was added beside another
//   empty-gives-place    a file opened by a click with the tab of "+" on the
//                        screen takes the place of that tab
//   reopen-restores      reopening restores the closed tab (identity-checked
//                        against the recorded close; the record is cleared in
//                        reply AFTER the comparison, so a consecutive reopen
//                        cannot reuse a stale record)
//   move-delivers        the moved file lands in the other pane
//
// The distinct-id regime is additionally pinned by the fast-check stateful
// suite (create-tab-store.stateful.test.ts); this test complements it with
// tear's search, shrinking and replay tokens.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { createRoot, flush } from "solid-js";
import { installLocalStorageMock } from "../../core/src/test-utils.ts";
import { createPaneManager } from "../../ui/src/composables/create-pane-manager.ts";
import type { PaneStore } from "../../ui/src/composables/create-pane-store.ts";
import { createTabActions } from "../../../apps/desktop/src/lib/tab-actions.ts";

installLocalStorageMock();

// Small alphabet on purpose: few files, two roots — collisions and preview
// recycling come up often. Paths are workspace-relative like the real tree.
const FILES = [
  { name: "a.adoc", path: "a.adoc", rootId: "r1" },
  { name: "b.adoc", path: "b.adoc", rootId: "r1" },
  { name: "c.md", path: "c.md", rootId: "r1" },
  { name: "a.adoc", path: "a.adoc", rootId: "r2" },
] as const;
const ROOTS = ["r1", "r2"] as const;

type Act =
  | { op: "open"; file: number }
  | { op: "openPinned"; file: number }
  | { op: "openPinnedBubbled"; file: number }
  | { op: "newTab" }
  | { op: "activate"; pane: number; index: number }
  | { op: "close"; pane: number; index: number }
  | { op: "closeOthers"; pane: number; index: number }
  | { op: "closeToRight"; pane: number; index: number }
  | { op: "closeByRoot"; root: string }
  | { op: "move"; pane: number; index: number }
  | { op: "reopen" };

interface TabSnap {
  id: string;
  filePath: string;
  rootId: string;
  fileName: string;
  isPinned: boolean;
}
interface PaneSnap {
  tabs: TabSnap[];
  activeTabId: string | null;
  twinIds: string[];
  /** extra tabs beyond the first of each duplicated id */
  twinCount: number;
}
interface Snap {
  panes: PaneSnap[];
  activePaneIndex: number;
}

interface TabRecord {
  id: string;
  filePath: string;
  rootId: string;
  fileName: string;
}
interface HostReply {
  op: Act["op"];
  /** single close: the tab that was closed, captured before the close */
  closed?: TabRecord;
  /** reopen: what the store returned (null when the stack was empty) */
  reopened?: TabRecord | null;
}

interface ClosedRecord extends TabRecord {
  pane: number;
}
interface Pending {
  op: Act["op"];
  pane: number | null;
  index: number | null;
  root: string | null;
  file: number | null;
  prePanes: PaneSnap[];
  preActivePaneIndex: number;
}
interface State {
  /** the step's intent + the pre-action snapshot its oracle reads */
  pending: Pending | null;
  /** the last single-closed tab, for reopen-restores (chain-scoped) */
  closedForReopen: ClosedRecord | null;
  /** what the last reopen returned */
  lastReopen: TabRecord | null;
}

function makeApp() {
  return createRoot(() => {
    const manager = createPaneManager();
    const fileIndex = new Map(FILES.map((f) => [`${f.rootId}::${f.path}`, f]));
    // The model's workspace tree: the fixture files, nothing else.
    const findEntryByPath = (filePath: string, rootId: string) => {
      const f = fileIndex.get(`${rootId}::${filePath}`);
      return f ? { name: f.name, path: f.path, kind: "file" as const } : null;
    };
    const noop = () => {};
    // Only what openFile/activateTab/closeTabs/moveTab read; the rest of
    // AppState (loaders, watcher, nav history, readers) is not exercised.
    const state = {
      paneManager: manager,
      findEntryByPath,
      roots: () => new Map(),
      transferReader: noop,
      rekeyReader: noop,
      carryEdit: noop,
      moveNavHistory: noop,
      pushNavHistory: noop,
      withoutNavHistory: <T>(run: () => T): T => run(),
      rebindReader: noop,
      autoRefresh: () => false,
      // MRK-126 per-tab undo history hooks: moveTab calls them, and the
      // model has no editor.
      flushEditorHistory: noop,
      rekeyEditorHistory: noop,
      transferEditorHistory: noop,
    };
    // The model's AppState stub is not a full SourceAccessor (autoRefresh
    // etc.) — only what openFile/activateTab/closeTabs/moveTab read, and
    // those never read the accessor shape; double assertion is deliberate.
    const tabActions = createTabActions({
      state: state as unknown as Parameters<typeof createTabActions>[0]["state"],
      rootPaths: () => new Map([["r1", "/r1"], ["r2", "/r2"]]),
      syncWatcher: noop,
      loadTabContent: async () => {},
      loadFileContent: async () => {},
    });
    return { manager, tabActions };
  });
}
type App = ReturnType<typeof makeApp>;

function paneSnap(pane: PaneStore): PaneSnap {
  const tabs: TabSnap[] = pane.tabs.tabs().map((t) => ({
    id: t.id,
    filePath: t.filePath,
    rootId: t.rootId,
    fileName: t.fileName,
    isPinned: t.isPinned,
  }));
  const counts = new Map<string, number>();
  for (const t of tabs) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
  const twinIds: string[] = [];
  for (const [id, n] of counts) if (n > 1) twinIds.push(id);
  twinIds.sort();
  const twinCount = twinIds.reduce((sum, id) => sum + (counts.get(id) ?? 0) - 1, 0);
  return { tabs, activeTabId: pane.tabs.activeTabId(), twinIds, twinCount };
}

const tabsHost = host<App, Act, HostReply, Snap>({
  open: () => {
    // Fresh layout/session per trial: a previous trial's split persisted
    // "2 panes" and its session writes live in the shared localStorage mock.
    localStorage.clear();
    return makeApp();
  },
  act: async (app, a): Promise<HostReply> => {
    const panes = app.manager.panes();
    const fileOf = (i: number) => {
      const f = FILES[i]!;
      return { entry: { name: f.name, path: f.path, kind: "file" as const }, rootId: f.rootId };
    };
    switch (a.op) {
      case "open": {
        const { entry, rootId } = fileOf(a.file);
        await app.tabActions.openFile(entry, rootId);
        return { op: a.op };
      }
      case "openPinned": {
        const { entry, rootId } = fileOf(a.file);
        await app.tabActions.openFile(entry, rootId, true);
        return { op: a.op };
      }
      case "openPinnedBubbled": {
        const { entry, rootId } = fileOf(a.file);
        // Both synchronous parts run in this tick, with no flush between them:
        // the second one starts while the tab of the first is only queued.
        const first = app.tabActions.openFile(entry, rootId, true);
        const second = app.tabActions.openFile(entry, rootId, false);
        await Promise.all([first, second]);
        return { op: a.op };
      }
      case "newTab": {
        const pane = app.manager.activePane();
        pane.tabs.snapshotActiveTab();
        pane.tabs.openTab({ name: "New Tab", kind: "file", path: "" }, pane.selectedRootId() ?? "");
        return { op: a.op };
      }
      case "activate": {
        const tab = panes[a.pane]?.tabs.tabs()[a.index];
        if (!tab) return { op: a.op };
        await app.tabActions.activateTab(panes[a.pane]!, tab.id);
        return { op: a.op };
      }
      case "close": {
        const tab = panes[a.pane]?.tabs.tabs()[a.index];
        if (!tab) return { op: a.op };
        const closed: TabRecord = { id: tab.id, filePath: tab.filePath, rootId: tab.rootId, fileName: tab.fileName };
        panes[a.pane]!.tabs.closeTabs([tab.id]);
        return { op: a.op, closed };
      }
      case "closeOthers": {
        const tab = panes[a.pane]?.tabs.tabs()[a.index];
        if (!tab) return { op: a.op };
        panes[a.pane]!.tabs.closeOtherTabs(tab.id);
        return { op: a.op };
      }
      case "closeToRight": {
        const tab = panes[a.pane]?.tabs.tabs()[a.index];
        if (!tab) return { op: a.op };
        panes[a.pane]!.tabs.closeTabsToRight(tab.id);
        return { op: a.op };
      }
      case "closeByRoot": {
        app.tabActions.closeRootTabs(a.root);
        return { op: a.op };
      }
      case "move": {
        const tab = panes[a.pane]?.tabs.tabs()[a.index];
        if (!tab) return { op: a.op };
        app.tabActions.moveTab(tab.id, a.pane);
        return { op: a.op };
      }
      case "reopen": {
        // The app reopens on the active pane's store (app.tsx tabStore()).
        const reopened = app.manager.activePane().tabs.reopenClosedTab();
        return {
          op: a.op,
          reopened: reopened
            ? { id: reopened.id, filePath: reopened.filePath, rootId: reopened.rootId, fileName: reopened.fileName }
            : null,
        };
      }
    }
  },
  observe: (app): Snap => {
    // Publish pending writes first: the snapshot is what the real tab bar
    // shows at rest (the app's own reads land after a flush). The stale-read
    // window of MRK-68 lives INSIDE a single act, never across steps.
    flush();
    const panes = app.manager.panes().map(paneSnap);
    return { panes, activePaneIndex: app.manager.activePaneIndex() };
  },
});

function targetOf(a: Act): { pane: number | null; index: number | null; root: string | null } {
  switch (a.op) {
    case "activate":
    case "close":
    case "closeOthers":
    case "closeToRight":
    case "move":
      return { pane: a.pane, index: a.index, root: null };
    case "closeByRoot":
      return { pane: null, index: null, root: a.root };
    default:
      return { pane: null, index: null, root: null };
  }
}

function jsonEq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const PROJECT = (t: TabSnap): TabSnap => ({
  id: t.id,
  filePath: t.filePath,
  rootId: t.rootId,
  fileName: t.fileName,
  isPinned: t.isPinned,
});
const project = (tabs: readonly TabSnap[]): TabSnap[] => tabs.map(PROJECT);

function activeResolves(pane: PaneSnap): boolean {
  return pane.activeTabId === null || pane.tabs.some((t) => t.id === pane.activeTabId);
}

export default test<Act, State, { tabs: typeof tabsHost }>({
  id: "close-and-reopen-tab: duplicate tab ids keep close and bulk operations exact [MRK-68]",
  maxSteps: 16,
  hosts: { tabs: tabsHost },
  state: (): State => ({ pending: null, closedForReopen: null, lastReopen: null }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.tabs;
    const out: Choice<Act>[] = [];
    for (let f = 0; f < FILES.length; f += 1) {
      out.push(choice<Act>({ op: "open", file: f }, 4));
      out.push(choice<Act>({ op: "openPinned", file: f }, 3));
      out.push(choice<Act>({ op: "openPinnedBubbled", file: f }, 3));
    }
    out.push(choice<Act>({ op: "newTab" }, 3));
    snap.panes.forEach((pane, pi) => {
      // Review F3: when a pane holds a `base#N` suffixed id, up-weight the
      // identity ops (close/move and the bulk closes) — the prefix-removal
      // mutant (M5) is discriminated exactly there: a bulk op on a suffixed
      // tab must keep/remove by exact id, and only these ops tell the
      // suffixed twin from the base tab. Without the bias the 25-run budget
      // rarely reached the suffixed-twin state (it survives 25 runs, dies by
      // --runs 500; see the fix report).
      const hashBias = pane.tabs.some((t) => t.id.includes("#")) ? 4 : 1;
      const other = snap.panes[pi === 0 ? 1 : 0];
      pane.tabs.forEach((_t, i) => {
        const t = pane.tabs[i]!;
        // MRK-68's own action set: Move to Other Pane acting on the wrong
        // tab (explore Close-3/4/5). The discriminating state is a tab whose
        // same file is already open in the OTHER pane — moving it there is
        // the cross-pane collision a pane store must survive (control: a
        // suffixed id; a suffix-loop regression: a same-id twin). Up-weight
        // the identity ops on exactly those tabs so the search reaches the
        // state often enough.
        const crossPane = other?.tabs.some((o) => o.filePath === t.filePath && o.rootId === t.rootId) ?? false;
        const w = hashBias * (crossPane ? 4 : 1);
        out.push(choice<Act>({ op: "activate", pane: pi, index: i }, 2));
        out.push(choice<Act>({ op: "close", pane: pi, index: i }, 3 * w));
        out.push(choice<Act>({ op: "closeOthers", pane: pi, index: i }, 2 * w));
        out.push(choice<Act>({ op: "closeToRight", pane: pi, index: i }, 2 * w));
        out.push(choice<Act>({ op: "move", pane: pi, index: i }, 2 * w));
      });
    });
    for (const root of ROOTS) out.push(choice<Act>({ op: "closeByRoot", root }, 1));
    out.push(choice<Act>({ op: "reopen" }, 2));
    return out;
  },
  act(w, a) {
    // A stack-changing action other than a single close breaks the
    // reopen-restores chain (the closed-stack no longer has a known top).
    // `reopen` itself does NOT break the chain — it consumes the top — so
    // it must not clear the record here: reply clears it AFTER the identity
    // comparison (review F2 — clearing it in act made the comparison dead).
    if (a.op === "closeOthers" || a.op === "closeToRight" || a.op === "closeByRoot" || a.op === "move") {
      w.state.closedForReopen = null;
    }
    const t = targetOf(a);
    const snap = w.snapshots.tabs;
    w.state.pending = {
      op: a.op,
      pane: t.pane,
      index: t.index,
      root: t.root,
      file: "file" in a ? a.file : null,
      prePanes: JSON.parse(JSON.stringify(snap.panes)) as PaneSnap[],
      preActivePaneIndex: snap.activePaneIndex,
    };
    w.state.lastReopen = null;
    w.hosts.tabs.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as HostReply | null | undefined;
    const a = sent.action;
    if (a.op === "close") {
      if (r?.closed) w.state.closedForReopen = { ...r.closed, pane: a.pane };
      return;
    }
    if (a.op !== "reopen") return;
    w.state.lastReopen = r?.reopened ?? null;
    const rec = w.state.closedForReopen;
    const reopened = w.state.lastReopen;
    const pending = w.state.pending;
    // The record is chain-scoped: one single close arms it, one reopen
    // consumes it. Clear AFTER the comparison below so a consecutive reopen
    // cannot reuse the stale record (review F2).
    w.state.closedForReopen = null;
    if (rec && reopened && pending && rec.pane === pending.preActivePaneIndex) {
      // The store's documented live-tab branch (reopenClosedTab): when a live
      // tab already holds the closed id, reopen activates it instead of
      // adding a second tab with that id — not a restore failure.
      const prePane = pending.prePanes[rec.pane];
      const liveHolds = prePane ? prePane.tabs.some((t) => t.id === rec.id) : false;
      if (!liveHolds) {
        assert(
          reopened.id === rec.id && reopened.filePath === rec.filePath && reopened.rootId === rec.rootId && reopened.fileName === rec.fileName,
          "reopen-restores",
          `reopen restored ${JSON.stringify(reopened)} instead of the closed ${JSON.stringify(rec)}`,
        );
      }
    }
  },
  check(w) {
    const snap = w.snapshots.tabs;
    const p = w.state.pending;
    if (!p) return;

    // First: the other checks read the tabs by their id.
    for (const pane of snap.panes) {
      assert(
        pane.twinCount === 0,
        "ids-unique",
        `pane holds duplicate tab ids ${JSON.stringify(pane.twinIds)}: ${JSON.stringify(pane.tabs.map((t) => t.id))} (created by "${p.op}")`,
      );
      assert(activeResolves(pane), "close-active-resolves", `after ${p.op}, activeTabId ${JSON.stringify(pane.activeTabId)} is not a live tab: ${JSON.stringify(pane.tabs.map((t) => t.id))}`);
    }

    if (p.op === "closeByRoot" && p.root !== null) {
      const ti = p.preActivePaneIndex;
      const preT = p.prePanes[ti]!;
      const postT = snap.panes[ti]!;
      const expected = preT.tabs.filter((t) => t.rootId !== p.root).map(PROJECT);
      assert(
        jsonEq(postT.tabs.map(PROJECT), expected),
        "bulk-by-identity",
        `closeByRoot(${p.root}) must remove exactly that root's tabs: pre=${JSON.stringify(project(preT.tabs))} post=${JSON.stringify(project(postT.tabs))}`,
      );
      assert(activeResolves(postT), "close-active-resolves", `after closeByRoot, activeTabId ${JSON.stringify(postT.activeTabId)} is not a live tab: ${JSON.stringify(postT.tabs.map((t) => t.id))}`);
    } else if (p.pane !== null && p.index !== null) {
      const pre = p.prePanes[p.pane]!;
      const post = snap.panes[p.pane]!;
      const target = pre.tabs[p.index];
      switch (p.op) {
        case "close": {
          const expected = pre.tabs.filter((_, i) => i !== p.index).map(PROJECT);
          assert(
            jsonEq(post.tabs.map(PROJECT), expected),
            "close-exact",
            `close of index ${p.index} (${target ? target.id : "?"}) removed ${pre.tabs.length - post.tabs.length} tab(s), expected exactly 1: pre=${JSON.stringify(project(pre.tabs))} post=${JSON.stringify(project(post.tabs))}`,
          );
          assert(activeResolves(post), "close-active-resolves", `after close, activeTabId ${JSON.stringify(post.activeTabId)} is not a live tab: ${JSON.stringify(post.tabs.map((t) => t.id))}`);
          break;
        }
        case "closeOthers": {
          const expected = target ? [PROJECT(target)] : [];
          assert(
            jsonEq(post.tabs.map(PROJECT), expected),
            "bulk-by-identity",
            `Close Others on index ${p.index} (${target ? target.id : "?"}) must keep exactly that tab: pre=${JSON.stringify(project(pre.tabs))} post=${JSON.stringify(project(post.tabs))}`,
          );
          assert(activeResolves(post), "close-active-resolves", `after Close Others, activeTabId ${JSON.stringify(post.activeTabId)} is not a live tab: ${JSON.stringify(post.tabs.map((t) => t.id))}`);
          break;
        }
        case "closeToRight": {
          const expected = pre.tabs.slice(0, p.index + 1).map(PROJECT);
          assert(
            jsonEq(post.tabs.map(PROJECT), expected),
            "bulk-by-identity",
            `Close to the Right on index ${p.index} (${target ? target.id : "?"}) must keep indices 0..${p.index}: pre=${JSON.stringify(project(pre.tabs))} post=${JSON.stringify(project(post.tabs))}`,
          );
          assert(activeResolves(post), "close-active-resolves", `after Close to the Right, activeTabId ${JSON.stringify(post.activeTabId)} is not a live tab: ${JSON.stringify(post.tabs.map((t) => t.id))}`);
          break;
        }
        case "move": {
          if (target && target.filePath === "") {
            // The tab of "+" has no file to show in the other pane: it stays.
            assert(jsonEq(project(post.tabs), project(pre.tabs)), "close-exact", `Move to Other Pane of an empty tab must change nothing: post=${JSON.stringify(project(post.tabs))}`);
          } else if (target) {
            const expected = pre.tabs.filter((_, i) => i !== p.index).map(PROJECT);
            assert(
              jsonEq(post.tabs.map(PROJECT), expected),
              "close-exact",
              `Move to Other Pane closed ${pre.tabs.length - post.tabs.length} source tab(s), expected exactly the moved one (${target.id}): pre=${JSON.stringify(project(pre.tabs))} post=${JSON.stringify(project(post.tabs))}`,
            );
            assert(activeResolves(post), "close-active-resolves", `after the move's source close, activeTabId ${JSON.stringify(post.activeTabId)} is not a live tab: ${JSON.stringify(post.tabs.map((t) => t.id))}`);
            const tgt = snap.panes[p.pane === 0 ? 1 : 0];
            assert(
              tgt !== undefined && tgt.tabs.some((t) => t.filePath === target.filePath && t.rootId === target.rootId),
              "move-delivers",
              `the moved file ${target.filePath} must land in the other pane: post=${JSON.stringify(tgt ? project(tgt.tabs) : null)}`,
            );
          }
          break;
        }
        default:
          break;
      }
    }

    if (p.op === "reopen" && w.state.lastReopen) {
      const post = snap.panes[p.preActivePaneIndex]!;
      assert(
        post.tabs.some((t) => t.id === w.state.lastReopen!.id),
        "reopen-restores",
        `the reopened tab ${w.state.lastReopen.id} must be in the list: post=${JSON.stringify(project(post.tabs))}`,
      );
    }

    if (p.file !== null) {
      const file = FILES[p.file]!;
      const pre = p.prePanes[p.preActivePaneIndex]!;
      const post = snap.panes[p.preActivePaneIndex]!;
      const isOfFile = (t: TabSnap) => t.filePath === file.path && t.rootId === file.rootId;
      const shownBefore = pre.tabs.find((t) => t.id === pre.activeTabId);
      const shown = post.tabs.find((t) => t.id === post.activeTabId);
      const lists = `pre=${JSON.stringify(project(pre.tabs))} post=${JSON.stringify(project(post.tabs))} active=${JSON.stringify(post.activeTabId)}`;
      if (p.op === "openPinnedBubbled") {
        assert(shown !== undefined && isOfFile(shown) && shown.isPinned, "opened-once", `${file.path} must be on the screen, in a fixed tab: ${lists}`);
        // A move can leave two tabs of one file, with two ids: they stay two.
        assert(
          post.tabs.filter(isOfFile).length === Math.max(1, pre.tabs.filter(isOfFile).length),
          "opened-once",
          `opening ${file.path} twice in one event must add one tab at most: ${lists}`,
        );
      }
      if (p.op === "open" && shownBefore?.filePath === "") {
        assert(shown !== undefined && isOfFile(shown), "empty-gives-place", `${file.path} must be on the screen: ${lists}`);
        assert(!post.tabs.some((t) => t.id === shownBefore.id), "empty-gives-place", `the empty tab must be gone: ${lists}`);
      }
    }
  },
});
