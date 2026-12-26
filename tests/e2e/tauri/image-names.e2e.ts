// MRK-320: an image whose name has a space, an accent, parentheses, `%`, `#` or
// `&` is found in Markdown, in HTML inside it and in AsciiDoc, and it starts at
// the document that shows it, also in the pane without focus.
//
// On Windows the picture itself is proved. On Linux and macOS it is not: the
// workspace is in `.tmp`, and there the app refuses a file in a folder that starts
// with a dot. Besides, the page of a development build is `http:`, where WebKitGTK
// shows no picture from `asset:` (window-policy.e2e.ts). So there this asserts the
// address that was asked for, and that it names a file that is there.
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "image-names");

/** What the document has, and the file that it is. */
const MARKDOWN = [
  ["![a](foto%20de%20teste.png)", "foto de teste.png"],
  ["![a](<foto de teste.png>)", "foto de teste.png"],
  ["![a](gráfico.png)", "gráfico.png"],
  ["![a](<foto (1).png>)", "foto (1).png"],
  ["![a](<foto 100%.png>)", "foto 100%.png"],
  ["![a](<50%desconto natal.png>)", "50%desconto natal.png"],
  ["![a](a%23b.png)", "a#b.png"],
  ["![a](a&b.png)", "a&b.png"],
  ["![a](a+b.png)", "a+b.png"],
  ["![a](a%2520b.png)", "a%20b.png"],
  ["![a](<fotos da viagem/praia.png>)", "fotos da viagem/praia.png"],
  ['<img src="foto de teste.png">', "foto de teste.png"],
  ['<img src="gr%c3%a1fico.png">', "gráfico.png"],
] as const;
const ASCIIDOC = [
  ["image::foto de teste.png[]", "foto de teste.png"],
  ["Veja image:foto de teste.png[] aqui.", "foto de teste.png"],
  ["image::gráfico.png[]", "gráfico.png"],
  ["image::foto (1).png[]", "foto (1).png"],
  ["image::foto 100%.png[]", "foto 100%.png"],
  ["image::50%desconto natal.png[]", "50%desconto natal.png"],
  ["image::a%23b.png[]", "a#b.png"],
  ["Veja image:a&b.png[] aqui.", "a&b.png"],
  ["image::fotos da viagem/praia.png[]", "fotos da viagem/praia.png"],
] as const;
const lines = (cases: readonly (readonly [string, string])[]) => cases.map(([written]) => written).join("\n\n");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      for (const folder of ["fotos da viagem", "lado um", "lado dois"]) mkdirSync(join(root, folder));
      const pictures = [...MARKDOWN, ...ASCIIDOC].map(([, name]) => name);
      for (const name of new Set([...pictures, "lado um/foto um.png", "lado dois/foto dois.png"])) {
        copyFileSync(join(SAMPLE, "media/sample.png"), join(root, name));
      }
      writeFileSync(join(root, "nomes.md"), `# Nomes em Markdown\n\n${lines(MARKDOWN)}\n`);
      writeFileSync(join(root, "nomes.adoc"), `= Nomes em AsciiDoc\n\n${lines(ASCIIDOC)}\n`);
      writeFileSync(join(root, "lado um/esquerda.md"), "# Esquerda\n\n![a](<foto um.png>)\n");
      writeFileSync(join(root, "lado dois/direita.md"), "# Direita\n\n![a](<foto dois.png>)\n");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("nomes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

interface Shown {
  title: string | null;
  addresses: string[];
}

/** The document on the screen in a pane, and the addresses of its images. */
const shown = async (tauri: Tauri, pane = 0): Promise<Shown> =>
  JSON.parse(String(await tauri.evalJs(
    `(() => {
      const article = Array.from(document.querySelectorAll('[data-pane-index="${pane}"] article.doc-body')).find((el) => el.getClientRects().length > 0);
      return JSON.stringify({
        title: article?.querySelector('h1')?.textContent ?? null,
        addresses: Array.from(article?.querySelectorAll('img') ?? [], (image) => image.src),
      });
    })()`,
  ))) as Shown;
/** The addresses of the pictures that are not on the screen, where the app can show them. */
const notDrawn = async (tauri: Tauri, pane = 0): Promise<string[]> =>
  JSON.parse(String(await tauri.evalJs(
    `(() => JSON.stringify(Array.from(document.querySelectorAll('[data-pane-index="${pane}"] article.doc-body img'))
      .filter((image) => image.src.startsWith('http:') && !(image.complete && image.naturalWidth > 0)).map((image) => image.src)))()`,
  ))) as string[];
const titleIn = async (tauri: Tauri, pane = 0) => (await shown(tauri, pane)).title;

/** The file that an address of the app names. An address of another kind fails. */
const fileOf = (address: string): string => {
  const { host, pathname, protocol } = new URL(address);
  expect([protocol, host]).toEqual(protocol === "asset:" ? ["asset:", "localhost"] : ["http:", "asset.page.localhost"]);
  return resolve(decodeURIComponent(pathname.slice(1)));
};

const expectFiles = (addresses: string[], root: string, names: readonly string[]) => {
  const files = addresses.map(fileOf);
  expect(files).toEqual(names.map((name) => resolve(root, name)));
  expect(files.filter((file) => !existsSync(file))).toEqual([]);
};

describe("images whose name has a space or an accent (MRK-320)", () => {
  for (const { file, title, cases } of [
    { file: "nomes.md", title: "Nomes em Markdown", cases: MARKDOWN },
    { file: "nomes.adoc", title: "Nomes em AsciiDoc", cases: ASCIIDOC },
  ]) {
    test(
      `open-media-and-diagram-files: every image of ${file} is asked for by the name of its file, also after typing and on the viewer`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        await screen.getByRole("navigation").getByText(file).doubleTap();
        await expect.poll(() => titleIn(tauri), { timeout: 20_000 }).toBe(title);
        const before = await settled(() => shown(tauri));
        expectFiles(before.addresses, wsRoot, cases.map(([, name]) => name));
        await expect.poll(() => notDrawn(tauri), { timeout: 10_000 }).toEqual([]);

        // The document is drawn again while the person types.
        await screen.getByRole("banner").getByRole("tab", "Edit & Preview", { exact: true }).tap();
        await expect
          .poll(() => tauri.evalJs(`(() => String(!!document.querySelector('[data-pane-index="0"] .cm-line')))()`), { timeout: 10_000 })
          .toBe("true");
        expect(await tauri.evalJs(`(() => {
          const line = Array.from(document.querySelectorAll('[data-pane-index="0"] .cm-line')).find((el) => el.textContent.includes(${JSON.stringify(title)}));
          document.querySelector('[data-pane-index="0"] .cm-content').focus();
          getSelection().selectAllChildren(line);
          getSelection().collapseToEnd();
          return document.execCommand('insertText', false, ' de novo');
        })()`)).toBe(true);
        await expect.poll(() => titleIn(tauri), { timeout: 10_000 }).toBe(`${title} de novo`);
        expect((await settled(() => shown(tauri))).addresses).toEqual(before.addresses);

        // The menu of the first image, and the image alone on the whole window.
        await tauri.evalJs(`(() => { document.querySelector('[data-pane-index="0"] article.doc-body img').click(); return 'clicked'; })()`);
        await screen.getByRole("button", "Zoom (open viewer)").tap();
        await expect
          .poll(() => tauri.evalJs(`(() => document.querySelector('[role="dialog"] img.image-lightbox-img')?.src ?? null)()`), { timeout: 10_000 })
          .toBe(before.addresses[0]!);
      },
    );
  }

  test(
    "open-media-and-diagram-files: the document of the pane without focus keeps its images when its file changes on the disk",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const nav = screen.getByRole("navigation");
      await nav.getByText("lado um").doubleTap();
      await nav.getByText("esquerda.md").doubleTap();
      await expect.poll(() => titleIn(tauri, 0), { timeout: 20_000 }).toBe("Esquerda");
      await screen.getByRole("button", /split editor/i).tap();
      await nav.getByText("lado dois").doubleTap();
      await nav.getByText("direita.md").doubleTap();
      await expect.poll(() => titleIn(tauri, 1), { timeout: 20_000 }).toBe("Direita");
      expect(await titleIn(tauri, 0)).toBe("Esquerda");

      writeFileSync(join(wsRoot, "lado um/esquerda.md"), "# Esquerda mudou\n\n![a](<foto um.png>)\n");
      await expect.poll(() => titleIn(tauri, 0), { timeout: 20_000 }).toBe("Esquerda mudou");
      // The other pane still has the focus: that is the case.
      expect(await tauri.evalJs(`(() => document.querySelector('.pane-view-active')?.getAttribute('data-pane-index') ?? null)()`)).toBe("1");
      expectFiles((await settled(() => shown(tauri, 0))).addresses, wsRoot, ["lado um/foto um.png"]);
      expectFiles((await shown(tauri, 1)).addresses, wsRoot, ["lado dois/foto dois.png"]);
      await expect.poll(() => notDrawn(tauri, 0), { timeout: 10_000 }).toEqual([]);
    },
  );
});
