import { test } from "@e2e-dev/web";
import { describe, expect } from "e2e";

describe("site home", () => {
  test("opens and shows the hero heading and download call to action", { platforms: ["web"] }, async ({ app, screen }) => {
    // Platform scoping keeps this off the tauri target (where app.baseUrl
    // is undefined). site and desktop-web share the `web` platform, so
    // `platforms` cannot tell them apart: the per-target port guard below
    // stays for that distinction (4321 = site).
    test.skip(!app.baseUrl?.startsWith("http://127.0.0.1:4321"), "site target only");
    // Arrange: the runner starts the Astro dev server (see e2e.config.ts).
    await app.open("/");

    // Assert: real copy from apps/site/src/content/docs/index.mdx.
    await expect(screen.getByText("Ship docs faster with a local-first preview workflow.")).toBeVisible();
    // preferred-download.js rewrites the label to the visitor's platform
    // ("Download for Linux" here); assert the download call to action itself.
    await expect(screen.getByRole("link", /Download for/)).toBeVisible();
  });
});
