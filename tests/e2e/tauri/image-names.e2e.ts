// MRK-320: an image whose name has a space, an accent, parentheses, `%`, `#` or
// `&` is found in Markdown, in HTML inside it and in AsciiDoc, and it starts at
// the document that shows it, also in the pane without focus.
//
// Each picture has its own width, so the one on the screen tells which file it is.
// The workspace is in `.tmp`, a folder that starts with a dot: on Linux and macOS
// the app reads those pictures by a command, and on Windows by their address.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { picture } from "./support/picture.ts";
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
const NAMES = [...new Set([...MARKDOWN, ...ASCIIDOC].map(([, name]) => name)), "lado um/foto um.png", "lado dois/foto dois.png"];
const widthOf = (name: string) => 20 + NAMES.indexOf(name);
const lines = (cases: readonly (readonly [string, string])[]) => cases.map(([written]) => written).join("\n\n");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      cpSync(SAMPLE, root, { recursive: true });
      for (const folder of ["fotos da viagem", "lado um", "lado dois"]) mkdirSync(join(root, folder));
      for (const name of NAMES) writeFileSync(join(root, name), picture(widthOf(name)));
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
  /** Zero for one that is not drawn. */
  widths: number[];
}

/** The document on the screen in a pane, and its images. */
const shown = async (tauri: Tauri, pane = 0): Promise<Shown> =>
  JSON.parse(String(await tauri.evalJs(
    `(() => {
      const article = Array.from(document.querySelectorAll('[data-pane-index="${pane}"] article.doc-body')).find((el) => el.getClientRects().length > 0);
      return JSON.stringify({
        title: article?.querySelector('h1')?.textContent ?? null,
        addresses: Array.from(article?.querySelectorAll('img') ?? [], (image) => image.src),
        widths: Array.from(article?.querySelectorAll('img') ?? [], (image) => image.complete ? image.naturalWidth : 0),
      });
    })()`,
  ))) as Shown;
const titleIn = async (tauri: Tauri, pane = 0) => (await shown(tauri, pane)).title;

const expectFiles = async (tauri: Tauri, names: readonly string[], pane = 0) => {
  await expect.poll(async () => (await shown(tauri, pane)).widths, { timeout: 10_000 }).toEqual(names.map(widthOf));
};

describe("images whose name has a space or an accent (MRK-320)", () => {
  for (const { file, title, cases } of [
    { file: "nomes.md", title: "Nomes em Markdown", cases: MARKDOWN },
    { file: "nomes.adoc", title: "Nomes em AsciiDoc", cases: ASCIIDOC },
  ]) {
    test(
      `open-media-and-diagram-files: every image of ${file} is the one of its name, also after typing and on the viewer`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        await screen.getByRole("navigation").getByText(file).doubleTap();
        await expect.poll(() => titleIn(tauri), { timeout: 20_000 }).toBe(title);
        await expectFiles(tauri, cases.map(([, name]) => name));
        const before = await settled(() => shown(tauri));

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
        expect(await settled(() => shown(tauri))).toEqual({ ...before, title: `${title} de novo` });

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
      await settled(() => shown(tauri, 0));
      await expectFiles(tauri, ["lado um/foto um.png"], 0);
      await expectFiles(tauri, ["lado dois/foto dois.png"], 1);
    },
  );
});
