import { For, Loading, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { SHORTCUTS, detectPlatform } from "@markdraw/core/keyboard-shortcuts.ts";
import { effectiveKeys, getStoredKeybindings, matchBinding } from "@markdraw/core/keybindings.ts";
import { isFromFrame, pressFrame } from "../lib/frame-press.ts";
import { allowHeld, heldInPage, keepHeldFocus, showNotice } from "../lib/held-address.ts";
import { showToast } from "./ui/toast.tsx";

interface PreviewTarget {
  token: string;
  origin?: string;
  entryRel: string;
  ownRoot: boolean;
}

/** Desktop folder-rooted preview host. When provided, a directory is served as
 *  an isolated origin, with its token in the host. The Rust side picks WHICH
 *  directory from the entry on disk: a self-rooted SPA (importmap / root-
 *  absolute paths) serves from its OWN dir at `/` so ES modules, importmaps and
 *  path routers work; a relative document serves from the WORKSPACE folder at
 *  the entry's true path so `../shared` climbs to sibling dirs like `file://`.
 *  The live editor buffer is pushed as an overlay so unsaved edits preview. */
export interface HtmlPreviewFolderRoot {
  /** Origin of the pages of `token`, with no path, on this system. Used only
   *  when `register` gives no `origin`. */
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

const MAX_LINK_LENGTH = 2048;
/** No longer name of a site exists. */
const MAX_SITE_LENGTH = 253;
/** Nobody reads the site and answers in less. */
const TOO_FAST_MS = 500;

/** From when a page may ask again, and the notices closed since the last yes. */
let mayAskAt = -Infinity;
let closed = 0;

/** The page asks the app to open a link in the browser: it has no command for
 *  that (`PREVIEW_LINKS` in html_preview.rs). The app cannot tell a click in the
 *  page from a request that the page makes by itself, so the person always says
 *  it. The notice has the site first, whole and alone in its line: the page
 *  chooses the rest of the address. One notice at a time, and after two closed
 *  without a yes the next one waits a minute. */
function askToOpenLink(event: MessageEvent, pageUrl: string): void {
  const data = event.data as { type?: unknown; url?: unknown } | null;
  if (data?.type !== "markdraw-open-link" || typeof data.url !== "string") return;
  if (!pageUrl.startsWith(`${event.origin}/`)) return;
  if (data.url.length > MAX_LINK_LENGTH || !/^(https?|mailto):/i.test(data.url) || !URL.canParse(data.url)) return;
  // Nobody touched the window lately.
  if (navigator.userActivation?.isActive === false || performance.now() < mayAskAt) return;
  // As the browser reads it: a host with letters that look like others is plain.
  const url = new URL(data.url);
  // A name before the site only makes it look like another.
  url.username = url.password = "";
  const isMail = url.protocol === "mailto:";
  if (isMail ? url.host : url.host.length > MAX_SITE_LENGTH) return;
  const first = isMail ? peopleOf(url).join(", ") : url.host;
  const rest = (isMail ? "" : url.pathname) + url.search + url.hash;
  let accepted = false;
  const shownAt = performance.now();
  mayAskAt = Infinity;
  showToast({
    title: m.preview_link_title(),
    description: `${first}\n${rest.length > 120 ? `${rest.slice(0, 120)}…` : rest}`,
    duration: 10_000,
    action: {
      label: m.preview_link_open(),
      onAction: () => {
        // The second of two fast clicks in the page is not a yes.
        if (performance.now() - shownAt < TOO_FAST_MS) return;
        accepted = true;
        openInBrowser(url.href);
      },
    },
    onDismiss: () => {
      closed = accepted ? 0 : closed + 1;
      mayAskAt = performance.now() + (closed < 2 ? 1000 : 60_000);
    },
  });
}

/** The page tells when it is pressed (`PREVIEW_LINKS` in html_preview.rs). It could
 *  say so by itself: it counts only with the pointer over the page or the focus in it. */
function pressPage(event: MessageEvent, frame: HTMLIFrameElement): void {
  if ((event.data as { type?: unknown } | null)?.type !== "markdraw-pressed" || !isFromFrame(event, frame)) return;
  if (frame.matches(":hover") || document.activeElement === frame) pressFrame(frame);
}

/** The commands that a key pressed in a page can run. Short because a page can send the
 *  message by itself: none of them saves, closes, creates or removes anything. */
export const PAGE_KEY_COMMANDS: readonly string[] = [
  "nav.quickOpen",
  "nav.commandPalette",
  "nav.goToSymbol",
  "nav.findInFiles",
  "nav.workspaceSymbols",
  "view.focusFirstPane",
  "view.focusSecondPane",
  "tab.next",
  "tab.prev",
  "view.toggleReaderMode",
  "help.shortcuts",
];

/** A key that the page left alone (`PREVIEW_LINKS` in html_preview.rs). When it is the
 *  one of a command of the list, the frame gets it, and the app hears it as any other. */
function keyFromPage(event: MessageEvent, frame: HTMLIFrameElement): void {
  const data = event.data as Record<string, unknown> | null;
  if (data?.type !== "markdraw-key") return;
  const { key, code, ctrlKey, metaKey, shiftKey, altKey } = data;
  if (typeof key !== "string" || typeof code !== "string" || key.length > 32 || code.length > 32) return;
  if (typeof ctrlKey !== "boolean" || typeof metaKey !== "boolean" || typeof shiftKey !== "boolean" || typeof altKey !== "boolean") return;
  // Only the page with the focus is heard: the pointer over it is not enough here.
  if (!isFromFrame(event, frame) || document.activeElement !== frame) return;
  if (navigator.userActivation?.isActive === false) return;
  const held = { key, code, ctrlKey, metaKey, shiftKey, altKey };
  const overrides = getStoredKeybindings();
  const platform = detectPlatform(navigator.platform);
  // The first one that matches is the command, as in the app (app.tsx).
  const shortcut = SHORTCUTS.find(({ id }) => matchBinding(held, effectiveKeys(id, platform, overrides)));
  if (!shortcut || !PAGE_KEY_COMMANDS.includes(shortcut.id)) return;
  frame.dispatchEvent(new KeyboardEvent("keydown", { ...held, bubbles: true, cancelable: true }));
}

/** Everybody who gets the mail. Other letters stay as the address has them (`%0A`):
 *  some of them would change how the line looks. */
function peopleOf(url: URL): string[] {
  const copies = [...url.search.matchAll(/[?&](?:to|cc|bcc)=([^&]*)/gi)].map(([, people]) => people!);
  return [url.pathname, ...copies].filter(Boolean).map((people) => people.replace(/%40/g, "@").replace(/%2c/gi, ","));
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

const isHtmlSpace = (char: string): boolean => char === " " || char === "\t" || char === "\n" || char === "\f" || char === "\r";

/** Where the injected tag goes: right after the doctype, or at the start
 *  (after a BOM) when there is no doctype. Only a BOM, white space, comments
 *  and bogus comments can come before the doctype; anything else means there
 *  is no doctype. A comment ends at `-->` or `--!>` (`<!-->` and `<!--->` are
 *  whole comments); a doctype ends at its first `>`, also inside quotes. A
 *  comment or a doctype that never ends means there is no doctype. The rule
 *  is the same as `injection_point` in html_preview.rs. */
export function injectionPoint(html: string): number {
  const start = html.startsWith("\uFEFF") ? 1 : 0;
  let i = start;
  for (;;) {
    while (i < html.length && isHtmlSpace(html[i]!)) i += 1;
    if (i >= html.length) return start;
    if (html.startsWith("<!--", i)) {
      if (html[i + 4] === ">") {
        i += 5;
        continue;
      }
      if (html[i + 4] === "-" && html[i + 5] === ">") {
        i += 6;
        continue;
      }
      let end: number | undefined;
      for (let k = i + 4; k + 2 < html.length; k += 1) {
        if (html.startsWith("-->", k)) {
          end = k + 3;
          break;
        }
        if (html.startsWith("--!>", k)) {
          end = k + 4;
          break;
        }
      }
      if (end === undefined) return start;
      i = end;
      continue;
    }
    if (html.slice(i, i + 9).toLowerCase() === "<!doctype") {
      // Its name can come with no space before it, as in `<!doctypehtml>`.
      const gt = html.indexOf(">", i);
      return gt < 0 ? start : gt + 1;
    }
    if (html.startsWith("<!", i) || html.startsWith("<?", i)) {
      const gt = html.indexOf(">", i);
      if (gt < 0) return start;
      i = gt + 1;
      continue;
    }
    if (html.startsWith("</", i)) {
      if (i + 2 < html.length && /[a-z]/i.test(html[i + 2]!)) return start;
      const gt = html.indexOf(">", i);
      if (gt < 0) return start;
      i = gt + 1;
      continue;
    }
    return start;
  }
}

/** Inject a `<base href>` so relative resources resolve against the file's
 *  directory — right after the doctype, or at the start when there's none. */
export function withBase(html: string, baseHref?: string): string {
  if (!baseHref) return html;
  const tag = `<base href="${baseHref.replace(/"/g, "&quot;")}">`;
  const pos = injectionPoint(html);
  return `${html.slice(0, pos)}${tag}${html.slice(pos)}`;
}

/**
 * Live, SANDBOXED preview of an HTML file. Two modes:
 *
 * - **folderRoot (desktop):** the file's directory is served as a dedicated,
 *   isolated origin, which no other directory has; the iframe loads the entry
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
    const hash = props.fragment ? `#${encodeURIComponent(props.fragment)}` : "";
    if (t.ownRoot) {
      // Self-rooted SPA: load at path `/` (entry resolved server-side from
      // `am-entry`) so path routers match their root route.
      return `${origin}/?am-entry=${encodeURIComponent(t.entryRel)}&v=${v}${hash}`;
    }
    // Relative document: load at the entry's TRUE path so the browser resolves
    // relative URLs (`./`, `../`) against the file's real location within the
    // workspace origin — exactly like opening the file via `file://`.
    const path = t.entryRel.split("/").map(encodeURIComponent).join("/");
    return `${origin}/${path}?v=${v}${hash}`;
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
              if (shown) {
                pressPage(event, shown);
                keyFromPage(event, shown);
              }
              askToOpenLink(event, url);
            };
            window.addEventListener("message", onMessage);
            onCleanup(() => window.removeEventListener("message", onMessage));
            return (
              <iframe
                ref={(frame: HTMLIFrameElement) => {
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
