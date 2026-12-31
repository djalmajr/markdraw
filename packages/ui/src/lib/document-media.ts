// The audio and the video of a document, playing from the folder that is open
// (MRK-168). The app resolves each address (`resolveMediaSrc`): an `address`
// route gives the player the file's address; a `play` route (Linux, paths with
// a dot) waits for a press, reads the bytes confined, and plays them from a
// `blob:`. The bytes are given back when the player leaves the page, and at
// most `MEDIA_FILE_KEEP` files are kept: the next takes the place of the oldest
// that does not play or load. Posters go the way of the images.
// A `Preview` owns one scope (`createMediaScope`): only it wires, stashes,
// settles and ends its slots, so a pane drawing never touches another's.
import { createComponent, createRenderEffect, createRoot, createSignal, getOwner, runWithOwner, type Owner } from "solid-js";
import { insert, render } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { Button } from "../components/ui/button.tsx";
import { isMediaOff, replaceMediaWithNotice } from "./media-notice.ts";

/** At most this many `play` files are kept in the memory at one time. */
export const MEDIA_FILE_KEEP = 2;

/** The player gets this address, and loads with `preload="metadata"`. */
export interface MediaAddressRoute {
  kind: "address";
  url: string;
  /** The name of the file, for the refusal and for the paper. */
  name: string;
  /** The whole path of the file: how the watcher finds it on the disk. */
  path: string;
  /** The way out of a player that will not play: the program of the system. */
  openInDefaultApp?: () => void;
}

/** Nothing is read until a press: the button names the file, and the press
 *  reads it (`load`) and plays the bytes from a `blob:` address. */
export interface MediaPlayRoute {
  kind: "play";
  /** The name of the file, for the button and for the paper. */
  name: string;
  /** The whole path of the file: how the store knows it and the watcher finds it. */
  path: string;
  /** The confined read, with the type of the file. May refuse with a `code`. */
  load: () => Promise<Blob>;
  /** The way out of a refusal: the program of the system for the file. */
  openInDefaultApp?: () => void;
  /** What the document wrote after the path (`#t=10,20`), put back on the address. */
  fragment?: string;
}

export type MediaRoute = MediaAddressRoute | MediaPlayRoute | null;

/** The app answers what an address of the document is, at once. */
export type ResolveMedia = (src: string) => MediaRoute | null;

/** The poster of a video is an image: it goes by the way of the images
 *  (`resolveImageSrc`). Null means it is not a file of the folders. */
export type ResolvePoster = (src: string) => string | Promise<string | null> | null;

export interface MediaSetupOptions {
  resolve: ResolveMedia;
  /** How to resolve a `poster`: the images' resolver, when the app has one. */
  resolvePoster?: ResolvePoster;
  /** Words of the notice that takes the place of everything when the app turned
   *  media off (`media-notice.ts`). */
  noticeText: string;
  /** The class of that notice. */
  noticeClass: string;
  /** The files kept; the shared one of the app, unless told. */
  store?: DocumentMediaStore;
}

/** A file the person asked for, and one of the players that show it. */
export interface MediaSlot {
  isPlaying(): boolean;
  /** A read on its way: the file is in use, and must not be the one that gives way. */
  isLoading(): boolean;
  /** Goes back to the button: the place was taken, or the folder closed. */
  revertToButton(): void;
  /** The file changed on the disk: the player takes the new address. */
  swapAddress(from: string, to: string): void;
}

/** A player that loads from an address of the file, watched on the disk. */
export interface AddressWatch {
  path: string;
  isPlaying(): boolean;
  /** The file changed: load it again now. */
  reloadNow(): void;
  /** The file changed while it plays: load it again when it stops. */
  deferReload(): void;
}

export interface DocumentMediaStore {
  /** The `blob:` address of the file, read when this function is first asked. */
  hold(path: string, load: () => Promise<Blob>, slot: MediaSlot): Promise<string>;
  /** The player of `slot` left the page. */
  release(path: string, slot: MediaSlot): void;
  /** A folder closed: its files go, and their players back to buttons. */
  dropWhere(isGone: (path: string) => boolean): void;
  /** Files that changed on the disk: the players that do not play get the new
   *  one; what plays gets it when it stops. The last change is the one that stays. */
  renewWhere(isChanged: (path: string) => boolean): Promise<void>;
  /** A player of `path` stopped: the file kept waiting for it is applied now. */
  stopped(path: string): void;
  /** A player that loads from an address, watched for changes. Gives back the end. */
  watchAddress(watch: AddressWatch): () => void;
  /** The files kept, oldest first. For the tests and the truth. */
  kept(): string[];
}

