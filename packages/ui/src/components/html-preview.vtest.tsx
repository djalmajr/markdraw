import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createSignal } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { toast } from "@ui-sdk/solid/toast";
import { HtmlPreview, injectionPoint, withBase, type HtmlPreviewFolderRoot } from "./html-preview.tsx";
import { Toaster } from "./ui/toast.tsx";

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

  it("injects a <base href> at the start when there is no doctype so relative paths resolve", () => {
    const html = "<html><head><title>x</title></head><body><img src='a.png'></body></html>";
    const { container } = render(() => (
      <HtmlPreview content={html} baseHref="asset://localhost/dir/" />
    ));
    const doc = frame(container).getAttribute("srcdoc") ?? "";
    // No doctype: the base goes at the start, before the title — so relative
    // resources resolve against the file's directory.
    expect(doc.startsWith('<base href="asset://localhost/dir/">')).toBe(true);
    expect(doc.indexOf("<base")).toBeLessThan(doc.indexOf("<title>"));
  });

  // The same cases, with the same prefixes, as the Rust tests in
  // html_preview.rs.
  const INJECTION_CASES: [string, string, string][] = [
    ["usual page", "<!doctype html><html><head><title>x</title></head><body>y</body></html>", "<!doctype html>"],
    ["no doctype", "<html><head><title>x</title></head><body>y</body></html>", ""],
    ["no head", "<!doctype html><p>fragment</p>", "<!doctype html>"],
    ["doctype in capitals", "<!DOCTYPE HTML><p>x</p>", "<!DOCTYPE HTML>"],
    ["doctype with no space before its name", "<!doctypehtml><p>x</p>", "<!doctypehtml>"],
    ["doctype with no name", "<!doctype><p>x</p>", "<!doctype>"],
    ["doctype with a public id", '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><p>x</p>', '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">'],
    ["doctype with a > in quotes", '<!DOCTYPE html PUBLIC "x>y" "z"><p>x</p>', '<!DOCTYPE html PUBLIC "x>'],
    ["doctype without an end", "<!doctype html", ""],
    ["BOM before the doctype", "\uFEFF<!doctype html><p>x</p>", "\uFEFF<!doctype html>"],
    ["white space before the doctype", " \t\n<!doctype html><p>x</p>", " \t\n<!doctype html>"],
    ["comment before the doctype", "<!-- note --><!doctype html><p>x</p>", "<!-- note --><!doctype html>"],
    ["abrupt comment ending in >", "<!--><!doctype html><p>x</p>", "<!--><!doctype html>"],
    ["abrupt comment ending in ->", "<!---><!doctype html><p>x</p>", "<!---><!doctype html>"],
    ["comment ending in --!>", "<!-- note --!><!doctype html><p>x</p>", "<!-- note --!><!doctype html>"],
    ["comment with a doctype in it", "<!-- <!doctype html> --><!doctype html><p>x</p>", "<!-- <!doctype html> --><!doctype html>"],
    ["comment with only a doctype in it", "<!-- <!doctype html> --><p>x</p>", ""],
    ["comment without an end", "<!-- note<!doctype html><p>x</p>", ""],
    ["processing instruction before the doctype", '<?xml version="1.0"?><!doctype html><p>x</p>', '<?xml version="1.0"?><!doctype html>'],
    ["head in a comment", "<!-- <head> --><!doctype html><p>x</p>", "<!-- <head> --><!doctype html>"],
    ["head in a double-quoted attribute", "<!doctype html><div title=\"<head>\">x</div>", "<!doctype html>"],
    ["head in a single-quoted attribute", "<!doctype html><div title='<head>'>x</div>", "<!doctype html>"],
    ["head in a script", '<!doctype html><script>var s = "<head>";</script><p>x</p>', "<!doctype html>"],
    ["head in a title", "<!doctype html><title><head></title><p>x</p>", "<!doctype html>"],
    ["head in a textarea", "<!doctype html><textarea><head></textarea><p>x</p>", "<!doctype html>"],
    ["header with no head", "<!doctype html><header>hi</header><p>x</p>", "<!doctype html>"],
    ["header with no doctype", "<header>hi</header><p>x</p>", ""],
    ["letters of several bytes after the doctype", "<!doctype html><p>café ☃</p>", "<!doctype html>"],
    ["letters of several bytes before the doctype", "café<p>☃</p>", ""],
    ["empty page", "", ""],
    ["only a BOM", "\uFEFF", "\uFEFF"],
    ["bogus comment before the doctype", "<!foo><!doctype html><p>x</p>", "<!foo><!doctype html>"],
    ["bogus end tag before the doctype", "</ x><!doctype html><p>x</p>", "</ x><!doctype html>"],
    ["html and head attributes, no doctype", '<html lang="en"><head data-x="1"><title>x</title></head><body>y</body></html>', ""],
    ["html and head attributes", '<!doctype html><html lang="en"><head data-x="1"><title>x</title></head><body>y</body></html>', "<!doctype html>"],
  ];

  it.each(INJECTION_CASES)("withBase goes after the doctype, and takes back the input: %s", (_name, html, prefix) => {
    const baseHref = "asset://localhost/dir/";
    const tag = `<base href="${baseHref}">`;
    const out = withBase(html, baseHref);
    expect(injectionPoint(html)).toBe(prefix.length);
    expect(out).toBe(`${prefix}${tag}${html.slice(prefix.length)}`);
    expect(out.replace(tag, "")).toBe(html);
  });

  it.each(INJECTION_CASES)("withBase parses as the page alone, except for the base: %s", (_name, html, prefix) => {
    const baseHref = "asset://localhost/dir/";
    const snapshot = (source: string, injected: boolean) => {
      const doc = new DOMParser().parseFromString(source, "text/html");
      return Array.from(doc.querySelectorAll("*"))
        .filter((el) => !(injected && el.localName === "base" && el.getAttribute("href") === baseHref))
        .map((el) => [
          el.localName,
          // A later <head> is ignored with its attributes once the parser
          // opened the head by itself; the <html> attributes stay.
          el.localName === "head" ? [] : Array.from(el.attributes).map((attr) => [attr.name, attr.value]).sort(),
        ])
        // The set of elements, not their order in the tree: a parser that
        // opens the head by itself may place the head's children differently.
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    };
    expect(snapshot(withBase(html, baseHref), true)).toEqual(snapshot(html, false));
    expect(injectionPoint(html)).toBe(prefix.length);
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
      // routers match; the entry travels in the query. No srcdoc.
      expect(iframe.getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-entry=index.html&v=0",
      );
      expect(iframe.getAttribute("srcdoc")).toBeNull();
    });

    it("loads from the address that the app gives, when it gives one", async () => {
      const origin = "http://markdraw-preview.r0.preview.localhost";
      const host = makeHost({ register: async () => ({ token: "r0", origin, entryRel: "a/b.html", ownRoot: false }) });
      const { container } = render(() => <HtmlPreview content="<p>x</p>" folderRoot={host} />);
      await tick();
      expect(frame(container).getAttribute("src")).toBe(`${origin}/a/b.html?v=0`);
    });

    describe("a link of the page to a site", () => {
      const PAGE = "markdraw-preview://r0";
      const SITE = "https://example.com/a?b=c";
      const LINK = { type: "markdraw-open-link", url: SITE };

      let now = 1_000_000;
      /** What the engine tells of the window: a click or a key in the app or in any page. */
      let engine: { isActive: boolean } | undefined;
      /** The links that the app itself was asked to open, as the opener plugin sees them. */
      let opened: string[] = [];
      const onClick = (event: Event) => {
        const link = event.target as HTMLAnchorElement;
        if (link.target === "_blank") opened.push(link.href);
        event.preventDefault();
      };

      const say = async (data: unknown, origin = PAGE) => {
        window.dispatchEvent(new MessageEvent("message", { data, origin }));
        await tick();
      };
      const notices = () => Array.from(document.querySelectorAll('[data-slot="toast"]'));
      /** The lines of the notice after its title. */
      const asked = () => notices().flatMap((el) => el.querySelector('[data-slot="toast-description"]')!.textContent!.split("\n"));
      const accept = async (after = 500) => {
        now += after;
        document.querySelector<HTMLElement>('[data-slot="toast-action"]')!.click();
        await tick();
      };
      const close = async () => {
        toast.dismiss();
        await tick();
      };
      const show = async (host = makeHost()) => {
        render(() => <><HtmlPreview content="<p>x</p>" folderRoot={host} /><Toaster /></>);
        await tick();
      };

      beforeEach(async () => {
        engine = { isActive: true };
        opened = [];
        window.addEventListener("click", onClick);
        vi.spyOn(performance, "now").mockImplementation(() => now);
        Object.defineProperty(navigator, "userActivation", { configurable: true, get: () => engine });
        // A yes: the test starts with no closed notice.
        await show();
        now += 60_000;
        await say(LINK);
        await accept();
        now += 60_000;
        opened = [];
      });
      afterEach(async () => {
        await close();
        cleanup();
        window.removeEventListener("click", onClick);
        vi.restoreAllMocks();
        delete (navigator as { userActivation?: unknown }).userActivation;
      });

      it("opens only when the person says yes", async () => {
        await say(LINK);
        expect(asked()).toEqual(["example.com", "/a?b=c"]);
        expect((notices()[0] as HTMLElement).style.getPropertyValue("--toast-duration")).toBe("10000ms");
        expect(opened).toEqual([]);
        await accept();
        expect(opened).toEqual([SITE]);
        expect(notices()).toHaveLength(0);
        expect(document.querySelectorAll("a")).toHaveLength(0);
        now += 1000;
        await say(LINK);
        await close();
        expect(opened).toEqual([SITE]);
      });

      it("asks nothing for another page, nor another kind of address, nor a very long one", async () => {
        const long = `${SITE}&d=`.padEnd(2048, "x");
        for (const origin of ["https://example.com", "markdraw-preview://r", "null", ""]) await say(LINK, origin);
        for (const url of ["file:///etc/hosts", "javascript:void 0", "tel:123", "/a", "", 1, null, "https://", `${long}x`]) await say({ ...LINK, url });
        for (const data of [null, "markdraw-open-link", { url: SITE }]) await say(data);
        for (const url of [`https://${"a.".repeat(130)}test/`, "mailto://who@site.test/other@example.com"]) await say({ ...LINK, url });
        expect(notices()).toHaveLength(0);
        await say({ ...LINK, url: long });
        expect(notices()).toHaveLength(1);
      });

      it("does not take the second of two fast clicks for a yes", async () => {
        await say(LINK);
        await accept(499);
        expect(opened).toEqual([]);
        now += 1000;
        await say(LINK);
        await accept();
        expect(opened).toEqual([SITE]);
      });

      it("on Windows, asks for the one of this page and not for the one of the page of another folder", async () => {
        cleanup();
        const at = (token: string) => `http://markdraw-preview.${token}.preview.localhost`;
        await show(makeHost({ register: async () => ({ token: "0a1b", origin: at("0a1b"), entryRel: "a.html", ownRoot: false }) }));
        for (const other of [at("0a1c"), at("0a1"), `${at("0a1b")}.example`, "http://markdraw-preview.preview.localhost"]) await say(LINK, other);
        expect(notices()).toHaveLength(0);
        await say(LINK, at("0a1b"));
        expect(asked()).toEqual(["example.com", "/a?b=c"]);
      });

      it("asks nothing after the page is gone", async () => {
        cleanup();
        render(() => <Toaster />);
        await say(LINK);
        expect(notices()).toHaveLength(0);
      });

      it("asks nothing when nobody touched the window, and asks when the engine cannot tell", async () => {
        engine = { isActive: false };
        await say(LINK);
        expect(notices()).toHaveLength(0);
        engine = undefined;
        await say(LINK);
        expect(notices()).toHaveLength(1);
      });

      it("asks one thing at a time, and waits a minute after two notices closed", async () => {
        for (let i = 0; i < 200; i++) window.dispatchEvent(new MessageEvent("message", { data: { ...LINK, url: `https://example.com/${i}` }, origin: PAGE }));
        await tick();
        expect(asked()).toEqual(["example.com", "/0"]);
        await close();
        const isAsked = async () => {
          await say(LINK);
          return notices().length === 1;
        };
        expect(await isAsked()).toBe(false); // The click that closed the first.
        now += 1000;
        expect(await isAsked()).toBe(true);
        await close();
        now += 59_000;
        expect(await isAsked()).toBe(false);
        now += 1000;
        expect(await isAsked()).toBe(true);
        await close();
        now += 59_000;
        expect(await isAsked()).toBe(false);
        now += 1000;
        expect(await isAsked()).toBe(true);
        await accept(); // A yes: the next one does not wait.
        now += 1000;
        expect(await isAsked()).toBe(true);
        expect(opened).toEqual([SITE]);
      });

      it.each([
        ["letters that look like others", "https://exam\u0440le.com/", ["xn--examle-erf.com", "/"], "https://xn--examle-erf.com/"],
        ["a name before the site", "https://accounts.example.com%2Fsignin%2Fv2:x@site.test/a?b#c", ["site.test", "/a?b#c"], "https://site.test/a?b#c"],
        ["a long site", `https://accounts.example.com.${"a".repeat(60)}.${"b".repeat(60)}.site.test:8080/`, [`accounts.example.com.${"a".repeat(60)}.${"b".repeat(60)}.site.test:8080`, "/"], undefined],
        ["a long address", `https://site.test/${"c".repeat(300)}`, ["site.test", `/${"c".repeat(119)}…`], undefined],
        ["a mail", "mailto:who@site.test?subject=accounts.example.com", ["who@site.test", "?subject=accounts.example.com"], undefined],
        ["a mail to others too", `mailto:a%40site.test?subject=${"s".repeat(200)}&Bcc=b+1@site.test%2Cd@site.test&cc=c@site.test&to=e@site.test`, ["a@site.test, b+1@site.test,d@site.test, c@site.test, e@site.test", `?subject=${"s".repeat(111)}…`], undefined],
        ["a mail with letters that change the line", "mailto:%E2%80%AEa%0A@site.test", ["%E2%80%AEa%0A@site.test", ""], undefined],
      ])("tells first who the address goes to: %s", async (_name, url, lines, opens) => {
        await say({ ...LINK, url });
        expect(asked()).toEqual(lines);
        await accept();
        expect(opened).toEqual([opens ?? url]);
      });

      // The script of html_preview.rs itself.
      it("is told to the app only for a plain click that the page left alone, and a press always", () => {
        const rust = readFileSync("../../apps/desktop/src-tauri/src/html_preview.rs", "utf8");
        const script = /const PREVIEW_LINKS: &str = "<script data-markdraw-preview>\\\n([^]*?)<\/script>";/.exec(rust)![1]!.replace(/\\\n/g, "");
        const sent: unknown[] = [];
        const page = document.implementation.createHTMLDocument();
        let hears!: (event: unknown) => void;
        let press!: () => void;
        const doc = {
          currentScript: { remove() {} },
          addEventListener: (type: string, listener: (event: unknown) => void) => {
            if (type === "click") hears = listener;
            else if (type === "pointerdown") press = listener as () => void;
          },
          querySelector: (selector: string) => page.querySelector(selector),
        };
        const app = { postMessage: (data: unknown) => sent.push(data) };
        new Function("window", "document", "location", script)({ top: app }, doc, { origin: PAGE });
        // Any press is told (MRK-372), and says nothing of what was pressed.
        press();
        expect(sent).toEqual([{ type: "markdraw-pressed" }]);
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
        expect(click("tel:123", "_blank")).toEqual([0, false]);
        expect(click(SITE, "_blank", { button: 1 })).toEqual([0, false]);
        expect(click(SITE, "_blank", { defaultPrevented: true })).toEqual([0, true]);
      });

      // The folder has no first page of its own, so the form says which one it is of.
      it("is told by a search to the first page which page it is of", () => {
        const rust = readFileSync("../../apps/desktop/src-tauri/src/html_preview.rs", "utf8");
        const script = /const PREVIEW_LINKS: &str = "<script data-markdraw-preview>\\\n([^]*?)<\/script>";/.exec(rust)![1]!.replace(/\\\n/g, "");
        const send = (html: string, path: string, over: object = {}) => {
          let hears!: (event: unknown) => void;
          const at = new URL(path, PAGE);
          const doc = {
            currentScript: { remove() {} }, baseURI: at.href,
            addEventListener: (type: string, listener: (event: unknown) => void) => { if (type === "submit") hears = listener; },
            createElement: (name: string) => document.createElement(name),
          };
          new Function("window", "document", "location", script)({ top: {} }, doc, at);
          const host = document.createElement("div");
          host.innerHTML = html;
          const form = host.querySelector("form")!;
          hears({ defaultPrevented: false, target: form, submitter: form.querySelector("button"), ...over });
          return form.querySelector<HTMLInputElement>('input[name="am-entry"]')?.value ?? null;
        };
        expect(send('<form action="/"></form>', "/docs/a%20b.html?v=1")).toBe("docs/a b.html");
        expect(send("<form></form>", "/?am-entry=home.html&v=0")).toBe("home.html");
        expect(send('<form action="x.html"><button formaction="/"></button></form>', "/a.html")).toBe("a.html");
        // These have an address of their own, send no search, or are of the page.
        expect(send("<form></form>", "/a.html?v=1")).toBeNull();
        expect(send('<form action="other.html"></form>', "/a.html")).toBeNull();
        expect(send('<form action="https://example.com/"></form>', "/a.html")).toBeNull();
        expect(send('<form action="/" method="post"></form>', "/a.html")).toBeNull();
        expect(send('<form action="/"></form>', "/a.html", { defaultPrevented: true })).toBeNull();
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
        "markdraw-preview://r0/?am-entry=index.html&v=0#a%20b%23c",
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
        "markdraw-preview://r3/course/lessons/0001.html?v=0#secao",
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
        "markdraw-preview://r0/?am-entry=index.html&v=0",
      );

      setContent("<p>v2</p>");
      await tick(450);
      expect(host.setOverlay).toHaveBeenLastCalledWith("r0", "index.html", "<p>v2</p>");
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r0/?am-entry=index.html&v=1",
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
        "markdraw-preview://r3/course/lessons/0001.html?v=0",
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
      expect(frame(container).getAttribute("src")).toContain("markdraw-preview://r0/");

      // Switch files while the new registration is still in flight: the old
      // iframe must be GONE immediately — the resource still hands out the
      // stale target, so keeping the iframe would ghost the previous doc.
      setFolderRoot(hostB);
      await tick(0);
      expect(container.querySelector("iframe.html-preview-frame")).toBeNull();

      resolveB({ token: "r9", entryRel: "other.html", ownRoot: true });
      await tick();
      expect(frame(container).getAttribute("src")).toBe(
        "markdraw-preview://r9/?am-entry=other.html&v=0",
      );
    });
  });
});
