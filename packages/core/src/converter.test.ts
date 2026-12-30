import { describe, expect, it } from "bun:test";
import { createConverter } from "./converter.ts";

// A Worker stand-in that answers every request and keeps what it was sent.
function fakeWorker() {
  const sent: Array<Record<string, unknown>> = [];
  const worker = {
    onmessage: null as ((e: MessageEvent) => void) | null,
    postMessage(msg: Record<string, unknown>) {
      sent.push(msg);
      queueMicrotask(() =>
        worker.onmessage?.({ data: { id: msg.id, html: "<p>ok</p>", error: null } } as MessageEvent),
      );
    },
  };
  return { worker: worker as unknown as Worker, sent };
}

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  postMessage(msg: Record<string, unknown>) {
    queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, html: "<p>ok</p>", error: null } } as MessageEvent));
  }
  isEnded = false;
  terminate() {
    this.isEnded = true;
  }
}

describe("createConverter.convertAdoc — nested includes", () => {
  // main -> p0..p9 (direct), each p<i> -> n<i> (nested): the scout's fixture shape.
  const files: Record<string, string> = {};
  let main = "= Doc\n\n";
  for (let i = 0; i < 10; i++) {
    main += `include::p${i}.adoc[]\n`;
    files[`p${i}.adoc`] = `include::n${i}.adoc[]`;
    files[`n${i}.adoc`] = `leaf ${i}`;
  }

  it("with a batch reader: one read per layer (2 for 10 direct + 10 nested), none per file", async () => {
    const { worker, sent } = fakeWorker();
    const { convertAdoc } = createConverter(worker);
    let perFile = 0;
    const batches: string[][] = [];
    await convertAdoc({
      filePath: "main.adoc",
      fileContent: main,
      readFile: async () => { perFile++; return null; },
      readFiles: async (paths) => {
        batches.push([...paths]);
        return new Map(paths.filter((p) => p in files).map((p) => [p, files[p]!]));
      },
    });
    expect(batches.length).toBe(2);
    expect(batches[0]!.length).toBe(10);
    expect(batches[1]!.length).toBe(10);
    expect(perFile).toBe(0);
    // the worker still receives the whole include cache
    const cache = sent[0]!.includeCache as Record<string, string>;
    expect(Object.keys(cache).length).toBe(20);
  });

describe("createConverter — a worker that fails", () => {
  function fakeWorkerFactory(behaviour: (worker: FakeWorker) => void) {
    const made: FakeWorker[] = [];
    const factory = () => {
      const worker = new FakeWorker();
      made.push(worker);
      behaviour(worker);
      return worker as unknown as Worker;
    };
    return { factory, made };
  }

  it("fails before the first answer: the request goes once more on a new worker and answers", async () => {
    let calls = 0;
    const { factory } = fakeWorkerFactory((worker) => {
      calls += 1;
      if (calls === 1) {
        worker.postMessage = () => queueMicrotask(() => worker.onerror?.({} as ErrorEvent));
      }
    });
    const { convertMarkdown } = createConverter(factory);
    await expect(convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null })).resolves.toMatchObject({ html: "<p>ok</p>" });
    expect(calls).toBe(2);
  });

  it("retries every request open when the worker fails, each on its own new worker", async () => {
    let calls = 0;
    const { factory, made } = fakeWorkerFactory((worker) => {
      calls += 1;
      if (calls === 1) worker.postMessage = () => {};
    });
    const { convertMarkdown } = createConverter(factory);
    const first = convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null });
    const second = convertMarkdown({ filePath: "b.md", fileContent: "beta", readFile: async () => null });
    await new Promise((r) => setTimeout(r, 0));
    expect(made).toHaveLength(1);
    made[0]!.onerror?.({} as ErrorEvent);
    await expect(Promise.allSettled([first, second])).resolves.toMatchObject([
      { status: "fulfilled", value: { html: "<p>ok</p>" } },
      { status: "fulfilled", value: { html: "<p>ok</p>" } },
    ]);
    expect(made).toHaveLength(3);
  });

  it("does not loop new workers when every worker fails: two workers, then the error", async () => {
    const { factory, made } = fakeWorkerFactory((worker) => {
      worker.postMessage = () => queueMicrotask(() => worker.onerror?.({} as ErrorEvent));
    });
    const { convertMarkdown } = createConverter(factory);
    await expect(convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null })).rejects.toThrow("Conversion worker failed");
    await expect(convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null })).rejects.toThrow("Conversion worker failed");
    expect(made).toHaveLength(4);
  });

  it("answers after a failure: a later conversion works on a fresh worker", async () => {
    let calls = 0;
    const { factory } = fakeWorkerFactory((worker) => {
      calls += 1;
      if (calls === 1) {
        worker.postMessage = () => queueMicrotask(() => worker.onmessageerror?.({} as MessageEvent));
      }
    });
    const { convertMarkdown } = createConverter(factory);
    await expect(convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null })).resolves.toMatchObject({ html: "<p>ok</p>" });
    expect(calls).toBe(2);
  });

  it("one request that kills the worker every time still leaves the other one answered", async () => {
    const { factory, made } = fakeWorkerFactory((worker) => {
      const answer = FakeWorker.prototype.postMessage.bind(worker);
      worker.postMessage = (msg: Record<string, unknown>) => {
        if (String(msg.processedContent ?? msg.fileContent ?? "").includes("bad")) {
          queueMicrotask(() => worker.onerror?.({} as ErrorEvent));
        } else {
          answer(msg);
        }
      };
    });
    const { convertMarkdown } = createConverter(factory);
    const bad = convertMarkdown({ filePath: "bad.md", fileContent: "bad document", readFile: async () => null });
    const good = convertMarkdown({ filePath: "good.md", fileContent: "good document", readFile: async () => null });
    await expect(bad).rejects.toThrow("Conversion worker failed");
    await expect(good).resolves.toMatchObject({ html: "<p>ok</p>" });
    // Primary plus one dedicated worker per request, no more.
    expect(made).toHaveLength(3);
  });

  it("leaves one worker alive after the second tries, and the next conversion uses it", async () => {
    let calls = 0;
    const { factory, made } = fakeWorkerFactory((worker) => {
      calls += 1;
      if (calls === 1) worker.postMessage = () => {};
    });
    const { convertMarkdown } = createConverter(factory);
    const convert = (name: string) => convertMarkdown({ filePath: name, fileContent: name, readFile: async () => null });
    const both = [convert("a.md"), convert("b.md")];
    await new Promise((r) => setTimeout(r, 0));
    made[0]!.onerror?.({} as ErrorEvent);
    await Promise.all(both);
    expect(made.map((worker) => worker.isEnded)).toEqual([true, false, true]);
    await convert("c.md");
    expect(made).toHaveLength(3);
  });

  it("a worker that fails while it takes the request does not leave it open", async () => {
    let calls = 0;
    const { factory } = fakeWorkerFactory((worker) => {
      calls += 1;
      if (calls === 1) worker.postMessage = () => worker.onerror?.({} as ErrorEvent);
    });
    const { convertMarkdown } = createConverter(factory);
    await expect(convertMarkdown({ filePath: "a.md", fileContent: "alpha", readFile: async () => null })).resolves.toMatchObject({ html: "<p>ok</p>" });
  });

  it("a worker given from outside is not replaced nor ended: each request is an error", async () => {
    const worker = new FakeWorker();
    worker.postMessage = () => queueMicrotask(() => worker.onerror?.({} as ErrorEvent));
    const { convertMarkdown } = createConverter(worker as unknown as Worker);
    for (const name of ["a.md", "b.md"]) {
      await expect(convertMarkdown({ filePath: name, fileContent: name, readFile: async () => null })).rejects.toThrow("Conversion worker failed");
    }
    expect(worker.isEnded).toBe(false);
  });
});

  it("without a batch reader it still collects everything, reading each file once", async () => {
    const { worker, sent } = fakeWorker();
    const { convertAdoc } = createConverter(worker);
    const reads: string[] = [];
    await convertAdoc({
      filePath: "main.adoc",
      fileContent: main,
      readFile: async (p) => { reads.push(p); return files[p] ?? null; },
    });
    expect(reads.length).toBe(20);
    expect(Object.keys(sent[0]!.includeCache as Record<string, string>).length).toBe(20);
  });
});
