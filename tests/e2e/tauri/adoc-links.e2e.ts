// MRK-341, MRK-381: a link between AsciiDoc documents opens the file as it is
// written, also with another extension, and `{docdir}` is the open folder.
// Only the real app has the disk that decides where a link leads. Unit proof:
// packages/core/src/asciidoc.test.ts.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { expandRow, openFolder } from "./support/tree.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

const test = base.extend<{ vault: string }>({
  vault: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `adoc-links-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const write = (path: string, text: string) => {
      mkdirSync(join(parent, path, ".."), { recursive: true });
      writeFileSync(join(parent, path), text);
    };
    try {
      write(
        "vault/docs/main.adoc",
        "= The start\n\nSee xref:other.asciidoc[Other doc] and link:{docdir}/b.adoc[Doc B].\n",
      );
      write("vault/docs/other.asciidoc", "= Other doc\n");
      write("vault/docs/b.adoc", "= Doc B\n");
      const vault = join(realpathSync(parent), "vault");
      await app.clearState();
      await openFolder(tauri, vault);
      await expandRow(tauri, "docs");
      await screen.getByRole("navigation").getByText("main.adoc", { exact: true }).tap();
      await expect(screen.getByRole("heading", "The start")).toBeVisible();
      await use(vault);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

describe("adoc-links: a link between AsciiDoc documents", () => {
  test(
    "adoc-links: a link to .asciidoc and one with {docdir} open the file as written",
    { platforms: ["tauri"] },
    async ({ screen, vault }) => {
      void vault;
      await screen.getByRole("link", "Other doc").tap();
      await expect(screen.getByRole("heading", "Other doc")).toBeVisible();
      await screen.getByRole("navigation").getByText("main.adoc", { exact: true }).tap();
      await expect(screen.getByRole("heading", "The start")).toBeVisible();
      await screen.getByRole("link", "Doc B").tap();
      await expect(screen.getByRole("heading", "Doc B")).toBeVisible();
    },
  );
});
