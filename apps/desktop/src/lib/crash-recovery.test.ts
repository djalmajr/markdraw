import { describe, expect, it, mock } from "bun:test";
import * as m from "@markdraw/i18n";

// The real dialog needs the Solid runtime; the tests drive `ask` through
// the seams, so the module is replaced before crash-recovery loads it.
mock.module("@markdraw/ui/components/confirm-dialog.tsx", () => ({
  confirm: async () => false,
  isConfirmOpen: () => false,
  onConfirmSettled: () => () => {},
}));
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: () => {},
}));
const { checkCrashRecoveries } = await import("./crash-recovery.ts");
import type { CrashRecovery } from "./crash-recovery.ts";

const recovery = (name: string): CrashRecovery => ({
  folder: "/ws",
  document: `/ws/${name}`,
  new: `/ws/.markdraw-save-0123456789abcdef-${name}.tmp`,
  old: `/ws/.markdraw-save-0123456789abcdef-${name}.bak`,
});

/** A folder that stays open. */
const folders = { isOpen: () => true, refresh: async () => {} };

describe("checkCrashRecoveries", () => {
  it("asks once per pair, in order, and refreshes after a recovery", async () => {
    const asked: string[] = [];
    const recovered: string[] = [];
    const refreshed: string[] = [];
    await checkCrashRecoveries(
      "/ws",
      { isOpen: () => true, refresh: async (root) => { refreshed.push(root); } },
      {
        find: async () => [recovery("a.md"), recovery("b.md")],
        ask: async (options) => { asked.push(options.description ?? ""); return true; },
        recover: async (item) => { recovered.push(item.document); return item.document; },
      },
    );
    expect(asked).toEqual([
      m.crash_recovery_message({ name: "a.md" }),
      m.crash_recovery_message({ name: "b.md" }),
    ]);
    expect(recovered).toEqual(["/ws/a.md", "/ws/b.md"]);
    expect(refreshed).toEqual(["/ws", "/ws"]);
  });

  it("asks nothing more once the person closed the folder", async () => {
    const asked: string[] = [];
    let isOpen = true;
    await checkCrashRecoveries("/ws", { ...folders, isOpen: () => isOpen }, {
      find: async () => [recovery("a.md"), recovery("b.md")],
      ask: async (options) => { asked.push(options.description ?? ""); isOpen = false; return false; },
    });
    expect(asked).toEqual([m.crash_recovery_message({ name: "a.md" })]);
  });

  it("Not now changes nothing and moves to the next pair", async () => {
    const recovered: string[] = [];
    const refreshed: string[] = [];
    await checkCrashRecoveries(
      "/ws",
      { isOpen: () => true, refresh: async (root) => { refreshed.push(root); } },
      {
        find: async () => [recovery("a.md"), recovery("b.md")],
        ask: async (options) => (options.description ?? "").includes("a.md") ? false : true,
        recover: async (item) => { recovered.push(item.document); return item.document; },
      },
    );
    expect(recovered).toEqual(["/ws/b.md"]);
    expect(refreshed).toEqual(["/ws"]);
  });

  it("a failed recovery tells the person and asks about the next pair", async () => {
    const asked: string[] = [];
    const refreshed: string[] = [];
    const told: string[] = [];
    await checkCrashRecoveries(
      "/ws",
      { isOpen: () => true, refresh: async (root) => { refreshed.push(root); } },
      {
        find: async () => [recovery("a.md"), recovery("b.md")],
        ask: async (options) => { asked.push(options.description ?? ""); return true; },
        recover: async (item) => {
          if (item.document.endsWith("a.md")) throw new Error("document came back");
          return item.document;
        },
        tell: (title) => { told.push(title); },
      },
    );
    expect(asked).toHaveLength(2);
    expect(refreshed).toEqual(["/ws"]);
    expect(told).toEqual([m.crash_recovery_failed({ name: "a.md", error: "document came back" })]);
  });

  it("two folders ask one question at a time", async () => {
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstAsk = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = checkCrashRecoveries(
      "/one",
      folders,
      {
        find: async () => [recovery("one.md")],
        ask: async () => { order.push("one asked"); await firstAsk; order.push("one answered"); return false; },
      },
    );
    const second = checkCrashRecoveries(
      "/two",
      folders,
      {
        find: async () => [recovery("two.md")],
        ask: async () => { order.push("two asked"); return false; },
      },
    );
    try {
      for (let waited = 0; order.length < 1 && waited < 2_000; waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(order).toEqual(["one asked"]);
    } finally {
      releaseFirst();
    }
    await Promise.all([first, second]);
    expect(order).toEqual(["one asked", "one answered", "two asked"]);
  });

  it("an open question stays, and ours comes after its answer", async () => {
    let open = true;
    let settled: (() => void) | undefined;
    const asked: string[] = [];
    const check = checkCrashRecoveries("/ws", folders, {
      find: async () => [recovery("notes.md")],
      ask: async (options) => { asked.push(options.description ?? ""); return false; },
      isDialogOpen: () => open,
      onDialogSettled: (listener) => { settled = listener; return () => { settled = undefined; }; },
    });
    // The question does not start while another dialog is open.
    for (let waited = 0; settled === undefined && waited < 2_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(settled).toBeDefined();
    expect(asked).toEqual([]);
    open = false;
    settled?.();
    await check;
    expect(asked).toEqual([m.crash_recovery_message({ name: "notes.md" })]);
  });

  it("a failed find asks about nothing", async () => {
    const asked: string[] = [];
    await checkCrashRecoveries("/ws", folders, {
      find: async () => { throw new Error("folder gone"); },
      ask: async (options) => { asked.push(options.description ?? ""); return true; },
    });
    expect(asked).toEqual([]);
  });

  it("uses the Recover and Not now labels", async () => {
    const labels: Array<{ confirm?: string; cancel?: string }> = [];
    await checkCrashRecoveries("/ws", folders, {
      find: async () => [recovery("notes.md")],
      ask: async (options) => { labels.push({ confirm: options.confirmLabel, cancel: options.cancelLabel }); return false; },
    });
    expect(labels).toEqual([{
      confirm: m.crash_recovery_recover(),
      cancel: m.crash_recovery_not_now(),
    }]);
  });
});
