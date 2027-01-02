// Workspace indexer: enumerate → hash only what the page has not seen → diff
// by sha → chunk → embed (Full) → push to the per-root Rust index.
// Dependency-injected so packages/ui stays Tauri-free; the extension never
// constructs it. The page remembers the sha of every indexed file in memory,
// so a run reads only what is new to that memory or reported changed by the
// watcher (`changedOnDisk`); everything else goes to the staleness check with
// its remembered sha.

import { chunkDocument } from "@markdraw/core/index-chunking.ts";

export type IndexingTier = "off" | "lite" | "full";

export interface EmbeddingMeta {
  provider: string;
  model: string;
  dim: number;
}

/** What `aiIndexStatus` answers about a root, reduced to what the rebuild
 *  decision needs. */
export interface IndexStatusLike {
  exists: boolean;
  chunkCount: number;
  embeddedChunkCount: number;
  embedding: EmbeddingMeta | null;
}

/** Per root: the event's paths made root-relative; `whole` when the event
 *  names the root or a folder whose contents the matcher must walk. */
export interface DiskHints {
  files: string[];
  whole: boolean;
}

interface ChunkInput {
  ord: number;
  heading: string;
  headingLevel: number;
  startLine: number;
  text: string;
}

export interface IndexSyncInput {
  rootPath: string;
  path: string;
  sha: string;
  mtime: number;
  title: string;
  chunks: ChunkInput[];
  vectors?: number[][];
  embedding?: EmbeddingMeta;
}

/** Minimal embedding surface — the host passes the configured provider's embed. */
export interface EmbeddingSource {
  embed: (texts: string[]) => Promise<number[][]>;
  meta: EmbeddingMeta;
}

export interface WorkspaceIndexerDeps {
  /** Absolute paths of the open workspace roots. */
  getRoots: () => string[];
  /** Supported (.md/.adoc) files in a root, as root-relative paths + mtime (ms). */
  listSupportedFiles: (root: string) => Promise<{ path: string; mtime: number }[]>;
  readFile: (root: string, path: string) => Promise<string>;
  /** Content hash (e.g. SHA-256 hex via WebCrypto). */
  computeSha: (content: string) => Promise<string>;
  // ── injected ai_index_* IPC ──
  staleness: (
    root: string,
    entries: { path: string; sha: string }[],
  ) => Promise<{ needsReindex: string[]; staleInIndex: string[] }>;
  sync: (input: IndexSyncInput) => Promise<void>;
  remove: (root: string, paths: string[]) => Promise<void>;
  dropRoot: (root: string) => Promise<void>;
  /** The store's completeness for one root; a root with no index answers
   *  `exists: false`. Absent → treated as unknown, which rebuilds. */
  getIndexStatus?: (root: string) => Promise<IndexStatusLike>;
  // ── tier + embeddings ──
  getTier: () => IndexingTier;
  /** The configured embedding provider/meta, or null when none is selected
   *  (Full unavailable → the run silently stays keyword-only). */
  getEmbedding: () => EmbeddingSource | null;
  log?: (msg: string) => void;
}

/** Reads and hashes never run more than this many files at once, so a root of
 *  any size holds at most this many file texts in memory simultaneously. */
const MAX_CONCURRENCY = 4;

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Prefix the heading path so a short section still carries its context. */
function embeddingInput(headingPath: string, text: string): string {
  return headingPath ? `${headingPath}\n${text}` : text;
}

interface RootState {
  /** sha of every file indexed into the store, by root-relative path. */
  shas: Map<string, string>;
  /** Grows when the whole memory goes bad under a run (a rebuild wipe). */
  gen: number;
  /** The next pass of this root empties the store and indexes all of it. */
  rebuild: boolean;
}

/** What one pass of a root tracks while it is in flight. */
interface RunInfo {
  /** Paths this pass could write to the memory: everything it listed. */
  seen: Set<string>;
  /** Paths an event or a save touched during the pass: the commit must not
   *  remember what this pass read for them, and a further pass re-reads them. */
  touched: Set<string>;
}

