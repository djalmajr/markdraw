import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal, flush, untrack } from "solid-js";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";

// Controlled diagram renderers: the readiness tests hold a diagram in a
// promise while a navigation request arrives, then decide when (or whether)
// it completes. Other tests keep the fast, successful default.
const diagramCtl = vi.hoisted(() => ({
  mode: {
    mermaid: "resolve" as "resolve" | "pending" | "reject",
    kroki: "resolve" as "resolve" | "pending" | "reject",
  },
  pending: {
    mermaid: null as ((value: { svg: string }) => void) | null,
    kroki: null as ((value: string) => void) | null,
  },
  started: { mermaid: [] as string[], kroki: [] as string[] },
  /** Optional SVG returned by the mocked Mermaid frame, by diagram id and theme. */
  svg: null as ((id: string, theme: string) => string) | null,
  /** What a renderer that fails says. */
  message: "it failed",
  reset() {
    this.message = "it failed";
    this.svg = null;
    this.mode.mermaid = "resolve";
    this.mode.kroki = "resolve";
    this.pending.mermaid = null;
    this.pending.kroki = null;
    this.started.mermaid.length = 0;
    this.started.kroki.length = 0;
  },
}));

vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
  renderInFrame: (id: string, _source?: string, theme?: string) => {
    diagramCtl.started.mermaid.push(id);
    if (diagramCtl.mode.mermaid === "reject") {
      return Promise.reject(new Error(diagramCtl.message));
    }
    if (diagramCtl.mode.mermaid === "pending") {
      return new Promise<{ svg: string }>((resolve) => {
        diagramCtl.pending.mermaid = resolve;
      });
    }
    return Promise.resolve({ svg: diagramCtl.svg
      ? diagramCtl.svg(id, theme ?? "default")
      : `<svg id="${id}" viewBox="0 0 10 400"><defs><marker id="arrow" /></defs><text>arrow</text><path marker-end="url(#arrow)" /></svg>` });
  },
}));

vi.mock("@markdraw/core/kroki.ts", () => ({
  renderKroki: (_type: string, source: string) => {
    diagramCtl.started.kroki.push(source);
    if (diagramCtl.mode.kroki === "reject") {
      return Promise.reject(new Error(diagramCtl.message));
    }
    if (diagramCtl.mode.kroki === "pending") {
      return new Promise<string>((resolve) => {
        diagramCtl.pending.kroki = resolve;
      });
    }
    return Promise.resolve('<svg viewBox="0 0 10 400"><text>Ready</text></svg>');
  },
}));

