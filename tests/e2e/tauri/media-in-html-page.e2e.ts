// MRK-168 — an `.html` page with an audio and a video, on Linux.
//
// WebKitGTK gives no address of the app to its player, so nothing plays there: the page
// has to say that by the events of its own elements, and the window has to go on. The
// types and the parts of a file, which macOS and Windows use, are in html_preview.rs.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openFolder } from "./support/tree.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PROJECT_ROOT = join(HERE, "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "media-in-page");

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      copyFileSync(join(HERE, "support/clip.webm"), join(root, "clip.webm"));
      writeFileSync(join(root, "page.html"), `<!doctype html><title>page</title><h1>A page with a video</h1>
        <video controls muted src="clip.webm"></video><audio controls src="clip.webm"></audio>
        <script>
          const say = (word) => top.postMessage({ media: word }, "*");
          for (const el of document.querySelectorAll("video, audio")) {
            for (const event of ["error", "loadeddata", "playing"]) el.addEventListener(event, () => say(el.localName + " " + event));
          }
          addEventListener("load", () => {
            say("loaded " + document.querySelectorAll("video, audio").length);
            document.querySelector("video")?.play?.().catch((error) => say("play " + error.name));
            setTimeout(() => say("goes on"), 3000);
          });
        </script>`);
      writeFileSync(join(root, "after.md"), "# After the page\n");
      await app.clearState();
      await tauri.evalJs(`(() => { window.__media = []; addEventListener("message", (event) => { if (event.data?.media) window.__media.push(event.data.media); }); })()`);
      await openFolder(tauri, root);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

describe("open-media-and-diagram-files: an .html page with a video (MRK-168)", () => {
  test(
    "open-media-and-diagram-files: the page with a video goes on, and so does the window",
    { platforms: ["tauri"] },
    async ({ root: _root, screen, tauri }) => {
      await screen.getByText("page.html", { exact: true }).tap();
      await screen.getByRole("tab", "Preview").tap();
      const said = async () => String(await tauri.evalJs("JSON.stringify(window.__media)"));
      await expect.poll(said, { timeout: 20_000 }).toContain("goes on");
      console.log("media in a page:", await said());
      await screen.getByText("after.md", { exact: true }).tap();
      await expect(screen.getByText("After the page", { exact: true })).toBeVisible();
    },
  );
});
