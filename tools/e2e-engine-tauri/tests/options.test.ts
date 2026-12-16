import { describe, expect, test } from "bun:test";
import { EngineError } from "e2e/engine";
import {
  assertE2eWindow,
  EXPECTED_WINDOW_TITLE,
  OWNER_BRIDGE_PORT,
  resolveTauriOptions,
} from "../src/options.ts";
import { tauri } from "../src/index.ts";

describe("resolveTauriOptions", () => {
  test("defaults to the isolated e2e bridge, never the owner's", () => {
    const resolved = resolveTauriOptions();
    expect(resolved.bridgeHost).toBe("127.0.0.1");
    expect(resolved.bridgePort).toBe(9323);
    expect(resolved.windowLabel).toBe("main");
    expect(resolved.readyTimeoutMs).toBe(30_000);
  });

  test("mode defaults to spawn with a 600s start timeout; attach is explicit", () => {
    expect(resolveTauriOptions().mode).toBe("spawn");
    expect(resolveTauriOptions().startTimeoutMs).toBe(600_000);
    expect(resolveTauriOptions({ mode: "attach" }).mode).toBe("attach");
    expect(
      resolveTauriOptions({ mode: "spawn", startTimeoutMs: 1234 })
        .startTimeoutMs,
    ).toBe(1234);
    expect(() => resolveTauriOptions({ mode: "bogus" as never })).toThrow(
      /"spawn" or "attach"/,
    );
    expect(() => resolveTauriOptions({ startTimeoutMs: 0 })).toThrow(
      /startTimeoutMs/,
    );
    expect(() => resolveTauriOptions({ startTimeoutMs: -1 })).toThrow();
  });

  test("resetOnStart defaults to false and must be a boolean", () => {
    expect(resolveTauriOptions().resetOnStart).toBe(false);
    expect(resolveTauriOptions({ resetOnStart: true }).resetOnStart).toBe(true);
    expect(() =>
      resolveTauriOptions({ resetOnStart: "yes" as never }),
    ).toThrow(/resetOnStart/);
  });

  test("refuses the owner's bridge port 9223 with INVALID_CONFIG", () => {
    expect(() => resolveTauriOptions({ bridgePort: 9223 })).toThrow(
      /refused.*owner/,
    );
    expect(() => resolveTauriOptions({ bridgePort: OWNER_BRIDGE_PORT })).toThrow(
      /9223/,
    );
    // The refusal is at factory/config time, before any connection attempt.
    expect(() => tauri({ bridgePort: 9223 })).toThrow(/9223/);
  });

  test("openFolder defaults to unset and keeps an absolute path", () => {
    expect(resolveTauriOptions().openFolder).toBeUndefined();
    expect(
      resolveTauriOptions({ openFolder: "/tmp/e2e-explore/workspace-1" })
        .openFolder,
    ).toBe("/tmp/e2e-explore/workspace-1");
    // Windows absolute forms are accepted for parity with the app's own
    // path normalization (folder.ts replaces backslashes).
    expect(
      resolveTauriOptions({ openFolder: "C:\\tmp\\workspace" }).openFolder,
    ).toBe("C:\\tmp\\workspace");
    expect(
      resolveTauriOptions({ openFolder: "\\\\server\\share\\ws" }).openFolder,
    ).toBe("\\\\server\\share\\ws");
  });

  test("openFolder refuses relative, empty and non-string values", () => {
    expect(() => resolveTauriOptions({ openFolder: "relative/ws" })).toThrow(
      /openFolder.*absolute/,
    );
    expect(() => resolveTauriOptions({ openFolder: "" })).toThrow(
      /openFolder.*absolute/,
    );
    expect(() => resolveTauriOptions({ openFolder: "   " })).toThrow(
      /openFolder/,
    );
    expect(() => resolveTauriOptions({ openFolder: 42 as never })).toThrow(
      /openFolder/,
    );
    // The refusal is at factory/config time, before any connection.
    expect(() => tauri({ openFolder: "relative" })).toThrow(/absolute/);
  });

  test("rejects out-of-range ports and unknown options", () => {
    expect(() => resolveTauriOptions({ bridgePort: 0 })).toThrow();
    expect(() => resolveTauriOptions({ bridgePort: 70_000 })).toThrow();
    expect(() =>
      resolveTauriOptions({ bridgePort: 9323, bogus: 1 } as never),
    ).toThrow();
  });
});

describe("assertE2eWindow (identity guard)", () => {
  test("accepts the isolated instance by label and title", () => {
    const win = assertE2eWindow(
      [{ label: "main", title: EXPECTED_WINDOW_TITLE }],
      "main",
    );
    expect(win.title).toBe(EXPECTED_WINDOW_TITLE);
  });

  test("negative control: a different title is refused (mutation guard)", () => {
    // Dropping the title check in assertE2eWindow makes this throw-check fail:
    // a hand-run app window would then be driven instead of refused.
    expect(() =>
      assertE2eWindow([{ label: "main", title: "Markdraw" }], "main"),
    ).toThrow(/expected "Markdraw \(e2e\)"/);
    try {
      assertE2eWindow([{ label: "main", title: "Markdraw" }], "main");
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe("INVALID_STATE");
    }
  });

  test("a missing window label is refused", () => {
    expect(() =>
      assertE2eWindow([{ label: "other", title: EXPECTED_WINDOW_TITLE }], "main"),
    ).toThrow(/no window labelled "main"/);
    expect(() => assertE2eWindow([], "main")).toThrow(/no window labelled/);
  });
});