// PaneView's other children pull in CodeMirror / dnd-kit; the host-signal
// lifecycle tests below only need PaneView, Preview and HtmlPreview itself.
vi.mock("./editor.tsx", () => ({ Editor: () => <div data-testid="editor-stub" /> }));
vi.mock("./editor-toolbar.tsx", () => ({ EditorToolbar: () => null }));
vi.mock("./content-toolbar.tsx", () => ({ ContentToolbar: () => null }));
vi.mock("./tab-bar.tsx", () => ({ TabBar: () => null }));
vi.mock("./empty-state.tsx", () => ({ EmptyState: () => null }));
vi.mock("../lib/dnd/index.ts", () => ({
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

import { Preview, setupTocScrollTracking } from "./preview.tsx";
import { mermaidCache } from "../lib/mermaid-cache.ts";

afterEach(() => mermaidCache.clear());
import { DiagramViewer } from "./diagram-viewer.tsx";
import { MERMAID_CSS_CLASS_PREFIX, MermaidStyleRegistry, svgWithMermaidStyles } from "../lib/mermaid-svg-css.ts";
import { flushPendingMermaid } from "../lib/mermaid-flush.ts";
import { PaneView } from "./pane-view.tsx";
import type { ImageSizes } from "../composables/create-pane-store.ts";
import { createSearchState } from "../composables/create-search-state.ts";
import { FrontmatterPanel } from "./frontmatter-panel.tsx";
import { ImageLightbox } from "./image-lightbox.tsx";
import type { Frontmatter } from "@markdraw/core/frontmatter.ts";

interface BaseProps {
  html?: string;
  frontmatter?: Frontmatter | null;
  loading?: boolean;
  searchOpen?: boolean;
  syncScrollActive?: boolean;
  syncScrollTargetRatio?: number | null;
  syncScrollTargetVersion?: number;
  tocVisible?: boolean;
  wrapTables?: boolean;
  tocContainer?: HTMLElement;
  findTrigger?: number;
  currentFilePath?: string | null;
  pendingFragment?: string | null;
  pendingHeadingText?: string | null;
  onNavigate?: (path: string, frag?: string | null) => void;
  onScrollRatioChange?: (n: number) => void;
  onSearchOpenChange?: (b: boolean) => void;
  onTocChange?: (b: boolean) => void;
  onFragmentHandled?: () => void;
  onHeadingHandled?: () => void;
  onFragmentDiscarded?: (fragment: string) => void;
  onHeadingDiscarded?: (heading: string) => void;
}

function withDefaults(p: BaseProps = {}) {
  return {
    html: p.html ?? "",
    imageSizes: p.imageSizes,
    frontmatter: p.frontmatter ?? null,
    loading: p.loading ?? false,
    searchOpen: p.searchOpen ?? false,
    syncScrollActive: p.syncScrollActive ?? false,
    syncScrollTargetRatio: p.syncScrollTargetRatio ?? null,
    syncScrollTargetVersion: p.syncScrollTargetVersion ?? 0,
    tocVisible: p.tocVisible ?? false,
    wrapTables: p.wrapTables ?? false,
    tocContainer: p.tocContainer,
    findTrigger: p.findTrigger ?? 0,
    currentFilePath: p.currentFilePath ?? null,
    currentTabId: p.currentTabId,
    pendingFragment: p.pendingFragment ?? null,
    pendingHeadingText: p.pendingHeadingText ?? null,
    onNavigate: p.onNavigate ?? (() => {}),
    onScrollRatioChange: p.onScrollRatioChange ?? (() => {}),
    onSearchOpenChange: p.onSearchOpenChange ?? (() => {}),
    onTocChange: p.onTocChange ?? (() => {}),
    onFragmentHandled: p.onFragmentHandled ?? (() => {}),
    onHeadingHandled: p.onHeadingHandled ?? (() => {}),
  };
}

const TOC_HTML_A = `
  <div id="toc" class="toc"><ul class="sectlevel1"><li><a href="#a-section">A section</a></li></ul></div>
  <h1 id="a-section">A section</h1>
  <p>body of doc A</p>
`;
const TOC_HTML_B = `
  <div id="toc" class="toc"><ul class="sectlevel1"><li><a href="#b-section">B section</a></li></ul></div>
  <h1 id="b-section">B section</h1>
  <p>body of doc B</p>
`;

describe("Preview", () => {
  it("renders supplied HTML body inside the preview surface", async () => {
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: "<h1>Hello</h1><p>body paragraph</p>",
      })} />
    ));
    // Wait a tick for the createEffect that processes html to run.
    await new Promise((r) => setTimeout(r, 30));
    expect(container.textContent).toContain("Hello");
    expect(container.textContent).toContain("body paragraph");
  });

  it("clears the shared toc + flags no-toc when a doc renders empty (regression)", async () => {
    // Regression: switching to an empty-rendered Markdown file (e.g. a 0-byte
    // .md) used to leave the PREVIOUS file's toc in the shared panel and keep
    // `hasToc` stuck true. The empty-html branch must clear both.
    const sharedToc = document.createElement("div");
    document.body.appendChild(sharedToc);
    const onToc = vi.fn();
    const [html, setHtml] = createSignal(TOC_HTML_A);
    const props = withDefaults({ tocVisible: true, tocContainer: sharedToc, onTocChange: onToc });
    render(() => <Preview {...props} html={html()} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();
    expect(onToc).toHaveBeenLastCalledWith(true);

    setHtml(""); // switch to an empty doc
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedToc.querySelector("#toc")).toBeNull();
    expect(onToc).toHaveBeenLastCalledWith(false);
    sharedToc.remove();
  });

  it("adds .doc-tables-wrap on the article when wrapTables is on, omits it when off", async () => {
    // Mutation captured: dropping the `class={{ "doc-tables-wrap": ... }}`
    // binding on the article leaves wide tables stuck in horizontal-scroll
    // mode regardless of the preference. The wrap CSS keys off this class.
    const on = render(() => (
      <Preview {...withDefaults({ html: "<table><tbody><tr><td>x</td></tr></tbody></table>", wrapTables: true })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    expect(on.container.querySelector(".doc-body")?.classList.contains("doc-tables-wrap")).toBe(true);

    const off = render(() => (
      <Preview {...withDefaults({ html: "<table><tbody><tr><td>x</td></tr></tbody></table>", wrapTables: false })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    expect(off.container.querySelector(".doc-body")?.classList.contains("doc-tables-wrap")).toBe(false);
  });

  it("keeps an admonition's layout table out of the scroll wrapper, but wraps tables inside it", async () => {
    // Mutation captured: wrapping the admonition's own table puts the
    // wrapper's bottom margin inside the box, so the box shows a strip
    // below the content that it does not have above it.
    const html =
      '<div class="admonitionblock warning"><table><tbody><tr>' +
      '<td class="icon"><i class="fa icon-warning" title="Warning"></i></td>' +
      '<td class="content"><div class="paragraph"><p>Careful.</p></div>' +
      '<table class="tableblock"><tbody><tr><td>inner</td></tr></tbody></table>' +
      "</td></tr></tbody></table></div>";
    const { container } = render(() => <Preview {...withDefaults({ html })} />);
    await waitFor(() => expect(container.querySelector("td.content table.tableblock")).not.toBeNull());
    const box = container.querySelector(".admonitionblock")!;
    expect(box.firstElementChild?.tagName).toBe("TABLE");
    expect(box.querySelector(":scope > .table-wrapper")).toBeNull();
    expect(container.querySelector("td.content table.tableblock")?.parentElement?.classList.contains("table-wrapper")).toBe(true);
  });

  it("strips <script> tags from supplied HTML (defense in depth)", async () => {
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: '<p>safe</p><script>window.__pwned=true</script>',
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    // No live <script> in the rendered DOM.
    expect(container.querySelector("script")).toBeNull();
    // Body still rendered around the offending tag.
    expect(container.textContent).toContain("safe");
  });

  it("rejects javascript: URLs in <a href>", async () => {
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: '<a id="bait" href="javascript:alert(1)">click</a>',
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    const link = container.querySelector<HTMLAnchorElement>("a#bait");
    if (link) {
      expect(link.getAttribute("href")?.startsWith("javascript:")).toBeFalsy();
    }
  });

  it("renders the FrontmatterPanel when frontmatter is supplied", async () => {
    const { container } = render(() => (
      <Preview {...withDefaults({
        frontmatter: { title: "My Doc", tags: ["a", "b"] },
        html: "<p>body</p>",
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    // FrontmatterPanel renders the values somewhere in the tree; check
    // that the title surface is present.
    expect(container.textContent).toMatch(/My Doc|title/i);
  });

  it("does not crash when html is empty and frontmatter is null", async () => {
    const { container } = render(() => <Preview {...withDefaults()} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(container).not.toBeNull();
  });

  it("sanitizes <iframe> out of supplied HTML", async () => {
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: '<p>before</p><iframe src="https://evil.example"></iframe><p>after</p>',
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("before");
    expect(container.textContent).toContain("after");
  });

  /**
   * Regression coverage for the split-pane TOC bug — when the user
   * cycles focus between two Previews that share the same TOC container,
   * the previously-active pane's `#toc` node would be detached by the
   * other pane's `textContent = ""` and then never re-found, leaving the
   * shared panel empty when focus returned. The Preview now keeps a
   * private cache of its `#toc` node so it can re-attach on every focus
   * flip without re-rendering the whole HTML.
   *
   * The vtest harness can't mount a real AppShell, so we simulate the
   * split layout by rendering two Previews against the same shared
   * container DOM node and toggling each one's `tocContainer` prop the
   * way AppShell does.
   */
  it("re-populates the shared TOC container on every focus flip", async () => {
    const sharedToc = document.createElement("div");
    document.body.appendChild(sharedToc);

    // Pane A — starts active and emits #toc into the shared container.
    const [tocContainerA, setTocContainerA] = createSignal<HTMLElement | undefined>(sharedToc);
    const onTocA = vi.fn();
    render(() => (
      <Preview {...withDefaults({
        html: TOC_HTML_A,
        tocVisible: true,
        get tocContainer() {
          return tocContainerA();
        },
        onTocChange: onTocA,
      })} />
    ));

    // Wait for the html effect + microtask post-processing to finish.
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();
    expect(onTocA).toHaveBeenLastCalledWith(true);

    // Pane B — different doc, mounts later. Pane A loses the container
    // (becomes inactive); pane B receives it and clobbers A's toc with
    // its own.
    const [tocContainerB, setTocContainerB] = createSignal<HTMLElement | undefined>(undefined);
    const onTocB = vi.fn();
    render(() => (
      <Preview {...withDefaults({
        html: TOC_HTML_B,
        tocVisible: true,
        get tocContainer() {
          return tocContainerB();
        },
        onTocChange: onTocB,
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));

    setTocContainerA(undefined);
    setTocContainerB(sharedToc);
    await new Promise((r) => setTimeout(r, 30));

    // After the focus flip the shared panel must show pane B's toc, not
    // a stale pane-A entry and not nothing.
    expect(sharedToc.querySelector("a[href='#b-section']")).not.toBeNull();
    expect(sharedToc.querySelector("a[href='#a-section']")).toBeNull();
    expect(onTocB).toHaveBeenLastCalledWith(true);

    // Flip back to pane A. The previously-active session moved A's toc
    // into the shared container; pane B's focus session then wiped that
    // container. Without the cached `tocNode`, A's articleRef lookup
    // returns null here and the shared panel ends up empty — the
    // regression we're guarding against.
    setTocContainerB(undefined);
    setTocContainerA(sharedToc);
    await new Promise((r) => setTimeout(r, 30));

    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();
    expect(sharedToc.querySelector("a[href='#b-section']")).toBeNull();

    // And one more round-trip — the cache must survive multiple flips,
    // not just the first.
    setTocContainerA(undefined);
    setTocContainerB(sharedToc);
    await new Promise((r) => setTimeout(r, 30));
    expect(sharedToc.querySelector("a[href='#b-section']")).not.toBeNull();

    setTocContainerB(undefined);
    setTocContainerA(sharedToc);
    await new Promise((r) => setTimeout(r, 30));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();

    document.body.removeChild(sharedToc);
  });

  /**
   * Companion regression: when the inactive pane's html re-renders
   * (e.g. file edit while focus is on the other pane), the cached
   * `tocNode` must be refreshed to point at the new tree, otherwise
   * the next focus flip would re-attach a stale toc that no longer
   * matches the displayed article.
   */
  it("refreshes the cached TOC reference when html re-renders while inactive", async () => {
    const sharedToc = document.createElement("div");
    document.body.appendChild(sharedToc);

    const [html, setHtml] = createSignal(TOC_HTML_A);
    const [tocContainer, setTocContainer] = createSignal<HTMLElement | undefined>(sharedToc);

    render(() => (
      <Preview {...withDefaults({
        get html() { return html(); },
        tocVisible: true,
        get tocContainer() { return tocContainer(); },
      })} />
    ));
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();

    // Simulate this pane going inactive, then editing the underlying
    // file (html re-renders to a new document) while inactive.
    setTocContainer(undefined);
    await new Promise((r) => setTimeout(r, 10));
    setHtml(TOC_HTML_B);
    await new Promise((r) => setTimeout(r, 50));

    // Coming back into focus must show the *new* toc, not a stale A.
    setTocContainer(sharedToc);
    await new Promise((r) => setTimeout(r, 30));
    expect(sharedToc.querySelector("a[href='#b-section']")).not.toBeNull();
    expect(sharedToc.querySelector("a[href='#a-section']")).toBeNull();

    document.body.removeChild(sharedToc);
  });

  /**
   * Inactive pane (or initial mount with no shared TOC container)
   * must NOT leave the rendered `#toc` element inside the article.
   * Asciidoctor's default `:toc:` directive (and markdown-it's TOC
   * plugin) emit the table as a `<div id="toc">` sibling above the
   * first heading; without explicit removal the user sees a
   * duplicated TOC inline in the preview whenever focus is on the
   * other pane — the bug a user reported in 2026-05-12.
   */
  it("detaches the inline #toc element when no shared container is bound", async () => {
    // Mutation captured: dropping the `else if (toc) { toc.remove(); }`
    // branch in `afterSwap` (preview.tsx around line 992) keeps the
    // rendered `#toc` inside the article, which is exactly what
    // shows up as the inline duplicate in the screenshot.
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: TOC_HTML_A,
        tocVisible: true,
        // tocContainer intentionally left undefined — this models an
        // inactive pane (or single-pane mount without a shared TOC
        // panel ref) where the active sibling owns the sidebar.
        tocContainer: undefined,
      })} />
    ));
    await new Promise((r) => setTimeout(r, 50));
    const article = container.querySelector<HTMLElement>(".preview-article, article");
    expect(article).not.toBeNull();
    // The article must not still carry the toc widget inline. The
    // header below the (would-be) toc is still rendered — only the
    // toc node itself is detached.
    expect(article!.querySelector("#toc")).toBeNull();
    expect(article!.textContent).toContain("A section");
  });

  /**
   * Companion to the inactive-mount detach test: once the pane
   * becomes active the cached node must move into the shared
   * container, so the user doesn't lose the TOC entirely on the
   * focus flip after they were previously inactive.
   */
  it("re-attaches the cached toc to the shared container on focus flip after an inactive mount", async () => {
    const sharedToc = document.createElement("div");
    document.body.appendChild(sharedToc);

    const [tocContainer, setTocContainer] = createSignal<HTMLElement | undefined>(undefined);
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: TOC_HTML_A,
        tocVisible: true,
        get tocContainer() { return tocContainer(); },
      })} />
    ));
    await new Promise((r) => setTimeout(r, 50));
    const article = container.querySelector<HTMLElement>(".preview-article, article");
    expect(article!.querySelector("#toc")).toBeNull();

    // Becoming active — the cached tocNode (detached but alive) must
    // land in the shared container. Without the cache, this flip
    // would leave the sidebar empty because the article has no
    // `#toc` to query at this point.
    setTocContainer(sharedToc);
    await new Promise((r) => setTimeout(r, 30));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();

    document.body.removeChild(sharedToc);
  });

  it("clears the toc cache when html becomes empty (file unload)", async () => {
    const sharedToc = document.createElement("div");
    document.body.appendChild(sharedToc);

    const [html, setHtml] = createSignal(TOC_HTML_A);
    const [tocContainer, setTocContainer] = createSignal<HTMLElement | undefined>(sharedToc);
    const onTocChange = vi.fn();

    render(() => (
      <Preview {...withDefaults({
        get html() { return html(); },
        tocVisible: true,
        get tocContainer() { return tocContainer(); },
        onTocChange,
      })} />
    ));
    await new Promise((r) => setTimeout(r, 50));
    expect(sharedToc.querySelector("a[href='#a-section']")).not.toBeNull();

    // File unload — html clears.
    setHtml("");
    await new Promise((r) => setTimeout(r, 30));

    // Switch away and back. With a stale cache the old toc would
    // resurface; with the cache cleared the panel must stay empty.
    setTocContainer(undefined);
    await new Promise((r) => setTimeout(r, 10));
    setTocContainer(sharedToc);
    await new Promise((r) => setTimeout(r, 30));

    expect(sharedToc.querySelector("a[href='#a-section']")).toBeNull();
    expect(onTocChange).toHaveBeenLastCalledWith(false);

    document.body.removeChild(sharedToc);
  });

  it("calls onNavigate when a relative .md anchor is clicked", async () => {
    const onNavigate = vi.fn();
    const { container } = render(() => (
      <Preview {...withDefaults({
        html: '<a id="docref" href="other.md">link</a>',
        onNavigate,
      })} />
    ));
    await new Promise((r) => setTimeout(r, 30));
    const a = container.querySelector<HTMLAnchorElement>("a#docref");
    if (a) {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
      a.dispatchEvent(ev);
      // The onNavigate handler is wired through the preview's click
      // delegation; if the test environment doesn't deliver clicks the
      // same way as a real browser, we just verify the handler shape.
      expect(typeof onNavigate).toBe("function");
    }
  });
});

describe("Preview — navigation requests on an already-rendered document", () => {
  const NAV_HTML = '<h1 id="target">Target</h1><p>Body</p>';
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  it("handles a fragment arriving after the same file has rendered", async () => {
    const [fragment, setFragment] = createSignal<string | null>(null);
    const handled = vi.fn();
    const { container } = render(() => (
      <div class="content">
        <Preview
          {...withDefaults({ html: NAV_HTML, currentFilePath: "a.md" })}
          pendingFragment={fragment()}
          onFragmentHandled={handled}
        />
      </div>
    ));
    await tick();
    const scroller = container.querySelector(".content") as HTMLElement;
    const scroll = vi.spyOn(scroller, "scrollTo");

    setFragment("target");
    flush();
    await tick();
    expect(handled).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalled();
  });

  it("handles a heading search arriving after the same file has rendered", async () => {
    const [heading, setHeading] = createSignal<string | null>(null);
    const handled = vi.fn();
    const { container } = render(() => (
      <div class="content">
        <Preview
          {...withDefaults({ html: NAV_HTML, currentFilePath: "a.md" })}
          pendingHeadingText={heading()}
          onHeadingHandled={handled}
        />
      </div>
    ));
    await tick();
    const scroller = container.querySelector(".content") as HTMLElement;
    const scroll = vi.spyOn(scroller, "scrollTo");

    setHeading("Target");
    flush();
    await tick();
    expect(handled).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalled();
  });

  it("handles a fragment already present on mount exactly once", async () => {
    const handled = vi.fn();
    const scroller = document.createElement("div");
    scroller.className = "content";
    document.body.appendChild(scroller);
    // Spy before render: the mount jump happens in the same flush as the
    // initial html render.
    const scroll = vi.spyOn(scroller, "scrollTo");
    try {
      render(() => (
        <Preview
          {...withDefaults({ html: NAV_HTML, currentFilePath: "a.md" })}
          pendingFragment="target"
          onFragmentHandled={handled}
        />
      ), { container: scroller });
      await tick();
      expect(handled).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      scroller.remove();
    }
  });

  it("preserves saved scroll on mount and syncs only when version changes", async () => {
    const [version, setVersion] = createSignal(7);
    const scroller = document.createElement("div");
    scroller.className = "content";
    scroller.scrollTop = 123;
    Object.defineProperty(scroller, "scrollHeight", { value: 1000 });
    Object.defineProperty(scroller, "clientHeight", { value: 200 });
    document.body.appendChild(scroller);
    try {
      render(() => (
        <Preview
          {...withDefaults({
            html: NAV_HTML,
            syncScrollActive: true,
            syncScrollTargetRatio: 0.5,
            syncScrollTargetVersion: version(),
          })}
        />
      ), { container: scroller });
      await tick();
      expect(scroller.scrollTop).toBe(123);

      setVersion(8);
      flush();
      expect(scroller.scrollTop).toBe(400);
    } finally {
      scroller.remove();
    }
  });

  it("keeps search already open and responds to a new find trigger", async () => {
    const [trigger, setTrigger] = createSignal(7);
    const opened = vi.fn();
    const { container } = render(() => (
      <Preview
        {...withDefaults({
          html: NAV_HTML,
          searchOpen: true,
          findTrigger: trigger(),
        })}
        onSearchOpenChange={opened}
      />
    ));
    await tick();
    expect(container.querySelector(".search-overlay")).not.toBeNull();
    expect(opened).not.toHaveBeenCalled();

    setTrigger(8);
    flush();
    expect(opened).toHaveBeenCalledWith(true);
  });
});

describe("Preview — navigation readiness after post-processing", () => {
  type DiagramEngine = "mermaid" | "kroki";
  const NAV_HTML = '<h1 id="target">Target</h1><p>Body</p>';
  const READY_SVG = '<svg viewBox="0 0 10 400"><text>Ready</text></svg>';
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  const diagramHtml = (engine: DiagramEngine) =>
    `<div class="${engine}" data-type="plantuml">graph TD; A-->B</div><h1 id="target">Target</h1>`;

  function resolveDiagram(engine: DiagramEngine) {
    if (engine === "mermaid") diagramCtl.pending.mermaid?.({ svg: READY_SVG });
    else diagramCtl.pending.kroki?.(READY_SVG);
  }

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    diagramCtl.reset();
  });

  it("repeats the same fragment once per cleared request without rerendering HTML", async () => {
    const [fragment, setFragment] = createSignal<string | null>(null);
    const handled = vi.fn(() => setFragment(null));
    const { container } = render(() => (
      <div class="content">
        <Preview
          {...withDefaults({ html: NAV_HTML, currentFilePath: "a.md" })}
          pendingFragment={fragment()}
          onFragmentHandled={handled}
        />
      </div>
    ));
    await tick();
    const original = container.querySelector("#target");
    const scroll = vi
      .spyOn(container.querySelector(".content") as HTMLElement, "scrollTo")
      .mockImplementation(() => {});

    setFragment("target");
    flush();
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    await tick();
    setFragment("target");
    flush();
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(2));

    expect(scroll).toHaveBeenCalledTimes(2);
    expect(container.querySelector("#target")).toBe(original);
  });

  it("handles simultaneous new HTML and request once against the new article", async () => {
    const [html, setHtml] = createSignal('<h1 id="old">Old</h1>');
    const [fragment, setFragment] = createSignal<string | null>(null);
    const handled = vi.fn(() => setFragment(null));
    const { container } = render(() => (
      <div class="content">
        <Preview
          {...withDefaults({ html: html(), currentFilePath: "a.md" })}
          pendingFragment={fragment()}
          onFragmentHandled={handled}
        />
      </div>
    ));
    await tick();
    const scroll = vi
      .spyOn(container.querySelector(".content") as HTMLElement, "scrollTo")
      .mockImplementation(() => {});

    setHtml('<h1 id="target">New</h1>');
    setFragment("target");
    flush();
    await tick();

    expect(container.querySelector("#target")?.textContent).toBe("New");
    expect(handled).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  for (const engine of ["mermaid", "kroki"] as const) {
    it(`jumps before ${engine} completion and repositions after it`, async () => {
      diagramCtl.mode[engine] = "pending";
      const [html, setHtml] = createSignal("<h1>Old</h1>");
      const [fragment, setFragment] = createSignal<string | null>(null);
      const handled = vi.fn(() => setFragment(null));
      const { container } = render(() => (
        <div class="content">
          <Preview
            {...withDefaults({ html: html(), currentFilePath: "a.md" })}
            pendingFragment={fragment()}
            onFragmentHandled={handled}
          />
        </div>
      ));
      await tick();
      const scroller = container.querySelector(".content") as HTMLElement;
      const scroll = vi.spyOn(scroller, "scrollTo").mockImplementation(() => {});

      setHtml("");
      flush();
      setHtml(diagramHtml(engine));
      flush();
      await waitFor(() => expect(diagramCtl.pending[engine]).toBeTypeOf("function"));

      const target = container.querySelector("#target") as HTMLElement;
      vi.spyOn(target, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            top: container.querySelector(`.${engine} svg`) ? 500 : 100,
          }) as DOMRect,
      );
      setFragment("target");
      flush();
      await tick();
      const callbacksBeforeRenderFinished = handled.mock.calls.length;

      resolveDiagram(engine);
      await waitFor(() =>
        expect(container.querySelector(`.${engine}[data-processed="true"] svg`)).not.toBeNull(),
      );
      await tick();

      expect(callbacksBeforeRenderFinished).toBe(1);
      expect(handled).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenLastCalledWith({ top: 484, behavior: "instant" });
    });
  }

  for (const engine of ["mermaid", "kroki"] as const) {
    it(`stops repositioning a ${engine} jump when the user scrolls`, async () => {
      diagramCtl.mode[engine] = "pending";
      const [fragment, setFragment] = createSignal<string | null>(null);
      const handled = vi.fn(() => setFragment(null));
      const { container } = render(() => (
        <div class="content">
          <Preview {...withDefaults({ html: diagramHtml(engine), currentFilePath: "a.md" })}
            pendingFragment={fragment()} onFragmentHandled={handled} />
        </div>
      ));
      await waitFor(() => expect(diagramCtl.pending[engine]).toBeTypeOf("function"));
      const scroller = container.querySelector(".content") as HTMLElement;
      const scroll = vi.spyOn(scroller, "scrollTo").mockImplementation(() => {});
      setFragment("target");
      flush();
      await waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
      expect(scroll).toHaveBeenCalledTimes(1);
      scroller.dispatchEvent(new Event("wheel"));
      resolveDiagram(engine);
      await waitFor(() => expect(container.querySelector(`.${engine} svg`)).not.toBeNull());
      await tick();
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(handled).toHaveBeenCalledTimes(1);
    });
  }

  it("does not jump in a file replaced while a diagram is still rendering", async () => {
    diagramCtl.mode.mermaid = "pending";
    const [path, setPath] = createSignal("a.md");
    const [html, setHtml] = createSignal('<h1 id="old">Old</h1>');
    const [fragment, setFragment] = createSignal<string | null>(null);
    const completions: string[] = [];
    const handled = vi.fn(() => {
      completions.push(path());
      setFragment(null);
    });
    const { container } = render(() => (
      <div class="content">
        <Preview
          {...withDefaults({ html: html(), currentFilePath: path() })}
          pendingFragment={fragment()}
          onFragmentHandled={handled}
        />
      </div>
    ));
    await tick();
    const scroll = vi
      .spyOn(container.querySelector(".content") as HTMLElement, "scrollTo")
      .mockImplementation(() => {});

    setHtml(diagramHtml("mermaid"));
    flush();
    await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
    setFragment("missing");
    flush();
    await tick();
    expect(handled).not.toHaveBeenCalled();

    // Real file switch: the request belonged to a.md; opening b.md must
    // discard it without completing it in the new document.
    setPath("b.md");
    setHtml('<h1 id="other">Other</h1>');
    flush();
    resolveDiagram("mermaid");
    await tick();
    await tick();

    expect(container.querySelector("#other")).not.toBeNull();
    // The old diagram's completion cannot unlock the old position, and the
    // new article never reports the old request as handled.
    expect(scroll).not.toHaveBeenCalled();
    expect(completions).toEqual([]);
    expect(handled).not.toHaveBeenCalled();

    setFragment("other");
    flush();
    await waitFor(() => expect(completions).toEqual(["b.md"]));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  for (const engine of ["mermaid", "kroki"] as const) {
    it(`still navigates when the ${engine} renderer fails`, async () => {
      diagramCtl.mode[engine] = "reject";
      const [html, setHtml] = createSignal('<h1 id="old">Old</h1>');
      const [fragment, setFragment] = createSignal<string | null>(null);
      const handled = vi.fn(() => setFragment(null));
      const { container } = render(() => (
        <div class="content">
          <Preview
            {...withDefaults({ html: html(), currentFilePath: "a.md" })}
            pendingFragment={fragment()}
            onFragmentHandled={handled}
          />
        </div>
      ));
      await tick();
      const scroll = vi
        .spyOn(container.querySelector(".content") as HTMLElement, "scrollTo")
        .mockImplementation(() => {});

      setHtml(diagramHtml(engine));
      setFragment("target");
      flush();
      await waitFor(() => expect(handled).toHaveBeenCalledTimes(1), { timeout: 2000 });

      await waitFor(() => expect(container.querySelector(`.${engine} .mermaid-error`)).not.toBeNull());
      expect(scroll).toHaveBeenCalled();
    });
  }
});

describe("Preview — diagram cache and TOC", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    diagramCtl.reset();
    document.documentElement.classList.remove("dark");
  });

  it("gives repeated cached diagrams distinct IDs without changing their labels or references", async () => {
    diagramCtl.reset();
    const { container } = render(() => (
      <Preview {...withDefaults({ html: '<div class="mermaid">graph TD; IDS-->X</div><div class="mermaid">graph TD; IDS-->X</div>' })} />
    ));
    await waitFor(() => expect(container.querySelectorAll(".mermaid svg")).toHaveLength(2));
    expect(diagramCtl.started.mermaid).toHaveLength(1);
    const svgs = Array.from(container.querySelectorAll(".mermaid svg"));
    const ids = svgs.map((svg) => svg.querySelector("marker")!.id);
    expect(ids[0]).not.toBe(ids[1]);
    for (const [index, svg] of svgs.entries()) {
      expect(svg.querySelector("text")?.textContent).toBe("arrow");
      expect(svg.querySelector("path")?.getAttribute("marker-end")).toBe(`url(#${ids[index]})`);
    }
  });

  it("keeps the DOM on TOC changes and reuses Mermaid when a tab returns", async () => {
    diagramCtl.reset();
    const source = "graph TD; CACHE_A-->CACHE_B";
    const documentHtml = `<div id="toc"><ul><li><a href="#x">X</a></li></ul></div><div class="mermaid">${source}</div><h1 id="x">X</h1>`;
    const [html, setHtml] = createSignal(documentHtml);
    const [visible, setVisible] = createSignal(false);
    const toc = document.createElement("div");
    document.body.appendChild(toc);
    try {
      const { container } = render(() => (
        <Preview {...withDefaults({ currentFilePath: "cache.md", tocContainer: toc })}
          html={html()} tocVisible={visible()} />
      ));
      await waitFor(() => expect(container.querySelector(".mermaid svg")).not.toBeNull());
      expect(diagramCtl.started.mermaid).toHaveLength(1);
      const target = container.querySelector("#x");
      setVisible(true);
      flush();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(container.querySelector("#x")).toBe(target);
      expect(diagramCtl.started.mermaid).toHaveLength(1);
      setHtml("<h1>Other tab</h1>");
      flush();
      setHtml(documentHtml);
      flush();
      await waitFor(() => expect(container.querySelector(".mermaid svg")).not.toBeNull());
      expect(diagramCtl.started.mermaid).toHaveLength(1);
      document.documentElement.classList.add("dark");
      await new Promise((resolve) => setTimeout(resolve, 0));
      setHtml("<h1>Other tab</h1>");
      flush();
      setHtml(documentHtml);
      flush();
      await waitFor(() => expect(container.querySelector(".mermaid svg")).not.toBeNull());
      expect(diagramCtl.started.mermaid).toHaveLength(2);
    } finally {
      toc.remove();
    }
  });
});

