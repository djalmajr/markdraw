// MRK-355: an include outside the open folder is refused.
//
// Only the real app has the page, the backend and the disk together. The written
// forms are in packages/core/src/include-path.test.ts, and what the backend reads
// is in the tests of apps/desktop/src-tauri/src/lib.rs.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "include-stays-in-the-folder");

const test = base.extend<{ outside: string }>({
  outside: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const parent = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      const root = join(parent, "vault");
      const outside = join(parent, "beside.txt");
      mkdirSync(join(root, "parts"), { recursive: true });
      writeFileSync(outside, "text from beside\n");
      writeFileSync(join(parent, "shared.txt"), "text by a link of the disk\n");
      symlinkSync(join(parent, "shared.txt"), join(root, "parts", "linked.txt"));
      writeFileSync(join(root, "parts", "good.txt"), "text of the folder\n");
      writeFileSync(join(root, "parts", "nested.adoc"), "include::../../beside.txt[]\n\nnested text\n");
      writeFileSync(join(root, "parts", "nested.md"), "<!-- include: ../../beside.txt -->\n\nnested text\n");
      writeFileSync(
        join(root, "book.adoc"),
        [
          "= Book", "", `----\ninclude::/${outside}[]\n----`, "", "include::../beside.txt[]", "",
          "include::parts/nested.adoc[]", "", "include::parts/linked.txt[]", "", "include::/parts/good.txt[]", "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "letter.md"),
        [
          "# Letter", `<!-- include: /${outside} -->`, "<!-- include: ../beside.txt -->",
          "<!-- include: parts/nested.md -->", "<!-- include: parts/linked.txt -->", "<!-- include: /parts/good.txt -->", "",
        ].join("\n\n"),
      );
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("book.adoc")).toBeVisible();
      await use(outside);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

/** What the backend answers to the page for `path`, whatever the page checks. */
const asked = async (tauri: Tauri, root: string, path: string) =>
  JSON.parse(
    String(
      await tauri.evalJs(`(async () => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const [root, path] = ${JSON.stringify([root, path])};
        const one = await invoke('read_file_relative', { root, relativePath: path }).catch(() => null);
        const many = await invoke('read_files_relative', { root, paths: [path, 'parts/good.txt'] });
        return JSON.stringify({ one, many });
      })()`),
    ),
  ) as { one: string | null; many: Record<string, string> };

describe("preview-modes-and-find: an include stays in the open folder (MRK-355)", () => {
  test(
    "preview-modes-and-find: the document shows the files of the folder and no text of one outside",
    { platforms: ["tauri"] },
    async ({ screen, tauri, outside }) => {
      const tree = screen.getByRole("navigation");
      for (const [file, title] of [["book.adoc", "Book"], ["letter.md", "Letter"]] as const) {
        await tree.getByText(file).tap();
        await expect(screen.getByRole("heading", title)).toBeVisible();
        await expect(screen.getByText("nested text")).toBeVisible();
        await expect(screen.getByText("text by a link of the disk")).toBeVisible();
        await expect(screen.getByText("text of the folder")).toBeVisible();
        await expect(screen.getByText(/text from beside/)).toBeHidden();
      }

      const root = join(outside, "..", "vault");
      for (const path of [outside, "../beside.txt", "parts/../../beside.txt"]) {
        expect(await asked(tauri, root, path)).toEqual({ one: null, many: { "parts/good.txt": "text of the folder\n" } });
      }
    },
  );

  // MRK-357: only the app has the watcher that sees the file appear.
  test(
    "preview-modes-and-find: an include that shows no text says why, until its file is there",
    { platforms: ["tauri"] },
    async ({ screen, outside }) => {
      const root = join(outside, "..", "vault");
      const tree = screen.getByRole("navigation");
      const missing = "Not included: the file was not found.";
      const refused = "Not included: this file is outside the open folder.";
      for (const [file, late, line] of [
        ["told.adoc", "late.adoc", (name: string) => `include::${name}[]`],
        ["told.md", "late.md", (name: string) => `<!-- include: ${name} -->`],
      ] as const) {
        writeFileSync(join(root, file), ["before", line(`parts/${late}`), line("../beside.txt"), "after", ""].join("\n\n"));
        await expect(tree.getByText(file)).toBeVisible();
        await tree.getByText(file).tap();
        await expect(screen.getByText(missing)).toBeVisible();
        await expect(screen.getByText(`parts/${late}`)).toBeVisible();
        await expect(screen.getByText(refused)).toBeVisible();
        await expect(screen.getByText("../beside.txt")).toBeVisible();

        writeFileSync(join(root, "parts", late), `text of ${late}\n`);
        await expect(screen.getByText(`text of ${late}`)).toBeVisible();
        await expect(screen.getByText(missing)).toBeHidden();
        await expect(screen.getByText(refused)).toBeVisible();
      }
    },
  );

  // MRK-376: only the conversion knows the file, and the app reads it and follows it.
  test(
    "preview-modes-and-find: an include with an attribute shows its file, and the saved text of it",
    { platforms: ["tauri"] },
    async ({ screen, outside }) => {
      const root = join(outside, "..", "vault");
      const part = join(root, "parts", "intro.adoc");
      writeFileSync(part, "first text of the intro\n");
      writeFileSync(
        join(root, "attribute.adoc"),
        ["= Attribute", ":partials: parts", ":up: ..", "", "include::{partials}/intro.adoc[]", "", "include::{up}/beside.txt[]", ""].join("\n"),
      );
      const tree = screen.getByRole("navigation");
      await expect(tree.getByText("attribute.adoc")).toBeVisible();
      await tree.getByText("attribute.adoc").tap();
      await expect(screen.getByText("first text of the intro")).toBeVisible();
      await expect(screen.getByText("Not included: this file is outside the open folder.")).toBeVisible();
      await expect(screen.getByText("{up}/beside.txt")).toBeVisible();
      await expect(screen.getByText(/text from beside/)).toBeHidden();

      writeFileSync(part, "second text of the intro\n");
      await expect(screen.getByText("second text of the intro")).toBeVisible();
      await expect(screen.getByText("first text of the intro")).toBeHidden();
    },
  );
});
