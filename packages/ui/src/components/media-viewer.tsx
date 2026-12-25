import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { createPanZoom, type MediaView } from "../composables/create-pan-zoom.ts";
import { ZoomControls } from "./zoom-controls.tsx";

// Worker asset URL. Vite emits the worker as a standalone file and hands
// back a URL it can resolve under Tauri's asset/file protocol and in the
// web builds. This is only a string — the heavy pdfjs runtime stays out
// of the initial bundle and is pulled in lazily on the first PDF open.
import PdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const SCALE_STEP = 0.25;
/** Both sides of `.media-stage`. */
const STAGE_PADDING = 32;
/** A fitted PDF is drawn again this long after its width stopped changing. */
const REFIT_DELAY = 150;
/** Pages are drawn this many heights of the stage above and below the view, and
 *  let go past that: a page of a screen with a scale of 2 takes some 16 MB. */
const REACH = 1;
/** The most pixels one page is drawn with, and the longest side. An engine
 *  refuses or empties a canvas past its own limit, so a page that needs more is
 *  drawn with fewer and shown at its size: soft, never blank. The pixels are the
 *  default of the viewer of pdf.js (`maxCanvasPixels`), 128 MB; the side is the
 *  one of the biggest square canvas of WebKit and Chromium (2^28 pixels). */
const MAX_CANVAS_PIXELS = 2 ** 25;
const MAX_CANVAS_SIDE = 16384;
/** The pixels across a page drawn for paper: 200 for each inch of an A4 sheet. */
const PAPER_WIDTH = 1654;
/** The most pixels all the pages take together while they are printed, 768 MB:
 *  52 A4 pages have the whole `PAPER_WIDTH`, and 200 have half of it. */
const MAX_PAPER_PIXELS = 3 * 2 ** 26;
const SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];

export interface MediaViewerProps {
  kind: "image" | "pdf";
  /** Asset URL the webview can load, already resolved by the host
   *  (desktop via `convertFileSrc`). Null when the host can't resolve it. */
  src: string | null;
  /** Fallback when `src` is null: reads the file as a Blob (desktop: confined
   *  byte read for paths the asset protocol refuses, e.g. dot folders). The
   *  viewer shows it from a `blob:` URL and revokes that URL when the file
   *  changes or the viewer unmounts. */
  loadBlob?: (() => Promise<Blob>) | null;
  fileName: string;
  /** The tab the file is shown in. The zoom and the position belong to it, so
   *  another tab with the same file starts the viewer over. */
  tabId?: string | null;
  /** How the tab was left; without it the file starts fitted. */
  view?: MediaView;
  /** Receives, once, what reads the zoom and position on the screen now. It
   *  answers nothing for a tab the viewer does not show. */
  onViewReader?: (read: MediaViewReader) => void;
  /** Receives, once, what draws the whole file for paper. Answers what takes it
   *  back, which the viewer calls when it goes. */
  onPagesForPaper?: (draw: DrawForPaper) => () => void;
  /** True when the file on the screen could not be read or displayed, and
   *  false once the viewer leaves a file that had failed. */
  onFailedChange?: (failed: boolean) => void;
  /** The file is on the screen. */
  onLoaded?: () => void;
}

/** Draws every page of the file, near the view or not, with this `share` of the
 *  pixels that one print may take. Answers null when the file was left before the
 *  end. */
export type DrawForPaper = (share: number) => Promise<PagesForPaper | null>;

export interface PagesForPaper {
  /** False once the viewer shows another file, or none. */
  stillThere: () => boolean;
  /** Back to the pages near the view, once every print let go. To be called once. */
  letGo: () => void;
}

export type MediaViewReader = (tabId: string) => MediaView | undefined;

/** The part of a PDF's `MediaView` that says where it is scrolled to. */
interface PdfPlace {
  page: number;
  offset: number;
  left: number;
}

/** What one opened file is shown from. The values are read together. */
interface MediaSource {
  tabId: string | null;
  kind: MediaViewerProps["kind"];
  src: string | null;
  loadBlob: (() => Promise<Blob>) | null;
}

/** How the pages are shown. */
interface PageZoom {
  scale: number;
  /** The width no page goes past: the one of the stage while fitted. */
  room: number;
  /** Pixels of the screen in a CSS pixel. */
  density: number;
}

interface PdfPage {
  /** Its size at 100%: the one of the first page until it is `measured`. */
  width: number;
  height: number;
  measured: boolean;
  proxy?: PDFPageProxy;
  /** The width of the canvas it was drawn on, or could not be; null when it is
   *  not drawn. */
  drawnWidth: number | null;
}

