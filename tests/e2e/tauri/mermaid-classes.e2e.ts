// MRK-377: a class of a Mermaid drawing with the name of one of the app
// (`hidden`) must get the look that Mermaid draws, not the app's `.hidden`
// (`display: none`). The box is measured on screen and in the enlarged view.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "mermaid-classes");
const FILE = "mermaid-hidden.md";
const SOURCE = `# Classes of a drawing

\`\`\`mermaid
flowchart LR
  A[Coloured box]:::hidden --> B[Other]
  classDef hidden fill:#f00,stroke:#0f0,color:#00f
\`\`\`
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
      await expect(screen.getByRole("navigation").getByText(FILE)).toBeVisible({ timeout: 15_000 });
      await screen.getByRole("navigation").getByText(FILE).doubleTap();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** How the node with the class `hidden` looks, in the document or in the enlarged view. */
const nodeIn = async (tauri: Tauri, place: "article.doc-body .mermaid" | ".diagram-viewer-transform") =>
  JSON.parse(String(await tauri.evalJs(`(() => {
    const node = document.querySelector('${place} > svg g.mdraw-hidden, ${place} svg g.mdraw-hidden');
    if (!node) return "null";
    const { fill, stroke } = getComputedStyle(node.querySelector('rect'));
    const { height, width } = node.getBoundingClientRect();
    return JSON.stringify({ fill, stroke, isShown: height > 10 && width > 20 });
  })()`))) as { fill: string; isShown: boolean; stroke: string } | null;

describe("the classes of a diagram (MRK-377)", () => {
  test("preview-modes-and-find: a node with a class of the name of one of the app shows as Mermaid draws it, also enlarged", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    const red = { fill: "rgb(255, 0, 0)", stroke: "rgb(0, 255, 0)", isShown: true };
    await expect.poll(() => nodeIn(tauri, "article.doc-body .mermaid"), { timeout: 20_000 }).toEqual(red);
    await tauri.evalJs("document.querySelector('article.doc-body .mermaid > svg').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))");
    await expect(screen.getByRole("dialog", /diagram viewer/i)).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => nodeIn(tauri, ".diagram-viewer-transform"), { timeout: 10_000 }).toEqual(red);
  });

  test("preview-modes-and-find: in a system that cannot read a style sheet by itself, the drawing keeps its colors", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    // As Safari before 16.4, in a Mac with an old system. Another diagram: the first is in the cache.
    await tauri.evalJs("(() => { const Sheet = window.CSSStyleSheet; window.CSSStyleSheet = class { constructor() { throw new TypeError('Illegal constructor'); } }; window.__sheet = Sheet; })()");
    try {
      writeFileSync(join(wsRoot, FILE), SOURCE.replace("Coloured box", "Another box"));
      await expect.poll(() => tauri.evalJs("document.querySelector('article.doc-body .mermaid > svg')?.textContent.includes('Another box') ?? false"), { timeout: 20_000 }).toBe(true);
      expect(await tauri.evalJs("document.querySelector('article.doc-body .mermaid > svg > style') !== null")).toBe(true);
      expect(await nodeIn(tauri, "article.doc-body .mermaid")).toEqual({ fill: "rgb(255, 0, 0)", stroke: "rgb(0, 255, 0)", isShown: true });
      await expect(screen.getByRole("heading", "Classes of a drawing")).toBeVisible();
    } finally {
      await tauri.evalJs("(() => { window.CSSStyleSheet = window.__sheet; })()");
    }
  });
});