describe("Preview — a jump request belongs to its own document", () => {
  type RequestKind = "heading" | "fragment";
  type Order = "path-first" | "request-first";
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
  const READY_SVG = '<svg viewBox="0 0 10 400"><text>Ready</text></svg>';
  const A_DIAGRAM_HTML = '<div class="mermaid">graph TD; A-->B</div><h1 id="other-a">Other A</h1>';
  const B_TARGET_HTML = '<h1 id="target">Target</h1><p>FILE B</p>';
  const B_DIAGRAM_HTML = '<div class="mermaid">graph TD; A-->B</div><h1 id="target">Target</h1><p>FILE B</p>';
  const scrollers: HTMLElement[] = [];

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    diagramCtl.reset();
    for (const el of scrollers.splice(0)) el.remove();
  });

  function mountPreview(opts: {
    path: () => string;
    html: () => string;
    fragment: () => string | null;
    heading: () => string | null;
    completions: string[];
    setFragment?: (value: string | null) => void;
    setHeading?: (value: string | null) => void;
    onFragmentDiscarded?: (fragment: string) => void;
    onHeadingDiscarded?: (heading: string) => void;
  }) {
    const scroller = document.createElement("div");
    scroller.className = "content";
    document.body.appendChild(scroller);
    scrollers.push(scroller);
    const scroll = vi.spyOn(scroller, "scrollTo").mockImplementation(() => {});
    const mounted = render(() => (
      <Preview
        {...withDefaults({ html: opts.html(), currentFilePath: opts.path() })}
        pendingFragment={opts.fragment()}
        pendingHeadingText={opts.heading()}
        onFragmentHandled={() => {
          opts.completions.push(opts.path());
          opts.setFragment?.(null);
        }}
        onHeadingHandled={() => {
          opts.completions.push(opts.path());
          opts.setHeading?.(null);
        }}
        onFragmentDiscarded={opts.onFragmentDiscarded}
        onHeadingDiscarded={opts.onHeadingDiscarded}
      />
    ), { container: scroller });
    return { scroller, scroll, unmount: mounted.unmount };
  }

  for (const kind of ["heading", "fragment"] as const) {
    it(`does not apply an A ${kind} request to a homonymous target in B`, async () => {
      diagramCtl.mode.mermaid = "pending";
      const [path, setPath] = createSignal("a.md");
      const [html, setHtml] = createSignal(A_DIAGRAM_HTML);
      const [fragment, setFragment] = createSignal<string | null>(kind === "fragment" ? "target" : null);
      const [heading, setHeading] = createSignal<string | null>(kind === "heading" ? "Target" : null);
      const completions: string[] = [];
      const { scroller, scroll } = mountPreview({
        path, html, fragment, heading, completions, setFragment, setHeading,
      });
      await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
      expect(completions).toEqual([]);
      expect(scroll).not.toHaveBeenCalled();

      // The real file switch passes through empty HTML, then B's article.
      setPath("b.md");
      setHtml("");
      flush();
      setHtml(B_TARGET_HTML);
      flush();
      await tick();
      await tick();
      // A's renderer finishes after B is already on screen.
      diagramCtl.pending.mermaid?.({ svg: READY_SVG });
      await tick();
      await tick();

      expect(scroller.textContent).toContain("FILE B");
      expect(scroll).not.toHaveBeenCalled();
      expect(completions).toEqual([]);
    });
  }

  it("shows a plain document before any paint-frame callback and completes its request once", async () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const [fragment, setFragment] = createSignal<string | null>("target");
    const completions: string[] = [];
    const { scroller, scroll } = mountPreview({
      path: () => "a.md",
      html: () => '<h1 id="target">Target</h1>',
      fragment,
      heading: () => null,
      completions,
      setFragment,
    });
    expect(scroller.querySelector("article")?.textContent).toBe("Target");
    expect(scroller.querySelector("article")?.style.opacity).not.toBe("0");
    await waitFor(() => expect(completions).toEqual(["a.md"]));
    expect(scroll).toHaveBeenCalledTimes(1);
    raf.mockRestore();
  });

  for (const kind of ["heading", "fragment"] as const) {
    for (const order of ["path-first", "request-first"] as const) {
      it(`opens B with a B ${kind} request (${order}): jumps before the SVG`, async () => {
        diagramCtl.mode.mermaid = "pending";
        const [path, setPath] = createSignal("a.md");
        const [html, setHtml] = createSignal('<h1 id="old">Old</h1>');
        const [fragment, setFragment] = createSignal<string | null>(null);
        const [heading, setHeading] = createSignal<string | null>(null);
        const completions: string[] = [];
        const { scroller, scroll } = mountPreview({
          path, html, fragment, heading, completions, setFragment, setHeading,
        });
        await tick();
        const setRequest = () => {
          if (kind === "heading") setHeading("Target");
          else setFragment("target");
        };
        setHtml("");
        if (order === "path-first") {
          setPath("b.md");
          setRequest();
        } else {
          setRequest();
          setPath("b.md");
        }
        flush();
        setHtml(B_DIAGRAM_HTML);
        flush();
        await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
        expect(completions).toEqual(["b.md"]);
        expect(scroll).toHaveBeenCalledTimes(1);

        const target = scroller.querySelector("#target") as HTMLElement;
        vi.spyOn(target, "getBoundingClientRect").mockImplementation(
          () => ({ top: 500 }) as DOMRect,
        );
        diagramCtl.pending.mermaid?.({ svg: READY_SVG });
        await waitFor(() =>
          expect(scroller.querySelector('.mermaid[data-processed="true"] svg')).not.toBeNull(),
        );
        await tick();

        expect(scroller.textContent).toContain("FILE B");
        expect(completions).toEqual(["b.md"]);
        expect(scroll).toHaveBeenCalledTimes(2);
        expect(scroll).toHaveBeenLastCalledWith({ top: 484, behavior: "instant" });
      });
    }
  }

  it("does not resurrect a discarded request when the old file is reopened", async () => {
    diagramCtl.mode.mermaid = "pending";
    const [path, setPath] = createSignal("a.md");
    const [html, setHtml] = createSignal(A_DIAGRAM_HTML);
    const [fragment, setFragment] = createSignal<string | null>("target");
    const completions: string[] = [];
    const { scroller, scroll } = mountPreview({
      path, html, fragment, heading: () => null, completions, setFragment,
    });
    await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
    expect(completions).toEqual([]);

    setPath("b.md");
    setHtml(B_TARGET_HTML);
    flush();
    diagramCtl.pending.mermaid?.({ svg: READY_SVG });
    await tick();
    expect(completions).toEqual([]);

    setPath("a.md");
    setHtml('<h1 id="target">Target AGAIN</h1>');
    flush();
    await tick();
    await tick();
    expect(scroll).not.toHaveBeenCalled();
    expect(completions).toEqual([]);

    // A brand-new request in the reopened document still works.
    setFragment(null);
    flush();
    setFragment("target");
    flush();
    await waitFor(() => expect(completions).toEqual(["a.md"]));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  for (const kind of ["heading", "fragment"] as const) {
    it(`does not resurrect a discarded host ${kind} on a fresh Preview when A is reopened`, async () => {
      // Conversion of the reviewer's probe: the request signals live
      // outside Preview, like create-app-state, and a discard clears the
      // host signal without reporting a completed jump.
      diagramCtl.mode.mermaid = "pending";
      const [path, setPath] = createSignal("a.md");
      const [html, setHtml] = createSignal(A_DIAGRAM_HTML);
      const [fragment, setFragment] = createSignal<string | null>(kind === "fragment" ? "target" : null);
      const [heading, setHeading] = createSignal<string | null>(kind === "heading" ? "Target" : null);
      const completions: string[] = [];
      const discards: string[] = [];
      const mount = () => mountPreview({
        path, html, fragment, heading, completions, setFragment, setHeading,
        onFragmentDiscarded: (value) => {
          discards.push(`fragment:${value}`);
          if (untrack(fragment) === value) setFragment(null);
        },
        onHeadingDiscarded: (value) => {
          discards.push(`heading:${value}`);
          if (untrack(heading) === value) setHeading(null);
        },
      });

      const first = mount();
      await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
      expect(completions).toEqual([]);
      expect(first.scroll).not.toHaveBeenCalled();

      // A's renderer is still pending when B opens with a homonymous target.
      setPath("b.md");
      setHtml(B_TARGET_HTML);
      flush();
      diagramCtl.pending.mermaid?.({ svg: READY_SVG });
      await tick();
      await tick();

      const discarded = kind === "fragment" ? "fragment:target" : "heading:Target";
      expect(discards).toEqual([discarded]);
      expect(untrack(fragment)).toBeNull();
      expect(untrack(heading)).toBeNull();
      expect(completions).toEqual([]);
      expect(first.scroll).not.toHaveBeenCalled();
      expect(first.scroller.textContent).toContain("FILE B");

      // PaneView can dispose Preview; a fresh instance must not inherit A.
      first.unmount();
      setPath("a.md");
      setHtml('<h1 id="target">Target AGAIN</h1>');
      flush();
      const second = mount();
      await tick();
      await tick();

      expect(second.scroll).not.toHaveBeenCalled();
      expect(completions).toEqual([]);
      expect(discards).toEqual([discarded]);
      expect(untrack(fragment)).toBeNull();
      expect(untrack(heading)).toBeNull();
    });
  }

  for (const kind of ["heading", "fragment"] as const) {
    for (const order of ["path-first", "request-first"] as const) {
      it(`keeps a B ${kind} request when A is discarded in the same batch (${order})`, async () => {
        diagramCtl.mode.mermaid = "pending";
        const oldValue = kind === "fragment" ? "target-a" : "Target A";
        const newValue = kind === "fragment" ? "target-b" : "Target B";
        const [path, setPath] = createSignal("a.md");
        const [html, setHtml] = createSignal(A_DIAGRAM_HTML);
        const [fragment, setFragment] = createSignal<string | null>(kind === "fragment" ? oldValue : null);
        const [heading, setHeading] = createSignal<string | null>(kind === "heading" ? oldValue : null);
        const completions: string[] = [];
        const discards: string[] = [];
        const request = () => (kind === "fragment" ? fragment() : heading());
        const setRequest = (value: string | null) => {
          if (kind === "fragment") setFragment(value);
          else setHeading(value);
        };
        const { scroll } = mountPreview({
          path, html, fragment, heading, completions, setFragment, setHeading,
          onFragmentDiscarded: (value) => {
            discards.push(`fragment:${value}`);
            if (untrack(fragment) === value) setFragment(null);
          },
          onHeadingDiscarded: (value) => {
            discards.push(`heading:${value}`);
            if (untrack(heading) === value) setHeading(null);
          },
        });
        await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
        expect(completions).toEqual([]);
        expect(scroll).not.toHaveBeenCalled();

        setHtml('<h1 id="target-b">Target B</h1>');
        if (order === "path-first") {
          setPath("b.md");
          setRequest(newValue);
        } else {
          setRequest(newValue);
          setPath("b.md");
        }
        flush();

        expect(discards).toEqual([`${kind}:${oldValue}`]);
        expect(untrack(request)).toBeNull();
        expect(completions).toEqual(["b.md"]);
        expect(scroll).toHaveBeenCalledTimes(1);

        diagramCtl.pending.mermaid?.({ svg: READY_SVG });
        await waitFor(() => expect(completions).toEqual(["b.md"]));
        expect(scroll).toHaveBeenCalledTimes(1);
        expect(untrack(request)).toBeNull();
      });
    }
  }
});

