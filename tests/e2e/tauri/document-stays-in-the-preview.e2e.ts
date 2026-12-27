// MRK-292: a document from outside only shows its content. Nothing in it runs in
// the page of the app, when it opens or after a click, and no link or form puts
// another page in the place of the app. The scripts of the document below only
// write a name in a variable of the window, and no address leaves this computer.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "document-stays-in-the-preview");

const FILE = "aaa-from-outside.md";
const image = (name: string) => `<img src=x onerror=mrk292.push('${name}')>`;
const SOURCE = `# From outside

[An ordinary link](notes.md)

<svg width="200" height="30"><a><animate attributeName="href" values="javascript:mrk292.push('animated')" fill="freeze" dur="0.01s"/><text id="animated" y="20">Animated</text></a></svg>

<svg width="200" height="30"><a xlink:href="/away?svg"><text id="svg-link" y="20">Drawn link</text></a></svg>

<map name="m"><area id="area" shape="default" href="/away?area"></map>

<form action="/away?form"><button id="send">Send</button></form>

\`\`\`mermaid
---
config:
  fontFamily: "'\\\\3c/style\\\\3e\\\\3cimg src=x onerror=mrk292.push(1)\\\\3e'"
---
flowchart LR
A-->B
\`\`\`

\`\`\`mermaid
flowchart LR
A[${image("error")} --> {{
\`\`\`

<form style="animation:content-show .05s" onanimationstart="mrk292.push('field')"><input name="attributes"></form>

<form name="body" id="f"><p>a</p></form><button name="firstChild" form="f">${image("body")}</button>

<img name="createElement" alt="named image">

<div><a href="/away?around"><form id="g"><b id="in-form">In a form</b></form></a><p><input name="parentElement" form="g"></p></div>

<z-frame src="http://127.0.0.1:1" sandbox="allow-scripts allow-top-navigation">framed</z-frame>

<div><noscript><!--</noscript>${image("noscript")}--></noscript></div>

<form><math><mtext></form><form><mglyph><xmp></math>${image("xmp")}</xmp></form>
`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      writeFileSync(join(root, FILE), SOURCE);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText(FILE)).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface PageState {
  /** What the document ran. Null: this is not the page that opened it. */
  ran: string[] | null;
  address: string;
  title: string | null;
  drawn: boolean;
  /** The error of the second diagram. */
  error: string;
  /** What a document must not have on the screen. */
  foreign: number;
  /** The elements in the viewer of diagrams, or null when it is closed. */
  viewer: string[] | null;
  /** The text of the question on the screen. */
  question: string | null;
}

const ARTICLE = `Array.from(document.querySelectorAll('article.doc-body')).find((el) => el.getClientRects().length > 0)`;

const readPage = async (tauri: TauriFixtures["tauri"]): Promise<PageState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const article = ${ARTICLE};
          const viewer = document.querySelector('.diagram-viewer-transform');
          return JSON.stringify({
            ran: window.mrk292 ?? null,
            address: location.pathname + location.search,
            title: article?.querySelector('h1')?.textContent ?? null,
            drawn: !!article?.querySelector('.mermaid[data-processed] svg'),
            error: article?.querySelector('.mermaid-error')?.textContent ?? '',
            foreign: article?.querySelectorAll('form, z-frame, iframe, img[name]').length ?? -1,
            viewer: viewer ? Array.from(viewer.children, (el) => el.localName) : null,
            question: document.querySelector('[role="alertdialog"] p')?.textContent ?? null,
          });
        })()`,
      ),
    ),
  ) as PageState;

/** Clicks an element of the document as the browser does: with its default action. */
const clickInDocument = async (tauri: TauriFixtures["tauri"], selector: string): Promise<string> =>
  String(
    await tauri.evalJs(
      `(() => {
        const el = (${ARTICLE})?.querySelector(${JSON.stringify(selector)});
        if (!el) return 'missing';
        setTimeout(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })), 0);
        return 'clicked';
      })()`,
    ),
  );

describe("a document from outside (MRK-292)", () => {
  test(
    "preview-modes-and-find: it runs no script and never takes the place of the app, and its ordinary link works",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await tauri.evalJs(`(() => { window.mrk292 = []; return 'ready'; })()`);
      const { address } = await readPage(tauri);
      await screen.getByRole("navigation").getByText(FILE).doubleTap();
      await expect.poll(async () => (await readPage(tauri)).title, { timeout: 20_000 }).toBe("From outside");

      // Diagrams are drawn when they come near the screen.
      await tauri.evalJs(`(() => { (${ARTICLE})?.querySelectorAll('.mermaid')[1]?.scrollIntoView({ block: 'end' }); return 'ok'; })()`);
      await expect
        .poll(async () => { const { drawn, error } = await readPage(tauri); return drawn && error !== ""; }, { timeout: 30_000 })
        .toBe(true);
      const opened = await settled(() => readPage(tauri));
      expect(opened.ran).toEqual([]);
      expect(opened.foreign).toBe(0);
      expect(await tauri.evalJs(`typeof document.createElement`)).toBe("function");
      expect(opened.error).toContain(image("error"));

      // A link whose path leaves the open folder asks first (MRK-346); the others do nothing.
      const clicks: [selector: string, leadsTo: string | null][] = [
        ["#animated", null], ["#svg-link", "/away?svg"], ["#area", "/away?area"], ["#send", null], ["#in-form", "/away?around"],
      ];
      for (const [selector, leadsTo] of clicks) {
        expect(await clickInDocument(tauri, selector), selector).toBe("clicked");
        const after = await settled(() => readPage(tauri));
        expect({ ran: after.ran, address: after.address, title: after.title }, selector)
          .toEqual({ ran: [], address, title: "From outside" });
        expect(after.question?.split("\n")[1] ?? null, selector).toBe(leadsTo);
        if (leadsTo === null) continue;
        await screen.getByRole("alertdialog").getByRole("button", "Cancel").tap();
        await expect.poll(async () => (await readPage(tauri)).question, { timeout: 10_000 }).toBe(null);
        expect((await readPage(tauri)).title, selector).toBe("From outside");
      }

      expect(await clickInDocument(tauri, ".mermaid[data-processed] svg")).toBe("clicked");
      await expect.poll(async () => (await readPage(tauri)).viewer, { timeout: 10_000 }).toEqual(["style", "svg"]);
      expect((await settled(() => readPage(tauri))).ran).toEqual([]);
      await tauri.evalJs(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return 'closed'; })()`);
      await expect.poll(async () => (await readPage(tauri)).viewer).toBe(null);

      await screen.getByRole("link", "An ordinary link").tap();
      await expect(screen.getByRole("heading", "Sample notes")).toBeVisible();
      expect((await readPage(tauri)).ran).toEqual([]);
    },
  );
});
