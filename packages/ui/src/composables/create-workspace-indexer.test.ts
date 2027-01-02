import { describe, expect, it } from "bun:test";
import { createFolder, pathFrom } from "../../../../apps/desktop/src/lib/folder.ts";
import {
  createWorkspaceIndexer,
  type DiskHints,
  type IndexSyncInput,
  type WorkspaceIndexerDeps,
} from "./create-workspace-indexer.ts";

function makeDeps(over: Partial<WorkspaceIndexerDeps> = {}) {
  const synced: IndexSyncInput[] = [];
  const removed: { root: string; paths: string[] }[] = [];
  const dropped: string[] = [];
  const deps: WorkspaceIndexerDeps = {
    getRoots: () => ["/root"],
    listSupportedFiles: async () => [{ path: "a.md", mtime: 1 }],
    readFile: async (_r, p) => (p === "a.md" ? "# Title\nhello world" : ""),
    computeSha: async (c) => `sha:${c.length}`,
    staleness: async (_r, entries) => ({ needsReindex: entries.map((e) => e.path), staleInIndex: [] }),
    sync: async (i) => {
      synced.push(i);
    },
    remove: async (root, paths) => {
      removed.push({ root, paths });
    },
    dropRoot: async (root) => {
      dropped.push(root);
    },
    getTier: () => "lite",
    getEmbedding: () => null,
    ...over,
  };
  return { deps, synced, removed, dropped };
}

describe("createWorkspaceIndexer", () => {
  it("indexes changed files (lite) with chunked content and a title", async () => {
    const { deps, synced } = makeDeps();
    await createWorkspaceIndexer(deps).reindexRoot("/root");
    expect(synced).toHaveLength(1);
    expect(synced[0]!.path).toBe("a.md");
    expect(synced[0]!.title).toBe("Title");
    expect(synced[0]!.chunks.length).toBeGreaterThan(0);
    expect(synced[0]!.vectors).toBeUndefined();
  });

  it("removes stale docs reported by staleness", async () => {
    const { deps, removed } = makeDeps({
      staleness: async () => ({ needsReindex: [], staleInIndex: ["old.md"] }),
    });
    await createWorkspaceIndexer(deps).reindexRoot("/root");
    expect(removed).toEqual([{ root: "/root", paths: ["old.md"] }]);
  });

  it("embeds in full tier and attaches vectors + embedding meta", async () => {
    const meta = { provider: "openai", model: "m", dim: 3 };
    let embedCalls = 0;
    const { deps, synced } = makeDeps({
      getTier: () => "full",
      getEmbedding: () => ({
        meta,
        embed: async (texts) => {
          embedCalls++;
          return texts.map(() => [0.1, 0.2, 0.3]);
        },
      }),
    });
    await createWorkspaceIndexer(deps).reindexRoot("/root");
    expect(embedCalls).toBe(1);
    expect(synced[0]!.embedding).toEqual(meta);
    expect(synced[0]!.vectors?.length).toBe(synced[0]!.chunks.length);
  });

  it("degrades to keyword-only when embedding throws", async () => {
    const { deps, synced } = makeDeps({
      getTier: () => "full",
      getEmbedding: () => ({
        meta: { provider: "p", model: "m", dim: 3 },
        embed: async () => {
          throw new Error("no net");
        },
      }),
    });
    await createWorkspaceIndexer(deps).reindexRoot("/root");
    expect(synced[0]!.vectors).toBeUndefined();
    expect(synced[0]!.embedding).toBeUndefined();
  });

  it("rebuilds the root on an embedding-mismatch error then retries", async () => {
    const meta = { provider: "openai", model: "m2", dim: 3 };
    let syncCalls = 0;
    const { deps, dropped } = makeDeps({
      getTier: () => "full",
      getEmbedding: () => ({ meta, embed: async (t) => t.map(() => [1, 0, 0]) }),
      sync: async () => {
        syncCalls++;
        if (syncCalls === 1) throw new Error("embedding-mismatch: stored a != incoming b");
      },
    });
    await createWorkspaceIndexer(deps).reindexRoot("/root");
    expect(dropped).toEqual(["/root"]);
    expect(syncCalls).toBe(2);
  });

  it("reindexFile removes a file that no longer exists", async () => {
    const { deps, removed } = makeDeps({
      readFile: async () => {
        throw new Error("ENOENT");
      },
    });
    await createWorkspaceIndexer(deps).reindexFile("/root", "gone.md");
    expect(removed).toEqual([{ root: "/root", paths: ["gone.md"] }]);
  });

  it("does nothing when tier is off", async () => {
    const { deps, synced } = makeDeps({ getTier: () => "off" });
    await createWorkspaceIndexer(deps).reindexAll();
    expect(synced).toHaveLength(0);
  });
});

