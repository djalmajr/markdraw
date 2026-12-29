// Main-thread converter API that delegates heavy work to a Web Worker.
// Include resolution (which needs platform-specific readFile) stays on main thread.
// The actual conversion (asciidoctor.js / markdown-it) runs in the worker.

import { scanIncludes } from "./asciidoc.ts";
import type { ConvertOptions } from "./asciidoc.ts";
import { extractFrontmatter, type Frontmatter } from "./frontmatter.ts";
import { dirOf } from "./include-path.ts";
import { type AdocResult, convertInRounds, expandMarkdownIncludes, IncludeFiles } from "./includes.ts";
import { scanMarkdownIncludes } from "./markdown.ts";

export type { ConvertOptions };

export interface ConvertResult {
  html: string;
  frontmatter: Frontmatter | null;
}

// ─── Worker management ──────────────────────────────────────────────────────

interface PendingRequest {
  resolve: (result: AdocResult) => void;
  reject: (err: Error) => void;
  msg: Record<string, unknown>;
  worker: Worker;
  isRetry: boolean;
}

/** With a function that makes the worker, one that fails is replaced: each request that
 *  it had goes once more, alone in a new worker, and a second failure is its error. A
 *  worker given from outside is not replaced. */
export function createConverter(w: Worker | (() => Worker)) {
  const make = typeof w === "function" ? w : undefined;
  let nextId = 0;
  const pending = new Map<number, PendingRequest>();
  // Made now: its script loads while the app starts, not with the first document.
  let current: Worker | undefined = setUp(typeof w === "function" ? w() : w);

  const failure = () => new Error("Conversion worker failed");

  function setUp(worker: Worker): Worker {
    worker.onmessage = (e: MessageEvent<Omit<AdocResult, "html"> & { id: number; html: string | null; error: string | null }>) => {
      const { id, html, error, size, wanted } = e.data;
      const p = pending.get(id);
      if (p?.worker !== worker) return;
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve({ html: html!, size, wanted });
      // The one of a second try stays only when there is no other.
      if (worker === current) return;
      if (current) worker.terminate();
      else current = worker;
    };
    worker.onerror = () => fail(worker);
    worker.onmessageerror = () => fail(worker);
    return worker;
  }

  function fail(worker: Worker) {
    if (worker === current) current = undefined;
    if (make) worker.terminate();
    for (const [id, p] of [...pending]) {
      if (p.worker !== worker) continue;
      try {
        if (!make || p.isRetry) throw failure();
        p.isRetry = true;
        p.worker = setUp(make());
        p.worker.postMessage(p.msg);
      } catch {
        pending.delete(id);
        p.reject(failure());
      }
    }
  }

  async function postToWorker(msg: Record<string, unknown>): Promise<AdocResult> {
    if (!current && make) current = setUp(make());
    const worker = current;
    if (!worker) throw failure();
    const id = nextId++;
    msg.id = id;
    return new Promise<AdocResult>((resolve, reject) => {
      pending.set(id, { resolve, reject, msg, worker, isRetry: false });
      worker.postMessage(msg);
    });
  }

  async function convertAdoc(opts: ConvertOptions): Promise<ConvertResult> {
    const { filePath, fileContent, readFile, readFiles } = opts;
    const baseDirPath = dirOf(filePath);

    // Extract frontmatter on the main thread so the worker keeps a string→string API
    const { frontmatter, body } = extractFrontmatter(fileContent);

    const includes = new IncludeFiles(scanIncludes, readFile, readFiles);
    await includes.readFrom(body, baseDirPath);

    const { html } = await convertInRounds(includes, () => postToWorker({
      type: "convert-adoc",
      fileContent: body,
      filePath,
      final: includes.final,
      includeCache: Object.fromEntries(includes.files),
      missing: includes.missing,
    }));
    return { html, frontmatter };
  }

  async function convertMarkdown(opts: ConvertOptions): Promise<ConvertResult> {
    const { filePath, fileContent, readFile, readFiles } = opts;
    const baseDirPath = dirOf(filePath);

    const { frontmatter, body } = extractFrontmatter(fileContent);
    const includes = new IncludeFiles(scanMarkdownIncludes, readFile, readFiles);
    await includes.readFrom(body, baseDirPath);
    const { content, notices, stopped, word } = expandMarkdownIncludes(body, filePath, includes);

    const { html } = await postToWorker({
      type: "convert-md",
      processedContent: content,
      notices: { list: notices, stopped, word },
    });
    return { html, frontmatter };
  }

  return { convertAdoc, convertMarkdown };
}
