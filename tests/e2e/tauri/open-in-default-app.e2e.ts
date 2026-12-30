// MRK-407 — a link to a file Markdraw does not show opens in the
// program of the system, and the document stays on the screen.
//
// No program of the person starts: on Linux the app of the tests finds the opener
// of `support/programs`, which only writes what it was asked to open. The other
// systems start theirs by its whole path, so the spreadsheet is for Linux.
// The rule itself is proved in open_default.rs and open-default.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { OPENED_FILES } from "./support/markdraw-app.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "open-in-default-app");

const KEEP = `(() => {
  window.__notices = [];
  new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      if (!(node instanceof Element)) continue;
      const notices = node.matches('[data-slot="toast"]') ? [node] : [...node.querySelectorAll('[data-slot="toast"]')];
      for (const notice of notices) window.__notices.push(notice.textContent);
    }
  }).observe(document.body, { childList: true, subtree: true });
  return "kept";
})()`;

const told = async (tauri: TauriFixtures["tauri"]) =>
  (JSON.parse(String(await tauri.evalJs(`JSON.stringify(window.__notices ?? [])`))) as string[]);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = realpathSync(mkdtempSync(join(TMP_BASE, "ws-")));
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, ".hidden", "50% done.xlsx"), "a file that the tree does not list");
    rmSync(OPENED_FILES, { force: true });
    writeFileSync(
      join(root, "guide.md"),
      "# Guide with links\n\n[The spreadsheet](report.xlsx)\n\n[The hidden one](.hidden/50%25%20done.xlsx)\n\n[The program](evil.exe)\n\n[The picture](dot.svg)\n",
    );
    writeFileSync(join(root, "report.xlsx"), "a spreadsheet Markdraw does not show");
    writeFileSync(join(root, "evil.exe"), "a program");
    writeFileSync(join(root, "dot.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><circle cx="4" cy="4" r="4"/></svg>');
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("guide.md")).toBeVisible();
      await tauri.evalJs(KEEP);
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The file tabs in order, without the New Tab button. */
const readTabs = async (tauri: TauriFixtures["tauri"]): Promise<string[]> =>
  JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll('.tab-bar-item')).map((tab) => tab.dataset.preview === 'true' ? '[' + tab.getAttribute('aria-label') + ']' : tab.getAttribute('aria-label'))))()`,
      ),
    ),
  ) as string[];

const opened = () => (existsSync(OPENED_FILES) ? readFileSync(OPENED_FILES, "utf8").trimEnd().split("\n") : []);

const openGuide = async (screen: Screen) => {
  await screen.getByRole("navigation").getByText("guide.md").tap();
  await expect(screen.getByRole("heading", "Guide with links")).toBeVisible();
};

describe("open-in-default-app: a link leaves the document where it is", () => {
  for (const [link, file] of [["The spreadsheet", "report.xlsx"], ["The hidden one", ".hidden/50% done.xlsx"]] as const) {
    test(
      `open-in-default-app: the system is asked to open ${file}, once, and the document stays`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        test.skip(process.platform !== "linux", "the other systems start the real program");
        await openGuide(screen);
        const tabsBefore = await readTabs(tauri);
        await screen.getByRole("link", link).tap();
        await expect.poll(opened).toEqual([join(wsRoot, file)]);
        await expect(screen.getByRole("heading", "Guide with links")).toBeVisible();
        expect(await readTabs(tauri)).toEqual(tabsBefore);
        expect(await told(tauri)).toEqual([]);
      },
    );
  }

  test(
    "open-in-default-app: a program link is refused with its name, and the document stays",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openGuide(screen);
      const tabsBefore = await readTabs(tauri);
      await screen.getByRole("link", "The program").tap();
      await expect.poll(() => told(tauri)).toContain(expect.stringContaining("evil.exe"));
      await expect(screen.getByRole("heading", "Guide with links")).toBeVisible();
      expect(await readTabs(tauri)).toEqual(tabsBefore);
      expect(opened()).toEqual([]);
    },
  );

  test(
    "open-in-default-app: a link to a picture shows it in Markdraw",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openGuide(screen);
      await screen.getByRole("link", "The picture").tap();
      await expect.poll(async () => (await readTabs(tauri)).join()).toContain("dot.svg");
      expect(opened()).toEqual([]);
      expect(await told(tauri)).toEqual([]);
    },
  );
});