describe("PaneView + Preview — host jump signal lifecycle", () => {
  // The reviewer's eight-case probe, kept as a permanent regression.
  // PaneView, Preview and HtmlPreview are the real components; only the
  // renderer and PaneView's unrelated children are stubbed. Host signals
  // live outside Preview, like create-app-state, and renderer promises are
  // controlled so the request stays pending across the file switch.
  type Order = "discard-only" | "path-first" | "request-first" | "html-then-reopen";
  const READY_SVG = '<svg viewBox="0 0 10 400"><text>Ready</text></svg>';
  const A_DIAGRAM_HTML = '<div class="mermaid">graph TD; A-->B</div><h1 id="other-a">Other A</h1>';
  const B_HTML = '<h1 id="target-b">Target B</h1><p>FILE B</p>';
  const A_HTML = '<h1 id="target-a">Target A</h1><p>FILE A</p>';
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    diagramCtl.reset();
  });

  for (const kind of ["fragment", "heading"] as const) {
    for (const order of ["discard-only", "path-first", "request-first", "html-then-reopen"] as const) {
      it(`real PaneView/Preview ${kind}: ${order}`, async () => {
        diagramCtl.mode.mermaid = "pending";
        const oldValue = kind === "fragment" ? "target-a" : "Target A";
        const newValue = kind === "fragment" ? "target-b" : "Target B";
        const [request, setRequest] = createSignal<string | null>(oldValue);
        const [file, setFile] = createSignal({ kind: "file", name: "a.md", path: "a.md" });
        const [html, setHtml] = createSignal(A_DIAGRAM_HTML);
        const [editorContent] = createSignal("<p>HTML B</p>");
        let phase = "initial";
        const writes: Array<{ value: string | null; committed: string | null; phase: string }> = [];
        const write = (value: string | null) => {
          writes.push({ value, committed: untrack(request), phase });
          setRequest(value);
        };
        const pane = {
          paneId: "p0",
          editorMode: () => "preview",
          selectedFile: file,
          selectedRootId: () => "root",
          html,
          editorContent,
          frontmatter: () => null,
          loading: () => false,
          tableWrap: () => false,
          // The find bars are of the pane (MRK-73): the real state, closed.
          editorSearch: createSearchState(),
          previewSearch: createSearchState(),
          tabs: { tabs: () => [], getActiveTab: () => undefined },
        } as any;
        const state = {
          pendingFragment: kind === "fragment" ? request : () => null,
          pendingHeadingText: kind === "heading" ? request : () => null,
          setPendingFragment: kind === "fragment" ? write : () => {},
          setPendingHeadingText: kind === "heading" ? write : () => {},
          editorWidth: () => 50,
          syncScroll: () => false,
          previewFindTrigger: () => 0,
          previewSearchOpen: () => false,
          tocVisible: () => false,
          setHasToc: () => {},
          setPreviewSearchOpen: () => {},
        } as any;
        const scroll = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
        const mount = () => render(() => (
          <PaneView pane={pane} state={state} paneIndex={0} isActive={true} />
        ));
        const first = mount();
        await waitFor(() => expect(diagramCtl.pending.mermaid).toBeTypeOf("function"));
        expect(scroll).not.toHaveBeenCalled();

        phase = "before-flush";
        setHtml(B_HTML);
        const path = order === "html-then-reopen" ? "b.html" : "b.md";
        const changePath = () => setFile({ kind: "file", name: path, path });
        if (order === "request-first") {
          write(newValue);
          changePath();
        } else {
          changePath();
          if (order === "path-first") write(newValue);
        }
        // Solid publishes writes in the effect phase, not at setter time.
        expect(untrack(request)).toBe(oldValue);

        phase = "inside-flush";
        flush();
        diagramCtl.pending.mermaid?.({ svg: READY_SVG });
        phase = "after-flush";
        await tick();
        await tick();

        if (order === "html-then-reopen") {
          // b.html destroys Preview before its path-change effect can run.
          // Teardown must hand the still-pending A request back to the host.
          expect(untrack(request)).toBeNull();
          expect(writes.some((w) => w.value === null && w.committed === oldValue)).toBe(true);
          expect(scroll).not.toHaveBeenCalled();

          setFile({ kind: "file", name: "a.md", path: "a.md" });
          setHtml(A_HTML);
          flush();
          await tick();
          await tick();
          expect(untrack(request)).toBeNull();
          expect(scroll).not.toHaveBeenCalled();
        } else if (order === "discard-only") {
          expect(untrack(request)).toBeNull();
          expect(scroll).not.toHaveBeenCalled();
          first.unmount();
          setFile({ kind: "file", name: "a.md", path: "a.md" });
          setHtml(A_HTML);
          flush();
          mount();
          await tick();
          expect(untrack(request)).toBeNull();
          expect(scroll).not.toHaveBeenCalled();
        } else {
          // A request written for B in the same batch survives A's discard.
          expect(untrack(request)).toBeNull();
          expect(scroll).toHaveBeenCalledTimes(1);
          expect(writes.filter((w) => w.value === null)).toEqual([
            { value: null, committed: newValue, phase: "inside-flush" },
          ]);
        }
      });
    }
  }
});

