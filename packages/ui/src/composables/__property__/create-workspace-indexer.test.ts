// Property test: the tracked indexer — reading only what it has not seen and
// what the watcher reports — must land in exactly the store an indexer that
// re-reads everything builds (a fresh instance per op is that oracle: the
// same production code with no memory). Beyond the store: events, saves and
// tier switches may arrive at random awaits inside a run; the rules are that
// no sync re-writes content the store already holds (nobody pays the embedder
// twice), a never-touched file is re-read only when the store is legitimately
// emptied, and a converged index re-enters Full for free.
import { describe, expect } from "bun:test";
import fc from "fast-check";
import {
  createWorkspaceIndexer,
  type DiskHints,
  type EmbeddingMeta,
  type WorkspaceIndexerDeps,
} from "../create-workspace-indexer.ts";

const NAMES = ["a.md", "b.md", "c.md", "d.md"];
const META: EmbeddingMeta = { provider: "p", model: "m", dim: 2 };

type Row = { sha: string; text: string; chunks: number; vectors: boolean };

type Op =
  | { kind: "change"; name: string }
  | { kind: "add"; name: string }
  | { kind: "remove"; name: string }
  | { kind: "hide"; name: string }
  | { kind: "show"; name: string }
  | { kind: "forget" }
  | { kind: "midEvent"; name: string }
  | { kind: "midSave"; name: string }
  | { kind: "midTier" };

function makeBackend() {
  /** Disk truth and the page's tree, shared by both indexers. */
  const disk = new Map<string, string>([
    ["a.md", "seed a"],
    ["b.md", "seed b"],
  ]);
  const visible = new Set(["a.md", "b.md"]);
  const tier = { now: "lite" as "lite" | "full" };
  /** Same-sha syncs by the tracked instance vs the mid-run saves that excuse
   *  one each: the save's own read races a pass already carrying the file. */
  const counters = { wasted: 0, savesFired: 0 };
  let version = 0;

  /** One indexing instance over a store of its own; the tracked one counts
   *  its own wasted syncs. Chaos ops run at random awaits while armed. */
  function instance(store: Map<string, Row>, tracked = false) {
    const readsPerPath = new Map<string, number>();
    const embedsPerPath = new Map<string, number>();
    const pending: Promise<void>[] = [];
    const armed: (() => void)[] = [];
    let drops = 0;
    let reads = 0;
    const atAwait = async () => {
      await Promise.resolve();
      while (armed.length) armed.shift()!();
    };
    const deps: WorkspaceIndexerDeps = {
      getRoots: () => ["/root"],
      listSupportedFiles: async () => {
        await atAwait();
        return [...visible].filter((p) => disk.has(p)).map((path) => ({ path, mtime: ++version }));
      },
      readFile: async (_r, p) => {
        const text = disk.get(p);
        if (text === undefined) throw new Error(`ENOENT ${p}`);
        reads++;
        readsPerPath.set(p, (readsPerPath.get(p) ?? 0) + 1);
        await atAwait();
        return text;
      },
      computeSha: async (c) => `sha:${c}`,
      staleness: async (_r, entries) => {
        await atAwait();
        const present = new Set(entries.map((e) => e.path));
        return {
          needsReindex: entries.filter((e) => store.get(e.path)?.sha !== e.sha).map((e) => e.path),
          staleInIndex: [...store.keys()].filter((p) => !present.has(p)),
        };
      },
      sync: async (i) => {
        await atAwait();
        const row = store.get(i.path);
        if (tracked && row && row.sha === i.sha) counters.wasted++;
        store.set(i.path, {
          sha: i.sha,
          text: i.chunks.map((c) => c.text).join("¶"),
          chunks: i.chunks.length,
          vectors: i.vectors !== undefined,
        });
        if (i.vectors) embedsPerPath.set(i.path, (embedsPerPath.get(i.path) ?? 0) + 1);
      },
      remove: async (_r, paths) => {
        await atAwait();
        for (const p of paths) store.delete(p);
      },
      dropRoot: async () => {
        await atAwait();
        drops++;
        store.clear();
      },
      getIndexStatus: async () => {
        await Promise.resolve();
        const rows = [...store.values()];
        return {
          exists: rows.length > 0,
          chunkCount: rows.reduce((n, r) => n + r.chunks, 0),
          embeddedChunkCount: rows.reduce((n, r) => n + (r.vectors ? r.chunks : 0), 0),
          embedding: rows.find((r) => r.vectors) ? META : null,
        };
      },
      getTier: () => tier.now,
      getEmbedding: () => ({ meta: META, embed: async (ts) => ts.map(() => [1, 0]) }),
      log: () => {},
    };
    const indexer = createWorkspaceIndexer(deps);
    return {
      indexer,
      /** Run `op` the next time this instance parks at an await. */
      fireAtAwait(op: () => void) {
        armed.push(op);
      },
      track(p: Promise<void>) {
        pending.push(p);
      },
      async settle() {
        while (pending.length) await Promise.all(pending.splice(0));
      },
      get drops() {
        return drops;
      },
      get reads() {
        return reads;
      },
      embedsOf: (p: string) => embedsPerPath.get(p) ?? 0,
      readsOf: (p: string) => readsPerPath.get(p) ?? 0,
    };
  }

  return { disk, visible, tier, counters, instance };
}

