import { test } from "@e2e-dev/web";
import { describe, expect } from "e2e";

const FIXTURE_ROOT = "/__markdraw_e2e__/sample-workspace";

describe("desktop-web shell", () => {
  test(
    "opens the sample workspace and shows notes.md preview",
    { platforms: ["web"] },
    async ({ app, browser, screen }) => {
      // Platform scoping keeps this off the tauri target (where
      // app.baseUrl is undefined). site and desktop-web share the `web`
      // platform, so `platforms` cannot tell them apart: the per-target
      // port guard (2457) stays for that distinction.
      test.skip(!app.baseUrl?.startsWith("http://127.0.0.1:2457"), "desktop-web target only");
      // Clean-console capture: the e2e browser fixture exposes no
      // documented console/page-error assertion API (checked in
      // node_modules/e2e/docs/reference/web.mdx and the @e2e-dev/web
      // Browser type), so capture uncaught errors via an init script and
      // assert the mock's live `unknown` registry below (fallback path).
      await browser.addInitScript(() => {
        const w = window as unknown as { __E2E_PAGE_ERRORS__?: string[] };
        w.__E2E_PAGE_ERRORS__ = [];
        window.addEventListener("error", (e) => {
          w.__E2E_PAGE_ERRORS__!.push(e.message || String(e.error ?? "error"));
        });
        window.addEventListener("unhandledrejection", (e) => {
          w.__E2E_PAGE_ERRORS__!.push(String(e.reason));
        });
      });
      // Arrange: desktop frontend in Chromium with Tauri IPC mocked
      // (Vite mode e2e-web; see apps/desktop/e2e-web/mock-ipc.ts).
      await app.open("/");

      // Act: open the fixture workspace through the same dev hook the bun
      // specs use (window.__DEV__.openFolder -> folder.openFolderPath).
      await browser.evaluate(async (root: string) => {
        const dev = (window as unknown as { __DEV__?: { openFolder: (p: string) => Promise<unknown> } }).__DEV__;
        if (!dev) throw new Error("__DEV__ helper not exposed");
        await dev.openFolder(root);
        return null;
      }, FIXTURE_ROOT);

      // Assert: the tree lists notes.md; clicking it previews "Sample notes".
      const notes = screen.getByText("notes.md");
      await notes.waitFor();
      await expect(notes).toBeVisible();

      await notes.tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();

      // Assert: a clean console — no uncaught error/unhandled rejection
      // during the test, and no `[e2e-web-mock] unknown` IPC command
      // (read live from the mock registry getters, F1/F2).
      const clean = await browser.evaluate(() => {
        const w = window as unknown as {
          __E2E_WEB_MOCK__?: { unknown: string[] };
          __E2E_PAGE_ERRORS__?: string[];
        };
        return {
          unknown: w.__E2E_WEB_MOCK__?.unknown ?? ["<missing __E2E_WEB_MOCK__>"],
          errors: w.__E2E_PAGE_ERRORS__ ?? ["<missing error capture>"],
        };
      });
      expect(clean.unknown).toEqual([]);
      expect(clean.errors).toEqual([]);

      // Assert: an unimplemented mutating command rejects (naming the
      // command) instead of resolving undefined, and lands in the live
      // registry — this keeps the unknown→undefined mutant killable.
      const probe = await browser.evaluate(async () => {
        const w = window as unknown as {
          __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
          __E2E_WEB_MOCK__?: { unknown: string[] };
        };
        if (!w.__TAURI_INTERNALS__) return { outcome: "no-internals", unknownNow: [] as string[] };
        let outcome: string;
        try {
          const v = await w.__TAURI_INTERNALS__.invoke("write_file", { path: "probe", content: "probe" });
          outcome = `resolved:${String(v)}`;
        } catch (e) {
          outcome = `rejected:${e instanceof Error ? e.message : String(e)}`;
        }
        return { outcome, unknownNow: w.__E2E_WEB_MOCK__?.unknown ?? [] };
      });
      expect(probe.outcome).toContain("rejected:");
      expect(probe.outcome).toContain("write_file");
      expect(probe.unknownNow).toContain("write_file");
    },
  );
});
