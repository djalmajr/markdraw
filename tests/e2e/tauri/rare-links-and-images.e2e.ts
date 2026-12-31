// MRK-332: six older notes about links and images, on the code of now. L2 (a
// link to a folder in the open workspace) no longer happens: see
// folder-link.e2e.ts and reply_link.rs. This spec walks the cases that were
// real, with a fixture on the disk of the test machine.
// Unit proof: apps/desktop/src/lib/image-address.test.ts,
// packages/ui/src/components/preview.vtest.tsx, ai-panel.vtest.tsx,
// and the Rust tests of local_files.rs, media_read.rs and html_preview.rs.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";
import { expandRow, openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace/media/sample.png");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "e2e");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(TMP_BASE, `rare-links-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const write = (rel: string, text: string) => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const picture = (rel: string) => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      copyFileSync(SAMPLE, join(root, rel));
    };
    try {
      // L3: dot folders.
      picture(".assets/a.png");
      picture("notes/.img/a.png");
      // L4: rare names on Linux and Mac.
      picture("docs/a:b.png");
      picture("docs/50%5c.png");
      picture("docs/50%2f.png");
      picture("docs/a\\b.png");
      write(
        "docs/rare.md",
        "# Rare names\n\n![colon](a:b.png)\n\n![5c](50%5c.png)\n\n![2f](50%2f.png)\n\n![dot](.assets/a.png)\n",
      );
      write("docs/rare.adoc", "= Rare AsciiDoc\n\nimage::a\\b.png[]\n");
      write("dots.md", "# Dot folders\n\n![root](.assets/a.png)\n\n![nested](notes/.img/a.png)\n");
      write(
        "dots.html",
        "<!doctype html><html><body><h1>Dot HTML</h1><img src='.assets/a.png'><img src='notes/.img/a.png'></body></html>",
      );
      write(
        "forms.html",
        `<!doctype html><html><body><h1>Forms</h1><form method="get" action="/"><input name="q"><button>Slash</button></form>` +
          `<form method="get"><input name="q"><button>Empty</button></form>` +
          `<form method="get" action="other.html"><input name="q"><button>Other</button></form></body></html>`,
      );
      write("other.html", "<!doctype html><html><body><h1>Other page</h1></body></html>");
      // L1: external schemes in a document.
      write("links.md", "# Links\n\n[mail](mailto:ana@example.test)\n\n[phone](tel:+551199999999)\n");
      // L5: size menu, with two identical addresses.
      write("sizes.md", "# Sizes\n\n![one](.assets/a.png)\n\n![two](.assets/a.png)\n");
      await app.clearState();
      await openFolder(tauri, root);
      await expect(screen.getByRole("navigation").getByText("dots.md", { exact: true })).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The page of the pane, and the addresses of its images. */
const page = async (tauri: Tauri, pane = 0) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const el = document.querySelector('[data-pane-index="${pane}"]');
    const article = el?.querySelector('article.doc-body');
    const frame = el?.querySelector('iframe.html-preview-frame');
    return JSON.stringify({
      title: article?.querySelector('h1')?.textContent ?? null,
      addresses: Array.from(article?.querySelectorAll('img') ?? [], (img) => img.getAttribute('src')),
      loaded: Array.from(article?.querySelectorAll('img') ?? [], (img) => img.complete && img.naturalWidth > 0),
      sizes: Array.from(article?.querySelectorAll('img') ?? [], (img) => img.dataset.size ?? 'fit'),
      frameSrc: frame?.getAttribute('src') ?? null,
      frameTitle: (() => { try { return frame?.contentDocument?.querySelector('h1')?.textContent ?? null; } catch { return null; } })(),
      frameImages: (() => { try { return Array.from(frame?.contentDocument?.querySelectorAll('img') ?? [], (img) => img.complete && img.naturalWidth > 0); } catch { return []; } })(),
    });
  })()`))) as {
  title: string | null;
  addresses: (string | null)[];
  loaded: boolean[];
  sizes: string[];
  frameSrc: string | null;
  frameTitle: string | null;
  frameImages: boolean[];
};

const openDoc = async (tauri: Tauri, name: string, folder?: string) => {
  if (folder) await expandRow(tauri, folder);
  await tauri.evalJs(`(() => {
    const row = [...document.querySelectorAll('nav.file-tree .tree-item')].find((el) => el.dataset.path === ${JSON.stringify(folder ? `${folder}/${name}` : name)});
    if (!row) throw new Error('no row for ' + ${JSON.stringify(name)});
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    return 'opened';
  })()`);
};

describe("links and images that do not work (MRK-332)", () => {
  test(
    "L3: an image of a dot folder shows in a document and in an .html page",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      await openDoc(tauri, "dots.md");
      await expect.poll(async () => (await page(tauri)).title, { timeout: 20_000 }).toBe("Dot folders");
      await expect.poll(async () => (await page(tauri)).addresses, { timeout: 20_000 })
        .toEqual([expect.stringMatching(/^blob:/), expect.stringMatching(/^blob:/)]);
      await expect.poll(async () => (await page(tauri)).loaded, { timeout: 20_000 }).toEqual([true, true]);

      await openDoc(tauri, "dots.html");
      await expect.poll(async () => (await page(tauri)).frameTitle, { timeout: 20_000 }).toBe("Dot HTML");
      await expect.poll(async () => (await page(tauri)).frameImages, { timeout: 20_000 }).toEqual([true, true]);
      expect(wsRoot).toContain("rare-links-");
    },
  );

  test(
    "L4: a name with a colon or percent letters reads the right file",
    { platforms: ["tauri"] },
    async ({ tauri, wsRoot }) => {
      await openDoc(tauri, "rare.md", "docs");
      await expect.poll(async () => (await page(tauri)).title, { timeout: 20_000 }).toBe("Rare names");
      const shown = await settled(() => page(tauri));
      expect(shown.loaded).toEqual([true, true, true, true]);
      expect(wsRoot).toContain("rare-links-");
    },
  );

  test(
    "L5: the size chosen in the menu survives a redraw and a tab switch",
    { platforms: ["tauri"] },
    async ({ screen, tauri }) => {
      await openDoc(tauri, "sizes.md");
      await expect.poll(async () => (await page(tauri)).title, { timeout: 20_000 }).toBe("Sizes");
      await tauri.evalJs(`(() => { document.querySelector('[data-pane-index="0"] article.doc-body img').click(); return 'clicked'; })()`);
      await screen.getByRole("button", "Small").tap();
      await expect.poll(async () => (await page(tauri)).sizes, { timeout: 10_000 }).toEqual(["small", "fit"]);
      // Another document, and back: the tab is still open.
      await openDoc(tauri, "dots.md");
      await expect.poll(async () => (await page(tauri)).title, { timeout: 20_000 }).toBe("Dot folders");
      await openDoc(tauri, "sizes.md");
      await expect.poll(async () => (await page(tauri)).sizes, { timeout: 20_000 }).toEqual(["small", "fit"]);
    },
  );

  test(
    "L6: a GET form to / or to no action keeps the .html page with its search",
    { platforms: ["tauri"] },
    async ({ screen, tauri }) => {
      await openDoc(tauri, "forms.html");
      await expect.poll(async () => (await page(tauri)).frameTitle, { timeout: 20_000 }).toBe("Forms");
      const frameSelector = `[data-pane-index="0"] iframe.html-preview-frame`;
      for (const label of ["Slash", "Empty"]) {
        await tauri.evalJs(`(() => {
          const frame = document.querySelector(${JSON.stringify(frameSelector)});
          const button = [...frame.contentDocument.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)});
          frame.contentDocument.querySelector('input').value = 'abc';
          button.click();
          return 'submitted';
        })()`);
        await expect.poll(async () => (await page(tauri)).frameTitle, { timeout: 20_000 }).toBe("Forms");
        await expect.poll(async () => (await page(tauri)).frameSrc, { timeout: 20_000 })
          .toContain("q=abc");
      }
      // action="other.html" goes to that file.
      await tauri.evalJs(`(() => {
        const frame = document.querySelector(${JSON.stringify(frameSelector)});
        const button = [...frame.contentDocument.querySelectorAll('button')].find((b) => b.textContent === 'Other');
        button.click();
        return 'submitted';
      })()`);
      await expect.poll(async () => (await page(tauri)).frameTitle, { timeout: 20_000 }).toBe("Other page");
      await expect(screen.getByRole("heading", "Other page")).toBeVisible();
    },
  );

  test(
    "L1: mailto: and tel: links do not navigate the app away",
    { platforms: ["tauri"] },
    async ({ tauri }) => {
      await openDoc(tauri, "links.md");
      await expect.poll(async () => (await page(tauri)).title, { timeout: 20_000 }).toBe("Links");
      for (const href of ["mailto:ana@example.test", "tel:+551199999999"]) {
        const prevented = await tauri.evalJs(`(() => {
          const link = [...document.querySelectorAll('[data-pane-index="0"] article.doc-body a')].find((a) => a.getAttribute('href') === ${JSON.stringify(href)});
          if (!link) throw new Error('no link ' + ${JSON.stringify(href)});
          const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
          link.dispatchEvent(event);
          return String(event.defaultPrevented);
        })()`);
        expect(prevented).toBe("true");
        await expect.poll(async () => (await page(tauri)).title, { timeout: 10_000 }).toBe("Links");
      }
    },
  );
});