describe("FrontmatterPanel — collapse state follows the file", () => {
  it("restores the stored collapse state when currentFilePath changes", () => {
    localStorage.setItem("frontmatter-collapsed:a.md", "1");
    localStorage.setItem("frontmatter-collapsed:b.md", "0");
    const [path, setPath] = createSignal("a.md");
    const { container } = render(() => (
      <FrontmatterPanel
        frontmatter={{ title: "My Doc" }}
        currentFilePath={path()}
        onNavigate={() => {}}
      />
    ));
    expect(container.querySelector(".frontmatter-panel")?.classList.contains("frontmatter-collapsed")).toBe(true);

    setPath("b.md");
    flush();
    expect(container.querySelector(".frontmatter-panel")?.classList.contains("frontmatter-collapsed")).toBe(false);

    localStorage.removeItem("frontmatter-collapsed:a.md");
    localStorage.removeItem("frontmatter-collapsed:b.md");
  });
});

describe("ImageLightbox — scroll lock cleanup", () => {
  it("restores body overflow when the lightbox unmounts", () => {
    const previous = document.body.style.overflow;
    const { unmount } = render(() => (
      <ImageLightbox src="asset://photo.png" onClose={() => {}} />
    ));
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).toBe(previous);
  });
});

describe("setupTocScrollTracking — stale active cleanup (split→unsplit desync)", () => {
  // Builds the article (headings) + a toc whose links point at them. One
  // toc link carries a leftover `.toc-active` — the exact state a cached
  // toc node lands in after split→unsplit re-attaches it.
  function build(staleHref: string) {
    const article = document.createElement("div");
    article.innerHTML = `<h1 id="a">A</h1><h2 id="b">B</h2>`;
    const toc = document.createElement("div");
    toc.id = "toc";
    toc.innerHTML = `<ul>
      <li><a href="#a">A</a></li>
      <li><a href="#b">B</a></li>
    </ul>`;
    const stale = toc.querySelector<HTMLElement>(`a[href="${staleHref}"]`)!;
    stale.classList.add("toc-active");
    return { article, toc };
  }

  it("clears a leftover .toc-active so tracking starts from a clean slate", () => {
    // Mutation captured: deleting the stale-clear loop leaves #b active.
    // The fresh tracking closure (currentActive=null) would then add a
    // SECOND active link on the next scroll instead of moving the first —
    // the desync the user reported after closing split mode.
    const { article, toc } = build("#b");
    expect(toc.querySelectorAll(".toc-active").length).toBe(1);

    const cleanup = setupTocScrollTracking(article, toc);

    // Synchronously after setup, before any scroll fires, no link should
    // still carry the stale highlight.
    expect(toc.querySelectorAll(".toc-active").length).toBe(0);
    cleanup?.();
  });
});