// ── the run reads only what the page has not seen ────────────────────────────

type Row = { sha: string; text: string; chunks: number; vectors: boolean };

const META = { provider: "p", model: "m", dim: 2 };

/** A disk + store harness with a realistic staleness backend: needs = no row
 *  or sha differs, stale = stored and not presented (ai_index/mod.rs:458-490). */
function makeHarness(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  /** What the page's tree lists (supported files of open folders). */
  const visible = new Set(Object.keys(initial));
  const store = new Map<string, Row>();
  const shaOf = (t: string) => `sha:${t}`;
  let reads = 0;
  let inFlight = 0;
  let peakTexts = 0;
  let failReads = new Set<string>();
  let listRuns = 0;
  let stalenessCalls = 0;
  let overlappedRuns = false;
  let listing = false;
  let embeds = 0;
  let storeEmbedding: typeof META | null = null;
  /** Ordered trace of store writes, for rebuild-ordering proofs. */
  const writes: string[] = [];
  const readsPerPath = new Map<string, number>();
  const tick = () => Promise.resolve();
  let rootOpen = true;
  let tier: "off" | "lite" | "full" = "lite";
  const deps: WorkspaceIndexerDeps = {
    getRoots: () => (rootOpen ? ["/root"] : []),
    listSupportedFiles: async () => {
      if (listing) overlappedRuns = true; // two runs of the root at once
      listing = true;
      listRuns++;
      await tick();
      listing = false;
      return [...visible].filter((p) => files.has(p)).map((path) => ({ path, mtime: 1 }));
    },
    readFile: async (_r, p) => {
      const text = files.get(p);
      if (text === undefined || failReads.has(p)) throw new Error(`ENOENT ${p}`);
      reads++;
      readsPerPath.set(p, (readsPerPath.get(p) ?? 0) + 1);
      inFlight++;
      peakTexts = Math.max(peakTexts, inFlight);
      await tick();
      inFlight--;
      return text;
    },
    computeSha: async (c) => shaOf(c),
    staleness: async (_r, entries) => {
      stalenessCalls++;
      await tick();
      const present = new Set(entries.map((e) => e.path));
      return {
        needsReindex: entries.filter((e) => store.get(e.path)?.sha !== e.sha).map((e) => e.path),
        staleInIndex: [...store.keys()].filter((p) => !present.has(p)),
      };
    },
    sync: async (i) => {
      await tick();
      store.set(i.path, {
        sha: i.sha,
        text: i.chunks.map((c) => c.text).join("¶"),
        chunks: i.chunks.length,
        vectors: i.vectors !== undefined,
      });
      storeEmbedding = i.embedding ?? null;
      if (i.embedding) embeds++;
      writes.push(`sync:${i.vectors ? "vectors" : "words"}`);
    },
    remove: async (_r, paths) => {
      for (const p of paths) store.delete(p);
    },
    dropRoot: async () => {
      store.clear();
      storeEmbedding = null;
      writes.push("drop");
    },
    getIndexStatus: async () => ({
      exists: store.size > 0,
      chunkCount: [...store.values()].reduce((n, r) => n + r.chunks, 0),
      embeddedChunkCount: [...store.values()].reduce((n, r) => n + (r.vectors ? r.chunks : 0), 0),
      embedding: storeEmbedding,
    }),
    getTier: () => tier,
    getEmbedding: () => null,
    log: () => {},
  };
  const indexer = createWorkspaceIndexer(deps);
  return {
    files,
    visible,
    store,
    indexer,
    deps,
    shaOf,
    writes,
    get reads() {
      return reads;
    },
    get peakTexts() {
      return peakTexts;
    },
    get listRuns() {
      return listRuns;
    },
    get stalenessCalls() {
      return stalenessCalls;
    },
    get overlappedRuns() {
      return overlappedRuns;
    },
    get embeds() {
      return embeds;
    },
    readsOf: (p: string) => readsPerPath.get(p) ?? 0,
    failReadsOn: (s: Set<string>) => {
      failReads = s;
    },
    closeRoot: () => {
      rootOpen = false;
    },
    reopenRoot: () => {
      rootOpen = true;
    },
    setTier: (t: "off" | "lite" | "full", meta?: typeof META) => {
      tier = t;
      deps.getEmbedding = () => (meta ? { meta, embed: async (ts) => ts.map(() => [1, 0]) } : null);
    },
  };
}

