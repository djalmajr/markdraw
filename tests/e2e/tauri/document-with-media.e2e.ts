// MRK-156 — a document with audio or video must not end the app on a Linux
// without the GStreamer media plugins.
//
// WebKitGTK aborted the web process as soon as it built a media player there,
// so the whole window died and every later call to the page timed out. The app
// now turns media off on such a machine and the preview says why
// (apps/desktop/src-tauri/src/media_guard.rs). The app itself tells this test
// which case it runs in, so the test passes with and without the plugins.
// `new Audio(url)` in a script ignores WebKit's media setting, so there the app
// also puts its own `Audio` in every frame. The pages below use it.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const DOCUMENTS = [
  {
    file: "adoc-video.adoc",
    title: "Adoc video",
    source: "= Adoc video\n\nvideo::clip.webm[]\n\nafter adoc video\n",
  },
  {
    file: "adoc-audio.adoc",
    title: "Adoc audio",
    source: "= Adoc audio\n\naudio::tone.wav[]\n\nafter adoc audio\n",
  },
  {
    file: "md-video.md",
    title: "Md video",
    source:
      '# Md video\n\n<video src="clip.webm" controls></video>\n\nafter md video\n',
  },
  {
    file: "md-audio.md",
    title: "Md audio",
    source:
      '# Md audio\n\n<audio src="tone.wav" controls></audio>\n\nafter md audio\n',
  },
] as const;

const PAGE = "media-page.html";
const PAGE_SOURCE =
  '<!doctype html><h1>Media page</h1><video src="clip.webm" controls></video><script>const media = document.createElement("video"); media.src = "clip.webm"; document.body.append(media)</script>\n';

/** Plays a sound that cannot play, then writes `text` and tells the app page. */
const soundScript = (text: string) =>
  `<p id="out"></p><script>const sound = new Audio("clip.wav"); sound.play().catch(() => {}).then(() => { out.textContent = ${JSON.stringify(text)}; top.postMessage({ mrk156: out.textContent }, "*"); });</script>`;
const SOUND_PAGES = [
  {
    file: "sound-page.html",
    where: "in its own script",
    source: `<!doctype html><h1>Sound page</h1>${soundScript("page goes on")}`,
    text: "page goes on",
  },
  {
    file: "sound-srcdoc.html",
    where: "in an iframe with srcdoc",
    source: `<!doctype html><h1>Sound srcdoc</h1><iframe srcdoc="${soundScript("srcdoc goes on").replaceAll('"', "&quot;")}"></iframe>`,
    text: "srcdoc goes on",
  },
  {
    file: "sound-frame.html",
    where: "in an iframe with a file of the folder",
    source: `<!doctype html><h1>Sound frame</h1><iframe src="sound-inner.html"></iframe>`,
    text: "file goes on",
  },
] as const;
const SOUND_INNER = `<!doctype html>${soundScript("file goes on")}`;

const NOTICE = /missing the GStreamer media plugins.*gst-plugins-good \(Arch\)/;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "e2e",
      `mrk156-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    for (const { file, source } of DOCUMENTS)
      writeFileSync(join(root, file), source);
    writeFileSync(join(root, PAGE), PAGE_SOURCE);
    for (const { file, source } of SOUND_PAGES)
      writeFileSync(join(root, file), source);
    writeFileSync(join(root, "sound-inner.html"), SOUND_INNER);
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** What the app said about this machine before its page loaded. */
const readMediaOff = async (tauri: TauriFixtures["tauri"]): Promise<boolean> =>
  String(
    await tauri.evalJs(`String(window.__MARKDRAW_MEDIA_OFF__ === true)`),
  ) === "true";

interface ArticleState {
  title: string | null;
  paragraphs: string[];
  notes: string[];
  media: number;
  play: number;
}

/** The article on screen. A dead page makes this call fail. */
const readArticle = async (
  tauri: TauriFixtures["tauri"],
): Promise<ArticleState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const article = Array.from(document.querySelectorAll('article.doc-body')).find((el) => el.getClientRects().length > 0);
          const texts = (selector) => Array.from(article?.querySelectorAll(selector) ?? []).map((el) => el.textContent.trim()).filter(Boolean);
          return JSON.stringify({
            title: article?.querySelector('h1')?.textContent ?? null,
            paragraphs: texts('p'),
            notes: texts('[role="note"]'),
            media: article?.querySelectorAll('audio, video').length ?? 0,
            play: article?.querySelectorAll('[data-media-play]').length ?? 0,
          });
        })()`,
      ),
    ),
  ) as ArticleState;