/** The whole pixels of a page `length` long. A canvas has no fraction of one, and
 *  a page shown at another size than its pixels is blurred. The margin is for
 *  products such as 839.9999999, which are 840. */
function wholePixels(length: number): number {
  return Math.floor(length + 1e-6);
}

function clampScale(n: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, n));
}

/**
 * Builtin viewer for binary files the editor/preview pipeline can't handle.
 * Images render straight into an `<img>` off the asset URL; PDFs are drawn
 * with pdf.js (bundled so rendering is identical across macOS/Windows/Linux,
 * where the webview's native PDF support is inconsistent) as a single
 * continuously-scrollable column of pages. No Tauri imports here — the host
 * injects the resolved `src`, keeping this component usable from the
 * web/extension builds too.
 *
 * The host reuses one viewer for every file of a pane. Each file handed over
 * (the same one included, so a failure is tried again) gets a `MediaFile` of
 * its own: address, error, loading text, page count and zoom belong to it, so
 * an answer that arrives late for a file that was left has nowhere to show. It
 * starts from the zoom and position its tab was left with.
 */
export function MediaViewer(props: MediaViewerProps) {
  // On its own, compared by value: the host derives it from the tab list, which
  // changes with every edit, and a new source starts the viewer over.
  const tabId = createMemo(() => props.tabId ?? null);
  const source = createMemo<MediaSource>(() => ({
    tabId: tabId(),
    kind: props.kind,
    src: props.src,
    loadBlob: props.src ? null : (props.loadBlob ?? null),
  }));
  let shown: { tabId: string | null; read: () => MediaView | undefined; drawForPaper: DrawForPaper } | undefined;
  const readView: MediaViewReader = (id) => (shown?.tabId === id ? untrack(shown.read) : undefined);
  untrack(() => props.onViewReader)?.(readView);
  const takeBack = untrack(() => props.onPagesForPaper)?.(async (share) => (await shown?.drawForPaper(share)) ?? null);
  onCleanup(() => takeBack?.());
  return (
    <Show when={source()} keyed>
      {(current: MediaSource) => (
        <MediaFile
          source={current}
          // The same tab again (its file is tried again): what is on the screen
          // is newer than what the tab kept.
          view={(current.tabId !== null ? readView(current.tabId) : undefined) ?? props.view}
          onShown={(file) => { shown = { tabId: current.tabId, ...file }; }}
          fileName={props.fileName}
          onFailedChange={props.onFailedChange}
          onLoaded={props.onLoaded}
        />
      )}
    </Show>
  );
}