function mutate(op: Op, disk: Map<string, string>, visible: Set<string>, untouched: Set<string>) {
  if (op.kind === "forget" || op.kind === "midTier") return;
  untouched.delete(op.name);
  switch (op.kind) {
    case "change":
    case "midSave":
    case "midEvent":
      disk.set(op.name, `${op.name} v${Math.random()}`);
      return;
    case "add":
      disk.set(op.name, `added ${op.name} v${Math.random()}`);
      visible.add(op.name);
      return;
    case "remove":
      disk.delete(op.name);
      visible.delete(op.name);
      return;
    case "hide":
      visible.delete(op.name);
      return;
    case "show":
      if (disk.has(op.name)) visible.add(op.name);
      return;
  }
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.constantFrom(...NAMES).map((name) => ({ kind: "change", name }) as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "add", name }) as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "remove", name }) as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "hide", name }) as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "show", name }) as Op),
  fc.constant({ kind: "forget" } as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "midEvent", name }) as Op),
  fc.constantFrom(...NAMES).map((name) => ({ kind: "midSave", name }) as Op),
  fc.constant({ kind: "midTier" } as Op),
);

const plain = (store: Map<string, Row>) =>
  Object.fromEntries([...store].map(([k, r]) => [k, { sha: r.sha, text: r.text }]));

const touch = (name: string) =>
  new Map<string, DiskHints>([[ "/root", { files: [name], whole: false }]]);

describe("workspace indexer — property: same store as the read-everything indexer", () => {
  it("converges under mid-run events, saves and tier switches, and never pays twice", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 14 }), async (ops) => {
        const backend = makeBackend();
        const trackedStore = new Map<string, Row>();
        const oracleStore = new Map<string, Row>();
        const tracked = backend.instance(trackedStore, true);
        // Files no op ever touches: re-read only when the store is emptied.
        const untouched = new Set(["a.md", "b.md"]);

        await tracked.indexer.reindexAll();
        const oracle0 = backend.instance(oracleStore);
        await oracle0.indexer.reindexAll();
        let oracleReads = oracle0.reads;

        ops.forEach((op, i) => {
          // A mid-run op is comparable only while no later op touches the
          // same file: the injected call may still be landing rows. Skip the
          // whole op then — a disk change the indexer was never told about
          // would only test the oracle's own read-everything premise.
          const laterTouches = (name: string) =>
            ops.slice(i + 1).some((o) => "name" in o && o.name === name);
          if ((op.kind === "midEvent" || op.kind === "midSave") && laterTouches(op.name)) return;
          mutate(op, backend.disk, backend.visible, untouched);
          if (op.kind === "forget") {
            // A spurious watcher storm: nothing changed, everything is re-read.
            untouched.clear();
            tracked.track(tracked.indexer.changedOnDisk(() => true));
          } else if (op.kind === "change" || op.kind === "add") {
            tracked.track(
              tracked.indexer.changedOnDisk((_r, p) => p === op.name, touch(op.name)),
            );
          } else if (op.kind === "midEvent") {
            // The watcher reports the file while this op's pass is in flight.
            tracked.fireAtAwait(() =>
              tracked.track(
                tracked.indexer.changedOnDisk((_r, p) => p === op.name, touch(op.name)),
              ),
            );
          } else if (op.kind === "midSave") {
            // The app saves the file mid-run: no watcher event follows.
            backend.counters.savesFired++;
            tracked.fireAtAwait(() =>
              tracked.track(tracked.indexer.reindexFile("/root", op.name)),
            );
          } else if (op.kind === "midTier") {
            // The tier switch lands mid-run: the host effect calls rebuildAll.
            tracked.fireAtAwait(() => {
              backend.tier.now = backend.tier.now === "lite" ? "full" : "lite";
              tracked.track(tracked.indexer.rebuildAll());
            });
          }
          tracked.track(tracked.indexer.reindexAll());
        });

        // Drain everything, then let the oracle read the same disk in full:
        // the stores must agree on content, and every bound must hold.
        await tracked.settle();
        const oracle = backend.instance(oracleStore);
        await oracle.indexer.reindexAll();
        oracleReads += oracle.reads;
        expect(plain(trackedStore)).toEqual(plain(oracleStore));

        // The chaos may have left the tier anywhere; settle into Full, where
        // a converged store is complete and re-entering Full costs nothing.
        backend.tier.now = "full";
        await tracked.indexer.rebuildAll();
        await tracked.settle();
        const settled = backend.instance(oracleStore);
        await settled.indexer.rebuildAll();
        oracleReads += settled.reads;
        expect(trackedStore).toEqual(oracleStore); // vectors included
        const drops = tracked.drops;
        const embeds = new Map(NAMES.map((n) => [n, tracked.embedsOf(n)]));
        const readsAfter = tracked.reads;
        backend.tier.now = "lite";
        await tracked.indexer.rebuildAll();
        backend.tier.now = "full";
        await tracked.indexer.rebuildAll();
        await tracked.settle();
        expect(tracked.reads).toBe(readsAfter); // a complete index is not paid for again
        expect(tracked.drops).toBe(drops);
        expect(backend.counters.wasted).toBeLessThanOrEqual(backend.counters.savesFired);

        // A file that never changed was read only while the store stood: two
        // reads, plus two per legitimate store wipe; embedded once per wipe.
        for (const name of untouched) {
          if (!backend.visible.has(name) || !backend.disk.has(name)) continue;
          expect(tracked.readsOf(name)).toBeLessThanOrEqual(2 + 2 * drops);
          expect(embeds.get(name) ?? 0).toBeLessThanOrEqual(1 + drops);
        }
        expect(tracked.reads).toBeLessThanOrEqual(oracleReads + 4 * ops.length);
      }),
      { numRuns: 200 },
    );
  });
});
