// MRK-290: the elements of a document act only on that document. The page of a
// real browser decides here what a label presses and what covers the app.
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
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "document-acts-on-itself");

const FILE = "aaa-on-itself.md";
const SOURCE = `# On itself

<p><label id="own-label" for="agree">Agree</label> <input type="checkbox" id="agree"></p>

<p><label id="other-label" for="root">Other</label></p>

<p><button id="opens" popovertarget="card">Open</button></p>

<div id="card" popover>The card</div>

[To the part](#cl-1)

<h2 id="cl-1">The part</h2>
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

const ARTICLE = `Array.from(document.querySelectorAll('article.doc-body')).find((el) => el.getClientRects().length > 0)`;

interface PageState {
  title: string | null;
  checked: boolean | null;
  /** The text of the card is on the screen, in its place in the document. */
  cardShown: boolean;
  /** What the browser shows above the whole app. */
  above: number;
  /** What the labels name outside the document. */
  named: number;
}

const readPage = async (tauri: TauriFixtures["tauri"]): Promise<PageState> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => {
          const article = ${ARTICLE};
          const card = article?.querySelector('#card');
          return JSON.stringify({
            title: article?.querySelector('h1')?.textContent ?? null,
            checked: article?.querySelector('#agree')?.checked ?? null,
            cardShown: !!card && card.getClientRects().length > 0,
            above: article?.querySelectorAll(':popover-open, :modal').length ?? -1,
            named: Array.from(article?.querySelectorAll('label') ?? []).filter((label) => label.control && !article.contains(label.control)).length,
          });
        })()`,
      ),
    ),
  ) as PageState;

describe("a document beside the controls of the app (MRK-290)", () => {
  test(
    "preview-modes-and-find: its labels, buttons and links act only on it",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText(FILE).doubleTap();
      await expect.poll(async () => (await readPage(tauri)).title, { timeout: 20_000 }).toBe("On itself");
      const opened = { title: "On itself", checked: false, cardShown: true, above: 0, named: 0 };
      expect(await settled(() => readPage(tauri))).toEqual(opened);

      const click = async (selector: string) => {
        expect(await tauri.evalJs(`(() => { const el = (${ARTICLE})?.querySelector(${JSON.stringify(selector)}); el?.click(); return el ? 'clicked' : 'missing'; })()`), selector).toBe("clicked");
        return settled(() => readPage(tauri));
      };
      expect(await click("#own-label")).toEqual({ ...opened, checked: true });
      expect(await click("#other-label")).toEqual({ ...opened, checked: true });
      expect(await click("#opens")).toEqual({ ...opened, checked: true });

      // The link of a heading works, whatever the heading is called.
      const target = `(() => { const el = (${ARTICLE})?.querySelector('a[href^="#"]'); const id = decodeURIComponent(el?.getAttribute('href')?.slice(1) ?? ''); return (${ARTICLE})?.querySelector('[id="' + CSS.escape(id) + '"]')?.textContent ?? 'missing'; })()`;
      expect(await tauri.evalJs(target)).toBe("The part");
    },
  );
});
