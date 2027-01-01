// MRK-207: "Split editor" shows the document at the place where the person reads it.
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `split-place-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    writeFileSync(join(root, "long.md"), Array.from({ length: 120 }, (_, i) => `## Part ${i + 1}\n\nShort text.\n`).join("\n"));
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** The number of the first part that shows in the pane, or 0. */
const firstPart = async (tauri: TauriFixtures["tauri"], pane: number, scroller: string, lines: string) =>
  Number(
    await tauri.evalJs(`(() => {
      const box = document.querySelector('[data-pane-index="${pane}"] ${scroller}');
      if (!box) return 0;
      const top = box.getBoundingClientRect().top;
      const line = Array.from(box.querySelectorAll('${lines}'))
        .find((el) => /Part \\d+/.test(el.textContent) && el.getBoundingClientRect().bottom > top);
      return line ? Number(/Part (\\d+)/.exec(line.textContent)[1]) : 0;
    })()`),
  );

describe("Split editor keeps the place", () => {
  for (const { mode, scroller, lines } of [
    { mode: "Preview", scroller: ".content", lines: "h2" },
    { mode: "Edit", scroller: ".cm-scroller", lines: ".cm-line" },
  ]) {
    test(
      `in ${mode}, the second pane opens where the person was reading`,
      { platforms: ["tauri"] },
      async ({ screen, tauri, wsRoot }) => {
        void wsRoot;
        await screen.getByRole("navigation").getByText("long.md").doubleTap();
        await expect(screen.getByRole("heading", { name: "Part 1", exact: true })).toBeVisible();
        await screen.getByRole("tab", mode).tap();
        await expect.poll(() => firstPart(tauri, 0, scroller, lines)).toBe(1);

        await tauri.evalJs(`(() => {
          const box = document.querySelector('[data-pane-index="0"] ${scroller}');
          box.scrollTop = box.scrollHeight / 2;
        })()`);
        await expect.poll(() => firstPart(tauri, 0, scroller, lines)).toBeGreaterThan(40);
        const before = await firstPart(tauri, 0, scroller, lines);

        await screen.getByRole("button", /split editor/i).tap();
        await expect.poll(async () => Math.abs((await firstPart(tauri, 1, scroller, lines)) - before)).toBeLessThan(3);
        expect(Math.abs((await firstPart(tauri, 0, scroller, lines)) - before)).toBeLessThan(3);
      },
    );
  }
});
