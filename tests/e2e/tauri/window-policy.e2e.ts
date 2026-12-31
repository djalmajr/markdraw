// MRK-290: the window of the app has a content policy (`csp` and `devCsp` of
// `apps/desktop/src-tauri/tauri.conf.json`). What is outside it is refused by the
// engine, and every kind of document still draws. Nothing here leaves this
// computer: the outside address is a closed port of it, and the image by address
// comes from a server of the test.
//
// The window of a development build is served by Vite, not by Tauri, so the
// policy is only there when Vite sends it. The first test says so when it is not.
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { WITH_FRAME } from "./support/drawing.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "window-policy");
const IMAGE = readFileSync(join(SAMPLE, "media/sample.png"));

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

const markdown = (port: number) => `# Kinds in Markdown

Inline $a^2+b^2$ math.

\`\`\`ts
const answer = 42;
\`\`\`

\`\`\`mermaid
graph LR
A --> B
\`\`\`

![by file](picture.png)

![by address](http://127.0.0.1:${port}/picture.png)
`;

const ADOC = `= Kinds in AsciiDoc

Body with _emphasis_.

image::picture.png[]
`;

/** A page of the person: its own script runs, and says so to the app. */
const PAGE = `<!doctype html><h1>Page</h1><p id="out"></p><script>out.textContent = "script ran"; top.postMessage({ mrk290: out.textContent }, "*");</script>\n`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const pictures = createServer((_request, response) => response.writeHead(200, { "Content-Type": "image/png" }).end(IMAGE));
    const port = await listen(pictures);
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      copyFileSync(join(SAMPLE, "media/sample.png"), join(root, "picture.png"));
      copyFileSync(join(SAMPLE, "media/sample.pdf"), join(root, "kinds.pdf"));
      copyFileSync(join(SAMPLE, "diagramas/arquitetura/sketch.excalidraw"), join(root, "kinds.excalidraw"));
      writeFileSync(join(root, "kinds.md"), markdown(port));
      writeFileSync(join(root, "kinds.adoc"), ADOC);
      writeFileSync(join(root, "kinds.html"), PAGE);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("kinds.md")).toBeVisible();
      await use(root);
    } finally {
      await close(pictures);
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Refusal {
  directive: string;
  address: string;
  enforced: boolean;
}

/** Keeps what the policy refuses in the window from now on, and what pages say. */
const watch = (tauri: Tauri) =>
  tauri.evalJs(
    `(() => {
      window.mrk290 = [];
      window.mrk290Pages = [];
      document.addEventListener('securitypolicyviolation', (event) => window.mrk290.push({ directive: event.effectiveDirective, address: event.blockedURI, enforced: event.disposition === 'enforce' }));
      window.addEventListener('message', (event) => { if (event.data?.mrk290) window.mrk290Pages.push(event.data.mrk290); });
      return 'watching';
    })()`,
  );

const refusals = async (tauri: Tauri): Promise<Refusal[]> =>
  JSON.parse(String(await tauri.evalJs(`(() => JSON.stringify(window.mrk290))()`))) as Refusal[];

const ask = async (tauri: Tauri, code: string): Promise<string> =>
  String(await tauri.evalJs(`(() => { ${code} })()`));

const ARTICLE = `Array.from(document.querySelectorAll('article.doc-body')).find((el) => el.getClientRects().length > 0)`;

describe("the content policy of the window (MRK-290)", () => {
  test(
    "open-media-and-diagram-files: a script, a request and a frame of an outside address are refused before the network",
    { platforms: ["tauri"] },
    async ({ tauri, wsRoot }) => {
      void wsRoot;
      const server = createServer();
      const port = await listen(server);
      await close(server);
      const outside = `http://127.0.0.1:${port}`;

      await watch(tauri);
      // The image is the control: the policy allows it, so it is no refusal.
      await ask(
        tauri,
        `const add = (tag, address) => { const el = document.createElement(tag); el.src = address; el.dataset.mrk290 = ''; document.body.append(el); };
        add('script', ${JSON.stringify(`${outside}/script.js`)});
        add('iframe', ${JSON.stringify(`${outside}/frame`)});
        add('img', ${JSON.stringify(`${outside}/image.png`)});
        window.mrk290Request = 'waiting';
        fetch(${JSON.stringify(`${outside}/request`)}).then(() => { window.mrk290Request = 'answered'; }, () => { window.mrk290Request = 'refused'; });
        const inline = document.createElement('script');
        inline.dataset.mrk290 = '';
        inline.textContent = 'window.mrk290Inline = true';
        document.body.append(inline);
        return 'asked';`,
      );
      try {
        await expect
          .poll(async () => (await refusals(tauri)).length, {
            timeout: 20_000,
            message: "nothing was refused: the window has no policy (does Vite send `devCsp`?)",
          })
          .toBeGreaterThanOrEqual(4);
        const refused = await settled(() => refusals(tauri));
        expect(refused.every((one) => one.enforced)).toBe(true);
        expect(refused.map((one) => one.directive.replace(/-elem$/, "")).sort()).toEqual(["connect-src", "frame-src", "script-src", "script-src"]);
        // An engine can report the origin alone, or the whole address.
        for (const directive of ["connect-src", "frame-src"]) {
          expect(refused.find((one) => one.directive === directive)?.address).toContain(outside);
        }
        expect(refused.filter((one) => one.address.startsWith(outside))).toHaveLength(3);
        expect(await ask(tauri, `return window.mrk290Request`)).toBe("refused");
        expect(await ask(tauri, `return String(window.mrk290Inline)`)).toBe("undefined");
      } finally {
        await ask(tauri, `document.querySelectorAll('[data-mrk290]').forEach((el) => el.remove()); return 'removed'`);
      }
    },
  );

  test(
    "open-media-and-diagram-files: every kind of document still draws, and the policy refuses nothing in the page of the window",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await watch(tauri);
      const nav = screen.getByRole("navigation");

      // This folder is under `.tmp`, so its pictures are read and shown from `blob:`.
      // Other folders use the address of the app. The page of a development build is
      // `http:`, where WebKitGTK shows no picture from `asset:`, with a policy or without
      // one: that address is only asked for, and the refusals at the end tell the policy.
      await ask(
        tauri,
        `const protocol = navigator.platform.startsWith('Win') ? 'asset.page' : 'asset';
        new Image().src = window.__TAURI_INTERNALS__.convertFileSrc(${JSON.stringify(join(wsRoot, "picture.png"))}, protocol);
        return 'asked';`,
      );
      await nav.getByText("kinds.md").doubleTap();
      const readMarkdown = () =>
        ask(
          tauri,
          `const article = ${ARTICLE};
          return JSON.stringify({
            title: article?.querySelector('h1')?.textContent ?? null,
            diagram: !!article?.querySelector('.mermaid svg'),
            math: !!article?.querySelector('.katex'),
            code: (article?.querySelectorAll('pre code span').length ?? 0) > 0,
            images: Array.from(article?.querySelectorAll('img') ?? [], (image) => image.complete && image.naturalWidth > 0),
          });`,
        );
      await expect
        .poll(readMarkdown, { timeout: 30_000 })
        .toBe(JSON.stringify({ title: "Kinds in Markdown", diagram: true, math: true, code: true, images: [true, true] }));

      await nav.getByText("kinds.adoc").doubleTap();
      await expect
        .poll(
          () =>
            ask(
              tauri,
              `const article = ${ARTICLE};
              return JSON.stringify([article?.querySelector('h1')?.textContent, article?.querySelector('em')?.textContent, (article?.querySelector('img')?.naturalWidth ?? 0) > 0]);`,
            ),
          { timeout: 20_000 },
        )
        .toBe(JSON.stringify(["Kinds in AsciiDoc", "emphasis", true]));

      await nav.getByText("picture.png").doubleTap();
      await expect
        .poll(() => ask(tauri, `return String(Array.from(document.querySelectorAll('.media-viewer img')).some((image) => image.naturalWidth > 0))`), { timeout: 20_000 })
        .toBe("true");

      await nav.getByText("kinds.pdf").doubleTap();
      await expect
        .poll(
          () =>
            ask(
              tauri,
              `const canvas = document.querySelector('.media-viewer canvas.media-pdf-page');
              if (!canvas?.width) return 'no page';
              const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
              for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i] < 128) return 'text';
              return 'blank';`,
            ),
          { timeout: 30_000 },
        )
        .toBe("text");

      await nav.getByText("kinds.html").doubleTap();
      // The policy of the app is not of this page: its own script runs.
      await expect.poll(() => ask(tauri, `return window.mrk290Pages.join()`), { timeout: 20_000 }).toContain("script ran");

      await nav.getByText("kinds.excalidraw").doubleTap();
      await expect
        .poll(() => ask(tauri, `${WITH_FRAME} return String(!!frame?.contentDocument.querySelector('canvas.interactive'))`), { timeout: 30_000 })
        .toBe("true");

      expect(await settled(() => refusals(tauri))).toEqual([]);
    },
  );
});