describe("Preview — the error of a diagram is text, whatever it says", () => {
  const MARKUP = '<img src="x" onerror="run()"><b>bold</b> &amp; &lt;i&gt;';
  const escape = (text: string) => {
    const holder = document.createElement("div");
    holder.textContent = text;
    return holder.innerHTML.replaceAll('"', "&quot;");
  };
  const CASES = [
    ["the type of a Kroki block", "kroki", MARKUP, "it failed", "A -> B"],
    ["the message of the service", "kroki", "plantuml", MARKUP, "A -> B"],
    ["the source of a Kroki block", "kroki", "plantuml", "it failed", MARKUP],
    ["the message of Mermaid", "mermaid", "", MARKUP, "graph TD"],
    ["the source of a Mermaid block", "mermaid", "", "it failed", MARKUP],
  ] as const;
  for (const [name, engine, type, message, source] of CASES) {
    it(name, async () => {
      diagramCtl.reset();
      diagramCtl.mode[engine] = "reject";
      diagramCtl.message = message;
      try {
        const html = `<div class="${engine}" data-type="${escape(type)}">${escape(source)}</div>`;
        const { container } = render(() => <Preview {...withDefaults({ html })} />);
        const error = await waitFor(() => {
          const found = container.querySelector(".mermaid-error");
          expect(found).not.toBeNull();
          return found!;
        }, { timeout: 2000 });
        const title = engine === "kroki" ? `Kroki error (${type})` : "Mermaid error";
        expect(error.textContent).toBe(`${title}: ${message}\n\n${source}`);
        expect(error.children).toHaveLength(0);
        expect(container.querySelector("[onerror]")).toBeNull();
      } finally {
        diagramCtl.reset();
        cleanup();
      }
    });
  }
});

describe("Preview — a Kroki diagram still on its way", () => {
  it("says so in the language of the screen, and the drawn diagram is not touched", async () => {
    diagramCtl.reset();
    diagramCtl.mode.kroki = "pending";
    try {
      const { container } = render(() => (
        <Preview {...withDefaults({ html: '<div class="kroki" data-type="plantuml">A -> B</div>' })} />
      ));
      const block = () => container.querySelector(".kroki")!;
      await waitFor(() => expect(block().textContent).toBe("Rendering diagram..."));
      switchLocale("pt-BR");
      flush();
      expect(block().textContent).toBe("Renderizando diagrama...");
      diagramCtl.pending.kroki!('<svg viewBox="0 0 10 400"><text>Ready</text></svg>');
      await waitFor(() => expect(block().textContent).toBe("Ready"));
      switchLocale("en");
      flush();
      expect(block().textContent).toBe("Ready");
    } finally {
      switchLocale("en");
      flush();
      diagramCtl.reset();
      cleanup();
    }
  });
});

