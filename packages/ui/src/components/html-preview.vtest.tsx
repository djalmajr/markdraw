import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createSignal } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { HtmlPreview, type HtmlPreviewFolderRoot } from "./html-preview.tsx";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function frame(container: HTMLElement): HTMLIFrameElement {
  const el = container.querySelector("iframe.html-preview-frame");
  if (!el) throw new Error("html-preview-frame not rendered");
  return el as HTMLIFrameElement;
}

describe("HtmlPreview", () => {
  it("renders the source inside a sandboxed iframe (no allow-same-origin)", () => {
    const { container } = render(() => <HtmlPreview content="<p>hi</p>" />);
    const iframe = frame(container);
    // Mutation: dropping the sandbox attribute would let the page reach the
    // host app + Tauri IPC. allow-same-origin must NEVER be present.
    const sandbox = iframe.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("srcdoc")).toContain("<p>hi</p>");
  });

  it("injects a <base href> after an existing <head> so relative paths resolve", () => {
    const html = "<html><head><title>x</title></head><body><img src='a.png'></body></html>";
    const { container } = render(() => (
      <HtmlPreview content={html} baseHref="asset://localhost/dir/" />
    ));
    const doc = frame(container).getAttribute("srcdoc") ?? "";
    // Base lands immediately after <head>, before the title — so relative
    // resources resolve against the file's directory.
    expect(doc).toContain('<head><base href="asset://localhost/dir/">');
    expect(doc.indexOf("<base")).toBeLessThan(doc.indexOf("<title>"));
  });

  it("prepends <base> when the document has no <head>", () => {
    const { container } = render(() => (
      <HtmlPreview content="<p>fragment</p>" baseHref="asset://localhost/dir/" />
    ));
    const doc = frame(container).getAttribute("srcdoc") ?? "";
    expect(doc.startsWith('<base href="asset://localhost/dir/">')).toBe(true);
  });

  it("omits <base> entirely when no baseHref is given", () => {
    const { container } = render(() => <HtmlPreview content="<p>x</p>" />);
    const doc = frame(container).getAttribute("srcdoc") ?? "";
    expect(doc).not.toContain("<base");
  });

  it("escapes quotes in the baseHref so the injected tag can't break out", () => {
    const { container } = render(() => (
      <HtmlPreview content="<p>x</p>" baseHref={'asset://x"/><script>evil()</script>'} />
    ));
    const doc = frame(container).getAttribute("srcdoc") ?? "";
    // The double-quote is entity-encoded, so no premature attribute close.
    expect(doc).toContain("&quot;");
    expect(doc).not.toContain('"><script>evil()');
  });

  it("debounces live edits — the frame keeps the initial doc until the timer fires", async () => {
    const [content, setContent] = createSignal("<p>first</p>");
    const { container } = render(() => <HtmlPreview content={content()} />);
    expect(frame(container).getAttribute("srcdoc")).toContain("first");

    setContent("<p>second</p>");
    // Synchronously after the edit the frame still shows the old doc (debounced).
    expect(frame(container).getAttribute("srcdoc")).toContain("first");

    await new Promise((r) => setTimeout(r, 400));
    expect(frame(container).getAttribute("srcdoc")).toContain("second");
  });

  describe("folderRoot (SPA) mode", () => {
    function makeHost(over: Partial<HtmlPreviewFolderRoot> = {}): HtmlPreviewFolderRoot {
      return {
        docOrigin: (token: string) => `markdraw-preview://${token}`,
        register: vi.fn(async () => ({ token: "r0", entryRel: "index.html", ownRoot: true })),
        setOverlay: vi.fn(),
        clearOverlay: vi.fn(),
        ...over,
      };
    }

    it("loads the entry via a protocol src in a same-origin-isolated iframe", async () => {
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview content="<p>spa</p>" folderRoot={host} />
      ));
      await tick();
      const iframe = frame(container);
      // Mutation: dropping allow-same-origin forces an opaque origin → ES
      // modules + root-absolute paths break (the whole point of this mode).
      const sandbox = iframe.getAttribute("sandbox") ?? "";
      expect(sandbox).toContain("allow-scripts");
      expect(sandbox).toContain("allow-same-origin");
      // src points at the registered origin's ROOT — path `/` so SPA path
      // routers match; the entry + token travel in the query. No srcdoc.
      expect(iframe.getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-token=r0&am-entry=index.html&v=0",
      );
      expect(iframe.getAttribute("srcdoc")).toBeNull();
    });

    it("loads from the address that the app gives, when it gives one", async () => {
      const origin = "http://markdraw-preview.page.localhost";
      const host = makeHost({ register: async () => ({ token: "r0", origin, entryRel: "a/b.html", ownRoot: false }) });
      const { container } = render(() => <HtmlPreview content="<p>x</p>" folderRoot={host} />);
      await tick();
      expect(frame(container).getAttribute("src")).toBe(`${origin}/a/b.html?am-token=r0&v=0`);
    });

    describe("a link of the page to a site", () => {
      const PAGE = "markdraw-preview://r0";
      const SITE = "https://example.com/a?b=c";

      /** The links that the app itself was asked to open, as the opener plugin sees them. */
      async function opened(steps: (say: (data: unknown, origin?: string) => void) => void, active = true) {
        cleanup(); // The pages of the tests before.
        const links: string[] = [];
        const onClick = (event: Event) => {
          const link = event.target as HTMLAnchorElement;
          if (link.target === "_blank") links.push(link.href);
          event.preventDefault();
        };
        window.addEventListener("click", onClick);
        vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { userActivation: { isActive: active } }));
        const { unmount } = render(() => <HtmlPreview content="<p>x</p>" folderRoot={makeHost()} />);
        const say = (data: unknown, origin = PAGE) => window.dispatchEvent(new MessageEvent("message", { data, origin }));
        try {
          await tick();
          steps(say);
          const whileShown = links.length;
          unmount();
          say({ type: "markdraw-open-link", url: SITE });
          expect(links).toHaveLength(whileShown);
          expect(document.querySelectorAll("a")).toHaveLength(0);
          return links;
        } finally {
          window.removeEventListener("click", onClick);
          vi.unstubAllGlobals();
        }
      }

      it("opens in the browser when the person clicks it", async () => {
        expect(await opened((say) => say({ type: "markdraw-open-link", url: SITE }))).toEqual([SITE]);
      });

      it("opens nothing that the person did not click, nor for another page, nor another kind of address", async () => {
        expect(await opened((say) => say({ type: "markdraw-open-link", url: SITE }), false)).toEqual([]);
        expect(await opened((say) => {
          for (const origin of ["https://example.com", "markdraw-preview://r", "null", ""]) say({ type: "markdraw-open-link", url: SITE }, origin);
          for (const url of ["file:///etc/hosts", "javascript:void 0", "/a", "", 1, null]) say({ type: "markdraw-open-link", url });
          for (const data of [null, "markdraw-open-link", { url: SITE }]) say(data);
        })).toEqual([]);
      });

      // The script of html_preview.rs itself.
      it("is told to the app only for a plain click that the page left alone", () => {
        const rust = readFileSync("../../apps/desktop/src-tauri/src/html_preview.rs", "utf8");
        const script = /const PREVIEW_LINKS: &str = "<script data-markdraw-preview>\\\n([^]*?)<\/script>";/.exec(rust)![1]!.replace(/\\\n/g, "");
        const sent: unknown[] = [];
        const page = document.implementation.createHTMLDocument();
        let hears!: (event: unknown) => void;
        const doc = {
          currentScript: { remove() {} },
          addEventListener: (_type: string, listener: (event: unknown) => void) => { hears = listener; },
          querySelector: (selector: string) => page.querySelector(selector),
        };
        const app = { postMessage: (data: unknown) => sent.push(data) };
        new Function("window", "document", "location", script)({ top: app }, doc, { origin: PAGE });
        const click = (href: string, target: string | null, over: object = {}) => {
          const link = { nodeName: "A", href, origin: href.startsWith(PAGE) ? PAGE : "https://example.com", getAttribute: () => target };
          const event = { defaultPrevented: false, button: 0, composedPath: () => [{ nodeName: "B" }, link], preventDefault() { this.defaultPrevented = true; }, ...over };
          sent.length = 0;
          hears(event);
          return [sent.length, event.defaultPrevented];
        };
        expect(click(SITE, "_blank")).toEqual([1, true]);
        click(SITE, "_blank");
        expect(sent).toEqual([{ type: "markdraw-open-link", url: SITE }]);
        expect(click(SITE, null, { ctrlKey: true })).toEqual([1, true]);
        // As before, these stay with the page.
        expect(click(SITE, null)).toEqual([0, false]);
        expect(click(`${PAGE}/other.html`, "_blank")).toEqual([0, false]);
        expect(click("javascript:void 0", "_blank")).toEqual([0, false]);
        expect(click(SITE, "_blank", { button: 1 })).toEqual([0, false]);
        expect(click(SITE, "_blank", { defaultPrevented: true })).toEqual([0, true]);
      });
    });

    it("is ready to be exported only while the loaded page has the text of now", async () => {
      const [content, setContent] = createSignal("<p>first</p>");
      const host = makeHost();
      const { container } = render(() => <HtmlPreview content={content()} folderRoot={host} />);
      await tick();
      const ready = () => frame(container).hasAttribute("data-ready");
      expect(ready()).toBe(false);
      frame(container).dispatchEvent(new Event("load"));
      await tick();
      expect(ready()).toBe(true);
      setContent("<p>second</p>");
      await tick();
      expect(ready()).toBe(false);
      await tick(400);
      expect(host.setOverlay).toHaveBeenLastCalledWith("r0", "index.html", "<p>second</p>");
      expect(ready()).toBe(false);
      frame(container).dispatchEvent(new Event("load"));
      await tick();
      expect(ready()).toBe(true);
    });

    it("adds the pending fragment as an encoded hash to the desktop src", async () => {
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview content="<p>spa</p>" folderRoot={host} fragment="a b#c" />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-token=r0&am-entry=index.html&v=0#a%20b%23c",
      );
    });

    it("adds the fragment to the relative-document src too", async () => {
      const host = makeHost({
        register: vi.fn(async () => ({
          token: "r3", entryRel: "course/lessons/0001.html", ownRoot: false,
        })),
      });
      const { container } = render(() => (
        <HtmlPreview content="<p>doc</p>" folderRoot={host} fragment="secao" />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r3/course/lessons/0001.html?am-token=r3&v=0#secao",
      );
    });

    it("follows a changed fragment without re-registering", async () => {
      const [fragment, setFragment] = createSignal<string | null>("um");
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview content="<p>spa</p>" folderRoot={host} fragment={fragment()} />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toContain("#um");
      setFragment("dois");
      await tick(0);
      expect(frame(container).getAttribute("src")).toContain("#dois");
      expect(host.register).toHaveBeenCalledTimes(1);
    });

    it("reports the completed load so the host can clear the fragment", async () => {
      const onFragmentHandled = vi.fn();
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview
          content="<p>spa</p>"
          folderRoot={host}
          fragment="secao"
          onFragmentHandled={onFragmentHandled}
        />
      ));
      await tick();
      expect(onFragmentHandled).not.toHaveBeenCalled();
      frame(container).dispatchEvent(new Event("load"));
      expect(onFragmentHandled).toHaveBeenCalledTimes(1);
    });

    it("ignores a late load from a superseded iframe", async () => {
      const [fragment, setFragment] = createSignal("first");
      const handled = vi.fn();
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview content="<p>spa</p>" folderRoot={host} fragment={fragment()} onFragmentHandled={handled} />
      ));
      await tick();
      const stale = frame(container);
      setFragment("second");
      await tick(0);
      expect(frame(container)).not.toBe(stale);
      stale.dispatchEvent(new Event("load"));
      expect(handled).not.toHaveBeenCalled();
      setFragment("first");
      await tick(0);
      const current = frame(container);
      expect(current).not.toBe(stale);
      stale.dispatchEvent(new Event("load"));
      expect(handled).not.toHaveBeenCalled();
      current.dispatchEvent(new Event("load"));
      expect(handled).toHaveBeenCalledTimes(1);
    });

    it("pushes the live buffer as an overlay before first load", async () => {
      const host = makeHost();
      render(() => <HtmlPreview content="<p>live</p>" folderRoot={host} />);
      await tick();
      expect(host.setOverlay).toHaveBeenCalledWith("r0", "index.html", "<p>live</p>");
    });

    it("debounced edits re-push the overlay and bump the cache-buster", async () => {
      const [content, setContent] = createSignal("<p>v1</p>");
      const host = makeHost();
      const { container } = render(() => (
        <HtmlPreview content={content()} folderRoot={host} />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-token=r0&am-entry=index.html&v=0",
      );

      setContent("<p>v2</p>");
      await tick(450);
      expect(host.setOverlay).toHaveBeenLastCalledWith("r0", "index.html", "<p>v2</p>");
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-token=r0&am-entry=index.html&v=1",
      );
    });

    it("clears the overlay on unmount so requests fall back to disk", async () => {
      const host = makeHost();
      const { unmount } = render(() => <HtmlPreview content="<p>x</p>" folderRoot={host} />);
      await tick();
      unmount();
      expect(host.clearOverlay).toHaveBeenCalledWith("r0", "index.html");
    });

    it("relative-document mode loads the entry at its TRUE path (no am-entry)", async () => {
      // ownRoot:false → served from the workspace folder at the file's real
      // path, so the browser resolves `../` against the file's actual location.
      const host = makeHost({
        register: vi.fn(async () => ({
          token: "r3",
          entryRel: "course/lessons/0001.html",
          ownRoot: false,
        })),
      });
      const { container } = render(() => (
        <HtmlPreview content="<p>doc</p>" folderRoot={host} />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r3/course/lessons/0001.html?am-token=r3&v=0",
      );
      // The overlay is keyed by the FULL relative path in document mode.
      expect(host.setOverlay).toHaveBeenCalledWith("r3", "course/lessons/0001.html", "<p>doc</p>");
    });

    it("renders nothing when registration fails (null target)", async () => {
      const host = makeHost({ register: vi.fn(async () => null) });
      const { container } = render(() => (
        <HtmlPreview content="<p>nope</p>" folderRoot={host} />
      ));
      await tick();
      // No usable src → no iframe at all (blank pane) rather than an
      // unrooted srcdoc that would mis-resolve assets.
      expect(container.querySelector("iframe.html-preview-frame")).toBeNull();
      expect(host.setOverlay).not.toHaveBeenCalled();
    });

    it("unmounts the previous document the moment the file switches", async () => {
      const hostA = makeHost();
      let resolveB!: (v: { token: string; entryRel: string; ownRoot: boolean }) => void;
      const hostB = makeHost({
        register: vi.fn(() => new Promise<{ token: string; entryRel: string; ownRoot: boolean }>((r) => {
          resolveB = r;
        })),
      });
      const [folderRoot, setFolderRoot] = createSignal(hostA);
      const { container } = render(() => (
        <HtmlPreview content="<p>x</p>" folderRoot={folderRoot()} />
      ));
      await tick();
      expect(frame(container).getAttribute("src")).toContain("am-token=r0");

      // Switch files while the new registration is still in flight: the old
      // iframe must be GONE immediately — the resource still hands out the
      // stale target, so keeping the iframe would ghost the previous doc.
      setFolderRoot(hostB);
      await tick(0);
      expect(container.querySelector("iframe.html-preview-frame")).toBeNull();

      resolveB({ token: "r9", entryRel: "other.html", ownRoot: true });
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r9/?am-token=r9&am-entry=other.html&v=0",
      );
    });
  });
});
