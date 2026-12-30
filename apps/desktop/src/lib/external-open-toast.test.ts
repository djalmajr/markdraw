import { beforeEach, describe, expect, it, mock } from "bun:test";

const toasts: Array<{ title: string; description?: string; variant?: string; duration?: number }> = [];
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: (toast: { title: string; description?: string; variant?: string; duration?: number }) => { toasts.push(toast); },
}));

const { createExternalOpenToastReporter, noticeOf } = await import("./external-open-toast.ts");

describe("external open toast", () => {
  beforeEach(() => { toasts.length = 0; });

  it("names the file and the reason for a single refusal", () => {
    const reporter = createExternalOpenToastReporter();
    reporter.record("/café notes/bad.bin", "type");
    reporter.flush();
    expect(toasts).toEqual([
      { title: "Markdraw does not open this type of file: bad.bin", variant: "error", duration: 8000 },
    ]);
  });

  it("says the file is not there, and that it cannot be read", () => {
    expect(noticeOf([{ path: "/a/gone.md", reason: "missing" }])).toEqual({
      title: "Markdraw cannot open “gone.md”: the file is not there.",
    });
    expect(noticeOf([{ path: "/a/locked.md", reason: "unreadable" }])).toEqual({
      title: "Markdraw cannot open “locked.md”: the file cannot be read.",
    });
  });

  it("several refusals are one notice with how many", () => {
    const reporter = createExternalOpenToastReporter();
    reporter.record("/a/first.bin", "type");
    reporter.record("/a/gone.md", "missing");
    reporter.flush();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      title: "Markdraw could not open 2 files",
      description: "Markdraw does not open this type of file: first.bin\nMarkdraw cannot open “gone.md”: the file is not there.",
    });
  });

  it("names five of many", () => {
    const refusals = Array.from({ length: 30 }, (_, i) => ({ path: `/a/${i}.bin`, reason: "type" as const }));
    const { title, description } = noticeOf(refusals);
    expect(title).toBe("Markdraw could not open 30 files");
    expect(description!.split("\n").map((line) => line.split(": ")[1] ?? line)).toEqual(["0.bin", "1.bin", "2.bin", "3.bin", "4.bin", "…"]);
  });
});
