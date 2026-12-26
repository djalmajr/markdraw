import { For, Loading, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { allowHeld, heldInPage, keepHeldFocus, showNotice } from "../lib/held-address.ts";
import { showToast } from "./ui/toast.tsx";

interface PreviewTarget {
  token: string;
  origin?: string;
  entryRel: string;
  ownRoot: boolean;
}

/** Desktop folder-rooted preview host. When provided, a directory is served as
 *  an isolated `markdraw-preview://<token>` origin. The Rust side picks WHICH
 *  directory from the entry on disk: a self-rooted SPA (importmap / root-
 *  absolute paths) serves from its OWN dir at `/` so ES modules, importmaps and
 *  path routers work; a relative document serves from the WORKSPACE folder at
 *  the entry's true path so `../shared` climbs to sibling dirs like `file://`.
 *  The live editor buffer is pushed as an overlay so unsaved edits preview. */
export interface HtmlPreviewFolderRoot {
  /** Platform-correct origin the entry DOCUMENT is served from — no path:
   *  the doc loads at `/` (entry + token travel in the query) so SPAs whose
   *  router matches `location.pathname` see their root route. WKWebView/
   *  WebKitGTK navigate the bare scheme (`markdraw-preview://<token>` — the
   *  token IS the host), but WebView2 can't — on Windows Tauri serves the
   *  scheme as an `http://` host, the same for every preview, and the token
   *  rides the query alone. Used only when `register` gives no `origin`. */
  docOrigin: (token: string) => string;
  /** Register the previewed file; resolves to its token, the `origin` that the
   *  Rust side serves it from (it alone decides the address), the entry path
   *  relative to the SERVED directory, and `ownRoot` — true when the file is a
   *  self-rooted SPA served from its own dir at `/`, false when it's a relative
   *  document served from the workspace folder at its true path. Null on
   *  failure. */
  register: () => Promise<PreviewTarget | null>;
  /** Serve `content` for `relPath` instead of the disk file (live buffer). */
  setOverlay: (token: string, relPath: string, content: string) => void | Promise<void>;
  /** Drop this file's overlay so requests for it fall back to disk. */
  clearOverlay: (token: string, relPath: string) => void | Promise<void>;
}

export interface HtmlPreviewProps {
  /** The HTML source (the live editor content). */
  content: string;
  /** Desktop SPA mode. Absent (web/extension) → the srcdoc fallback below. */
  folderRoot?: HtmlPreviewFolderRoot;
  /** srcdoc fallback only: asset:// URL of the file's directory (trailing
   *  slash) so relative resources resolve. Ignored in folderRoot mode. */
  baseHref?: string;
  /** Pending #anchor from a preview link, added to the desktop iframe src. */
  fragment?: string | null;
  /** Fired when the iframe finishes loading, so the host can drop the anchor. */
  onFragmentHandled?: () => void;
}

const OVERLAY_DEBOUNCE_MS = 350;
const SANDBOX_FOLDER = "allow-scripts allow-same-origin allow-popups allow-forms allow-modals";
const SANDBOX_SRCDOC = "allow-scripts allow-popups allow-forms allow-modals";

/** How long an engine counts a click or a key as recent (5 s), and a bit more. */
const CLICK_LASTS_MS = 6000;
const MAX_LINK_LENGTH = 2048;

/** When the app itself last got a click or a key, or used one of the page. */
let clickOfApp = -Infinity;
const noteClickOfApp = () => {
  clickOfApp = performance.now();
};

/** Whether the person just clicked, or pressed a key, inside `frame`. The engine
 *  tells it of the whole window only, so there is a doubt right after a click in
 *  the app, and when the click may be of another frame. */
function clickedInside(frame: HTMLIFrameElement): "yes" | "no" | "doubt" {
  if (navigator.userActivation?.isActive !== true) return "no";
  if (performance.now() - clickOfApp < CLICK_LASTS_MS) return "doubt";
  const isOfFrame = Array.from(document.querySelectorAll("iframe")).every((other) => {
    if (other === frame) return true;
    try {
      return other.contentWindow!.navigator.userActivation.isActive === false;
    } catch {
      return false; // Of another origin: it does not tell.
    }
  });
  return isOfFrame ? "yes" : "doubt";
}

/** From when a page may ask again. */
let mayAskAt = -Infinity;

/** The notices of a page that the person closed, since a yes or a click in it. */
const refused = new WeakMap<HTMLIFrameElement, number>();
const MAX_REFUSED = 2;
/** No longer name of a site exists. */
const MAX_SITE_LENGTH = 253;

/** In doubt, the person says it. The notice has the site (or who gets the mail)
 *  first, whole and alone in its line: the page chooses the rest of the address.
 *  One notice at a time, none for the click that closed the last, and no more
 *  after two without a yes. */
function askToOpen(url: URL, frame: HTMLIFrameElement): void {
  const times = refused.get(frame) ?? 0;
  if (performance.now() < mayAskAt || times >= MAX_REFUSED) return;
  const isMail = url.protocol === "mailto:";
  const site = isMail ? url.pathname : url.host;
  if (site.length > MAX_SITE_LENGTH) return;
  const rest = isMail ? url.search : url.pathname + url.search + url.hash;
  mayAskAt = Infinity;
  refused.set(frame, times + 1);
  showToast({
    title: m.preview_link_title(),
    description: `${site}\n${rest.length > 120 ? `${rest.slice(0, 120)}…` : rest}`,
    duration: 10_000,
    action: {
      label: m.preview_link_open(),
      onAction: () => {
        refused.delete(frame);
        openInBrowser(url.href);
      },
    },
    onDismiss: () => {
      mayAskAt = performance.now() + CLICK_LASTS_MS;
    },
  });
}

/** The page asks the app to open a link in the browser: it has no command for
 *  that (`PREVIEW_LINKS` in html_preview.rs). Only for a click inside the page,
 *  and one link for each, so a page cannot open sites by itself. */
function openLinkOfPage(event: MessageEvent, pageUrl: string, frame: HTMLIFrameElement): void {
  const data = event.data as { type?: unknown; url?: unknown } | null;
  if (data?.type !== "markdraw-open-link" || typeof data.url !== "string") return;
  if (!pageUrl.startsWith(`${event.origin}/`)) return;
  if (data.url.length > MAX_LINK_LENGTH || !/^(https?|mailto):/i.test(data.url)) return;
  const clicked = clickedInside(frame);
  if (clicked === "no" || !URL.canParse(data.url)) return;
  // As the browser reads it: a host with letters that look like others is plain.
  const url = new URL(data.url);
  // A name before the site only makes it look like another.
  url.username = url.password = "";
  if (clicked === "doubt") return askToOpen(url, frame);
  noteClickOfApp();
  refused.delete(frame);
  openInBrowser(url.href);
}

/** The opener plugin takes the click on a link of the app, and checks it again. */
function openInBrowser(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

/** Inject a `<base href>` so relative resources resolve against the file's
 *  directory — after an existing `<head>` when present, else prepended. */
function withBase(html: string, baseHref?: string): string {
  if (!baseHref) return html;
  const tag = `<base href="${baseHref.replace(/"/g, "&quot;")}">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${tag}`) : `${tag}${html}`;
}

/**
 * Live, SANDBOXED preview of an HTML file. Two modes:
 *
 * - **folderRoot (desktop):** the file's directory is served as a dedicated,
 *   isolated origin (`markdraw-preview://<token>`); the iframe loads the entry
 *   via `src` so root-absolute URLs, ES modules and importmaps resolve — real
 *   SPAs render. The live buffer is pushed as an overlay and the frame reloads
 *   (debounced) so unsaved edits preview. The origin is distinct from the app's
 *   and granted no capabilities, so the page can't reach the host or Tauri IPC.
 *
 * - **srcdoc fallback (web/extension):** the source is rendered in an
 *   `<iframe srcdoc>` with `<base href="asset://…">` and `sandbox="allow-scripts"`
 *   (no `allow-same-origin` → opaque origin). Self-contained pages render; pages
 *   with root-absolute asset paths don't (that's what folderRoot mode is for).
 */
export function HtmlPreview(props: HtmlPreviewProps): JSX.Element {
  // What the page would load with a password or key in the address. No frame
  // gets such a page: it is checked each time before one does.
  const [held, setHeld] = createSignal(untrack(() => heldInPage(props.content)));
  /** Whether `content` can go to a frame now. */
  function passes(content: string): boolean {
    const found = heldInPage(content);
    setHeld(found);
    return !found;
  }
  const [noticeHost, setNoticeHost] = createSignal<HTMLElement>();
  createEffect(
    () => [noticeHost(), held(), useLocale()] as const,
    ([host, found]) => {
      if (host && found) keepHeldFocus(host, () => showNotice(host, found));
    },
  );

  // ── srcdoc fallback ───────────────────────────────────────────────────────
  const [doc, setDoc] = createSignal(untrack(() => (held() ? "" : withBase(props.content, props.baseHref))));
  let srcdocTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    () => [props.folderRoot, props.content, props.baseHref] as const,
    ([folderRoot, content, baseHref]) => {
      if (folderRoot) return; // folderRoot mode drives its own iframe
      const next = withBase(content, baseHref);
      clearTimeout(srcdocTimer);
      srcdocTimer = setTimeout(() => {
        if (passes(content)) setDoc(next);
      }, OVERLAY_DEBOUNCE_MS);
      return () => clearTimeout(srcdocTimer);
    },
  );

  // ── folderRoot (SPA) mode ─────────────────────────────────────────────────
  // Solid 2: `createResource` is gone. The registration is an async
  // computation whose first value is a promise, so every read below a
  // <Loading> boundary shows the fallback until it lands (and again while a
  // new registration is in flight after a file switch).
  const target = createMemo(async () => {
    const fr = props.folderRoot;
    return fr ? await fr.register() : null;
  });
  // version < 0 → not yet loaded (no src). Bumped after each overlay push so
  // the frame reloads to reflect the live buffer.
  const [version, setVersion] = createSignal(-1);
  // The text that the frame was last told to show (see `data-ready`).
  const [pushed, setPushed] = createSignal<string | null>(null);
  // Last SETTLED registration. Reading the async memo outside a <Loading>
  // boundary while a registration is in flight is a NotReadyError, so the
  // effects and the unmount cleanup work from this copy (the 1.x resource
  // handed out the stale value the same way).
  let current: PreviewTarget | null = null;
  let overlayTimer: ReturnType<typeof setTimeout> | undefined;

  // Push the current buffer as the overlay, then reveal/reload the frame. The
  // first load waits for the overlay so it never flashes stale disk content.
  function applyOverlay(immediate: boolean) {
    const t = current;
    const fr = props.folderRoot;
    if (!t || !fr) return;
    const content = props.content;
    clearTimeout(overlayTimer);
    const run = async () => {
      if (!passes(content)) {
        setVersion(-1);
        return;
      }
      await fr.setOverlay(t.token, t.entryRel, content);
      setPushed(content);
      setVersion((v) => (v < 0 ? 0 : v + 1));
    };
    if (immediate) void run();
    else overlayTimer = setTimeout(() => void run(), OVERLAY_DEBOUNCE_MS);
  }

  // Drop the previous document the MOMENT the file switches: the resource
  // still hands out the stale target while the new registration is in
  // flight, so without this the old preview lingers as a "ghost" through
  // the register + overlay round-trips until the new doc paints. version
  // -1 → src() undefined → the <Show> below unmounts the iframe.
  createEffect(() => props.folderRoot, () => {
    setVersion(-1);
    setHeld(null);
  }, { defer: true });

  // First load when the file/dir (target) resolves.
  createEffect(target, (t) => {
    current = t;
    setVersion(-1);
    if (t) applyOverlay(true);
  });
  // Live edits → debounced overlay push + reload.
  createEffect(() => props.content, () => applyOverlay(false), { defer: true });

  onCleanup(() => {
    clearTimeout(overlayTimer);
    const t = current;
    const fr = props.folderRoot;
    if (t && fr) void fr.clearOverlay(t.token, t.entryRel);
  });

  const src = (): string | undefined => {
    const t = target();
    const fr = props.folderRoot;
    const v = version();
    if (!t || !fr || v < 0) return undefined;
    const origin = t.origin ?? fr.docOrigin(t.token);
    const token = encodeURIComponent(t.token);
    const hash = props.fragment ? `#${encodeURIComponent(props.fragment)}` : "";
    if (t.ownRoot) {
      // Self-rooted SPA: load at path `/` (entry resolved server-side from
      // `am-entry`) so path routers match their root route. `am-token`
      // identifies the preview on Windows, where the fixed host can't carry it.
      const q = `am-token=${token}&am-entry=${encodeURIComponent(t.entryRel)}`;
      return `${origin}/?${q}&v=${v}${hash}`;
    }
    // Relative document: load at the entry's TRUE path so the browser resolves
    // relative URLs (`./`, `../`) against the file's real location within the
    // workspace origin — exactly like opening the file via `file://`.
    const path = t.entryRel.split("/").map(encodeURIComponent).join("/");
    return `${origin}/${path}?am-token=${token}&v=${v}${hash}`;
  };

  let focusFrame = false;
  /** The button that had the focus is gone: the page that it loaded gets it. */
  function frameRef(frame: HTMLIFrameElement) {
    if (focusFrame) queueMicrotask(() => frame.focus());
    focusFrame = false;
  }
  function loadHeld(event: MouseEvent) {
    if (!allowHeld(event.target)) return;
    focusFrame = true;
    if (props.folderRoot) applyOverlay(true);
    else if (passes(props.content)) setDoc(withBase(props.content, props.baseHref));
  }

  return (
    <Show when={!held()} fallback={<div class="html-preview-held" ref={setNoticeHost} onClick={loadHeld} />}>
    <Show
      when={props.folderRoot}
      fallback={
        <iframe
          ref={frameRef}
          class="html-preview-frame"
          title={(useLocale(), m.preview_html_title())}
          sandbox={SANDBOX_SRCDOC}
          srcdoc={doc()}
        />
      }
    >
      {/* Registered async: the fallback covers "registration in flight" (a
          file switch drops the previous document right here instead of
          ghosting it), which the resource's `loading` never could.
          Mounted only while there's a loadable src — clearing the src
          ATTRIBUTE alone would leave the previous document rendered. */}
      <Loading on={props.folderRoot} fallback={<div class="html-preview-frame" />}>
        <For each={src() ? [src()!] : []}>
          {(url) => {
            const [loaded, setLoaded] = createSignal(false);
            let shown: HTMLIFrameElement | undefined;
            const onMessage = (event: MessageEvent) => {
              if (shown) openLinkOfPage(event, url, shown);
            };
            window.addEventListener("message", onMessage);
            // What opened the page was a click in the app, from before these.
            noteClickOfApp();
            const inputs = ["pointerdown", "pointerup", "keydown"] as const;
            for (const input of inputs) window.addEventListener(input, noteClickOfApp, true);
            onCleanup(() => {
              window.removeEventListener("message", onMessage);
              for (const input of inputs) window.removeEventListener(input, noteClickOfApp, true);
            });
            return (
              <iframe
                ref={(frame) => {
                  shown = frame;
                  frameRef(frame);
                }}
                class="html-preview-frame"
                // The page is loaded, with the text of now: it can be exported.
                data-ready={loaded() && pushed() === props.content ? "" : undefined}
                title={(useLocale(), m.preview_html_title())}
                sandbox={SANDBOX_FOLDER}
                src={url}
                onLoad={(event) => {
                  setLoaded(true);
                  if (event.currentTarget.isConnected && untrack(src) === url) props.onFragmentHandled?.();
                }}
              />
            );
          }}
        </For>
      </Loading>
    </Show>
    </Show>
  );
}
