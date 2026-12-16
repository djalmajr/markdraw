// MRK-68: tab close and bulk operations under duplicate tab ids.
//
// The explore round (docs/ux/usability/explore-2026-12-16-batch-{c,e}.md,
// Close-3/4/5 + PV-13) confirmed on the real app: the app can hold two tabs
// of the same file with the SAME tab id ("twins"); Close Others, Close to the
// Right and Move to Other Pane then act on the wrong tab. This model test
// drives the REAL tab store (via the real pane store and the real app-level
// tab actions: openFile/activateTab/closeTabs/moveTab from
// apps/desktop/src/lib/tab-actions.ts over createPaneManager) through the
// user actions of that finding, and asks two questions:
//
//   1. Reachability: can the store produce same-id twins through its public
//      actions? Every snapshot counts them (twinIds/twinCount). FINDING
//      (2026-12-16, this model): NO — through these actions the regime is
//      unreachable headlessly. The producer is the stale-read compound in
//      loadInActiveTab (create-tab-store.ts:247): it judges with reads that
//      miss tabs queued earlier in the SAME turn (Solid 2.0.1 stages signal
//      writes in several contexts — visible only at flush), then replaces a
//      tab in place by id, colliding with the queued tab's id. The real app
//      opens that window with the PV-10 compound (the "Open in New Tab" menu
//      item does not stop propagation — file-tree-item.tsx:506 onSelect +
//      the row's onClick handleClick at :696 — so one click runs
//      openFile(pinned) and then the bubbled row click runs openFile
//      (unpinned)). But in THIS model's execution context the writes are
//      visible to same-turn reads: the bubbled second openFile always sees
//      the first call's tab and takes the activation path, never the
//      preview-recycle path. Evidence: 25 runs x 16 steps with the MRK-68
//      masking removed, zero violations; witness runs of the exact producer
//      sequence (see the report). The producer therefore lives OUTSIDE the
//      store's headless action algebra — it needs the app's runtime context
//      (staged writes) plus the same-turn double dispatch. That changes
//      MRK-68: the fix cannot be proven in this model alone; it needs the
//      app-level chain (the phase-2 e2e runs) and/or the store-side
//      hardening (re-check under the updater's prev in loadInActiveTab's
//      recycle paths).
//   2. Invariants: in the reachable (distinct-id) regime — and in ANY regime
//      this test ever runs in — do close/bulk operations stay exact? The
//      invariants below are therefore asserted UNGATED (a twin-regime gate
//      would make them vacuous, since the regime is unreachable here): they
//      pin the correct behaviour the fix slice must restore, and ids-unique
//      fires if twins ever appear from any producer.
//
// Actions (each one user gesture; the store/app calls they perform):
//   open                 tree single click  — tabActions.openFile(entry, root)
//   openPinned           "Open in New Tab" as intended — openFile(entry, root, true)
//   openPinnedBubbled    "Open in New Tab" as today's app delivers it (PV-10):
//                        openFile(pinned) + the bubbled row click in one turn
//                        (the documented twin producer — unreachable headlessly,
//                        kept in the model so a context change that reopens
//                        the write-visibility window is caught, not missed)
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
//                        never the wrong same-path sibling
//   ids-unique           tab ids are unique within a pane's store
//   reopen-restores      reopening restores the closed tab
//   move-delivers        the moved file lands in the other pane
//
// No known-bug masking and no pinned token: the test is green on today's
// code because the twin regime is unreachable HERE (see above) — there is no
// failing sequence to pin. If a future context change (or the fix slice's
// work) makes twins reachable in this model, these asserts fail loudly with
// the MRK-68 identities; the brief's knownBug("MRK-68-…", { issue: "MRK-68" })
// masking and `tear pin` flow then apply — see the README section.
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
      pushNavHistory: noop,
      rebindReader: noop,
      autoRefresh: () => false,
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
        // The PV-10 chain as one click delivers it: the menu item's handler
        // runs first and queues openTab before suspending at its first await;
        // the same click then bubbles to the row's handleClick, whose reads
        // would miss the queued tab under staged writes. Both sync parts run
        // in this tick — no flush between them — like the DOM event dispatch.
        const first = app.tabActions.openFile(entry, rootId, true);
        const second = app.tabActions.openFile(entry, rootId, false);
        await Promise.all([first, second]);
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
    // window MRK-68 hunts lives INSIDE a single act, never across steps.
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
    snap.panes.forEach((pane, pi) => {
      pane.tabs.forEach((_t, i) => {
        out.push(choice<Act>({ op: "activate", pane: pi, index: i }, 2));
        out.push(choice<Act>({ op: "close", pane: pi, index: i }, 3));
        out.push(choice<Act>({ op: "closeOthers", pane: pi, index: i }, 2));
        out.push(choice<Act>({ op: "closeToRight", pane: pi, index: i }, 2));
        out.push(choice<Act>({ op: "move", pane: pi, index: i }, 2));
      });
    });
    for (const root of ROOTS) out.push(choice<Act>({ op: "closeByRoot", root }, 1));
    out.push(choice<Act>({ op: "reopen" }, 2));
    return out;
  },
  act(w, a) {
    // A stack-changing action other than a single close breaks the
    // reopen-restores chain (the closed-stack no longer has a known top).
    if (a.op === "closeOthers" || a.op === "closeToRight" || a.op === "closeByRoot" || a.op === "move" || a.op === "reopen") {
      w.state.closedForReopen = null;
    }
    const t = targetOf(a);
    const snap = w.snapshots.tabs;
    w.state.pending = {
      op: a.op,
      pane: t.pane,
      index: t.index,
      root: t.root,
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
          if (target) {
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

    // ids-unique — asserted in every regime: the twin regime is unreachable
    // in this model's execution context (see the header), so a gate on it
    // would make every check above vacuous; instead this is the tripwire for
    // twins from ANY producer, in ANY context this test runs in.
    for (const paneSnapNow of snap.panes) {
      assert(
        paneSnapNow.twinCount === 0,
        "ids-unique",
        `pane holds duplicate tab ids ${JSON.stringify(paneSnapNow.twinIds)}: ${JSON.stringify(paneSnapNow.tabs.map((t) => t.id))}`,
      );
    }
  },
});