function MediaFile(props: {
  source: MediaSource;
  view?: MediaView;
  onShown: (file: { read: () => MediaView | undefined; drawForPaper: DrawForPaper }) => void;
  fileName: string;
  onFailedChange?: (failed: boolean) => void;
  onLoaded?: () => void;
}) {
  // Constant for this instance: another source is another `MediaFile`.
  const { kind, src, loadBlob } = untrack(() => props.source);
  const kept = untrack(() => props.view);
  const keptImage = kept?.kind === "image" && kind === "image" ? kept : undefined;
  const keptPdf = kept?.kind === "pdf" && kind === "pdf" ? kept : undefined;
  // Set once the pane shows another file, or none.
  let left = false;
  let failed = false;
  function reportFailure() {
    failed = true;
    props.onFailedChange?.(true);
  }

  // PDF zoom: an absolute scale the pages are drawn at (+ fit-to-width).
  // Images use the shared pan-zoom hook below instead — transform-based, pannable.
  const [scale, setScale] = createSignal(keptPdf?.scale ?? 1);
  // Fit mode: images by CSS object-fit, PDFs by following the stage's width.
  // Zooming exits it.
  const [fit, setFit] = createSignal((keptImage ?? keptPdf)?.fit ?? true);
  const [imageError, setImageError] = createSignal(false);
  // Image zoom + pan via `transform: translate(tx,ty) scale(scale)`. Multiplicative
  // step, clamped to the same MIN/MAX as the PDF path; cursor-anchored wheel +
  // drag-to-pan. Replaces the old naturalWidth-gated width/transform fork (which
  // silently fell back to a paint-only, un-scrollable transform → "zoom stops at
  // 100%") with one mechanism that always works.
  const imageZoom = createPanZoom({ minScale: MIN_SCALE, maxScale: MAX_SCALE, initial: keptImage });

  // `blob:` URL of the loaded fallback (see `loadBlob`), revoked on cleanup.
  const [blobUrl, setBlobUrl] = createSignal<string | null>(null);
  const [blobLoading, setBlobLoading] = createSignal(!!loadBlob);
  let currentBlobUrl: string | null = null;
  // What the viewer actually loads: the host's asset URL, else the blob URL.
  const effectiveSrc = () => src ?? blobUrl();

  createEffect(
    () => undefined,
    () => {
      if (!loadBlob) return;
      void loadBlob()
        .then((blob) => {
          if (left) return;
          currentBlobUrl = URL.createObjectURL(blob);
          setBlobUrl(currentBlobUrl);
        })
        .catch((e) => {
          if (left) return;
          console.error("[MediaViewer] failed to read file:", (e as { code?: string })?.code ?? "error");
          reportFailure();
          opened();
        })
        .finally(() => {
          if (!left) setBlobLoading(false);
        });
    },
  );

  const [pageCount, setPageCount] = createSignal(0);
  const [pdfError, setPdfError] = createSignal<string | null>(null);
  const [pdfLoading, setPdfLoading] = createSignal(false);

  let pdfDoc: PDFDocumentProxy | null = null;
  // pdf.js 6 removed `PDFDocumentProxy.destroy`; the loading task owns the
  // worker, so releasing the document means destroying the task that loaded it.
  let pdfLoadingTask: PDFDocumentLoadingTask | null = null;
  let stageRef: HTMLDivElement | undefined;
  const canvasRefs: (HTMLCanvasElement | undefined)[] = [];
  /** The page that is being drawn. One at a time: pdf.js shares its worker. */
  let drawing: { index: number; width: number; task: RenderTask; cancelled: boolean } | null = null;
  let drawingPages = false;
  /** The scale of each page for paper, while the file is printed. */
  let paper: number[] | null = null;
  /** How many prints need it: one can be asked while the last still goes on. */
  let prints = 0;
  /** Tells who waits for the paper that every page was drawn, or the file left. */
  let paperDrawn: () => void = () => {};
  /** The page has the layout of the paper, which takes the scroll of the stage. */
  let printing = false;
  const [drawingPaper, setDrawingPaper] = createSignal(false);
  /** Every page has its size, or the file will show none. */
  let opened: () => void = () => {};
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  if (kind === "image" || (!src && !loadBlob)) opened();

  // Where the pages must be scrolled to once they have their size; null when
  // the screen already shows the place, or when the person scrolls first.
  let pendingPlace: PdfPlace | null = keptPdf ?? null;
  // The place the screen showed at `stageWidth`, to go back to when the pages
  // change size. Reading it again each time would add up what a browser rounds.
  let seenPlace: PdfPlace = { page: 0, offset: 0, left: 0 };
  let stageWidth = 0;
  // The scroll of the stage when it showed `seenPlace`: another position is the
  // person's.
  let seenAt = { top: 0, left: 0 };
  // How the pages are on the screen, and how they are drawn: apart only while the
  // width changes, when what is drawn is stretched.
  let shown: PageZoom = { scale: untrack(scale), room: Infinity, density: window.devicePixelRatio || 1 };
  let drawn = shown;
  let pages: PdfPage[] = [];
  let refitTimer: ReturnType<typeof setTimeout> | undefined;

  /** The first page that ends below `y`, a height of the window; the number of
   *  pages when there is none. */
  function pageBelow(y: number): number {
    let from = 0;
    let to = pages.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      const rect = canvasRefs[middle]?.getBoundingClientRect();
      if (rect && rect.bottom > y) to = middle;
      else from = middle + 1;
    }
    return from;
  }

  function readPlace(): PdfPlace {
    const top = stageRef!.getBoundingClientRect().top;
    const left = stageRef!.scrollLeft;
    const page = pageBelow(top);
    const rect = canvasRefs[page]?.getBoundingClientRect();
    return rect ? { page, offset: (top - rect.top) / rect.height, left } : { page: 0, offset: 0, left };
  }

  function scrollToPlace({ page, offset, left }: PdfPlace) {
    // A file that lost pages meanwhile ends at its last one.
    const rect = canvasRefs[Math.min(page, pages.length - 1)]?.getBoundingClientRect();
    if (!stageRef || !rect) return;
    stageRef.scrollTop += rect.top - stageRef.getBoundingClientRect().top + offset * rect.height;
    stageRef.scrollLeft = left;
    noteScroll();
  }

  function noteScroll() {
    seenAt = { top: stageRef!.scrollTop, left: stageRef!.scrollLeft };
  }

  function movedByPerson(): boolean {
    return Math.abs(stageRef!.scrollTop - seenAt.top) > 1 || Math.abs(stageRef!.scrollLeft - seenAt.left) > 1;
  }

  function notePlace() {
    if (!stageRef?.isConnected || stageRef.offsetWidth !== stageWidth || pages.length === 0) return;
    seenPlace = readPlace();
    noteScroll();
  }

  /** Takes in where the person scrolled to. Its event comes up to a frame later,
   *  so whoever is about to put a place back asks first. */
  function onStageScroll() {
    // On paper the stage has no scroll, and says so.
    if (printing) return;
    // The width changed, and the observer comes next: it knows what to do.
    if (!stageRef || stageRef.offsetWidth !== stageWidth) return;
    if (!movedByPerson()) return;
    pendingPlace = null;
    notePlace();
    updatePages();
  }

  /** The same when the width changed too, in the same frame. The pages still have
   *  the size they had. */
  function followScrollBeforeWidth(stage: HTMLElement) {
    if (pendingPlace || !movedByPerson()) return;
    // The browser moves a stage that is past its new end; that is not the person.
    if (stage.scrollTop >= stage.scrollHeight - stage.clientHeight - 1) return;
    seenPlace = readPlace();
  }

  /** Changes the size of pages, and keeps what the top of the view shows. */
  function keepingPlace(change: () => void) {
    onStageScroll();
    change();
    if (!pendingPlace) scrollToPlace(seenPlace);
  }

  /** The person moves: the place kept for them must not win. */
  function onStageGesture() {
    // Without pages there is nothing to scroll yet.
    if (!pendingPlace || pages.length === 0) return;
    pendingPlace = null;
    notePlace();
    updatePages();
  }

  /** The pixels of the screen a page takes. */
  function screenPixels(index: number, { scale, room, density }: PageZoom) {
    const { width, height } = pages[index]!;
    const by = Math.min(scale, room / width) * density;
    return { width: wholePixels(width * by), height: wholePixels(height * by), scale: by };
  }

  /** The pixels a page is drawn with: those of the screen, up to the limit. */
  function canvasPixels(index: number) {
    const { width, height } = pages[index]!;
    const by = paper?.[index] ?? canvasScale(index, screenPixels(index, drawn).scale);
    return { width: wholePixels(width * by), height: wholePixels(height * by), scale: by };
  }

  /** `wanted`, or the most a canvas can have. */
  function canvasScale(index: number, wanted: number): number {
    const { width, height } = pages[index]!;
    return Math.min(wanted, MAX_CANVAS_SIDE / Math.max(width, height), Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
  }

  /** The scale of each page for paper: the same number of pixels across, and fewer
   *  for all of them when together they are too many. */
  function paperScales(share: number): number[] {
    const scales = pages.map(({ width }, index) => canvasScale(index, PAPER_WIDTH / width));
    const pixels = pages.reduce((sum, { width, height }, index) => sum + width * height * scales[index]! ** 2, 0);
    const less = Math.min(1, Math.sqrt((MAX_PAPER_PIXELS * share) / pixels));
    return scales.map((scale) => scale * less);
  }

  async function drawForPaper(share: number): Promise<PagesForPaper | null> {
    setDrawingPaper(true);
    await opening;
    if (!left && pages.length > 0) {
      paper ??= paperScales(share);
      await new Promise<void>((resolve) => {
        paperDrawn = resolve;
        updatePages();
      });
    }
    if (left) return null;
    prints++;
    setDrawingPaper(false);
    return {
      stillThere: () => !left,
      letGo: () => {
        if (--prints > 0) return;
        paper = null;
        updatePages();
      },
    };
  }

  /** Gives a page its size on the screen, whatever is drawn on it. */
  function layPage(index: number) {
    const canvas = canvasRefs[index];
    if (!canvas) return;
    const { width, height } = screenPixels(index, shown);
    canvas.style.width = `${width / shown.density}px`;
    canvas.style.aspectRatio = `${width} / ${height}`;
  }

  function layPages(scale: number, room: number) {
    shown = { scale, room, density: window.devicePixelRatio || 1 };
    // Nothing goes past the stage while fitted; a scrollbar would only blink there
    // between a new width and the pages that follow it.
    if (stageRef) stageRef.style.overflowX = room === Infinity ? "" : "hidden";
    for (let index = 0; index < pages.length; index++) layPage(index);
  }

  /** The width the stage has for a page. */
  function stageRoom(): number {
    return (stageRef?.clientWidth ?? 0) - STAGE_PADDING;
  }

  /** Lays the pages at the width of the stage. They can bring its scrollbar, or
   *  send it away, and with it change that width. When each width undoes the
   *  other, the narrow one stays. */
  function layFitted() {
    const lay = () => {
      const room = stageRoom();
      // Nothing fits: the pages stay as they are until there is a width.
      if (room > 0) layPages(clampScale(room / pages[0]!.width), room);
    };
    lay();
    if (stageRoom() === shown.room) return;
    lay();
    if (stageRoom() < shown.room) lay();
  }

  /** Draws the pages as they are shown. */
  function drawShown() {
    clearTimeout(refitTimer);
    refitTimer = undefined;
    drawn = shown;
    setScale(shown.scale);
    updatePages();
  }

  /** Lays the pages at another zoom, and keeps the point in the middle of the view. */
  function zoomPdf(lay: () => void) {
    if (!stageRef || pages.length === 0) return;
    const stage = stageRef;
    const middle = () => {
      const box = stage.getBoundingClientRect();
      return { x: box.left + stage.clientLeft + stage.clientWidth / 2, y: box.top + stage.clientTop + stage.clientHeight / 2 };
    };
    const before = middle();
    const page = Math.min(pageBelow(before.y), pages.length - 1);
    const from = canvasRefs[page]?.getBoundingClientRect();
    lay();
    const to = canvasRefs[page]?.getBoundingClientRect();
    // On the way to a place, that is where the pages go.
    if (!pendingPlace && from && to) {
      const after = middle();
      stage.scrollTop += to.top + ((before.y - from.top) / from.height) * to.height - after.y;
      stage.scrollLeft += to.left + ((before.x - from.left) / from.width) * to.width - after.x;
      notePlace();
    }
    drawShown();
  }

  /** The pages to be drawn, which for paper are all: from the one at the top of
   *  the view down, and then the ones before it. */
  function pagesInReach(): number[] {
    if (!stageRef || pendingPlace) return [];
    if (paper) {
      const all = pages.map((_, index) => index);
      return [...all.slice(seenPlace.page), ...all.slice(0, seenPlace.page)];
    }
    const { top, bottom } = stageRef.getBoundingClientRect();
    const reach = stageRef.clientHeight * REACH;
    const inReach: number[] = [];
    const first = pageBelow(top - reach);
    for (let index = first; index < pages.length; index++) {
      if (canvasRefs[index]!.getBoundingClientRect().top >= bottom + reach) break;
      inReach.push(index);
    }
    const seen = Math.max(0, pageBelow(top) - first);
    return [...inReach.slice(seen), ...inReach.slice(0, seen)];
  }

  function letGo(index: number) {
    const page = pages[index]!;
    const canvas = canvasRefs[index];
    // Its size on the screen is in its style, and stays.
    if (canvas) canvas.width = canvas.height = 0;
    page.drawnWidth = null;
    page.proxy?.cleanup();
  }

  function cancelDrawing() {
    if (!drawing || drawing.cancelled) return;
    drawing.cancelled = true;
    drawing.task.cancel();
  }

  /** Lets go of the pages out of reach, and draws the ones in it. */
  function updatePages() {
    if (left || !pdfDoc || pendingPlace) return;
    const inReach = new Set(pagesInReach());
    if (drawing && (!inReach.has(drawing.index) || drawing.width !== canvasPixels(drawing.index).width)) cancelDrawing();
    pages.forEach((page, index) => {
      if (page.drawnWidth !== null && !inReach.has(index)) letGo(index);
    });
    void drawPages();
  }

  async function drawPages(): Promise<void> {
    if (drawingPages) return;
    drawingPages = true;
    // Asked again after each page: the view may be somewhere else by then.
    const next = () => pagesInReach().find((index) => pages[index]!.drawnWidth !== canvasPixels(index).width);
    for (let index = next(); index !== undefined && !left; index = next()) await drawPage(index);
    drawingPages = false;
    if (paper) paperDrawn();
  }

  async function drawPage(index: number): Promise<void> {
    const page = pages[index]!;
    try {
      const proxy = await pdfDoc!.getPage(index + 1);
      if (left) return;
      measurePage(index, proxy);
      if (!pagesInReach().includes(index)) return;
      const { width, height, scale } = canvasPixels(index);
      // Before anything can fail: a page that cannot be drawn is not tried for ever.
      page.drawnWidth = width;
      const canvas = canvasRefs[index]!;
      const canvasContext = canvas.getContext("2d");
      if (!canvasContext) return;
      canvas.width = width;
      canvas.height = height;
      const task = proxy.render({ canvasContext, viewport: proxy.getViewport({ scale }), canvas });
      drawing = { index, width, task, cancelled: false };
      await task.promise;
      // Of a whole file at once, what pdf.js keeps to draw it again is too much.
      if (paper) proxy.cleanup();
    } catch {
      // A page that failed stays empty; a cancelled one is drawn again below.
      if (!drawing) page.drawnWidth = canvasPixels(index).width;
    } finally {
      if (drawing?.cancelled) page.drawnWidth = null;
      drawing = null;
    }
  }

  /** Takes in the size of a page, which was shown at the size of the first one. */
  function measurePage(index: number, proxy: PDFPageProxy) {
    const page = pages[index]!;
    page.proxy = proxy;
    if (page.measured) return;
    page.measured = true;
    const { width, height } = proxy.getViewport({ scale: 1 });
    if (width === page.width && height === page.height) return;
    const change = () => {
      page.width = width;
      page.height = height;
      layPage(index);
    };
    // Below the view it moves nothing in it.
    if (index > seenPlace.page) change();
    else keepingPlace(change);
  }

  function readView(): MediaView | undefined {
    if (kind === "image") {
      return { kind, fit: fit(), scale: imageZoom.scale(), tx: imageZoom.tx(), ty: imageZoom.ty() };
    }
    // Left before its pages were in place: it is still where it was going.
    const live = stageRef?.isConnected && stageRef.offsetWidth === stageWidth && movedByPerson();
    const { page, offset, left } = pendingPlace ?? (live ? readPlace() : seenPlace);
    return { kind, fit: fit(), scale: drawn.scale, page, offset, left };
  }
  untrack(() => props.onShown)({ read: readView, drawForPaper });

  function releasePdf() {
    void pdfLoadingTask?.destroy();
    pdfLoadingTask = null;
    pdfDoc = null;
  }

  // Load the PDF once its address is known.
  createEffect(
    () => (kind === "pdf" ? effectiveSrc() : null),
    (address) => {
      if (address) void loadPdf(address);
    },
  );

  async function loadPdf(address: string): Promise<void> {
    setPdfLoading(true);
    try {
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = PdfWorkerUrl;
      if (left) return;
      // Fetch the bytes on the main thread instead of letting pdf.js
      // fetch the address from its worker: WebKitGTK answers status 0 for
      // blob: URLs fetched that way ("Unexpected server response (0)"),
      // which made blob PDFs fail to display. A main-thread fetch of a
      // blob: URL works, and for non-blob sources it is equivalent.
      const response = await fetch(address);
      if (response.ok === false) {
        throw new Error(`Failed to load PDF (${response.status})`);
      }
      const buf = await response.arrayBuffer();
      // The file was left during the fetch: there is no task yet, so just
      // discard the bytes.
      if (left) return;
      // Stored at once: getDocument spawns the worker, so leaving the file (or
      // failing) from here on must release it. Destroying a task that still
      // loads rejects its promise, which the catch below ignores.
      pdfLoadingTask = pdfjs.getDocument({ data: new Uint8Array(buf) });
      const doc = await pdfLoadingTask.promise;
      if (left) return;
      pdfDoc = doc;
      const first = await doc.getPage(1);
      if (left) return;
      const { width, height } = first.getViewport({ scale: 1 });
      pages = Array.from({ length: doc.numPages }, (_, index) => ({ width, height, measured: index === 0, drawnWidth: null }));
      // Mounting the canvases (via pageCount) brings `openPages`.
      setPageCount(doc.numPages);
      props.onLoaded?.();
    } catch (e) {
      // Leaving the file already released the worker, and its failure says
      // nothing about the file on the screen.
      if (left) return;
      releasePdf();
      // Surfaces genuinely broken/mislabeled files (e.g. a .pdf that is
      // actually text → pdf.js throws InvalidPDFException) without a
      // silent blank canvas.
      console.error("[MediaViewer] failed to load PDF:", (e as Error)?.message ?? e);
      setPdfError((e as Error)?.message ?? String(e));
      reportFailure();
      opened();
    } finally {
      if (!left) setPdfLoading(false);
    }
  }

  createEffect(pageCount, (count) => {
    if (count > 0) void openPages();
  });

  /** Lays every page, draws the ones in reach, and takes in the size of each. */
  async function openPages(): Promise<void> {
    // Let the <For> mount its canvases before we reach for the refs.
    await Promise.resolve();
    if (left) return;
    // Before anything is drawn: the pages bring the scrollbar, which takes from
    // the width they fit.
    if (fit()) layFitted();
    else layPages(shown.scale, Infinity);
    if (!pendingPlace) notePlace();
    drawShown();
    for (let index = 1; index < pages.length; index++) {
      const proxy = await pdfDoc!.getPage(index + 1).catch(() => null);
      if (left) return;
      if (proxy) measurePage(index, proxy);
    }
    // The place is only known with every page at its size.
    onStageScroll();
    if (pendingPlace) {
      seenPlace = pendingPlace;
      pendingPlace = null;
      scrollToPlace(seenPlace);
    }
    updatePages();
    opened();
  }

  // The place on the screen stays when the width of the stage changes, fitted or
  // not, and "fit" stays "fit". While the width changes the pages are stretched;
  // they are drawn once it stops, because drawing clears them. A scrollbar that
  // comes or goes changes the inner width alone, which only a fitted PDF follows.
  onSettled(() => {
    if (kind !== "pdf" || !stageRef) return;
    const stage = stageRef;
    stageWidth = stage.offsetWidth;
    const onKey = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.includes(event.key)) onStageGesture();
    };
    const gestures = ["wheel", "touchstart", "touchmove", "pointerdown"] as const;
    for (const type of gestures) stage.addEventListener(type, onStageGesture, { passive: true });
    stage.addEventListener("scroll", onStageScroll, { passive: true });
    window.addEventListener("keydown", onKey);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      const resized = stage.offsetWidth !== stageWidth;
      if (resized && pages.length > 0) followScrollBeforeWidth(stage);
      stageWidth = stage.offsetWidth;
      if (pages.length === 0) return;
      if (fit() && (resized || stageRoom() !== shown.room)) {
        layFitted();
        clearTimeout(refitTimer);
        refitTimer = setTimeout(drawShown, REFIT_DELAY);
      } else if (!resized) {
        // Another height: other pages are in reach.
        updatePages();
        return;
      }
      if (pendingPlace) noteScroll();
      else scrollToPlace(seenPlace);
      updatePages();
    });
    observer?.observe(stage);
    // A window that goes to a screen with another scale: the same size of page
    // takes other pixels. A query only tells of the scale it names.
    let screen: MediaQueryList | undefined;
    const watchScreen = () => {
      screen = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      screen.addEventListener("change", onScreenChange, { once: true });
    };
    const onScreenChange = () => {
      watchScreen();
      if (pages.length === 0) return;
      keepingPlace(() => (fit() ? layFitted() : layPages(shown.scale, Infinity)));
      drawShown();
    };
    watchScreen();
    const onBeforePrint = () => {
      onStageScroll();
      printing = true;
    };
    const onAfterPrint = () => {
      printing = false;
      if (!pendingPlace && pages.length > 0) scrollToPlace(seenPlace);
      updatePages();
    };
    window.addEventListener("beforeprint", onBeforePrint);
    window.addEventListener("afterprint", onAfterPrint);
    return () => {
      window.removeEventListener("beforeprint", onBeforePrint);
      window.removeEventListener("afterprint", onAfterPrint);
      screen?.removeEventListener("change", onScreenChange);
      observer?.disconnect();
      window.removeEventListener("keydown", onKey);
    };
  });

  onCleanup(() => {
    left = true;
    if (failed) props.onFailedChange?.(false);
    clearTimeout(refitTimer);
    if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
    cancelDrawing();
    // The pixels go now, not when the engine collects the canvases.
    pages.forEach((page, index) => { if (page.drawnWidth !== null) letGo(index); });
    releasePdf();
    opened();
    paperDrawn();
  });

  // Zoom dispatches to the right engine: images use the pan-zoom hook
  // (multiplicative step + drag-to-pan), PDFs are drawn again at an absolute scale.
  function zoomIn() {
    setFit(false);
    if (kind === "image") imageZoom.zoomIn();
    else zoomPdf(() => layPages(clampScale(shown.scale + SCALE_STEP), Infinity));
  }
  function zoomOut() {
    setFit(false);
    if (kind === "image") imageZoom.zoomOut();
    else zoomPdf(() => layPages(clampScale(shown.scale - SCALE_STEP), Infinity));
  }
  function fitView() {
    setFit(true);
    if (kind === "image") {
      imageZoom.reset();
      return;
    }
    zoomPdf(layFitted);
  }

  // Wheel / trackpad-pinch zoom on the image; the first tick leaves fit mode so
  // the transform takes over from object-fit.
  function onImageWheel(e: WheelEvent) {
    if (fit()) setFit(false);
    imageZoom.handlers.onWheel(e);
  }
  function onImagePointerDown(e: PointerEvent) {
    if (fit()) return; // nothing is transformed in fit mode, so there's nothing to pan
    imageZoom.handlers.onPointerDown(e);
  }

  const displayScale = () => (kind === "image" ? imageZoom.scale() : scale());
  const zoomLabel = () =>
    fit() && kind === "image" ? m.media_fit_label() : `${Math.round(displayScale() * 100)}%`;
  // A fitted image has no scale of its own; a fitted PDF does.
  const hasScale = () => kind === "pdf" || !fit();
  const zoomOutDisabled = () => hasScale() && displayScale() <= MIN_SCALE;
  const zoomInDisabled = () => hasScale() && displayScale() >= MAX_SCALE;

  // Images: pan + zoom via ONE transform (no naturalWidth race). Fit mode returns
  // undefined so CSS object-fit governs. PDFs never hit this — their canvases are
  // rasterized at `scale` instead.
  const imageStyle = () =>
    fit()
      ? undefined
      : { transform: `translate(${imageZoom.tx()}px, ${imageZoom.ty()}px) scale(${imageZoom.scale()})` };

  return (
    <div class="media-viewer">
      <div class="media-toolbar no-print">
        <span class="media-filename" title={props.fileName}>{props.fileName}</span>
        <Show when={kind === "pdf" && pageCount() > 0}>
          <span class="media-page-value">
            {pageCount()} {(useLocale(), pageCount() === 1 ? m.media_page() : m.media_pages())}
          </span>
        </Show>
        <div class="media-toolbar-spacer" />
        <Show when={drawingPaper()}>
          <span class="media-page-value" role="status">{(useLocale(), m.media_loading())}</span>
        </Show>
        <ZoomControls
          scale={displayScale()}
          label={(useLocale(), zoomLabel())}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          zoomInDisabled={zoomInDisabled()}
          zoomOutDisabled={zoomOutDisabled()}
          onFit={fitView}
          zoomInLabel={(useLocale(), m.media_zoom_in())}
          zoomOutLabel={(useLocale(), m.media_zoom_out())}
          fitLabel={(useLocale(), kind === "pdf" ? m.media_fit_width() : m.media_fit_window())}
        />
      </div>

      <Show
        when={kind === "image"}
        fallback={
          <div class="media-stage" ref={stageRef}>
            <Show
              when={effectiveSrc()}
              fallback={<div class="media-message">{(useLocale(), blobLoading() ? m.media_loading() : m.media_unable_to_load({ name: props.fileName }))}</div>}
            >
              <Show
                when={!pdfError()}
                fallback={<div class="media-message">{(useLocale(), m.media_unable_to_display({ name: props.fileName }))}</div>}
              >
                <Show when={pdfLoading() && pageCount() === 0}>
                  <div class="media-message">{(useLocale(), m.media_loading())}</div>
                </Show>
                <div class="media-pdf-doc">
                  <For each={Array.from({ length: pageCount() }, (_, i) => i)}>
                    {(i) => (
                      <canvas
                        class="media-pdf-page"
                        width={0}
                        height={0}
                        ref={(el) => (canvasRefs[i] = el)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </div>
        }
      >
        {/* Pannable image stage: clipped (overflow:hidden) with the zoomed image
            moved by transform — drag to pan, wheel/pinch to zoom (see onImage*). */}
        <div
          class={["media-stage media-stage-image", { "media-stage-pan": !fit(), "is-grabbing": imageZoom.dragging() }]}
          
          ref={(el) => imageZoom.setContainer(el)}
          onWheel={onImageWheel}
          onPointerDown={onImagePointerDown}
          onPointerMove={imageZoom.handlers.onPointerMove}
          onPointerUp={imageZoom.handlers.onPointerUp}
          onPointerCancel={imageZoom.handlers.onPointerCancel}
        >
          <Show
            when={effectiveSrc()}
            fallback={<div class="media-message">{(useLocale(), blobLoading() ? m.media_loading() : m.media_unable_to_load({ name: props.fileName }))}</div>}
          >
            <Show
              when={!imageError()}
              fallback={<div class="media-message">{(useLocale(), m.media_unable_to_display({ name: props.fileName }))}</div>}
            >
              <img
                class={["media-image", { "media-image-fit": fit() }]}
                
                src={effectiveSrc()!}
                alt={props.fileName}
                style={imageStyle()}
                onLoad={() => {
                  if (!left) props.onLoaded?.();
                }}
                onError={() => {
                  if (left) return;
                  setImageError(true);
                  reportFailure();
                }}
              />
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}