export function createWorkspaceIndexer(deps: WorkspaceIndexerDeps) {
  const log = (m: string) => deps.log?.(`[indexer] ${m}`);

  const rootStates = new Map<string, RootState>();
  /** One run loop per root; asks during a run coalesce into one further pass. */
  const running = new Map<string, Promise<void>>();
  const queued = new Set<string>();
  const activeRun = new Map<string, RunInfo>();

  function stateFor(root: string): RootState {
    let st = rootStates.get(root);
    if (!st) rootStates.set(root, (st = { shas: new Map(), gen: 0, rebuild: false }));
    return st;
  }

  /** Read + chunk + embed + push one file. Returns whether the store now
   *  holds its rows (a failed sync leaves the old rows and says no). */
  async function processFile(root: string, path: string, content: string, sha: string, mtime: number): Promise<boolean> {
    const chunks = chunkDocument(path, content);
    if (chunks.length === 0) {
      // Empty file: drop any stale index rows for it.
      await deps.remove(root, [path]).catch(() => {});
      return true;
    }
    const title = chunks.find((c) => c.headingLevel === 1)?.heading || basename(path);
    const chunkInputs: ChunkInput[] = chunks.map((c) => ({
      ord: c.index,
      heading: c.heading,
      headingLevel: c.headingLevel,
      startLine: c.startLine,
      text: c.text,
    }));

    let vectors: number[][] | undefined;
    let embedding: EmbeddingMeta | undefined;
    if (deps.getTier() === "full") {
      const source = deps.getEmbedding();
      if (source) {
        try {
          vectors = await source.embed(chunks.map((c) => embeddingInput(c.headingPath, c.text)));
          embedding = source.meta;
        } catch (e) {
          // Embedding failed → degrade to keyword-only for this file, never block.
          log(`embed failed for ${path}: ${e instanceof Error ? e.message : String(e)}`);
          vectors = undefined;
          embedding = undefined;
        }
      }
    }

    try {
      await deps.sync({ rootPath: root, path, sha, mtime, title, chunks: chunkInputs, vectors, embedding });
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // The embedding model changed under the index → wipe and rebuild this
      // root now; everything remembered about it is a lie.
      if (msg.includes("embedding-mismatch")) {
        log(`embedding model changed; rebuilding ${root}`);
        await deps.dropRoot(root);
        const wiped = rootStates.get(root);
        if (wiped) {
          wiped.shas.clear();
          wiped.gen++;
        }
        await deps.sync({ rootPath: root, path, sha, mtime, title, chunks: chunkInputs, vectors, embedding });
        return true;
      }
      log(`sync failed for ${root}/${path}: ${msg}`);
      return false;
    }
  }

  /** Run `worker` over `items` with at most MAX_CONCURRENCY in flight. A
   *  worker that throws is contained: one bad file never stops the root. */
  async function runPool<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
    let i = 0;
    const next = async (): Promise<void> => {
      while (i < items.length) {
        const item = items[i++]!;
        try {
          await worker(item);
        } catch (e) {
          log(`worker failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, () => next()));
  }

  async function runRoot(root: string): Promise<void> {
    if (deps.getTier() === "off") return;
    if (!deps.getRoots().includes(root)) {
      rootStates.delete(root); // a closed root was not watched: nothing to trust
      return;
    }
    const st = stateFor(root);
    const gen = st.gen;
    const run: RunInfo = { seen: new Set(), touched: new Set() };
    activeRun.set(root, run);
    try {
      // A rebuild rides this queue rather than emptying the store behind a
      // pass: a keyword-only write of that pass would stay vector-less for good.
      // Out of `full` since then, the vectors that are there stay.
      const rebuild = st.rebuild && deps.getTier() === "full";
      st.rebuild = false;
      if (rebuild) {
        st.shas.clear();
        await deps.dropRoot(root).catch((e) => log(`drop-root failed for ${root}: ${e}`));
      }
      const files = await deps.listSupportedFiles(root);
      run.seen = new Set(files.map((f) => f.path));
      const mtimes = new Map(files.map((f) => [f.path, f.mtime]));

      // Hash pass: files the memory does not know, MAX_CONCURRENCY at a
      // time; each text is dropped as soon as its sha is in hand.
      const fresh = new Map<string, string>();
      const failed = new Set<string>();
      await runPool(
        files.filter((f) => !st.shas.has(f.path)),
        async (f) => {
          if (deps.getTier() === "off") return; // tier switched: stop before the next file
          try {
            const sha = await deps.computeSha(await deps.readFile(root, f.path));
            fresh.set(f.path, sha);
          } catch {
            failed.add(f.path);
          }
        },
      );
      if (deps.getTier() === "off") return; // stopped mid-way: nothing written or remembered

      // Present every listed file whose sha is known; a failed read is
      // withheld so its stored rows survive until a later run retries it.
      const entries = files.flatMap((f) => {
        const sha = fresh.get(f.path) ?? st.shas.get(f.path);
        return sha === undefined ? [] : [{ path: f.path, sha }];
      });
      let needs: string[];
      let staleInIndex: string[];
      try {
        const resp = await deps.staleness(root, entries);
        needs = resp.needsReindex;
        staleInIndex = resp.staleInIndex.filter((p) => !failed.has(p));
      } catch (e) {
        // The run ends at the failed check: it cannot tell what is stale nor
        // what the store still needs, so nothing is sent and nothing removed.
        log(`staleness failed for ${root}: ${e instanceof Error ? e.message : String(e)}`);
        if (!deps.getRoots().includes(root)) rootStates.delete(root);
        return;
      }
      if (!deps.getRoots().includes(root)) {
        rootStates.delete(root); // closed mid-run: nothing more is written for it
        return;
      }
      for (const p of staleInIndex) st.shas.delete(p);
      if (staleInIndex.length > 0) {
        await deps.remove(root, staleInIndex).catch((e) => log(`remove failed for ${root}: ${e}`));
      }
      log(`${root}: ${needs.length} to index, ${staleInIndex.length} stale`);

      // Re-read what the store asked for — the only place a file is read
      // twice; chunk, embed, push, same bound of texts held.
      const synced = new Map<string, string>();
      await runPool(
        needs.filter((p) => !failed.has(p)),
        async (path) => {
          if (deps.getTier() === "off") return;
          if (!deps.getRoots().includes(root)) return; // closed mid-run: no more writes
          let content: string;
          try {
            content = await deps.readFile(root, path);
          } catch {
            failed.add(path);
            return;
          }
          const sha = await deps.computeSha(content);
          if (await processFile(root, path, content, sha, mtimes.get(path) ?? 0)) synced.set(path, sha);
        },
      );

      // Commit: remember what this pass read, except paths an event or a save
      // touched underneath it — the further pass those owed re-reads them.
      const current = rootStates.get(root);
      if (current && current === st && current.gen === gen && deps.getRoots().includes(root)) {
        for (const [p, sha] of fresh) if (!run.touched.has(p)) current.shas.set(p, sha);
        for (const [p, sha] of synced) if (!run.touched.has(p)) current.shas.set(p, sha);
      } else if (current) {
        // The whole memory went bad under this run: give up every hash it read.
        for (const p of fresh.keys()) current.shas.delete(p);
        for (const p of needs) {
          if (synced.has(p) || failed.has(p)) current.shas.delete(p);
        }
      }
    } finally {
      if (activeRun.get(root) === run) activeRun.delete(root);
    }
  }

  /** Queue a run of one root; the flag set while a run is in flight makes
   *  exactly one further pass happen, so the last disk state wins. */
  function scheduleRoot(root: string): Promise<void> {
    queued.add(root); // owed as soon as the tier allows a pass
    if (deps.getTier() === "off") return Promise.resolve();
    const active = running.get(root);
    if (active) return active;
    const loop = (async () => {
      while (queued.has(root)) {
        queued.delete(root);
        await runRoot(root).catch((e) => log(`reindex ${root} failed: ${e}`));
      }
      // Synchronous with the check above: a schedule that sees `running`
      // set can never be missed by this loop.
      running.delete(root);
    })();
    running.set(root, loop);
    return loop;
  }

  /** Index one root incrementally. The promise is the root's run loop, so a
   *  caller that asks during a run waits for the coalesced pass too. */
  function reindexRoot(root: string): Promise<void> {
    return scheduleRoot(root);
  }

  /** Incremental pass over every open root; closed roots lose their memory. */
  async function reindexAll(): Promise<void> {
    const roots = deps.getRoots();
    for (const root of [...rootStates.keys()]) {
      if (!roots.includes(root)) rootStates.delete(root);
    }
    if (deps.getTier() === "off") return;
    await Promise.all(roots.map((root) => scheduleRoot(root)));
  }

  /** The tier or the embedding model changed: bring the store to what the new
   *  setting should hold. Only a full-tier root incomplete for this model is
   *  rebuilt (through the queue): vectors already paid for are kept, and a
   *  return from off costs one incremental catch-up pass. */
  async function rebuildAll(): Promise<void> {
    const roots = deps.getRoots();
    for (const root of [...rootStates.keys()]) {
      if (!roots.includes(root)) rootStates.delete(root);
    }
    if (deps.getTier() === "off") return;
    const source = deps.getTier() === "full" ? deps.getEmbedding() : null;
    if (source) {
      for (const root of roots) {
        // `staleness` compares shas only and cannot see vectors: the status
        // counts is what says whether this store still describes the model.
        const status = deps.getIndexStatus
          ? await deps.getIndexStatus(root).catch(() => undefined)
          : undefined;
        if (!status) {
          stateFor(root).rebuild = true; // unknown: pay one rebuild, stay correct
          continue;
        }
        const st = stateFor(root);
        // No store and nothing in flight: a new root; the incremental pass
        // writes it, vectors included. Else rows would stay keyword-only.
        if (!status.exists && st.shas.size === 0 && !activeRun.has(root)) continue;
        const complete =
          status.embedding?.provider === source.meta.provider &&
          status.embedding.model === source.meta.model &&
          status.embedding.dim === source.meta.dim &&
          status.embeddedChunkCount === status.chunkCount; // chunks, not documents
        if (!complete) st.rebuild = true;
      }
    }
    await reindexAll();
  }

  /** Re-index a single file after an edit (debounced by the host). */
  async function reindexFile(root: string, path: string): Promise<void> {
    if (deps.getTier() === "off") return;
    const runInFlight = activeRun.get(root);
    let content: string;
    try {
      content = await deps.readFile(root, path);
    } catch {
      // File gone → remove it from the index.
      await deps.remove(root, [path]).catch(() => {});
      rootStates.get(root)?.shas.delete(path);
      if (runInFlight) {
        runInFlight.touched.add(path);
        await scheduleRoot(root);
      }
      return;
    }
    const sha = await deps.computeSha(content);
    let mtime = 0;
    try {
      mtime = (await deps.listSupportedFiles(root)).find((f) => f.path === path)?.mtime ?? 0;
    } catch {
      /* mtime is best-effort */
    }
    const st = stateFor(root);
    if (await processFile(root, path, content, sha, mtime)) st.shas.set(path, sha);
    else st.shas.delete(path);
    const run = activeRun.get(root) ?? runInFlight;
    if (run) {
      // Keep the run's commit off this path, and let the further pass it owes
      // put the saved text back without waiting for another event.
      run.touched.add(path);
      await scheduleRoot(root);
    }
  }

  /** The watcher saw changes under these roots: forget the named files so the
   *  pass this schedules re-reads them; paths an in-flight pass is reading go
   *  to its touched set instead. Hints skip the matcher walk when every event
   *  path is itself a known file; without hints the matcher is asked for all. */
  async function changedOnDisk(
    matches: (root: string, path: string) => boolean,
    hints?: Map<string, DiskHints>,
  ): Promise<void> {
    const runs: Promise<void>[] = [];
    for (const [root, st] of rootStates) {
      const hint = hints ? hints.get(root) : { files: [] as string[], whole: true };
      if (!hint) continue; // the host vouches: these events cannot touch this root
      const run = activeRun.get(root);
      let forgot = false;
      const forget = (p: string) => {
        if (st.shas.delete(p)) forgot = true;
        if (run?.seen.has(p)) {
          run.touched.add(p);
          forgot = true;
        }
      };
      const walk = () => {
        for (const p of [...st.shas.keys()]) if (matches(root, p)) forget(p);
        if (run) for (const p of run.seen) if (matches(root, p)) forget(p);
      };
      if (hint.whole) {
        walk();
      } else {
        let partial = false;
        for (const p of hint.files) {
          if (st.shas.has(p) || run?.seen.has(p)) forget(p);
          else {
            partial = true; // a folder, or a file new to the page: ask the matcher
            break;
          }
        }
        if (partial) walk();
      }
      // An event claiming a change under this root always owes a pass: a new
      // file is in the listing, and forgotten files must be re-read.
      if (hints ? true : forgot) runs.push(scheduleRoot(root));
    }
    await Promise.all(runs);
  }

  return { reindexAll, rebuildAll, reindexRoot, reindexFile, changedOnDisk };
}