interface KeptEntry {
  /** The read on its way (or the address that came). */
  address: Promise<string>;
  /** The address on the screen, once it came. */
  url: string | null;
  load: () => Promise<Blob>;
  slots: Set<MediaSlot>;
  /** How many renewals of this file started: the last one is the one that stays. */
  gen: number;
  /** The new file, read while a player held the screen: applied when it stops. */
  pending: string | null;
}

export function createDocumentMediaStore(limit: number = MEDIA_FILE_KEEP): DocumentMediaStore {
  const kept = new Map<string, KeptEntry>();
  const watches = new Set<AddressWatch>();
  // The confined command takes two reads at a time and refuses the others
  // (`media_read.rs`), also while the images of the page have one of them.
  let running = 0;
  const waiting: (() => void)[] = [];
  const inTurn = async (load: () => Promise<Blob>): Promise<Blob> => {
    if (running < 2) running += 1;
    else await new Promise<void>((go) => { waiting.push(go); });
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          return await load();
        } catch (error) {
          if ((error as { code?: string } | null)?.code !== "busy" || tries === 50) throw error;
          await new Promise((done) => setTimeout(done, 100));
        }
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
  const forget = (path: string): void => {
    const entry = kept.get(path);
    kept.delete(path);
    if (!entry) return;
    void entry.address.then((url) => URL.revokeObjectURL(url), () => {});
    if (entry.pending !== null) URL.revokeObjectURL(entry.pending);
  };
  /** Puts the new address on every player of the file, and the old one back. */
  const applySwap = (entry: KeptEntry, fresh: string): void => {
    const old = entry.url;
    entry.url = fresh;
    entry.address = Promise.resolve(fresh);
    for (const slot of entry.slots) slot.swapAddress(old ?? fresh, fresh);
    if (old !== null && old !== fresh) URL.revokeObjectURL(old);
  };
  const anyInUse = (entry: KeptEntry): boolean =>
    [...entry.slots].some((s) => s.isPlaying() || s.isLoading());
  return {
    hold(path, load, slot) {
      const known = kept.get(path);
      if (known) {
        known.slots.add(slot);
        // The press is the newest use of the file.
        kept.delete(path);
        kept.set(path, known);
        return known.address;
      }
      // The next file takes the place of the oldest that does not play or load;
      // with all of them in use, the oldest gives way.
      while (kept.size >= limit) {
        const oldest = [...kept.entries()];
        const [victim, entry] = oldest.find(([, one]) => !anyInUse(one)) ?? oldest[0]!;
        for (const one of entry.slots) one.revertToButton();
        forget(victim);
      }
      const entry: KeptEntry = {
        address: null as unknown as Promise<string>,
        url: null,
        load,
        slots: new Set<MediaSlot>([slot]),
        gen: 0,
        pending: null,
      };
      entry.address = inTurn(load).then((blob) => {
        const url = URL.createObjectURL(blob);
        if (kept.get(path) === entry) entry.url = url;
        return url;
      });
      kept.set(path, entry);
      // The file may not come: a failed read keeps no memory, and a press asks again.
      entry.address.catch(() => { if (kept.get(path) === entry) forget(path); });
      return entry.address;
    },
    release(path, slot) {
      const entry = kept.get(path);
      if (!entry) return;
      entry.slots.delete(slot);
      if (entry.slots.size === 0) forget(path);
    },
    dropWhere(isGone) {
      for (const [path, entry] of [...kept]) {
        if (!isGone(path)) continue;
        for (const slot of entry.slots) slot.revertToButton();
        forget(path);
      }
    },
    async renewWhere(isChanged) {
      for (const watch of [...watches]) {
        if (!isChanged(watch.path)) continue;
        // A player of an address loads the file again; one that plays, when it stops.
        if (watch.isPlaying()) watch.deferReload();
        else watch.reloadNow();
      }
      await Promise.all([...kept].filter(([path]) => isChanged(path)).map(async ([path, entry]) => {
        const gen = entry.gen += 1;
        // Two waits follow, and after each one the world may have changed:
        // the entry gone, the player started, a newer change already read.
        await entry.address.catch(() => {});
        if (kept.get(path) !== entry) return;
        const fresh = await inTurn(entry.load).then(
          (blob) => URL.createObjectURL(blob),
          () => null as string | null,
        );
        if (fresh === null) return;
        if (kept.get(path) !== entry || entry.gen !== gen) {
          // The file went, or a newer change read it already: this one gives its bytes back.
          URL.revokeObjectURL(fresh);
          return;
        }
        if (anyInUse(entry)) {
          // What plays keeps its screen; the new file is applied when it stops.
          if (entry.pending !== null) URL.revokeObjectURL(entry.pending);
          entry.pending = fresh;
          return;
        }
        applySwap(entry, fresh);
      }));
    },
    stopped(path) {
      const entry = kept.get(path);
      if (!entry || entry.pending === null || anyInUse(entry)) return;
      const fresh = entry.pending;
      entry.pending = null;
      applySwap(entry, fresh);
    },
    watchAddress(watch) {
      watches.add(watch);
      return () => { watches.delete(watch); };
    },
    kept() {
      return [...kept.keys()];
    },
  };
}

