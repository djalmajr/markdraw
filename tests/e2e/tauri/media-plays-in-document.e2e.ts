// MRK-168 — an audio or a video beside the document plays in the preview.
//
// Only the real app has the engine, its player and the read of the folder together.
// The cases of the button, the files kept and the races are in
// packages/ui/src/lib/document-media.vtest.ts and preview-media.vtest.tsx. On a
// Linux without the GStreamer plugins the document shows the notice of
// document-with-media.e2e.ts, and there is nothing to play.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { openFolder } from "./support/tree.ts";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PROJECT_ROOT = join(HERE, "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "media-plays");
const CLIP = join(HERE, "support/clip.webm");

/** Twenty seconds of silence. */
function silence(): Buffer {
  const rate = 8_000;
  const data = Buffer.alloc(rate * 20, 128);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "tone.wav"), silence());
      copyFileSync(CLIP, join(root, "clip.webm"));
      copyFileSync(join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace/media/sample.png"), join(root, "cover.png"));
      writeFileSync(join(root, "broken.mp4"), "not a video");
      writeFileSync(join(root, "media.adoc"), "= Media\n\naudio::tone.wav[]\n\nvideo::clip.webm[poster=cover.png,width=320]\n\nvideo::broken.mp4[]\n\nthe end\n");
      await app.clearState();
      await openFolder(tauri, root);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Player { time: number; paused: boolean; width: number; same: boolean }
const player = async (tauri: Tauri, tag: "audio" | "video"): Promise<Player | null> =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const el = document.querySelector('[data-pane-index="0"] article.doc-body ${tag}');
    return JSON.stringify(el && { time: el.currentTime, paused: el.paused, width: el.videoWidth ?? 0, same: el === window.__player });
  })()`))) as Player | null;
const plays = (tauri: Tauri, tag: "audio" | "video") =>
  expect.poll(async () => { const now = await player(tauri, tag); return now !== null && !now.paused && now.time > 0.2; }, { timeout: 15_000 }).toBe(true);

describe("open-media-and-diagram-files: an audio and a video of the folder play in the document (MRK-168)", () => {
  test(
    "open-media-and-diagram-files: a sound goes on while the person types, a video plays, and a file that cannot play says so",
    { platforms: ["tauri"] },
    async ({ root, screen, tauri }) => {
      await screen.getByRole("navigation").getByText("media.adoc", { exact: true }).doubleTap();
      await expect(screen.getByRole("heading", "Media")).toBeVisible();
      if (String(await tauri.evalJs("String(window.__MARKDRAW_MEDIA_OFF__ === true)")) === "true") {
        expect(await player(tauri, "audio")).toBeNull();
        await expect(screen.getByRole("button", "Play tone.wav")).toBeHidden();
        return;
      }
      const linux = String(await tauri.evalJs("navigator.platform")).startsWith("Linux");
      await screen.getByRole("banner").getByRole("tab", "Edit & Preview", { exact: true }).tap();

      // Linux reads nothing before the press; the other systems show the player.
      if (linux) {
        expect(await player(tauri, "audio")).toBeNull();
        await screen.getByRole("button", "Play tone.wav").tap();
      } else {
        await tauri.evalJs(`(() => { void document.querySelector('[data-pane-index="0"] article.doc-body audio').play(); return 'asked'; })()`);
      }
      await plays(tauri, "audio");

      const before = (await player(tauri, "audio"))!;
      await tauri.evalJs(`(async () => {
        window.__player = document.querySelector('[data-pane-index="0"] article.doc-body audio');
        const content = document.querySelector('[data-pane-index="0"] .cm-content');
        const line = [...content.querySelectorAll('.cm-line')].at(-1);
        content.focus();
        getSelection().collapse(line, line.childNodes.length);
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!document.execCommand('insertText', false, 'typed while it plays')) throw new Error('nothing was typed');
        return 'typed';
      })()`);
      await expect(screen.getByRole("article").getByText("the end typed while it plays")).toBeVisible();
      const after = (await player(tauri, "audio"))!;
      expect([after.same, after.paused, after.time >= before.time]).toEqual([true, false, true]);

      if (linux) {
        const cover = async () => JSON.parse(String(await tauri.evalJs(`(() => {
          const img = document.querySelector('[data-pane-index="0"] .doc-media-poster > img');
          const column = img?.closest('.doc-media').parentElement.getBoundingClientRect().width;
          return JSON.stringify(img && { shown: img.naturalWidth > 0, fits: Math.abs(img.getBoundingClientRect().width - Math.min(320, column)) < 1 });
        })()`)));
        // As large as the document says, up to the column.
        await expect.poll(cover).toEqual({ shown: true, fits: true });
        await screen.getByRole("button", "Play clip.webm").tap();
        await plays(tauri, "video");
        expect((await player(tauri, "video"))!.width).toBe(160);
        await screen.getByRole("button", "Play broken.mp4").tap();
      }
      const refusal = screen.getByRole("article").getByText("“broken.mp4” cannot be played here.");
      await expect(refusal).toBeVisible();
      await expect(screen.getByRole("article").getByRole("button", "Open in default app")).toBeVisible();

      // The file that another program puts right has its chance again.
      copyFileSync(CLIP, join(root, "broken.mp4"));
      await expect(refusal).toBeHidden();
    },
  );
});