/** The document is whole, and stays so past the moment the page used to die. */
const expectDocument = async (
  tauri: TauriFixtures["tauri"],
  { title }: (typeof DOCUMENTS)[number],
  mediaOff: boolean,
) => {
  await expect
    .poll(async () => (await readArticle(tauri)).title, { timeout: 20_000 })
    .toBe(title);
  const article = await settled(() => readArticle(tauri));
  expect(article.title).toBe(title);
  expect(article.paragraphs).toContain(`after ${title.toLowerCase()}`);
  // On Linux a button waits for the person in the place of the player (MRK-168).
  const waits = process.platform === "linux";
  expect([article.media, article.play]).toEqual(mediaOff ? [0, 0] : waits ? [0, 1] : [1, 0]);
  expect(article.notes).toHaveLength(mediaOff ? 1 : 0);
  if (mediaOff) expect(article.notes[0]).toMatch(NOTICE);
};

describe("document with media (MRK-156)", () => {
  for (const document of DOCUMENTS) {
    test(
      `open-media-and-diagram-files: ${document.file} opens, the page keeps answering and a reload brings the tab back`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        const mediaOff = await readMediaOff(tauri);
        const nav = screen.getByRole("navigation");
        await nav.getByText(document.file).doubleTap();
        await expectDocument(tauri, document, mediaOff);

        // The session comes back with the same tab, as on the next start.
        await tauri.evalJs(
          `window.__mrk156BeforeReload = true; setTimeout(() => location.reload(), 0); 'reloading'`,
        );
        await expect
          .poll(
            async () => {
              try {
                return String(
                  await tauri.evalJs(
                    `String(window.__mrk156BeforeReload !== true && typeof window.__DEV__ === 'object')`,
                  ),
                );
              } catch {
                return "loading";
              }
            },
            { timeout: 20_000 },
          )
          .toBe("true");
        expect(await readMediaOff(tauri)).toBe(mediaOff);
        await expectDocument(tauri, document, mediaOff);

        // The app still works: another document opens.
        await nav.getByText("notes.md").doubleTap();
        await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      },
    );
  }

  test(
    "open-media-and-diagram-files: a page with a video in its markup and another made by its script opens in the HTML preview",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const nav = screen.getByRole("navigation");
      await nav.getByText(PAGE).doubleTap();
      const frame = () =>
        tauri.evalJs(
          `(() => document.querySelector('iframe.html-preview-frame')?.getAttribute('src') ?? '')()`,
        );
      await expect
        .poll(async () => String(await frame()), { timeout: 20_000 })
        .toContain(PAGE);
      expect(String(await settled(frame))).toContain(PAGE);

      await nav.getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );

  for (const { file, where, text } of SOUND_PAGES) {
    test(
      `open-media-and-diagram-files: a page that calls new Audio(url) ${where} opens, goes on and the app keeps answering`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        await tauri.evalJs(
          `window.__mrk156Texts = []; window.addEventListener('message', (event) => { if (event.data?.mrk156) window.__mrk156Texts.push(event.data.mrk156); }); 'listening'`,
        );
        const texts = async () =>
          String(await tauri.evalJs(`window.__mrk156Texts.join('|')`));
        const nav = screen.getByRole("navigation");
        await nav.getByText(file).doubleTap();
        await expect.poll(texts, { timeout: 20_000 }).toContain(text);
        expect(await settled(texts)).toContain(text);

        await nav.getByText("notes.md").doubleTap();
        await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      },
    );
  }

  test(
    "open-media-and-diagram-files: audio and video elements made by script do not end the page",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await tauri.evalJs(
        `(() => {
          for (const tag of ['audio', 'video']) {
            const media = document.createElement(tag);
            media.src = 'tone.wav';
            media.load?.();
          }
          return 'made';
        })()`,
      );
      expect(
        await settled(async () =>
          String(await tauri.evalJs(`String(1 + 1)`)),
        ),
      ).toBe("2");
      await screen.getByRole("navigation").getByText("notes.md").doubleTap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
    },
  );
});
