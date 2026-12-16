import { test } from "@e2e-dev/web";
import { describe, expect } from "e2e";

const FIXTURE_ROOT = "/__markdraw_e2e__/sample-workspace";

describe("desktop-web shell", () => {
  test(
    "opens the sample workspace and shows notes.md preview",
    async ({ app, browser, screen }) => {
      // Both targets are web-platform; scope by the target's own port (2457).
      test.skip(!app.baseUrl.startsWith("http://127.0.0.1:2457"), "desktop-web target only");
      // Arrange: desktop frontend in Chromium with Tauri IPC mocked
      // (Vite mode e2e-web; see apps/desktop/e2e-web/mock-ipc.ts).
      await app.open("/");

      // Act: open the fixture workspace through the same dev hook the bun
      // specs use (window.__DEV__.openFolder -> folder.openFolderPath).
      await browser.evaluate(async (root: string) => {
        const dev = (window as unknown as { __DEV__?: { openFolder: (p: string) => Promise<unknown> } }).__DEV__;
        if (!dev) throw new Error("__DEV__ helper not exposed");
        await dev.openFolder(root);
      }, FIXTURE_ROOT);

      // Assert: the tree lists notes.md; clicking it previews "Sample notes".
      const notes = screen.getByText("notes.md");
      await notes.waitFor();
      await expect(notes).toBeVisible();

      await notes.tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );
});