/** Gate a promise until released. */
function makeGate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

/** Drain every pending microtask: the run reaches its next real await point. */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

/** Gate the n-th read of one file, keeping the text that read captured: the
 *  run syncs what it read before the change landed. */
function gateNthRead(h: { deps: WorkspaceIndexerDeps }, file: string, n: number) {
  const gate = makeGate();
  const raw = h.deps.readFile;
  let calls = 0;
  h.deps.readFile = async (r, p) => {
    const text = await raw(r, p);
    if (p === file && ++calls === n) await gate.promise;
    return text;
  };
  return gate;
}

describe("workspace indexer — incremental runs", () => {
  it("a re-run reads only files the memory does not know", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B", "c.md": "C" });
    await h.indexer.reindexRoot("/root");
    // A file new to the page is read twice: the hash pass, then the re-read
    // the staleness check asks for before anything is sent to the store.
    expect(h.reads).toBe(6);
    expect([...h.store.keys()].sort()).toEqual(["a.md", "b.md", "c.md"]);
    await h.indexer.reindexRoot("/root");
    expect(h.reads).toBe(6);
    h.files.set("d.md", "D");
    h.visible.add("d.md");
    await h.indexer.reindexRoot("/root");
    expect(h.reads).toBe(8);
    expect(h.readsOf("d.md")).toBe(2);
    expect(h.readsOf("a.md")).toBe(2);
  });

  it("a file that leaves the tree is forgotten and its rows removed", async () => {
    const h = makeHarness({ "a.md": "A", "c.md": "C" });
    await h.indexer.reindexRoot("/root");
    h.visible.delete("c.md");
    await h.indexer.reindexRoot("/root");
    expect(h.store.has("c.md")).toBe(false);
    expect(h.reads).toBe(4); // the removal itself costs no read
    h.visible.add("c.md");
    await h.indexer.reindexRoot("/root");
    expect(h.readsOf("c.md")).toBe(4); // forgotten → re-hashed and re-synced
    expect(h.store.has("c.md")).toBe(true);
  });

  it("F1: an event naming a file the run has already read is not lost", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    // park the run inside its re-read of a.md, holding the old text
    const gate = gateNthRead(h, "a.md", 2);
    const run = h.indexer.reindexRoot("/root");
    await settle();
    h.files.set("a.md", "A new");
    const hints = new Map<string, DiskHints>([["/root", { files: ["a.md"], whole: false }]]);
    const forgotten = h.indexer.changedOnDisk((_root, p) => p === "a.md", hints);
    gate.release();
    await run;
    await forgotten;
    // No manual re-index: changedOnDisk saw the run reading a.md, kept it out
    // of the commit, and made one further pass re-read it.
    expect(h.store.get("a.md")!.text).toContain("A new");
    expect(h.store.get("b.md")!.text).toBe("B");
    expect(h.listRuns).toBe(2);
  });

  it("F1: an event naming a file the run has not read yet is not lost", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    const gate = makeGate();
    const raw = h.deps.readFile;
    let block = true;
    h.deps.readFile = async (r, p) => {
      if (block && p === "b.md") await gate.promise;
      return raw(r, p);
    };
    const run = h.indexer.reindexRoot("/root"); // b's first read is blocked: unread
    await settle();
    h.files.set("b.md", "B new");
    const hints = new Map<string, DiskHints>([["/root", { files: ["b.md"], whole: false }]]);
    const forgotten = h.indexer.changedOnDisk((_root, p) => p === "b.md", hints);
    block = false;
    gate.release();
    await run;
    await forgotten;
    expect(h.store.get("b.md")!.text).toContain("B new");
    expect(h.listRuns).toBe(2);
    // Conservative: the further pass re-reads what the event named, even
    // though this run happened to read the new content already.
    expect(h.readsOf("b.md")).toBe(3);
  });

  it("F2: a save during the first pass keeps every other file's hash", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 40; i++) many[`f${i}.md`] = `body ${i}`;
    const h = makeHarness(many);
    const gate = makeGate();
    const rawStaleness = h.deps.staleness;
    h.deps.staleness = async (r, e) => {
      await gate.promise;
      return rawStaleness(r, e);
    };
    const run = h.indexer.reindexRoot("/root"); // 40 hash reads done, parked in staleness
    await settle();
    h.files.set("f0.md", "saved during the run");
    const save = h.indexer.reindexFile("/root", "f0.md");
    gate.release();
    await run;
    await save;
    expect(h.store.get("f0.md")!.text).toContain("saved during the run");
    expect(h.stalenessCalls).toBe(2); // the save made the further pass happen
    expect(h.reads).toBeLessThanOrEqual(83); // 40×2 + the save's read — not 40 more
    for (let i = 1; i < 40; i++) expect(h.readsOf(`f${i}.md`)).toBe(2);
    // The hashes the run read (minus f0) survived: a later event over one
    // file costs its two reads, not a whole-root pass.
    const readsNow = h.reads;
    h.files.set("f1.md", "changed after the save");
    const hints = new Map<string, DiskHints>([["/root", { files: ["f1.md"], whole: false }]]);
    await h.indexer.changedOnDisk((_root, p) => p === "f1.md", hints);
    expect(h.reads - readsNow).toBe(2);
    expect(h.store.get("f0.md")!.text).toContain("saved during the run");
  });

  it("F3: a save during a run ends with the saved text and no later event", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    const gate = gateNthRead(h, "a.md", 2); // park the run inside its re-read of a.md
    const run = h.indexer.reindexRoot("/root");
    await settle();
    h.files.set("a.md", "saved during the run");
    const save = h.indexer.reindexFile("/root", "a.md"); // reads and syncs the new text
    gate.release();
    // The run syncs its old copy over the saved one; awaiting the save alone
    // must settle the further pass that puts the saved text back.
    await save;
    await run;
    expect(h.store.get("a.md")!.text).toContain("saved during the run");
    expect(h.stalenessCalls).toBe(2); // the further pass followed on its own
    expect(h.reads).toBeGreaterThanOrEqual(5);
    expect(h.reads).toBeLessThanOrEqual(6); // +1 only when a re-sync was owed
    expect(h.store.get("b.md")!.text).toBe("B");
  });

  it("I2: a content change without a tree change re-indexes through changedOnDisk", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    await h.indexer.reindexRoot("/root");
    const readsBefore = h.reads;
    const listRunsBefore = h.listRuns;
    h.files.set("a.md", "A rewritten"); // the listing still names a.md and b.md
    await h.indexer.changedOnDisk((_root, p) => p === "a.md");
    expect(h.store.get("a.md")!.text).toContain("A rewritten");
    expect(h.store.get("b.md")!.text).toBe("B");
    expect(h.readsOf("a.md")).toBe(4);
    expect(h.readsOf("b.md")).toBe(2); // untouched: not read again
    expect(h.reads).toBe(readsBefore + 2);
    expect(h.listRuns).toBeGreaterThan(listRunsBefore);
  });

  it("I2: an event naming a folder forgets everything under it", async () => {
    const h = makeHarness({ "sub/a.md": "A", "sub/b.md": "B", "top.md": "T" });
    await h.indexer.reindexRoot("/root");
    h.files.set("sub/a.md", "A new");
    h.files.set("sub/b.md", "B new");
    const hints = new Map<string, DiskHints>([["/root", { files: ["sub"], whole: false }]]);
    await h.indexer.changedOnDisk((_root, path) => path.startsWith("sub/"), hints);
    expect(h.store.get("sub/a.md")!.text).toContain("A new");
    expect(h.store.get("sub/b.md")!.text).toContain("B new");
    expect(h.store.get("top.md")!.text).toBe("T");
    expect(h.readsOf("top.md")).toBe(2); // outside the folder: not touched
  });

  it("reads and hashes never exceed MAX_CONCURRENCY texts at once", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 10; i++) many[`f${i}.md`] = `body ${i}`;
    const h = makeHarness(many);
    await h.indexer.reindexRoot("/root");
    expect(h.reads).toBe(20);
    expect(h.peakTexts).toBe(4); // four at a time, whatever the root size
    expect(h.store.size).toBe(10);
  });

  it("a root never runs twice at once; asks during a run coalesce into one more", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    const gate = makeGate();
    const rawRead = h.deps.readFile;
    h.deps.readFile = async (r, p) => {
      await gate.promise;
      return rawRead(r, p);
    };
    const first = h.indexer.reindexRoot("/root"); // run 1 blocks on its reads
    await settle();
    h.files.set("a.md", "A2");
    const coalesced = h.indexer.changedOnDisk(() => true); // asks during the run
    const second = h.indexer.reindexRoot("/root");
    expect(second).toBe(first); // the same loop carries the further pass
    expect(h.listRuns).toBe(1); // run 2 has not started: no overlap
    gate.release();
    await first;
    await coalesced;
    expect(h.listRuns).toBe(2); // exactly one further pass
    expect(h.overlappedRuns).toBe(false);
    expect(h.store.get("a.md")!.text).toContain("A2");
  });

  it("one unreadable file keeps its rows and does not stop the root", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B", "c.md": "C" });
    await h.indexer.reindexRoot("/root");
    h.files.set("a.md", "A changed on disk");
    h.files.set("b.md", "B changed on disk");
    h.failReadsOn(new Set(["a.md"])); // both forgotten; only a fails to read
    await h.indexer.changedOnDisk((_root, p) => p === "a.md" || p === "b.md");
    expect(h.store.get("b.md")!.text).toContain("B changed on disk");
    expect(h.store.get("a.md")!.text).toBe("A"); // withheld from staleness: rows kept
    h.failReadsOn(new Set());
    await h.indexer.reindexRoot("/root");
    expect(h.store.get("a.md")!.text).toContain("A changed on disk");
  });

  it("F4: a failed staleness check ends the run: nothing sent, nothing removed", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    await h.indexer.reindexRoot("/root");
    h.files.set("a.md", "A new");
    const rawStaleness = h.deps.staleness;
    let failed = false;
    h.deps.staleness = async (r, e) => {
      if (!failed) {
        failed = true;
        throw new Error("ipc down");
      }
      return rawStaleness(r, e);
    };
    const syncsBefore = h.store.get("a.md")!.text;
    await h.indexer.changedOnDisk((_root, p) => p === "a.md");
    expect(h.store.get("a.md")!.text).toBe(syncsBefore); // nothing was sent
    expect(h.store.get("b.md")!.text).toBe("B"); // nothing was removed
    // The forgotten hash stands: the next run retries the file.
    await h.indexer.reindexRoot("/root");
    expect(h.store.get("a.md")!.text).toContain("A new");
  });

  it("F5: full to lite, to off and back keeps the index and costs nothing", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    h.setTier("full", META);
    await h.indexer.reindexRoot("/root");
    expect(h.embeds).toBe(2);
    const reads = h.reads;
    const rows = JSON.stringify([...h.store.entries()]);
    h.setTier("lite");
    await h.indexer.rebuildAll(); // full → lite
    h.setTier("off");
    await h.indexer.rebuildAll(); // lite → off
    h.setTier("lite");
    await h.indexer.rebuildAll(); // off → lite
    expect(h.reads).toBe(reads); // no file was read again on any of the three
    expect(h.embeds).toBe(2); // nothing was embedded again
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(0); // nothing was emptied
    expect(JSON.stringify([...h.store.entries()])).toBe(rows); // and nothing was written
  });

  it("F5: entering full rebuilds a keyword-only root, with vectors", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    await h.indexer.reindexRoot("/root"); // built lite: words only
    h.setTier("full", META);
    await h.indexer.rebuildAll();
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(1);
    expect(h.embeds).toBe(2);
    expect([...h.store.values()].every((r) => r.vectors)).toBe(true);
  });

  it("F5: entering full again on a complete root pays nothing", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    await h.indexer.reindexRoot("/root"); // words only
    h.setTier("full", META);
    await h.indexer.rebuildAll();
    const reads = h.reads;
    h.setTier("lite");
    await h.indexer.rebuildAll();
    h.setTier("full", META);
    await h.indexer.rebuildAll(); // the store is complete for this model already
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(1); // only the first entry
    expect(h.embeds).toBe(2); // no text was embedded twice
    expect(h.reads).toBe(reads); // and no file was read again
  });

  it("F5: entering full on a root with no index just indexes it", async () => {
    const h = makeHarness({ "a.md": "A" });
    h.setTier("full", META);
    await h.indexer.rebuildAll(); // nothing on disk yet: staleness-driven indexing
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(0);
    expect(h.embeds).toBe(1);
    expect(h.store.get("a.md")!.vectors).toBe(true);
  });

  it("F5: an embedding-model change in full rebuilds; outside full it costs nothing", async () => {
    const h = makeHarness({ "a.md": "A" });
    h.setTier("full", META);
    await h.indexer.rebuildAll();
    expect(h.embeds).toBe(1);
    h.setTier("lite", { ...META, model: "m2" });
    await h.indexer.rebuildAll(); // a model change with vectors unused does nothing
    expect(h.embeds).toBe(1);
    expect(h.reads).toBe(2); // still just the first pass
    h.setTier("full", { ...META, model: "m2" });
    await h.indexer.rebuildAll(); // the stored vectors are of the old model
    expect(h.embeds).toBe(2);
    expect(h.store.get("a.md")!.vectors).toBe(true);
  });

  it("F5: a root whose embeds failed is rebuilt on the next entry into full", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    h.setTier("full", META);
    let ok = false;
    h.deps.getEmbedding = () => ({
      meta: META,
      embed: async (ts) => {
        if (!ok) throw new Error("no net"); // b degrades to keyword-only
        return ts.map(() => [1, 0]);
      },
    });
    await h.indexer.reindexRoot("/root");
    expect([...h.store.values()].every((r) => r.vectors)).toBe(false);
    ok = true; // nothing happens while the tier stays full…
    await h.indexer.reindexRoot("/root");
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(0);
    h.setTier("lite");
    await h.indexer.rebuildAll();
    h.setTier("full", META);
    await h.indexer.rebuildAll(); // …but the next entry into full rebuilds
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(1);
    expect([...h.store.values()].every((r) => r.vectors)).toBe(true);
  });

  it("F5: leaving full before the rebuild starts keeps the index", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    h.setTier("full", META);
    await h.indexer.reindexRoot("/root");
    h.setTier("full", { ...META, model: "m2" });
    const gate = makeGate();
    const ask = h.deps.getIndexStatus!;
    h.deps.getIndexStatus = async (root) => {
      await gate.promise;
      return ask(root);
    };
    const asked = h.indexer.rebuildAll();
    h.setTier("lite");
    gate.release();
    await asked;
    expect(h.writes.filter((w) => w === "drop")).toHaveLength(0);
    expect([...h.store.values()].every((row) => row.vectors)).toBe(true);
  });

  it("F6: a rebuild during a run waits for the run: the wipe happens in the next pass only", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    const gate = makeGate();
    const rawSync = h.deps.sync;
    let blocked = true;
    h.deps.sync = async (i) => {
      if (blocked) await gate.promise;
      return rawSync(i);
    };
    // What the store looked like when each wipe hit it: a wipe issued over the
    // live pass finds it before that pass wrote a single row; riding the
    // queue, the wipe can only head the follow-up pass.
    const dropTimes: { writes: number; listRuns: number }[] = [];
    const rawDrop = h.deps.dropRoot;
    h.deps.dropRoot = async (r) => {
      dropTimes.push({ writes: h.writes.length, listRuns: h.listRuns });
      return rawDrop(r);
    };
    const run = h.indexer.reindexRoot("/root"); // lite: parks in its syncs
    await settle();
    h.setTier("full", META); // the host effect fires mid-run
    const rebuild = h.indexer.rebuildAll();
    expect(dropTimes).toHaveLength(0); // no wipe over the running pass
    blocked = false;
    gate.release();
    await run;
    await rebuild;
    expect(dropTimes).toEqual([{ writes: 2, listRuns: 1 }]); // drop heads the next pass
    expect([...h.store.values()].every((r) => r.vectors)).toBe(true);
  });

  it("F7: one event over a 40,000-file root costs below 15 ms", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 40000; i++) many[`f${i}.md`] = `# T${i}\nbody ${i}`;
    const h = makeHarness(many);
    await h.indexer.reindexRoot("/root");
    // The host's own predicate and hints: the real matcher of `folder.ts`.
    const folderModule = createFolder(
      new Proxy({ rootPaths: () => new Map([["r1", "/root"]]) }, {
        get: (t, k) => (k in t ? (t as Record<string, unknown>)[k] : () => undefined),
      }) as never,
    );
    const changed = folderModule.changedIn(["/root/f39999.md"]);
    const predicate = (root: string, path: string) => changed.names({ path, rootId: "r1" });
    const rel = pathFrom("/root", "/root/f39999.md");
    const hints = new Map<string, DiskHints>([["/root", { files: rel ? [rel] : [], whole: false }]]);
    h.files.set("f39999.md", "# T9999\nbody 9999 edited");
    // Time what the event keeps on the thread — forget and scheduling — with
    // the owed pass parked at its listing; the pass itself is the staleness
    // diff of 40,000 stored docs that every event owes, old code included.
    const gate = makeGate();
    const rawList = h.deps.listSupportedFiles;
    let park = true;
    h.deps.listSupportedFiles = async (r) => {
      if (park) {
        park = false;
        await gate.promise;
      }
      return rawList(r);
    };
    const readsBefore = h.reads;
    const t0 = performance.now();
    const done = h.indexer.changedOnDisk(predicate, hints);
    const syncMs = performance.now() - t0;
    gate.release();
    await done;
    expect(syncMs).toBeLessThan(15);
    expect(h.reads - readsBefore).toBe(2); // the changed file, not the root
    expect(h.store.get("f39999.md")!.text).toContain("edited");
  });

  it("[race] a save racing a run commits neither side's stale hash", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    const gate = gateNthRead(h, "a.md", 2);
    const run = h.indexer.reindexRoot("/root");
    await settle();
    h.files.set("a.md", "saved during the run");
    const save = h.indexer.reindexFile("/root", "a.md");
    gate.release();
    await save;
    await run;
    expect(h.store.get("a.md")!.text).toContain("saved during the run");
    // The run kept every other hash it read; only the raced path is re-read.
    await h.indexer.reindexRoot("/root");
    expect(h.readsOf("b.md")).toBe(2);
    expect(h.store.get("a.md")!.text).toContain("saved during the run");
  });

  it("[lifetime] a root closed mid-run gets no further writes and its memory is let go", async () => {
    const h = makeHarness({ "a.md": "A", "b.md": "B" });
    await h.indexer.reindexRoot("/root");
    h.visible.delete("b.md"); // its row should go…
    h.store.set("a.md", { sha: "stale", text: "old", chunks: 1, vectors: false }); // …and a is re-sync owed
    const gate = makeGate();
    const rawStaleness = h.deps.staleness;
    h.deps.staleness = async (r, e) => {
      await gate.promise;
      return rawStaleness(r, e);
    };
    const run = h.indexer.reindexRoot("/root");
    await settle();
    h.closeRoot(); // closed with the run parked inside `staleness`
    gate.release();
    await run;
    expect(h.store.get("b.md")?.text).toBe("B"); // no removal after the close
    expect(h.store.get("a.md")?.text).toBe("old"); // no re-sync either
    h.reopenRoot();
    h.deps.staleness = rawStaleness;
    const before = h.reads;
    await h.indexer.reindexAll();
    expect(h.reads - before).toBe(2); // reopened: read from scratch again
    expect(h.store.has("b.md")).toBe(false);
    expect(h.store.get("a.md")!.text).toBe("A");
  });

  it("[lifetime] a close after the removal was issued stops the owed re-reads", async () => {
    const h = makeHarness({ "a.md": "A" });
    await h.indexer.reindexRoot("/root");
    h.store.set("a.md", { sha: "stale", text: "old", chunks: 1, vectors: false });
    h.store.set("x.md", { sha: "x", text: "gone", chunks: 1, vectors: false });
    const rawRemove = h.deps.remove;
    h.deps.remove = async (r, p) => {
      await rawRemove(r, p);
      h.closeRoot();
    };
    await h.indexer.reindexRoot("/root");
    expect(h.store.has("x.md")).toBe(false); // the removal predates the close
    expect(h.store.get("a.md")?.text).toBe("old");
    h.reopenRoot();
    h.deps.remove = rawRemove;
    const before = h.reads;
    await h.indexer.reindexAll();
    expect(h.reads - before).toBe(1);
    expect(h.store.get("a.md")!.text).toBe("A");
  });

  it("[lifetime] a close and reopen during a run writes nothing into the new memory", async () => {
    const h = makeHarness({ "a.md": "A" });
    await h.indexer.reindexRoot("/root");
    h.store.set("a.md", { sha: "stale", text: "old", chunks: 1, vectors: false });
    const gate = makeGate();
    const rawStaleness = h.deps.staleness;
    h.deps.staleness = async (r, e) => {
      await gate.promise;
      return rawStaleness(r, e);
    };
    const run = h.indexer.reindexRoot("/root");
    await settle();
    h.closeRoot();
    await h.indexer.reindexAll(); // the closed root's memory is pruned
    h.reopenRoot();
    const rerun = h.indexer.reindexAll(); // fresh memory, its pass queued behind the parked one
    gate.release();
    await run;
    await rerun;
    expect(h.store.get("a.md")!.text).toBe("A"); // the reopened pass owns the outcome
    const reads = h.reads;
    await h.indexer.reindexAll();
    expect(h.reads).toBe(reads); // the new memory is consistent and complete
  });

  it("[off] the off tier reads nothing and remembers nothing wrong for the way back", async () => {
    const h = makeHarness({ "a.md": "A" });
    h.setTier("off");
    await h.indexer.reindexRoot("/root");
    await h.indexer.changedOnDisk(() => true);
    await h.indexer.reindexFile("/root", "a.md");
    expect(h.reads).toBe(0);
    expect(h.store.size).toBe(0);
    h.setTier("lite");
    await h.indexer.reindexAll();
    expect(h.reads).toBe(2); // first real pass reads it from scratch
    expect(h.store.size).toBe(1);
  });

  it("[off] the tier going off mid-run stops before the next file", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 6; i++) many[`f${i}.md`] = `body ${i}`;
    const h = makeHarness(many);
    const gate = makeGate();
    const rawRead = h.deps.readFile;
    let block = true;
    h.deps.readFile = async (r, p) => {
      if (block) await gate.promise;
      return rawRead(r, p);
    };
    const run = h.indexer.reindexRoot("/root"); // four of six reads in flight
    await settle();
    h.setTier("off");
    block = false;
    gate.release();
    await run;
    expect(h.reads).toBe(4); // the four in flight; the last two are not started
    expect(h.stalenessCalls).toBe(0); // and the run stopped before any store write
    expect(h.store.size).toBe(0);
    h.setTier("lite");
    await h.indexer.reindexAll();
    expect(h.store.size).toBe(6); // nothing wrong was remembered: a full pass follows
  });

  it("2,000 files and one change: the second pass reads one file, holding four texts", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 2000; i++) many[`f${i}.md`] = `# T${i}\nbody ${i}`;
    const h = makeHarness(many);
    await h.indexer.reindexRoot("/root");
    const firstPass = h.reads;
    expect(firstPass).toBe(4000);
    h.files.set("f999.md", "# T999\nbody 999 edited");
    await h.indexer.changedOnDisk((_root, p) => p === "f999.md");
    expect(h.reads - firstPass).toBe(2); // the changed file only
    expect(h.peakTexts).toBe(4);
    expect(h.store.get("f999.md")!.text).toContain("edited");
  });
});
