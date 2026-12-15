// Webview E2E regression for the narrow-pane frontmatter bug: in Edit &
// Preview or a split pane the preview is narrow and the Properties card
// showed the keys (title/tags) with NO values, because .frontmatter-key
// is flex 0 0 140px and .frontmatter-value was flex 1 1 0, so below
// ~170px of card width the value shrank to zero width.
//
// Flows: preview-modes-and-find, split-panes.
//
// Skips silently when the MCP bridge is unreachable (no `bun run dev:app`
// running), like the other webview specs. Not run by the implementing
// worker (the app is off-limits there); the orchestrator runs it via
// scripts/run-e2e.sh. On the baseline CSS this fails: after dragging the
// split to the left pane's minimum (10%), the pane holding notes.md is
// narrower than the key+gap, so every .frontmatter-value measures 0px
// wide even though its text is in the DOM.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { clearWebviewStorage, connectBridge, type Bridge } from "../bridge.ts";

const FIXTURE = resolve(import.meta.dir, "../fixtures/sample-workspace");
let bridge: Bridge | null = null;

beforeAll(async () => {
  try {
    bridge = await connectBridge();
    // Isolate: a previous spec's storage must not leak into this one.
    await clearWebviewStorage(bridge);
    // Pin locale to "en" so any label assertions stay stable.
    const current = await bridge.evalJs(`localStorage.getItem("markdraw-locale")`);
    if (current !== "en") {
      await bridge.evalJs(`localStorage.setItem("markdraw-locale", "en"); window.location.reload();`);
      bridge.close();
      await new Promise((r) => setTimeout(r, 4000));
      bridge = await connectBridge();
    }
  } catch (err) {
    console.warn(
      `[e2e/webview] tauri-mcp-bridge unreachable — skipping. Start \`bun run dev:app\` first. Error: ${(err as Error).message}`,
    );
  }
});

afterAll(() => {
  bridge?.close();
});

async function expectEventually(
  predicate: () => Promise<boolean>,
  timeoutMs = 6000,
  intervalMs = 100,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`expectEventually timed out after ${timeoutMs}ms`);
}

async function openFixtureWorkspace(b: Bridge): Promise<void> {
  const result = (await b.evalJs(
    `(async () => {
      const dev = (window).__DEV__;
      if (!dev) return { error: "DEV helper not exposed (was this built in dev mode?)" };
      await dev.openFolder(${JSON.stringify(FIXTURE)});
      return { roots: dev.getState().roots.length };
    })()`,
  )) as { error?: string; roots?: number };
  if (result.error) throw new Error(result.error);
  if (!result.roots) throw new Error("openFolder returned 0 roots");
}

async function clickFileByName(b: Bridge, name: string): Promise<void> {
  const picked = (await b.evalJs(
    `(() => {
      const wrappers = Array.from(document.querySelectorAll(".tree-item-wrapper"));
      for (const wrapper of wrappers) {
        const label = wrapper.querySelector(".tree-name")?.textContent?.trim() ?? "";
        if (label === ${JSON.stringify(name)}) {
          const target = wrapper.querySelector(".tree-item") ?? wrapper;
          for (const type of ["mousedown", "mouseup", "click"]) {
            target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
          }
          return label;
        }
      }
      return null;
    })()`,
  )) as string | null;
  if (!picked) throw new Error(`file ${name} not found in the fixture tree`);
}

async function pressSplitShortcut(b: Bridge): Promise<void> {
  const isMac = (await b.evalJs("navigator.platform.startsWith('Mac')")) === true;
  await b.evalJs(
    `window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "\\\\",
      metaKey: ${isMac}, ctrlKey: ${!isMac},
      bubbles: true, cancelable: true,
    }))`,
  );
}

interface MeasuredValue {
  text: string;
  width: number;
  height: number;
}

