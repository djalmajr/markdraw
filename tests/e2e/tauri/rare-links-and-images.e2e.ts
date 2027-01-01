// MRK-332: images in a folder that starts with a dot, or with `:` or `%2f` in the
// name; the size that the person chose for one; a form of an `.html` page.
// The `mailto:` and `tel:` links are in preview.vtest.tsx and ai-panel.vtest.tsx:
// here a click would open the mail program of the computer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { picture } from "./support/picture.ts";
import { settled } from "./support/settled.ts";
import { openFolder, typeInEditor } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;
const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../..", ".tmp", "rare-links-e2e");

/** What the page says of itself: the app cannot read a page of another origin. */
const TELL = `<script>
  const tell = () => parent.postMessage({ mrk332: { title: document.querySelector("h1").textContent, search: location.search, widths: [...document.images].map((one) => one.naturalWidth) } }, "*");
  addEventListener("load", tell);
  addEventListener("message", ({ data }) => { if (data?.press) document.querySelector("#" + data.press).click(); });
</script>`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    const write = (name: string, content: string | Buffer) => {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    };
    try {
      write(".assets/a.png", picture(31));
      write("notes/.img/b.png", picture(32));
      write("50%5c.png", picture(33));
      write("50%2f.png", picture(34));
      write("dots.md", "# Dots\n\n![a](.assets/a.png)\n\n![b](notes/.img/b.png)\n");
      write("rare.md", `# Rare\n\n![a](50%5c.png)\n\n![b](50%2f.png)\n${process.platform === "win32" ? "\n![c](notes\\.img\\b.png)\n" : "\n![c](a:b.png)\n"}`);
      if (process.platform !== "win32") write("a:b.png", picture(35));
      write("sizes.md", "Words.\n\n# Sizes\n\n![one](.assets/a.png)\n\n![two](.assets/a.png)\n");
      write("dots.html", `<!doctype html><h1>Dots page</h1><img src=".assets/a.png"><img src="notes/.img/b.png">${TELL}`);
      write("forms.html", `<!doctype html><h1>Forms</h1>
        <form action="/"><input name="q" value="root"><button id="root">Root</button></form>
        <form><input name="q" value="none"><button id="none">None</button></form>
        <form action="other.html"><input name="q" value="other"><button id="other">Other</button></form>${TELL}`);
      write("other.html", `<!doctype html><h1>Other page</h1>${TELL}`);
      await app.clearState();
      await tauri.evalJs(`(() => { window.__page = null; addEventListener("message", ({ data }) => { if (data?.mrk332) window.__page = data.mrk332; }); })()`);
      await openFolder(tauri, root);
      await expect(screen.getByRole("navigation").getByText("dots.md", { exact: true })).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The images of the document on the screen. */
const shown = async (tauri: Tauri) =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const article = [...document.querySelectorAll('article.doc-body')].find((el) => el.getClientRects().length > 0);
    const images = [...article?.querySelectorAll('img') ?? []];
    return JSON.stringify({
      title: article?.querySelector('h1')?.textContent ?? null,
      sizes: images.map((one) => one.dataset.size ?? 'fit'),
      widths: images.map((one) => one.complete ? one.naturalWidth : 0),
    });
  })()`))) as { title: string | null; sizes: string[]; widths: number[] };
const page = async (tauri: Tauri) => JSON.parse(String(await tauri.evalJs("JSON.stringify(window.__page)"))) as { search: string; title: string; widths: number[] } | null;

describe("links and images that did not work (MRK-332)", () => {
  test("open-media-and-diagram-files: images of hidden folders and with a rare name show, in a document and in a page", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const nav = screen.getByRole("navigation");
    await nav.getByText("dots.md", { exact: true }).tap();
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title: "Dots", widths: [31, 32] });
    await nav.getByText("rare.md", { exact: true }).tap();
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title: "Rare", widths: process.platform === "win32" ? [33, 34, 32] : [33, 34, 35] });
    await nav.getByText("dots.html", { exact: true }).tap();
    await expect.poll(() => page(tauri), { timeout: 20_000 }).toMatchObject({ title: "Dots page", widths: [31, 32] });
  });

  test("open-media-and-diagram-files: an image that changes on the disk shows the new one", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    await screen.getByRole("navigation").getByText("dots.md", { exact: true }).tap();
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ widths: [31, 32] });
    writeFileSync(join(wsRoot, ".assets/a.png"), picture(41));
    writeFileSync(join(wsRoot, "dots.md"), "# Dots again\n\n![a](.assets/a.png)\n");
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title: "Dots again", widths: [41] });
  });

  test("preview-modes-and-find: the size of an image stays while the person writes, in Edit, and in another tab", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const nav = screen.getByRole("navigation");
    const sizes = async (title: string) => { await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title, sizes: ["fit", "small"], widths: [31, 31] }); };
    await nav.getByText("sizes.md", { exact: true }).doubleTap();
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title: "Sizes", widths: [31, 31] });
    await tauri.evalJs("[...document.querySelectorAll('article.doc-body')].find((el) => el.getClientRects().length > 0).querySelectorAll('img')[1].click()");
    await screen.getByRole("button", "Small").tap();
    await sizes("Sizes");
    await screen.getByRole("tab", "Edit & Preview", { exact: true }).tap();
    await sizes("Sizes");
    await typeInEditor(tauri, "x");
    await expect.poll(() => tauri.evalJs("[...document.querySelectorAll('article.doc-body')].some((el) => el.textContent.includes('xWords.'))"), { timeout: 10_000 }).toBe(true);
    await sizes("Sizes");
    await screen.getByRole("tab", "Edit", { exact: true }).tap();
    await expect.poll(async () => (await shown(tauri)).title, { timeout: 10_000 }).toBe(null);
    await screen.getByRole("tab", "Preview", { exact: true }).tap();
    await sizes("Sizes");
    await nav.getByText("dots.md", { exact: true }).doubleTap();
    await expect.poll(() => shown(tauri), { timeout: 20_000 }).toMatchObject({ title: "Dots", sizes: ["fit", "fit"] });
    await nav.getByText("sizes.md", { exact: true }).tap();
    await sizes("Sizes");
  });

  test("open-media-and-diagram-files: a form of a page to its first page or to no address stays in the page", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    await screen.getByRole("navigation").getByText("forms.html", { exact: true }).tap();
    await expect.poll(() => page(tauri), { timeout: 20_000 }).toMatchObject({ title: "Forms" });
    const press = async (id: string) => {
      await tauri.evalJs(`document.querySelector('iframe.html-preview-frame').contentWindow.postMessage({ press: ${JSON.stringify(id)} }, "*")`);
      await expect.poll(async () => (await page(tauri))?.search ?? "", { timeout: 20_000 }).toContain(`q=${id}`);
      return (await settled(() => page(tauri)))!.title;
    };
    expect([await press("root"), await press("none"), await press("other")]).toEqual(["Forms", "Forms", "Other page"]);
  });
});
