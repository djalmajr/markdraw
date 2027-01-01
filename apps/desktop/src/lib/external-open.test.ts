import { describe, expect, it } from "bun:test";
import { createExternalOpenReporter, refusalFromResult, externalRefusalName } from "./external-open.ts";

describe("external open refusals", () => {
  it("maps each result to its reason, and a successful open to none", () => {
    expect(refusalFromResult("/a/ok.md", true)).toBeNull();
    expect(refusalFromResult("/a/bad.bin", "type")).toEqual({ path: "/a/bad.bin", reason: "type" });
    expect(refusalFromResult("/a/gone.md", "missing")).toEqual({ path: "/a/gone.md", reason: "missing" });
    expect(refusalFromResult("/a/locked.md", "unreadable")).toEqual({ path: "/a/locked.md", reason: "unreadable" });
    expect(refusalFromResult("/a/secret.md", "hidden")).toEqual({ path: "/a/secret.md", reason: "hidden" });
    expect(refusalFromResult("/a/broken.md", false)).toEqual({ path: "/a/broken.md", reason: "unreadable" });
    // "told": the folder notice already spoke for this file — the batch adds
    // no second notice for one refusal (MRK-397).
    expect(refusalFromResult("/a/notes.md", "told")).toBeNull();
  });

  // MRK-397: three outside files of one folder that does not open. Each
  // records its own refusal and the folder says nothing per file: the batch
  // is one notice, whatever the count inside.
  it("three files of one unreadable folder are one batch notice", () => {
    const told: Array<string[]> = [];
    const reporter = createExternalOpenReporter((refusals) => told.push(refusals.map((r) => r.path)));
    reporter.record("/locked/a.md", "unreadable");
    reporter.record("/locked/b.md", "unreadable");
    reporter.record("/locked/c.md", "unreadable");
    reporter.flush();
    expect(told).toEqual([["/locked/a.md", "/locked/b.md", "/locked/c.md"]]);
  });

  it("names the file only, on either separator", () => {
    expect(externalRefusalName("/café notes/página 1.md")).toBe("página 1.md");
    expect(externalRefusalName("C:\\work\\bad.bin")).toBe("bad.bin");
    expect(externalRefusalName("/a/b/")).toBe("b");
  });

  it("tells a batch of refusals once, in order, and keeps successful opens out", () => {
    const told: string[][] = [];
    const reporter = createExternalOpenReporter((refusals) => told.push(refusals.map((r) => `${r.reason}:${r.path}`)));
    reporter.record("/a/first.bin", "type");
    reporter.record("/a/ok.md", true);
    reporter.record("/a/gone.md", "missing");
    reporter.flush();
    expect(told).toEqual([["type:/a/first.bin", "missing:/a/gone.md"]]);
    expect(reporter.pending()).toEqual([]);
  });

  it("flushes nothing when nothing was refused, and a later batch tells again", () => {
    const told: number[] = [];
    const reporter = createExternalOpenReporter((refusals) => told.push(refusals.length));
    reporter.record("/a/ok.md", true);
    reporter.flush();
    expect(told).toEqual([]);
    reporter.record("/a/bad.bin", "type");
    reporter.flush();
    expect(told).toEqual([1]);
  });

  it("a refused file in the middle does not stop the batch: the others are recorded too", () => {
    const told: string[] = [];
    const reporter = createExternalOpenReporter((refusals) => told.push(...refusals.map((r) => r.path)));
    reporter.record("/a/a.md", true);
    reporter.record("/a/bad.bin", "type");
    reporter.record("/a/b.md", true);
    reporter.record("/a/gone.md", "missing");
    reporter.flush();
    expect(told).toEqual(["/a/bad.bin", "/a/gone.md"]);
  });
});