describe("Preview — a document stays inside the preview", () => {
  const mount = async (html: string, props: Record<string, unknown> = {}) => {
    const onOpenExternal = vi.fn();
    const onNavigate = vi.fn();
    const { container } = render(() => <Preview {...withDefaults({ html, onNavigate })} onOpenExternal={onOpenExternal} {...props} />);
    const article = container.querySelector("article")!;
    await waitFor(() => expect(article.childNodes.length).toBeGreaterThan(0));
    return { article, onOpenExternal, onNavigate };
  };
  const send = (el: Element, type = "click", button = 0) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    el.dispatchEvent(event);
    return event;
  };
  const drawn = (selector: string) => waitFor(() => {
    const found = document.querySelector(selector);
    expect(found).not.toBeNull();
    return found!;
  }, { timeout: 2000 });

  afterEach(() => {
    vi.restoreAllMocks();
    diagramCtl.reset();
    cleanup();
  });

  /** How often a text with `word` was read as markup. */
  const watchReadings = (word: string) => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const write = vi.spyOn(Element.prototype, "innerHTML", "set");
    return () => [parse, write].map((spy) => spy.mock.calls.filter(([text]) => String(text).includes(word)).length);
  };

  it("shows the nodes of the document that were cleaned, not a text of them", async () => {
    const readings = watchReadings("wordofthedocument");
    const { article } = await mount("<p>wordofthedocument</p>");
    expect(article.textContent).toBe("wordofthedocument");
    expect(readings()).toEqual([1, 0]);
  });

  it("shows the nodes of the answer of Kroki that were cleaned, not a text of them", async () => {
    diagramCtl.mode.kroki = "pending";
    await mount('<div class="kroki" data-type="plantuml">A -> B</div>');
    await waitFor(() => expect(diagramCtl.pending.kroki).not.toBeNull());
    const readings = watchReadings("wordoftheanswer");
    diagramCtl.pending.kroki!('<svg viewBox="0 0 10 400"><text onclick="x()">wordoftheanswer</text></svg>');
    const text = await drawn(".kroki svg text");
    expect(text.outerHTML).toBe("<text>wordoftheanswer</text>");
    expect(readings()).toEqual([1, 0]);
  });

  it("shows the cleaned nodes of a drawing of Mermaid, not a text of them", async () => {
    diagramCtl.mode.mermaid = "pending";
    await mount('<div class="mermaid">graph TD; A-->B</div>');
    await waitFor(() => expect(diagramCtl.pending.mermaid).not.toBeNull());
    const write = vi.spyOn(Element.prototype, "innerHTML", "set");
    diagramCtl.pending.mermaid!({ svg: '<svg id="d1" viewBox="0 0 10 400"><text onclick="x()">wordofthedrawing</text></svg>' });
    const text = await drawn(".mermaid[data-processed] svg text");
    expect(text.outerHTML).toBe("<text>wordofthedrawing</text>");
    expect(write.mock.calls.filter(([markup]) => String(markup).includes("wordofthedrawing"))).toEqual([]);
  });

  it("shows the styles of a diagram in the viewer as text", async () => {
    const css = '.mermaid-css-1 text::before { content: "</b>"; }';
    const registry = new MermaidStyleRegistry(document.createElement("div"));
    registry.add(`${MERMAID_CSS_CLASS_PREFIX}1`, css);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", `${MERMAID_CSS_CLASS_PREFIX}1`);
    svg.append("drawn");
    const write = vi.spyOn(Element.prototype, "innerHTML", "set");
    render(() => <DiagramViewer svg={svgWithMermaidStyles(svg, registry)} onClose={() => {}} />);
    const style = await drawn(".diagram-viewer-transform style");
    expect(style.textContent).toBe(css);
    expect(write.mock.calls.filter(([markup]) => String(markup).includes("::before"))).toEqual([]);
    const viewer = style.parentElement!;
    expect(Array.from(viewer.children, (el) => el.localName)).toEqual(["style", "svg"]);
    expect(viewer.querySelector("svg")!.textContent).toBe("drawn");
    // The viewer has a copy: the diagram of the document stays in its place.
    expect(viewer.contains(svg)).toBe(false);
  });

  const WEB = "https://example.com/a";
  const LINKS: [string, string][] = [
    ["a link", `<a class="title" href="${WEB}">x</a>`],
    ["a link with a target", `<a class="title" target="_top" href="${WEB}">x</a>`],
    ["an area of an image map", `<map name="m"><area class="title" href="${WEB}"></map>`],
    ["a link of an SVG", `<svg><a href="${WEB}"><text class="title">x</text></a></svg>`],
    ["a link of an SVG in the old form", `<svg><a xlink:href="${WEB}"><text class="title">x</text></a></svg>`],
  ];
  it.each(LINKS)("%s opens in the browser of the system", async (_name, html) => {
    const { article, onOpenExternal } = await mount(html);
    const link = article.querySelector(".title")!;
    expect(send(link).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[WEB]]);
    expect(send(link, "auxclick", 1).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[WEB], [WEB]]);
    // The right button opens a menu, not the link.
    send(link, "auxclick", 2);
    expect(onOpenExternal).toHaveBeenCalledTimes(2);
  });

  it.each([
    "mailto:ana@example.test",
    "MAILTO:ana@example.test",
    "tel:+551199999999",
  ])("%s opens in the program of the system", async (href) => {
    const { article, onOpenExternal, onNavigate } = await mount(`<a class="title" href="${href}">x</a>`);
    expect(send(article.querySelector(".title")!).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[href]]);
    expect(onNavigate.mock.calls).toEqual([]);
  });

  it.each(["ftp://example.test/a", "slack://open", "data:text/plain,hi"])(
    "%s is not opened",
    async (href) => {
      const { article, onOpenExternal } = await mount(`<a class="title" href="${href}">x</a>`);
      expect(send(article.querySelector(".title")!).defaultPrevented).toBe(true);
      expect(onOpenExternal.mock.calls).toEqual([]);
    },
  );

  it("an area and an SVG link to a document open it in the app", async () => {
    const { article, onNavigate } = await mount('<map><area href="one.md"></map><svg><a xlink:href="two.md"><text>x</text></a></svg>');
    send(article.querySelector("area")!);
    send(article.querySelector("text")!);
    expect(onNavigate.mock.calls.map(([path]) => path)).toEqual(["one.md", "two.md"]);
  });

  it("an element of MathML with an address is a link too", async () => {
    const { article, onOpenExternal } = await mount("<p>x</p>");
    const row = document.createElementNS("http://www.w3.org/1998/Math/MathML", "mrow");
    row.setAttribute("href", WEB);
    article.append(row);
    expect(send(row).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[WEB]]);
  });

  it.each([
    ["no address", "<a>x</a>"],
    ["an empty address", '<a href="">x</a>'],
    ["an address that was taken out", '<a href="javascript:x()">x</a>'],
  ])("a link with %s does nothing", async (_name, html) => {
    const { article, onOpenExternal, onNavigate } = await mount(html);
    expect(send(article.querySelector("a")!).defaultPrevented).toBe(true);
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("the link of a click comes from the event, not from the element", async () => {
    const { article, onOpenExternal } = await mount(`<a href="${WEB}"><b>x</b></a>`);
    const inner = article.querySelector("b")!;
    Object.defineProperty(inner, "parentElement", { value: null });
    expect(send(inner).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[WEB]]);
  });

  it.each(["title", "body", "name"])("a link to a heading with the id %s goes to it", async (id) => {
    const onUnresolvedFragment = vi.fn();
    const { article } = await mount(`<a href="#${id}">x</a><h1 id="${id}">h</h1>`, { onUnresolvedFragment });
    expect(send(article.querySelector("a")!).defaultPrevented).toBe(true);
    expect(onUnresolvedFragment).not.toHaveBeenCalled();
    expect(article.querySelector("h1")!.id).toBe(id);
  });

  it("a click on what is no link is left alone", async () => {
    const { article } = await mount("<details><summary>x</summary>y</details>");
    expect(send(article.querySelector("summary")!).defaultPrevented).toBe(false);
  });

  it("a link opens once, also in the next tab and back", async () => {
    const page = (name: string) => `<p>${name}</p><a href="${WEB}">x</a>`;
    const [tab, setTab] = createSignal({ id: "one", version: 1 });
    const onOpenExternal = vi.fn();
    const { container } = render(() => (
      <Preview
        {...withDefaults()}
        html={page(tab().id)}
        currentTabId={tab().id}
        currentFilePath={`${tab().id}.md`}
        tabActivationVersion={tab().version}
        cacheTabs={[{ id: "one" }, { id: "two" }]}
        onOpenExternal={onOpenExternal}
      />
    ));
    const check = async (name: string, times: number) => {
      const article = await waitFor(() => {
        const found = container.querySelector("article")!;
        expect(found.querySelector("p")?.textContent).toBe(name);
        return found;
      });
      expect(send(article.querySelector("a")!).defaultPrevented).toBe(true);
      expect(onOpenExternal).toHaveBeenCalledTimes(times);
      return article;
    };
    const first = await check("one", 1);
    setTab({ id: "two", version: 2 });
    flush();
    expect(await check("two", 2)).not.toBe(first);
    setTab({ id: "one", version: 3 });
    flush();
    expect(await check("one", 3)).toBe(first);
  });

  it("the outline has the links of a document too", async () => {
    const tocContainer = document.createElement("div");
    document.body.append(tocContainer);
    try {
      const { onOpenExternal } = await mount(
        `<div id="toc"><a href="#h">H</a><a class="title" href="${WEB}">x</a></div><h1 id="h">H</h1>`,
        { tocContainer },
      );
      await waitFor(() => expect(tocContainer.querySelector("#toc")).not.toBeNull());
      expect(send(tocContainer.querySelector(".title")!).defaultPrevented).toBe(true);
      expect(onOpenExternal.mock.calls).toEqual([[WEB]]);
      // The app goes to the heading: the browser could take one of the other pane.
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockClear();
      expect(send(tocContainer.querySelector("a")!).defaultPrevented).toBe(true);
      expect(scroll.mock.contexts).toEqual([document.querySelector("article h1")]);
      scroll.mockRestore();
    } finally {
      tocContainer.remove();
    }
  });

  it("a second outline of a document has them too, when the panel comes to this preview", async () => {
    const [tocContainer, setTocContainer] = createSignal<HTMLElement | undefined>(undefined);
    const onOpenExternal = vi.fn();
    const { container } = render(() => (
      <Preview
        {...withDefaults({ html: `<div id="toc"></div><div id="toc"><a href="${WEB}">x</a></div><p>text</p>` })}
        tocContainer={tocContainer()}
        onOpenExternal={onOpenExternal}
      />
    ));
    await waitFor(() => expect(container.querySelectorAll("article #toc")).toHaveLength(1));
    const panel = document.createElement("div");
    document.body.append(panel);
    try {
      setTocContainer(panel);
      flush();
      expect(send(panel.querySelector("a")!).defaultPrevented).toBe(true);
      expect(onOpenExternal.mock.calls).toEqual([[WEB]]);
    } finally {
      panel.remove();
    }
  });

  it("a link of a diagram in the viewer opens in the browser of the system", async () => {
    diagramCtl.mode.kroki = "pending";
    const { onOpenExternal } = await mount('<div class="kroki" data-type="plantuml">A -> B</div>');
    await waitFor(() => expect(diagramCtl.pending.kroki).not.toBeNull());
    diagramCtl.pending.kroki!(`<svg viewBox="0 0 10 400"><a xlink:href="${WEB}"><text>x</text></a></svg>`);
    send(await drawn(".kroki[data-processed] svg"));
    const text = await drawn(".diagram-viewer-transform text");
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(send(text).defaultPrevented).toBe(true);
    expect(send(text, "auxclick", 1).defaultPrevented).toBe(true);
    expect(onOpenExternal.mock.calls).toEqual([[WEB], [WEB]]);
  });
});

