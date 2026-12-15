import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render } from "@solidjs/testing-library";
import { createSignal, flush, OBSERVE } from "solid-js";
import { attribution } from "solid-js/attribution";
import { afterEach, expect, it } from "vitest";
import type { Frontmatter } from "@markdraw/core/frontmatter.ts";
import { FrontmatterPanel } from "./frontmatter-panel.tsx";

afterEach(cleanup);

it("preview-modes-and-find: frontmatter values wrap below the key instead of shrinking to zero width", () => {
  // happy-dom has no layout engine (it does not apply CSS), so the
  // stylesheet text is the unit-level proof here — the same fs-read
  // pattern as ai-panel.vtest.tsx. The real-layout proof is the e2e
  // spec `frontmatter-narrow-pane.webview.test.ts` (orchestrator-run).
  const cssPath = [
    resolve(process.cwd(), "src/styles/index.css"),
    resolve(process.cwd(), "packages/ui/src/styles/index.css"),
  ].find(existsSync)!;
  const css = readFileSync(cssPath, "utf8").replace(/\s+/g, " ");
  const rule = (selector: string) =>
    new RegExp(`${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  // Normal widths keep the side-by-side layout: fixed 140px key column.
  expect(rule(".frontmatter-key")).toContain("flex: 0 0 140px");
  // Narrow widths wrap: the row may break, and the value's flex base is
  // wide enough that it cannot fit beside the key, so it lands on its
  // own line at full row width instead of shrinking toward 0.
  expect(rule(".frontmatter-row")).toContain("flex-wrap: wrap");
  const valueBasis = /flex: 1 1 (\d+)px/.exec(rule(".frontmatter-value"))?.[1];
  expect(valueBasis).toBeDefined();
  expect(Number(valueBasis)).toBeGreaterThan(0);
});

it("retains each property row and renders the latest value for its field", ({ onTestFinished }) => {
  if (!OBSERVE) throw new Error("Solid's diagnostics runtime is required");
  const diagnostics = OBSERVE.diagnostics.capture();
  const releaseAttribution = attribution.enable({ log: false });
  onTestFinished(() => {
    diagnostics.stop();
    releaseAttribution();
  });
  expect(OBSERVE.attribution.installed).not.toBeNull();
  const [frontmatter, setFrontmatter] = createSignal<Frontmatter>({
    title: "Draft proposal",
    status: "draft",
  });
  const { container } = render(() => (
    <FrontmatterPanel frontmatter={frontmatter()} currentFilePath={null} onNavigate={() => {}} />
  ));
  const rowFor = (key: string) => Array.from(container.querySelectorAll(".frontmatter-row"))
    .find((row) => row.querySelector(".frontmatter-key")?.textContent === key);

  const title = rowFor("title");
  const status = rowFor("status");
  expect(title).toBeDefined();
  expect(status?.querySelector(".frontmatter-value")?.textContent).toBe("draft");

  // A document edit can trigger conversion with a fresh but equivalent object.
  setFrontmatter({ title: "Draft proposal", status: "draft" });
  flush();
  expect.soft(diagnostics.events.map(({ code }) => code)).not.toContain("UNSTABLE_LIST_IDENTITY");
  expect(rowFor("title")).toBe(title);
  expect(rowFor("status")).toBe(status);

  setFrontmatter({ title: "Draft proposal", status: "published" });
  flush();
  expect(rowFor("status")).toBe(status);
  expect(status?.querySelector(".frontmatter-value")?.textContent).toBe("published");

  setFrontmatter({ title: "Draft proposal", type: "note", status: "published" });
  flush();
  expect(rowFor("type")?.querySelector(".frontmatter-value")?.textContent).toBe("note");
  expect(rowFor("status")).toBe(status);
  expect(diagnostics.events.map(({ code }) => code)).not.toContain("UNSTABLE_LIST_IDENTITY");
});

it("stops expanding nested properties at the render depth cap", () => {
  // Defense in depth: the parser rejects cyclic frontmatter, but a graph that
  // reaches the panel another way must not recurse without bound.
  const cyclic: Record<string, unknown> = { label: "loop" };
  cyclic.next = cyclic;
  const { container } = render(() => (
    <FrontmatterPanel
      frontmatter={{ meta: cyclic } as Frontmatter}
      currentFilePath={null}
      onNavigate={() => {}}
    />
  ));
  expect(container.querySelectorAll(".frontmatter-nested").length).toBe(32);
  expect(container.textContent).toContain("loop");
  expect(container.textContent).toContain("…");
  expect(container.textContent).not.toContain("[object Object]");
});

it("marks the render depth cap without coercing the value to a string", () => {
  // A valid YAML map may carry a data key named `toString`; `String(map)` on
  // it throws TypeError, so the cap emits a fixed marker instead.
  const leaf = { toString: "not a method" };
  let nested: Record<string, unknown> = leaf;
  for (let i = 0; i < 32; i++) nested = { child: nested };
  const { container } = render(() => (
    <FrontmatterPanel
      frontmatter={{ meta: nested } as Frontmatter}
      currentFilePath={null}
      onNavigate={() => {}}
    />
  ));
  expect(container.querySelectorAll(".frontmatter-nested").length).toBe(32);
  expect(container.textContent).toContain("…");
  expect(container.textContent).not.toContain("[object Object]");
  expect(container.textContent).not.toContain("not a method");
});
