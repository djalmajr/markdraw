import { describe, expect, it, mock } from "bun:test";

// The helper imports the i18n messages; navigation's toast is not on
// this path any more, but keep the stub for the shared test setup.
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: () => {},
}));

// Dynamic import so the toast mock is installed first.
const { createOpenInDefaultApp, openDefaultName } = await import("./open-default.ts");
import type { OpenDefaultAnswer, OpenDefaultRefusal } from "./open-default.ts";

function harness(answers: OpenDefaultAnswer[], confirmAnswers: boolean[] = []) {
  type Sent = { request: Record<string, unknown>; callId: string };
  const calls: { args: Sent }[] = [];
  const told: OpenDefaultRefusal[] = [];
  const asked: Array<{ description: string }> = [];
  const helper = createOpenInDefaultApp({
    invoke: async <T>(_cmd: string, args?: Record<string, unknown>): Promise<T> => {
      // Snapshot: the helper grows the same `approved` array between calls.
      calls.push({ args: JSON.parse(JSON.stringify(args ?? {})) as Sent });
      return (answers.shift() ?? { result: "failed", path: null }) as unknown as T;
    },
    rootPaths: () => new Map([["root-1", "/work/vault"], ["root-2", "/work/other"]]),
    confirm: async (question) => {
      asked.push(question);
      return confirmAnswers.shift() ?? true;
    },
    notify: (refusal) => { told.push(refusal); },
  });
  return { helper, calls, told, asked };
}

describe("open in default app", () => {
  it("opens an inside file with one call, approved empty, and does not ask", async () => {
    const { helper, calls, told, asked } = harness([{ result: "opened", path: "/work/vault/docs/report.xlsx" }]);
    await expect(helper.open({ path: "docs/report.xlsx", rootId: "root-1" })).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toMatchObject({ request: { roots: ["/work/vault", "/work/other"], base: 0, link: "docs/report.xlsx", approved: [] } });
    expect(asked).toEqual([]);
    expect(told).toEqual([]);
  });

  it("each ask carries its own callId, so a re-send is refused and a retry is not", async () => {
    const { helper, calls } = harness(
      [
        { result: "outside", path: "/other/secret.xlsx" },
        { result: "opened", path: "/other/secret.xlsx" },
      ],
      [true],
    );
    await expect(helper.open({ path: "../secret.xlsx", rootId: "root-1" })).resolves.toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args.callId).toBeTruthy();
    expect(calls[1]!.args.callId).toBeTruthy();
    expect(calls[0]!.args.callId).not.toBe(calls[1]!.args.callId);
  });

  it("a duplicate answer opens nothing and tells nothing", async () => {
    const { helper, calls, told, asked } = harness([
      { result: "duplicate", path: null },
    ]);
    await expect(helper.open({ path: "docs/report.xlsx", rootId: "root-1" })).resolves.toBe(false);
    expect(calls).toHaveLength(1);
    expect(told).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("a click twice in a row is one open", async () => {
    const { helper, calls } = harness([{ result: "opened", path: "/work/vault/docs/report.xlsx" }]);
    const [first, second] = await Promise.all([
      helper.open({ path: "docs/report.xlsx", rootId: "root-1" }),
      helper.open({ path: "docs/report.xlsx", rootId: "root-1" }),
    ]);
    expect([first, second]).toEqual([true, true]);
    expect(calls).toHaveLength(1);
  });

  it("outside asks with the real path, and No opens nothing", async () => {
    const { helper, calls, told, asked } = harness(
      [{ result: "outside", path: "/other/secret.xlsx" }],
      [false],
    );
    await expect(helper.open({ path: "../secret.xlsx", rootId: "root-1" })).resolves.toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.description).toContain("/other/secret.xlsx");
    expect(calls).toHaveLength(1);
    expect(told).toEqual([]);
  });

  it("outside approved retries with the real path in the approved list", async () => {
    const { helper, calls } = harness(
      [
        { result: "outside", path: "/other/secret.xlsx" },
        { result: "opened", path: "/other/secret.xlsx" },
      ],
      [true],
    );
    await expect(helper.open({ path: "../secret.xlsx", rootId: "root-1" })).resolves.toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toMatchObject({ request: { approved: ["/other/secret.xlsx"], link: "../secret.xlsx" } });
  });

  it("a path that leads elsewhere by then is asked about again", async () => {
    const { helper, calls, asked } = harness(
      [
        { result: "outside", path: "/other/first.xlsx" },
        { result: "outside", path: "/other/second.xlsx" },
        { result: "opened", path: "/other/second.xlsx" },
      ],
      [true, true],
    );
    await expect(helper.open({ path: "alias.xlsx", rootId: "root-1" })).resolves.toBe(true);
    expect(asked.map((q) => q.description)).toEqual([
      expect.stringContaining("/other/first.xlsx"),
      expect.stringContaining("/other/second.xlsx"),
    ]);
    expect(calls[1]!.args).toMatchObject({ request: { approved: ["/other/first.xlsx"] } });
    expect(calls[2]!.args).toMatchObject({ request: { approved: ["/other/first.xlsx", "/other/second.xlsx"] } });
  });

  it("a network address is told without asking, and with no path to reveal", async () => {
    const { helper, told, asked } = harness([{ result: "network", path: null }]);
    await expect(helper.open({ path: "file://server.invalid/share/a.xlsx" })).resolves.toBe(false);
    expect(asked).toEqual([]);
    expect(told).toEqual([{ reason: "network", name: "a.xlsx", path: null, reveal: false }]);
  });

  it("each refusal names the real file, and only a looked-at file is revealed", async () => {
    for (const [result, reveal] of [
      ["not_there", false],
      ["not_a_file", true],
      ["type", true],
      ["no_program", true],
      ["failed", false],
    ] as const) {
      const { helper, told } = harness([{ result, path: "/work/vault/docs/report.xlsx" }]);
      await expect(helper.open({ path: "docs/report.xlsx", rootId: "root-1" })).resolves.toBe(false);
      expect(told).toEqual([{ reason: result, name: "report.xlsx", path: "/work/vault/docs/report.xlsx", reveal }]);
    }
  });

  it("the base is the position of the root, or null without one", async () => {
    const { helper, calls } = harness([
      { result: "opened", path: "/work/other/a.xlsx" },
      { result: "opened", path: "/elsewhere/a.xlsx" },
    ]);
    await helper.open({ path: "a.xlsx", rootId: "root-2" });
    await helper.open({ path: "/elsewhere/a.xlsx" });
    expect(calls[0]!.args.request.base).toBe(1);
    expect(calls[1]!.args.request.base).toBeNull();
  });

  it("names the file only, on either separator", () => {
    expect(openDefaultName("/work/vault/docs/report.xlsx")).toBe("report.xlsx");
    expect(openDefaultName("C:\\work\\report.xlsx")).toBe("report.xlsx");
  });
});