/** The files kept by the app, shared by every pane and tab. */
export const documentMediaFiles = createDocumentMediaStore();

/** What a player of an extension is. The rest is not media. */
const VIDEO_EXT = new Set(["mp4", "m4v", "webm", "ogv", "mov", "mpg", "mpeg", "mkv", "avi"]);
const AUDIO_EXT = new Set(["mp3", "m4a", "wav", "ogg", "oga", "opus", "flac", "aac", "mpga", "weba"]);

/** What player an address of a document asks for, by the extension of its file. */
export function mediaKindOf(address: string): "video" | "audio" | null {
  const clean = address.replace(/[?#].*$/s, "");
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = clean.slice(dot + 1).toLowerCase();
  if (VIDEO_EXT.has(ext)) return "video";
  return AUDIO_EXT.has(ext) ? "audio" : null;
}

/** The mime the document did not write for a source, to ask the player
 *  (`canPlayType`) which of several sources it takes. */
function mimeByExtension(address: string): string | null {
  if (mediaKindOf(address) === null) return null;
  const clean = address.replace(/[?#].*$/s, "");
  const ext = clean.slice(clean.lastIndexOf(".") + 1).toLowerCase();
  const byExt: Record<string, string> = {
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", m4a: "audio/mp4", aac: "audio/aac",
    webm: "video/webm", weba: "audio/webm", ogv: "video/ogg", ogg: "audio/ogg", oga: "audio/ogg",
    opus: "audio/ogg", mp3: "audio/mpeg", mpga: "audio/mpeg", wav: "audio/wav", flac: "audio/flac",
    mkv: "video/x-matroska", avi: "video/x-msvideo",
  };
  return byExt[ext] ?? null;
}

/** The name of the file an address of a document ends with, for the paper. */
function nameOf(address: string): string {
  const clean = address.replace(/[?#].*$/s, "");
  if (/^(?:data|blob):/i.test(clean)) return "";
  return clean.split(/[\\/]/).pop() ?? clean;
}

/** The `#` part the document wrote after an address of a file. */
const fragmentOf = (address: string): string => /#.*$/s.exec(address)?.[0] ?? "";

/** What the document says of the player, and may say differently after a key. */
const DOC_ATTRIBUTES = ["width", "height", "title", "loop", "muted", "aria-label", "class"];

type ButtonState = "idle" | "loading" | "player" | "too_large" | "failed";

/** What is on the screen for one file, in one place of one drawing. */
interface SlotRecord {
  key: string;
  /** The wrapper that holds the control, the player and the place of the paper. */
  wrapper: HTMLElement;
  /** What drawing of the page this slot belongs to, once it is on the screen. */
  owner: HTMLElement | null;
  /** The span that holds the button or the refusal. */
  mount: HTMLElement;
  print: HTMLElement;
  /** The element of the document itself, reused as the player: its `style`,
   *  `class` and `track` stay. */
  el: HTMLMediaElement;
  /** The element is on the screen. */
  attached: boolean;
  /** The `play` file held, when the slot holds one. */
  path: string | null;
  store: DocumentMediaStore;
  /** The slot as the store knows it. */
  media: MediaSlot;
  ui: { state: () => ButtonState; setState: (next: ButtonState) => void } | null;
  disposeRender: (() => void) | null;
  /** Taken out of a page that is being drawn again, waiting for its place. */
  stashed: boolean;
  disposed: boolean;
  /** The press has a number of its own: only the last one still held goes on. */
  press: number;
  loading: boolean;
  address: string | null;
  fragment: string;
  /** The poster the document wrote, and what the images made of it. */
  posterWritten: string | null;
  posterUrl: string | null;
  /** A change of the file on the disk waits for this address player to stop. */
  reloadPending: boolean;
  /** The end of the `watchAddress`, for the address players. */
  unwatch: (() => void) | null;
  /** How to leave a file the system will not play. */
  openInDefaultApp: (() => void) | undefined;
  /** The name of the file, for the refusal. */
  name: string;
}

/** Root the controls mounted on the drawn page hang from: `render` may not
 *  start one from inside the drawing effect, which runs with no owner. */
const controlsOwner: Owner = (() => {
  let owner: Owner | undefined;
  createRoot((dispose) => {
    owner = getOwner()!;
    void dispose; // the slots dispose their own roots; this one is the app's life
  });
  return owner!;
})();

/** The media of `container` that is an image of a video or of an audio file:
 *  a player with controls, the alt text as its name, the size that was written,
 *  in the same place of the page. */
function upgradeMediaImages(container: HTMLElement): void {
  for (const img of Array.from(container.querySelectorAll("img"))) {
    const src = img.getAttribute("src");
    if (!src) continue;
    const kind = mediaKindOf(src);
    if (!kind) continue;
    const player = document.createElement(kind);
    player.setAttribute("controls", "");
    player.setAttribute("src", src);
    for (const name of ["width", "height", "title", "loop", "muted"]) {
      const value = img.getAttribute(name);
      if (value !== null) player.setAttribute(name, value);
    }
    if (img.alt) player.setAttribute("aria-label", img.alt);
    img.replaceWith(player);
  }
}

/** The place of the paper: the poster, or the name of the file as text no find
 *  bar finds, no selection copies, and no reader reads — it is `::after`
 *  content of a `data-` attribute; the poster is a plain image without a name. */
function printFallback(label: string, posterWritten: string | null): HTMLElement {
  if (posterWritten !== null) {
    const img = document.createElement("img");
    img.className = "doc-media-print";
    img.setAttribute("src", posterWritten);
    img.setAttribute("alt", "");
    img.setAttribute("aria-hidden", "true");
    return img;
  }
  const span = document.createElement("span");
  span.className = "doc-media-print";
  span.setAttribute("aria-hidden", "true");
  span.dataset.docMediaName = label;
  return span;
}

/** The media of one `Preview`: its slots, its stash, its settling. Only this
 *  scope stashes, settles and ends what it wired, so a pane drawing never
 *  ends the waiting slot of another. */
export interface MediaScope {
  /** Wires the media of a fresh drawing, and puts back what was stashed. */
  setup(container: HTMLElement, opts: MediaSetupOptions): void;
  /** Before a drawing: takes the live players and controls out of the page. */
  stash(container: HTMLElement): void;
  /** After a swap: gives back what found no place and what left the page. */
  settle(): void;
  /** Frees the slots of an article that is gone for good (a parked copy thrown away). */
  releaseArticle(article: HTMLElement): void;
  /** The `Preview` is going: gives back everything it holds at once. */
  dispose(): void;
}

export function createMediaScope(store: DocumentMediaStore = documentMediaFiles): MediaScope {
  const liveSlots = new Set<SlotRecord>();
  const slotByWrapper = new WeakMap<HTMLElement, SlotRecord>();
  /** Slots taken out before a drawing, by the place they are waiting for. */
  const pendingSlots = new Map<string, SlotRecord>();
  /** How many `source` of the player refused, of this load. */
  const refusedSources = new WeakMap<SlotRecord, number>();

  const disposeSlot = (slot: SlotRecord): void => {
    if (slot.disposed) return;
    slot.disposed = true;
    slot.press += 1; // an answer on its way is dropped
    liveSlots.delete(slot);
    if (pendingSlots.get(slot.key) === slot) pendingSlots.delete(slot.key);
    slot.unwatch?.();
    slot.unwatch = null;
    if (slot.path !== null) slot.store.release(slot.path, slot.media);
    slot.el.remove();
    slot.attached = false;
    slot.mount.remove();
    slot.disposeRender?.();
    slot.disposeRender = null;
  };

  /** The focus that was in the place stays in it, on what is there now: the button
   *  to play, or the refusal. After the batch that puts it there. */
  const focusPlace = (slot: SlotRecord): void => {
    queueMicrotask(() => {
      if (slot.disposed || slot.attached) return;
      const button = slot.mount.querySelector<HTMLElement>("button");
      if (!button) slot.mount.tabIndex = -1;
      (button ?? slot.mount).focus({ preventScroll: true });
    });
  };

  const revertToButton = (slot: SlotRecord): void => {
    slot.press += 1;
    slot.loading = false;
    slot.address = null;
    const hadFocus = slot.attached && slot.el === document.activeElement;
    slot.attached = false;
    slot.el.remove();
    slot.ui?.setState("idle"); // the button is back before the focus moves to it
    if (hadFocus) focusPlace(slot);
    paintPlace(slot);
  };

  const swapAddress = (slot: SlotRecord, from: string, to: string): void => {
    if (slot.attached && slot.address === from) {
      slot.address = to;
      slot.el.setAttribute("src", to + slot.fragment);
    }
  };

  /** The button state of a slot: the button that reads, the refusal with the way out. */
  const buttonUI = (slot: SlotRecord, press: (() => void) | null, initial: ButtonState): void => {
    const ui = { state: () => initial as ButtonState, setState: (_next: ButtonState) => {} };
    slot.ui = ui;
    slot.disposeRender = runWithOwner(controlsOwner, () => render(() => {
      const [state, setState] = createSignal<ButtonState>(initial);
      ui.state = state;
      ui.setState = (next) => { setState(next); };
      const pressGuarded = () => { if (state() === "idle") press?.(); };
      const name = slot.name;
      const label = document.createTextNode(m.preview_media_play({ name }));
      createRenderEffect(
        () => (useLocale(), state() === "loading"
          ? m.preview_media_loading({ name })
          : m.preview_media_play({ name })),
        (text) => { label.nodeValue = text; },
      );
      const button = createComponent(Button, {
        type: "button",
        "data-media-play": "",
        get loading() { return state() === "loading"; },
        onClick: pressGuarded,
        children: label,
      }) as Node;
      const refusal = document.createElement("div");
      refusal.setAttribute("role", "alert");
      refusal.className = "doc-media-error";
      const words = document.createElement("span");
      refusal.append(words);
      createRenderEffect(
        () => (useLocale(), state() === "too_large"
          ? m.preview_media_too_large({ name })
          : m.preview_media_failed({ name })),
        (text) => { words.textContent = text; },
      );
      if (slot.openInDefaultApp) {
        const openLabel = document.createTextNode(m.open_default_app());
        createRenderEffect(() => (useLocale(), m.open_default_app()), (text) => { openLabel.nodeValue = text; });
        // The part needs a render root of its own; hand-appending its fragment
        // here would strand the template's dynamic slots.
        const openMount = document.createElement("span");
        // Owned by this render's root: given back together with the view.
        render(
          () => createComponent(Button, {
            type: "button",
            variant: "outline",
            onClick: () => slot.openInDefaultApp?.(),
            children: openLabel,
          }) as Node,
          openMount,
        );
        refusal.append(openMount);
      }
      // The mount shows the button while it waits, the player once it plays,
      // the refusal when it failed: `insert` swaps the one node reactively.
      insert(slot.mount, () => (state() === "player" ? null : state() === "idle" || state() === "loading" ? button : refusal));
      return null;
    }, slot.mount));
  };

  /** With no player on the screen, the image of the paper is seen too, under the
   *  button: as large as the document wrote the video, or as the image is. */
  const paintPlace = (slot: SlotRecord): void => {
    if (slot.wrapper === null) return; // still being wired: painted once the place exists
    const { print } = slot;
    slot.wrapper.classList.toggle("doc-media-poster", !slot.attached && print instanceof HTMLImageElement);
    if (!(print instanceof HTMLImageElement)) return;
    for (const side of ["width", "height"]) {
      const value = slot.el.getAttribute(side);
      if (value === null) print.removeAttribute(side);
      else print.setAttribute(side, value);
    }
  };

  /** The poster of the slot, resolved the way of the images; what is not a
   *  file of the folders stays as written. */
  const resolvePosterOf = (slot: SlotRecord, resolvePoster: ResolvePoster | undefined): void => {
    const written = slot.posterWritten;
    if (written === null) return;
    const apply = (url: string | null) => {
      if (slot.disposed) return;
      slot.posterUrl = url ?? written;
      if (slot.print instanceof HTMLImageElement) slot.print.setAttribute("src", slot.posterUrl);
      if (slot.el.localName === "video") slot.el.setAttribute("poster", slot.posterUrl);
      paintPlace(slot);
    };
    if (!resolvePoster) apply(null);
    else {
      const answer = resolvePoster(written);
      if (typeof answer === "string" || answer === null) apply(answer);
      else void Promise.resolve(answer).then(apply, () => apply(null));
    }
  };

  /** What the new drawing says of the kept player: sizes, name, loop, the
   *  class — never its `src`, its time or its state. */
  const syncWithDrawing = (slot: SlotRecord, fresh: HTMLMediaElement, opts: MediaSetupOptions): void => {
    for (const name of DOC_ATTRIBUTES) {
      const value = fresh.getAttribute(name);
      if (value === null) slot.el.removeAttribute(name);
      else slot.el.setAttribute(name, value);
    }
    const style = fresh.getAttribute("style");
    if (style === null) slot.el.removeAttribute("style");
    else slot.el.setAttribute("style", style);
    const poster = fresh.getAttribute("poster");
    if (poster === slot.posterWritten) return;
    slot.posterWritten = poster;
    slot.posterUrl = null;
    slot.el.removeAttribute("poster");
    if (slot.posterWritten !== null && !(slot.print instanceof HTMLImageElement)) {
      slot.print = printFallback(slot.name, slot.posterWritten);
    } else if (slot.posterWritten === null && slot.print instanceof HTMLImageElement) {
      slot.print = printFallback(slot.name, null);
    }
    resolvePosterOf(slot, opts.resolvePoster);
  };

  /** Puts the held bytes on the element and starts it. */
  const attachBytes = (slot: SlotRecord, url: string): void => {
    slot.address = url;
    slot.el.setAttribute("src", url + slot.fragment);
    slot.el.setAttribute("controls", "");
    slot.wrapper.insertBefore(slot.el, slot.print);
    slot.attached = true;
    slot.ui?.setState("player");
    paintPlace(slot);
    void slot.el.play().catch(() => {});
    slot.el.focus({ preventScroll: true });
  };

  /** The refusal of a player that will not play, heard in both ways: the
   *  `error` of the player, and the `error` of the sources once all refused.
   *  A player that was taken away is not heard. */
  const hearErrors = (slot: SlotRecord, sources: HTMLSourceElement[]): void => {
    const refuse = () => {
      if (slot.disposed || !slot.attached) return;
      const hadFocus = slot.el === document.activeElement;
      slot.attached = false;
      slot.el.remove();
      slot.address = null;
      slot.loading = false;
      if (slot.path !== null) slot.store.release(slot.path, slot.media);
      slot.ui?.setState("failed");
      if (hadFocus) focusPlace(slot);
      paintPlace(slot);
    };
    slot.el.addEventListener("error", refuse);
    for (const source of sources) {
      source.addEventListener("error", () => {
        const refused = (refusedSources.get(slot) ?? 0) + 1;
        refusedSources.set(slot, refused);
        if (refused >= sources.length) refuse();
      });
    }
  };

  /** The listeners of a player: a stop applies what the disk changed. */
  const hearStop = (slot: SlotRecord): void => {
    const onStop = () => {
      if (slot.reloadPending) {
        slot.reloadPending = false;
        slot.el.load();
      }
      if (slot.path !== null) slot.store.stopped(slot.path);
    };
    slot.el.addEventListener("pause", onStop);
    slot.el.addEventListener("ended", onStop);
  };

  function wireMediaBlock(fresh: HTMLMediaElement, seen: Map<string, number>, opts: MediaSetupOptions): void {
    fresh.removeAttribute("autoplay");
    fresh.setAttribute("controls", "");
    const sources = Array.from(fresh.querySelectorAll<HTMLSourceElement>("source")).filter((s) => !!s.getAttribute("src"));
    const candidates: { address: string; type: string | null }[] = [];
    const ownSrc = fresh.getAttribute("src");
    if (ownSrc) candidates.push({ address: ownSrc, type: null });
    for (const source of sources) candidates.push({ address: source.getAttribute("src")!, type: source.getAttribute("type") });
    if (candidates.length === 0) return;
    const routes = candidates.map((c) => opts.resolve(c.address));
    const playable = candidates
      .map((c, i) => ({ c, route: routes[i] }))
      .filter((x): x is { c: { address: string; type: string | null }; route: MediaPlayRoute } => x.route?.kind === "play");
    const addressed = candidates
      .map((c, i) => ({ c, route: routes[i] }))
      .filter((x): x is { c: { address: string; type: string | null }; route: MediaAddressRoute } => x.route?.kind === "address");

    // Several sources: the first the player accepts, by its written type or by
    // the one its extension gives, asked with `canPlayType`; with none accepted,
    // the first there is. Files of the folders to press come before addresses.
    const accepts = (c: { address: string; type: string | null }): boolean => {
      const mime = c.type ?? mimeByExtension(c.address);
      return mime !== null && fresh.canPlayType(mime) !== "";
    };
    const wanted = playable.length > 0 ? playable : addressed;
    const chosen: { c: { address: string; type: string | null }; route: MediaRoute } | null =
      wanted.find((x) => accepts(x.c)) ?? wanted[0] ?? null;

    const route = chosen?.route ?? null;
    const identity = route?.kind === "play" ? route.path : route?.kind === "address" ? route.url : candidates[0]!.address;
    const nth = seen.get(identity) ?? 0;
    seen.set(identity, nth + 1);
    const key = `${nth} ${identity}`;
    const posterWritten = fresh.getAttribute("poster");
    const label = route !== null ? route.name : nameOf(candidates[0]!.address);

    const waiting = pendingSlots.get(key);
    if (waiting) pendingSlots.delete(key);
    const slot: SlotRecord = waiting ?? {
      key,
      wrapper: null as unknown as HTMLElement,
      owner: null,
      mount: (() => { const s = document.createElement("span"); s.className = "doc-media-control"; return s; })(),
      print: printFallback(label, posterWritten),
      el: fresh,
      attached: false,
      path: route?.kind === "play" ? route.path : null,
      store,
      media: null as unknown as MediaSlot,
      ui: null,
      disposeRender: null,
      stashed: false,
      disposed: false,
      press: 0,
      loading: false,
      address: null,
      fragment: fragmentOf(chosen?.c.address ?? candidates[0]!.address),
      posterWritten,
      posterUrl: null,
      reloadPending: false,
      unwatch: null,
      openInDefaultApp: route?.openInDefaultApp,
      name: label,
    };
    slot.key = key;
    slot.media = {
      isPlaying: () => slot.attached && !slot.el.paused,
      isLoading: () => slot.loading,
      revertToButton: () => revertToButton(slot),
      swapAddress: (from, to) => swapAddress(slot, from, to),
    };
    if (waiting) syncWithDrawing(slot, fresh, opts);

    if (!waiting) {
      if (route?.kind === "play") {
        // The element of the document becomes the player: no address yet, no sources.
        fresh.removeAttribute("src");
        for (const source of Array.from(fresh.querySelectorAll("source"))) source.remove();
        hearErrors(slot, []);
        buttonUI(slot, () => {
          const ui = slot.ui!;
          if (ui.state() !== "idle" || slot.disposed) return;
          const seq = slot.press += 1;
          slot.loading = true;
          ui.setState("loading");
          store.hold(route.path, route.load, slot.media).then(
            (address) => {
              // The place was taken, or the page went, while the bytes were on their
              // way: who took it gave them back. A new press may hold the file by now.
              if (slot.disposed || seq !== slot.press) return;
              slot.loading = false;
              attachBytes(slot, address);
            },
            (error: unknown) => {
              if (slot.disposed || seq !== slot.press) return;
              slot.loading = false;
              const hadFocus = slot.mount.contains(document.activeElement);
              ui.setState((error as { code?: string } | null)?.code === "too_large" ? "too_large" : "failed");
              if (hadFocus) focusPlace(slot);
            },
          );
        }, "idle");
        hearStop(slot);
        slot.unwatch = store.watchAddress({
          path: route.path,
          isPlaying: () => false,
          reloadNow: () => { if (/^(?:failed|too_large)$/.test(slot.ui!.state())) slot.ui!.setState("idle"); },
          deferReload: () => {},
        });
      } else if (route?.kind === "address") {
        slot.address = route.url;
        // The element's own `src` only when the document wrote one: a video of
        // sources keeps them, each rewritten; an element `src` would silence them.
        if (ownSrc !== null) fresh.setAttribute("src", route.url + fragmentOf(chosen!.c.address));
        for (const source of Array.from(fresh.querySelectorAll("source"))) {
          const at = candidates.findIndex((c) => c.address === source.getAttribute("src"));
          const own = at >= 0 ? routes[at] : null;
          if (own?.kind === "address") source.setAttribute("src", own.url + fragmentOf(source.getAttribute("src")!));
        }
        if (!fresh.hasAttribute("preload")) fresh.setAttribute("preload", "metadata");
        slot.attached = true;
        buttonUI(slot, null, "player");
        hearErrors(slot, Array.from(fresh.querySelectorAll("source")));
        hearStop(slot);
        slot.unwatch = store.watchAddress({
          path: route.path,
          isPlaying: () => slot.attached && !slot.el.paused,
          reloadNow: () => {
            if (!slot.attached) {
              // It was refused: the new file has its chance.
              slot.wrapper.insertBefore(slot.el, slot.print);
              slot.attached = true;
              slot.ui!.setState("player");
              paintPlace(slot);
            }
            refusedSources.set(slot, 0);
            slot.el.load();
          },
          deferReload: () => { slot.reloadPending = true; },
        });
      } else {
        // Nothing of the folders: the player as written, only the name for the paper.
        slot.attached = true;
        buttonUI(slot, null, "player");
      }
      resolvePosterOf(slot, opts.resolvePoster);
    }

    const wrapper = document.createElement("span");
    wrapper.className = "doc-media";
    fresh.replaceWith(wrapper);
    wrapper.append(slot.mount);
    if (slot.attached) wrapper.append(slot.el);
    wrapper.append(slot.print);
    slot.wrapper = wrapper;
    slot.owner = wrapper.closest("article");
    slot.stashed = false;
    slotByWrapper.set(wrapper, slot);
    liveSlots.add(slot);
    paintPlace(slot);
  }

  return {
    setup(container, opts) {
      upgradeMediaImages(container);
      if (isMediaOff()) {
        replaceMediaWithNotice(container, opts.noticeText, opts.noticeClass);
        return;
      }
      const seen = new Map<string, number>();
      for (const el of Array.from(container.querySelectorAll<HTMLMediaElement>("audio, video"))) wireMediaBlock(el, seen, opts);
    },
    stash(container) {
      for (const wrapper of Array.from(container.querySelectorAll<HTMLElement>(".doc-media"))) {
        const slot = slotByWrapper.get(wrapper);
        if (!slot || slot.stashed) continue;
        slot.mount.remove();
        slot.el.remove();
        slot.stashed = true;
        pendingSlots.set(slot.key, slot);
      }
    },
    settle() {
      for (const slot of [...liveSlots]) {
        if (slot.stashed) {
          disposeSlot(slot);
          continue;
        }
        if (slot.wrapper.isConnected) {
          slot.owner ??= slot.wrapper.closest("article");
          continue;
        }
        if (slot.wrapper.closest("article")) {
          // Parked for another tab: the memory of a `play` file is given back, and
          // its place comes back a button; an `address` player is left alive.
          if (slot.path !== null) {
            slot.store.release(slot.path, slot.media);
            revertToButton(slot);
          }
          continue;
        }
        disposeSlot(slot);
      }
    },
    releaseArticle(article) {
      for (const slot of [...liveSlots]) {
        if (slot.owner === article || slot.wrapper.closest("article") === article) disposeSlot(slot);
      }
    },
    dispose() {
      for (const slot of [...liveSlots]) disposeSlot(slot);
      pendingSlots.clear();
    },
  };
}
