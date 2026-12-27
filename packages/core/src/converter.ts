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
}

let nextId = 0;
const pending = new Map<number, PendingRequest>();

function setupWorker(w: Worker) {
  w.onmessage = (e: MessageEvent<Omit<AdocResult, "html"> & { id: number; html: string | null; error: string | null }>) => {
    const { id, html, error, size, wanted } = e.data;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (error) p.reject(new Error(error));
    else p.resolve({ html: html!, size, wanted });
  };
}

function postToWorker(w: Worker, msg: Record<string, unknown>): Promise<AdocResult> {
  const id = nextId++;
  msg.id = id;
  return new Promise<AdocResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage(msg);
  });
}

// ─── Public API ─────────────────────────────────────────────────────────────

export function createConverter(w: Worker) {
  setupWorker(w);

  async function convertAdoc(opts: ConvertOptions): Promise<ConvertResult> {
    const { filePath, fileContent, readFile, readFiles } = opts;
    const baseDirPath = dirOf(filePath);

    // Extract frontmatter on the main thread so the worker keeps a string→string API
    const { frontmatter, body } = extractFrontmatter(fileContent);

    const includes = new IncludeFiles(scanIncludes, readFile, readFiles);
    await includes.readFrom(body, baseDirPath);

    const { html } = await convertInRounds(includes, () => postToWorker(w, {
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

    const { html } = await postToWorker(w, {
      type: "convert-md",
      processedContent: content,
      notices: { list: notices, stopped, word },
    });
    return { html, frontmatter };
  }

  return { convertAdoc, convertMarkdown };
}