async function measureNarrowestPanel(b: Bridge): Promise<{ panelWidth: number; values: MeasuredValue[] } | null> {
  return (await b.evalJs(
    `(() => {
      const panels = Array.from(document.querySelectorAll(".frontmatter-panel"));
      if (!panels.length) return null;
      let best = null;
      for (const panel of panels) {
        const width = panel.getBoundingClientRect().width;
        if (!best || width < best.panelWidth) {
          best = {
            panelWidth: width,
            values: Array.from(panel.querySelectorAll(".frontmatter-value")).map((el) => {
              const rect = el.getBoundingClientRect();
              return { text: el.textContent?.trim() ?? "", width: rect.width, height: rect.height };
            }),
          };
        }
      }
      return best;
    })()`,
  )) as { panelWidth: number; values: MeasuredValue[] } | null;
}

describe("desktop frontmatter in a narrow pane", () => {
  it("preview-modes-and-find: frontmatter values stay visible in a narrowed split pane", async () => {
    if (!bridge) return;
    const b = bridge;

    await openFixtureWorkspace(b);
    // notes.md carries `title: Sample notes` + `tags: [e2e, demo]`.
    await clickFileByName(b, "notes.md");
    await expectEventually(async () =>
      ((await b.evalJs(`document.querySelectorAll(".frontmatter-value").length`)) as number) >= 2,
    );

    // Sanity at full width: values render with real size.
    const full = await measureNarrowestPanel(b);
    expect(full).not.toBeNull();
    for (const v of full!.values) {
      expect(v.width).toBeGreaterThan(0);
      expect(v.text.length).toBeGreaterThan(0);
    }

    // Split into two panes, then drag the splitter so the pane holding
    // notes.md is ~260px wide: the card lands at ~150px, inside the band
    // where the baseline CSS (140px key + gap + padding, value `1 1 0`)
    // shrank every value to 0px. Not the splitter's 10% minimum: there the
    // whole card collapses to a few px and no layout can show a value.
    await pressSplitShortcut(b);
    await expectEventually(async () =>
      ((await b.evalJs(`document.querySelectorAll(".pane-view").length`)) as number) === 2,
    );
    try {
      await b.evalJs(
        `(() => {
          const splitter = document.querySelector(".pane-splitter");
          if (!splitter) return false;
          const container = splitter.parentElement;
          const rect = container.getBoundingClientRect();
          splitter.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
          document.dispatchEvent(new MouseEvent("mousemove", {
            bubbles: true, cancelable: true,
            clientX: rect.left + 260,
          }));
          document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
          return true;
        })()`,
      );

      // Wait for the split layout to settle: the card must be inside the
      // baseline's zero-width band (precondition), and — the regression —
      // every value must have real width there.
      let narrow: { panelWidth: number; values: MeasuredValue[] } | null = null;
      await expectEventually(async () => {
        narrow = await measureNarrowestPanel(b);
        return (
          narrow !== null &&
          narrow.panelWidth > 90 &&
          narrow.panelWidth < 184 &&
          narrow.values.length >= 2 &&
          narrow.values.every((v) => v.width > 0)
        );
      }).catch(() => {});
      expect(narrow).not.toBeNull();
      // Precondition: the card is narrow enough that the baseline CSS
      // rendered values at 0px (measured live: 0px at a ~150px card).
      expect(narrow!.panelWidth).toBeGreaterThan(90);
      expect(narrow!.panelWidth).toBeLessThan(184);
      expect(narrow!.values.length).toBeGreaterThanOrEqual(2);
      for (const v of narrow!.values) {
        expect(v.width).toBeGreaterThan(0);
        expect(v.height).toBeGreaterThan(0);
        expect(v.text.length).toBeGreaterThan(0);
      }
      const allText = narrow!.values.map((v) => v.text).join(" ");
      expect(allText).toContain("Sample notes");
      expect(allText).toContain("e2e");
    } finally {
      // Collapse back to one pane so later specs see the default layout.
      await pressSplitShortcut(b);
      await expectEventually(async () =>
        ((await b.evalJs(`document.querySelectorAll(".pane-view").length`)) as number) === 1,
      ).catch(() => {});
    }
  });
});