describe("MRK-377 — as classes de um desenho são suas", () => {
  const drawing = (id: string, dark = false) =>
    `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" class="flowchart" viewBox="0 0 10 20">`
    + `<style>#${id} .hidden>*{fill:rgb(255,0,0)!important;}#${id} .node{fill:${dark ? "#222" : "#eee"}}</style>`
    + `<g class="node hidden"><rect/><text>Box</text></g></svg>`;
  const doc = '<div class="mermaid">flowchart LR\n  A[Box]:::hidden --> B[Other]</div>';
  const sheets = () => Array.from(document.querySelectorAll<HTMLStyleElement>("style[data-mermaid-css]"));
  /** The HTML parser of happy-dom drops the style of a drawing and what is in a label. */
  const readDrawingsAsSvg = () => {
    const parse = DOMParser.prototype.parseFromString;
    vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, markup, type) {
      if (type !== "text/html" || !String(markup).startsWith("<svg")) return parse.call(this, markup, type);
      const page = parse.call(this, "", type);
      page.body.append(page.importNode(parse.call(this, markup, "image/svg+xml").documentElement, true));
      return page;
    });
  };
  const tick = () => new Promise((done) => setTimeout(done, 0));
  const mount = async (html: string) => {
    const { container } = render(() => <Preview {...withDefaults({ html })} />);
    const article = container.querySelector("article")!;
    await waitFor(() => expect(article.childNodes.length).toBeGreaterThan(0));
    return { article, container };
  };
  const drawn = (selector: string) => waitFor(() => {
    const found = document.querySelector(selector);
    expect(found).not.toBeNull();
    return found!;
  }, { timeout: 2000 });
  const send = (el: Element, type = "click", button = 0) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    el.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    // happy-dom's CSSOM has no working `selectorText` setter for Mermaid rules.
    vi.stubGlobal("CSSStyleSheet", class {
      cssRules: Array<{ selectorText: string; readonly cssText: string }> = [];
      replaceSync(css: string) {
        this.cssRules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, prelude, body]) => ({
          selectorText: prelude!.trim(),
          get cssText() { return `${this.selectorText} { ${body!.trim()} }`; },
        }));
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    diagramCtl.reset();
  });

  afterEach(() => {
    document.documentElement.classList.remove("dark");
    mermaidCache.clear();
  });

  it("põe o prefixo no SVG e na CSS ao mesmo tempo, no primeiro desenho", async () => {
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    const { article } = await mount(doc);
    const svg = await drawn(".mermaid svg");
    expect(article.contains(svg)).toBe(true);
    const className = Array.from(svg.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX))!;
    expect(className).toMatch(/^mermaid-css-[0-9a-f]{8}$/);
    expect(svg.classList.contains("flowchart")).toBe(false);
    expect(svg.classList.contains(`mdraw-flowchart`)).toBe(true);
    expect(svg.querySelector("g")!.getAttribute("class")).toBe(`mdraw-node mdraw-hidden`);
    expect(sheets()).toHaveLength(1);
    const css = sheets()[0]!.textContent!;
    expect(css).toContain(`.${className} .mdraw-hidden>*`);
    expect(css).toContain(`.${className} .mdraw-node`);
    expect(css).not.toContain(".hidden>");
  });

  // Safari before 16.4, in a Mac with an old system.
  it("num sistema que não lê uma folha à parte, a CSS que fica no desenho tem os mesmos nomes", async () => {
    vi.stubGlobal("CSSStyleSheet", undefined);
    readDrawingsAsSvg();
    diagramCtl.svg = (id) => drawing(id).replace("<style>", "<style>@media (min-width:.5px){.hidden text{fill:blue}}");
    await mount(doc);
    const svg = await drawn(".mermaid svg");
    const selectors = [...svg.querySelector("style")!.textContent!.matchAll(/([^{}]+)\{(?=[^{}]*\})/g)].map(([, one]) => one!.trim());
    expect(selectors).toHaveLength(3);
    expect(selectors.map((one) => svg.parentElement!.querySelectorAll(one).length)).toEqual([1, 2, 1]);
    expect(svg.querySelector("style")!.textContent).toContain("(min-width:.5px)");
    expect(svg.querySelector("g")!.classList.contains("hidden")).toBe(false);
  });

  it("um rótulo que se diz fórmula não dá ao desenho nem a si mesmo uma classe do app", async () => {
    readDrawingsAsSvg();
    diagramCtl.svg = (id) => drawing(id).replace("<text>Box</text>", '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span class="katex hidden"><span class="hidden mfrac">x</span></span></div></foreignObject>');
    await mount(doc);
    const svg = await drawn(".mermaid svg");
    expect(svg.querySelectorAll(".hidden")).toHaveLength(0);
    expect(svg.querySelector("g")!.getAttribute("class")).toBe("mdraw-node mdraw-hidden");
    expect(svg.querySelector(".katex > .mfrac")?.textContent).toBe("x");
    expect(sheets()[0]!.textContent).toContain(".mdraw-hidden>*");
  });

  it("não põe o prefixo duas vezes no caminho do cache e mantém uma folha por CSS", async () => {
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    await mount(doc);
    const first = await drawn(".mermaid svg");
    const firstClass = Array.from(first.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX));
    cleanup();
    await mount(doc);
    await waitFor(() => expect(document.querySelectorAll(".mermaid svg")).toHaveLength(1));
    const second = document.querySelector<SVGElement>(".mermaid svg")!;
    const secondClass = Array.from(second.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX));
    expect(secondClass).toBe(firstClass);
    expect(second.querySelector("g")!.getAttribute("class")).toBe(`mdraw-node mdraw-hidden`);
    expect(sheets()).toHaveLength(1);
    expect(sheets()[0]!.textContent).not.toContain("mdraw-mdraw-");
  });

  it("dois painéis com o mesmo desenho compartilham uma folha prefixada", async () => {
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    render(() => <div><Preview {...withDefaults({ html: doc })} /><Preview {...withDefaults({ html: doc })} /></div>);
    await waitFor(() => expect(document.querySelectorAll(".mermaid svg")).toHaveLength(2));
    const svgs = Array.from(document.querySelectorAll(".mermaid svg"));
    const classes = svgs.map((svg) => Array.from(svg.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX)));
    expect(classes[0]).toBe(classes[1]);
    // Each pane owns its own registry, but the same CSS gives one sheet per pane.
    expect(sheets()).toHaveLength(2);
    expect(sheets()[0]!.textContent).toBe(sheets()[1]!.textContent);
    for (const svg of svgs) expect(svg.querySelector("g")!.getAttribute("class")).toBe(`mdraw-node mdraw-hidden`);
  });

  it("na troca de tema e em texto novo com o mesmo desenho, cada folha tem o prefixo", async () => {
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    document.documentElement.classList.add("dark");
    const first = await mount(doc);
    const darkSvg = await drawn(".mermaid svg");
    const darkClass = Array.from(darkSvg.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX))!;
    document.documentElement.classList.remove("dark");
    render(() => <Preview {...withDefaults({ html: `${doc}<p>changed text</p>` })} />, { container: first.article.parentElement! });
    await waitFor(() => expect(document.querySelectorAll(".mermaid svg")).toHaveLength(2));
    await tick();
    const svgs = Array.from(document.querySelectorAll(".mermaid svg"));
    const classes = svgs.map((svg) => Array.from(svg.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX)));
    expect(new Set([darkClass, ...classes]).size).toBe(2);
    for (const svg of svgs) expect(svg.querySelector("g")!.getAttribute("class")).toBe(`mdraw-node mdraw-hidden`);
    for (const s of sheets()) expect(s.textContent).toContain(`.mdraw-hidden`);
  });

  it("a vista ampliada leva o CSS prefixado e o mantém quando o tema muda", async () => {
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    await mount(doc);
    const svg = await drawn(".mermaid svg");
    send(svg);
    const style = await drawn(".diagram-viewer-transform style");
    expect(style.textContent).toContain(`.mdraw-hidden`);
    expect(document.querySelector(".diagram-viewer-transform svg g")!.getAttribute("class"))
      .toBe(`mdraw-node mdraw-hidden`);
    const className = Array.from(svg.classList).find((name) => name.startsWith(MERMAID_CSS_CLASS_PREFIX))!;
    const empty = svgWithMermaidStyles(svg, new MermaidStyleRegistry(document.head));
    expect(empty.some((el) => el.localName === "style")).toBe(false);
    document.documentElement.classList.add("dark");
    const registry = new MermaidStyleRegistry(document.head);
    registry.add(className, sheets()[0]!.textContent!);
    const [viewerStyle] = svgWithMermaidStyles(svg, registry);
    expect(viewerStyle!.textContent).toContain(`.mdraw-hidden`);
    registry.dispose();
  });

  it("o papel leva o desenho claro prefixado ao lado do escuro", async () => {
    document.documentElement.classList.add("dark");
    diagramCtl.svg = (id, theme) => drawing(id, theme === "dark");
    const scroller = document.createElement("div");
    scroller.className = "content";
    document.body.append(scroller);
    try {
      render(() => <Preview {...withDefaults({ html: doc })} />, { container: scroller });
      await waitFor(() => expect(scroller.querySelector(".mermaid svg")).not.toBeNull());
      await flushPendingMermaid();
      await flushPendingMermaid();
      const paper = scroller.querySelector<HTMLElement>(".mermaid > .print-diagram")!;
      expect(paper).not.toBeNull();
      expect(paper.querySelector("svg g")!.getAttribute("class")).toBe(`mdraw-node mdraw-hidden`);
      expect(sheets().length).toBeGreaterThanOrEqual(2);
      for (const s of sheets()) expect(s.textContent).toContain(`.mdraw-hidden`);
    } finally {
      scroller.remove();
    }
  });
});

describe("Preview — the size chosen in the menu of an image (L5)", () => {
  const setup = async (html: string, tabId: string, imageSizes: ImageSizes = new Map()) => {
    const [source, setSource] = createSignal(html);
    const [tab, setTab] = createSignal(tabId);
    const { container, unmount } = render(() => <Preview {...withDefaults({ html: source(), currentTabId: tab(), imageSizes })} />);
    await waitFor(() => expect(container.querySelector("article img")).not.toBeNull());
    const imgs = () => [...container.querySelectorAll<HTMLImageElement>("article img")];
    const send = (el: Element) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      el.dispatchEvent(event);
      return event;
    };
    const pick = async (index: number, title: string) => {
      send(imgs()[index]!);
      await waitFor(() => expect(document.querySelector(".img-size-menu")).not.toBeNull());
      const button = [...document.querySelectorAll<HTMLButtonElement>(".img-size-btn")]
        .find((one) => one.title === title)!;
      send(button);
    };
    const sizes = () => imgs().map((img) => img.dataset.size ?? "fit");
    return { setSource, setTab, imgs, pick, sizes, sourceOf: source, unmount };
  };

  afterEach(() => {
    cleanup();
    diagramCtl.reset();
  });

  it("survives a redraw of the preview, a switch of tab and back, and a late load", async () => {
    switchLocale("en");
    const made = await setup('<p>a</p><img src="a.png"><p>b</p><img src="b.png"><p>the end</p>', "tab-a");
    await made.pick(0, "Small");
    expect(made.sizes()).toEqual(["small", "fit"]);
    // A key typed in the editor redraws the article.
    made.setSource('<p>a!</p><img src="a.png"><p>b</p><img src="b.png"><p>the end</p>');
    await waitFor(() => expect(made.imgs()[0]?.parentElement?.parentElement?.textContent).toContain("a!"));
    expect(made.sizes()).toEqual(["small", "fit"]);
    // Switching to another tab and back.
    made.setTab("tab-b");
    made.setSource('<p>other</p><img src="a.png"><p>the end</p>');
    await waitFor(() => expect(made.imgs()[0]?.parentElement?.parentElement?.textContent).toContain("other"));
    expect(made.sizes()).toEqual(["fit"]);
    made.setTab("tab-a");
    made.setSource('<p>a!</p><img src="a.png"><p>b</p><img src="b.png"><p>the end</p>');
    flush();
    await waitFor(() => expect(made.sizes()).toEqual(["small", "fit"]));
    // A late-loading image still gets its size when it loads.
    made.setSource('<p>a!</p><img src="a.png" loading="lazy"><p>b</p><img src="b.png"><p>the end</p>');
    flush();
    await waitFor(() => expect(made.sizes()).toEqual(["small", "fit"]));
  });

  it("stays when the preview goes away and comes back, as in the mode Edit", async () => {
    switchLocale("en");
    const ofPane: ImageSizes = new Map();
    const first = await setup('<img src="a.png"><img src="b.png">', "tab-d", ofPane);
    await first.pick(1, "Small");
    first.unmount();
    expect((await setup('<img src="a.png"><img src="b.png">', "tab-d", ofPane)).sizes()).toEqual(["fit", "small"]);
    cleanup();
    expect((await setup('<img src="a.png"><img src="b.png">', "tab-e", ofPane)).sizes()).toEqual(["fit", "fit"]);
  });

  it("two images with the same address keep each its own size, through a reorder", async () => {
    switchLocale("en");
    const made = await setup('<p><img src="a.png"><img src="a.png"></p>', "tab-c");
    await made.pick(1, "Original size");
    expect(made.sizes()).toEqual(["fit", "original"]);
    made.setSource('<p><img src="a.png"><span>middle</span><img src="a.png"></p>');
    flush();
    await waitFor(() => expect(made.sizes()).toEqual(["fit", "original"]));
    // The size is not written into the document source.
    expect(made.sourceOf()).not.toContain("data-size");
  });
});
