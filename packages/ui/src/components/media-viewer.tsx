import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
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
  /** True when the file on the screen could not be read or displayed, and
   *  false once the viewer leaves a file that had failed. */
  onFailedChange?: (failed: boolean) => void;
  /** The file is on the screen. */
  onLoaded?: () => void;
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
  let shown: { tabId: string | null; read: () => MediaView | undefined } | undefined;
  const readView: MediaViewReader = (id) => (shown?.tabId === id ? untrack(shown.read) : undefined);
  untrack(() => props.onViewReader)?.(readView);
  return (
    <Show when={source()} keyed>
      {(current: MediaSource) => (
        <MediaFile
          source={current}
          // The same tab again (its file is tried again): what is on the screen
          // is newer than what the tab kept.
          view={(current.tabId !== null ? readView(current.tabId) : undefined) ?? props.view}
          onShown={(read) => { shown = { tabId: current.tabId, read }; }}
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
  onShown: (read: () => MediaView | undefined) => void;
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

  // PDF zoom: an absolute scale we re-rasterize the pages at (+ fit-to-width).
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
  let basePageWidth = 0;
  let stageRef: HTMLDivElement | undefined;
  const canvasRefs: (HTMLCanvasElement | undefined)[] = [];
  let renderGen = 0;
  let renderTasks: RenderTask[] = [];

  // Where the pages must be scrolled to once they have their size; null when
  // the screen already shows the place, or when the person scrolls first.
  let pendingPlace: PdfPlace | null = keptPdf ?? null;
  // The place the screen showed at `stageWidth`. The pages change size with the
  // stage before anything here hears about it, so by then it is too late to read.
  let seenPlace: PdfPlace = { page: 0, offset: 0, left: 0 };
  let stageWidth = 0;
  // The scroll of the stage when it showed `seenPlace`, and the width its pages
  // could take: another position is the person's.
  let seenAt = { top: 0, left: 0, room: 0 };
  // The scale the pages have on the screen: ahead of the drawn one while the
  // width changes. Each page keeps its size at 100% and the scale it is shown at.
  let shownScale = untrack(scale);
  const pages: { width: number; height: number; shownAt: number }[] = [];
  let refitTimer: ReturnType<typeof setTimeout> | undefined;

  function readPlace(): PdfPlace {
    const top = stageRef!.getBoundingClientRect().top;
    const left = stageRef!.scrollLeft;
    for (let page = 0; page < pageCount(); page++) {
      const rect = canvasRefs[page]?.getBoundingClientRect();
      if (rect && rect.height > 0 && rect.bottom > top) return { page, offset: (top - rect.top) / rect.height, left };
    }
    return { page: 0, offset: 0, left };
  }

  function scrollToPlace({ page, offset, left }: PdfPlace) {
    // A file that lost pages meanwhile ends at its last one.
    const rect = canvasRefs[Math.min(page, pageCount() - 1)]?.getBoundingClientRect();
    if (!stageRef || !rect) return;
    stageRef.scrollTop += rect.top - stageRef.getBoundingClientRect().top + offset * rect.height;
    stageRef.scrollLeft = left;
    noteScroll();
  }

  function noteScroll() {
    seenAt = { top: stageRef!.scrollTop, left: stageRef!.scrollLeft, room: stageRef!.clientWidth - STAGE_PADDING };
  }

  function movedByPerson(): boolean {
    return Math.abs(stageRef!.scrollTop - seenAt.top) > 1 || Math.abs(stageRef!.scrollLeft - seenAt.left) > 1;
  }

  function notePlace() {
    if (!stageRef?.isConnected || stageRef.offsetWidth !== stageWidth || pageCount() === 0) return;
    seenPlace = readPlace();
    noteScroll();
  }

  /** Takes in where the person scrolled to. Its event comes up to a frame later,
   *  so whoever is about to put a place back asks first. */
  function onStageScroll() {
    // The width changed, and the observer comes next: it knows what to do.
    if (!stageRef || stageRef.offsetWidth !== stageWidth) return;
    if (!movedByPerson()) return;
    pendingPlace = null;
    notePlace();
  }

  /** The same when the width changed too, in the same frame: the pages have their
   *  new size already, so the place comes from how far the stage scrolled and the
   *  size the pages had. */
  function followScrollBeforeWidth(stage: HTMLElement) {
    if (pendingPlace || !movedByPerson()) return;
    // The browser moves a stage that is past its new end; that is not the person.
    if (stage.scrollTop >= stage.scrollHeight - stage.clientHeight - 1) return;
    const count = pageCount();
    if (pages.filter(Boolean).length < count) return;
    const [first, second] = canvasRefs.map((canvas) => canvas?.getBoundingClientRect());
    const gap = first && second ? second.top - first.bottom : 0;
    const heightOf = (index: number) => {
      const { width, height } = shownSize(index);
      return height * Math.min(1, seenAt.room / width);
    };
    let { page } = seenPlace;
    let into = seenPlace.offset * heightOf(page) + stage.scrollTop - seenAt.top;
    while (page < count - 1 && into >= heightOf(page)) into -= heightOf(page++) + gap;
    while (page > 0 && into < -gap) into += heightOf(--page) + gap;
    seenPlace = { page, offset: into / heightOf(page), left: stage.scrollLeft };
  }

  /** The person moves: the place kept for them must not win. */
  function onStageGesture() {
    // Without pages there is nothing to scroll yet.
    if (!pendingPlace || pageCount() === 0) return;
    pendingPlace = null;
    notePlace();
  }

  /** The size of a page at `shownScale`: the pixels it has once drawn there. */
  function shownSize(index: number) {
    const { width, height } = pages[index]!;
    return { width: wholePixels(width * shownScale), height: wholePixels(height * shownScale) };
  }

  /** Shows a page at `shownScale`, whatever scale its pixels were drawn at. */
  function layPage(index: number) {
    const page = pages[index];
    const canvas = canvasRefs[index];
    if (!page || !canvas) return;
    const { width, height } = shownSize(index);
    canvas.style.width = `${width}px`;
    canvas.style.aspectRatio = `${width} / ${height}`;
    page.shownAt = shownScale;
  }

  /** Gives a page its size on the screen; what is drawn on it stays. */
  function sizePage(index: number, viewport: { width: number; height: number }, at: number) {
    const moved = pages[index]?.shownAt !== shownScale;
    pages[index] = { width: viewport.width / at, height: viewport.height / at, shownAt: shownScale };
    layPage(index);
    if (moved && !pendingPlace) notePlace();
  }

  function stretchPages(to: number) {
    shownScale = to;
    for (let index = 0; index < pageCount(); index++) layPage(index);
  }

  /** Draws the PDF at `next`, or puts it back when it already is. */
  function drawAt(next: number) {
    clearTimeout(refitTimer);
    refitTimer = undefined;
    if (next === scale()) stretchPages(next);
    else setScale(next);
  }

  function readView(): MediaView | undefined {
    if (kind === "image") {
      return { kind, fit: fit(), scale: imageZoom.scale(), tx: imageZoom.tx(), ty: imageZoom.ty() };
    }
    // Left before its pages were in place: it is still where it was going.
    const live = stageRef?.isConnected && stageRef.offsetWidth === stageWidth && movedByPerson();
    const { page, offset, left } = pendingPlace ?? (live ? readPlace() : seenPlace);
    return { kind, fit: fit(), scale: scale(), page, offset, left };
  }
  untrack(() => props.onShown)(readView);

  function releasePdf() {
    void pdfLoadingTask?.destroy();
    pdfLoadingTask = null;
    pdfDoc = null;
  }

  function cancelRenders() {
    for (const t of renderTasks) {
      try {
        t.cancel();
      } catch {
        // already settled
      }
    }
    renderTasks = [];
  }

  // Scale that makes a page fill the stage width (minus padding). Falls back
  // to 1 before the stage is measured or the doc's base width is known.
  function computeFitScale(): number {
    if (stageRef && basePageWidth) {
      const avail = stageRef.clientWidth - STAGE_PADDING;
      if (avail > 0) return clampScale(avail / basePageWidth);
    }
    return 1;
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
      basePageWidth = first.getViewport({ scale: 1 }).width;
      if (fit()) setScale(computeFitScale());
      // Mounting the canvases (via pageCount) drives the render effect.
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
    } finally {
      if (!left) setPdfLoading(false);
    }
  }

  // Render every page into its canvas on load and on zoom change. Pages are
  // drawn sequentially; a generation counter + task cancellation bail out
  // when a newer render (zoom) or a file switch supersedes this pass.
  createEffect(
    () => ({ count: pageCount(), scale: scale() }),
    ({ count }) => {
    void (async () => {
        if (!pdfDoc || count === 0) return;
        const gen = ++renderGen;
        cancelRenders();
        // Let the <For> mount its canvases before we reach for the refs.
        await Promise.resolve();
        if (gen !== renderGen) return;
        let first = 1;
        if (pendingPlace) {
          // The place is only known with every page at its size, and drawing them
          // takes long: size them all, scroll, and draw from that page on.
          stretchPages(scale());
          for (let i = 1; i <= count; i++) {
            if (pages[i - 1]) continue;
            const page = await pdfDoc.getPage(i).catch(() => null);
            if (gen !== renderGen) return;
            if (page && canvasRefs[i - 1]) sizePage(i - 1, page.getViewport({ scale: scale() }), scale());
          }
          onStageScroll();
          if (pendingPlace) {
            seenPlace = pendingPlace;
            pendingPlace = null;
            scrollToPlace(seenPlace);
          } else notePlace();
          first = Math.min(seenPlace.page + 1, count);
        } else shownScale = scale();
        for (let step = 0; step < count; step++) {
          const i = ((first - 1 + step) % count) + 1;
          if (gen !== renderGen) return;
          const canvas = canvasRefs[i - 1];
          if (!canvas) continue;
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          try {
            const page = await pdfDoc.getPage(i);
            if (gen !== renderGen) return;
            const viewport = page.getViewport({ scale: scale() });
            sizePage(i - 1, viewport, scale());
            canvas.width = wholePixels(viewport.width);
            canvas.height = wholePixels(viewport.height);
            const task = page.render({ canvasContext: ctx, viewport, canvas });
            renderTasks.push(task);
            await task.promise;
          } catch {
            // RenderingCancelledException fires on superseded renders — benign.
          }
        }
    })();
    },
  );

  // The place on the screen stays when the width of the stage changes, fitted or
  // not, and "fit" stays "fit". While the width changes the pages are stretched;
  // they are drawn once it stops, because drawing clears them. The outer width is
  // compared because a scrollbar that comes and goes with the new page size
  // changes the inner one, and would never settle.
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
      if (stage.offsetWidth === stageWidth) return;
      if (pageCount() > 0) followScrollBeforeWidth(stage);
      stageWidth = stage.offsetWidth;
      if (pageCount() === 0) return;
      if (fit()) {
        const next = computeFitScale();
        stretchPages(next);
        clearTimeout(refitTimer);
        refitTimer = setTimeout(() => {
          if (next !== scale()) pendingPlace ??= seenPlace;
          drawAt(next);
        }, REFIT_DELAY);
      }
      // With a place still pending, the pages before it have no size yet.
      if (pendingPlace) noteScroll();
      else scrollToPlace(seenPlace);
    });
    observer?.observe(stage);
    return () => {
      observer?.disconnect();
      window.removeEventListener("keydown", onKey);
    };
  });

  onCleanup(() => {
    left = true;
    if (failed) props.onFailedChange?.(false);
    renderGen++;
    clearTimeout(refitTimer);
    if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
    cancelRenders();
    releasePdf();
  });

  // Zoom dispatches to the right engine: images use the pan-zoom hook
  // (multiplicative step + drag-to-pan), PDFs re-rasterize at an absolute scale.
  function zoomIn() {
    setFit(false);
    if (kind === "image") imageZoom.zoomIn();
    else drawAt(clampScale(shownScale + SCALE_STEP));
  }
  function zoomOut() {
    setFit(false);
    if (kind === "image") imageZoom.zoomOut();
    else drawAt(clampScale(shownScale - SCALE_STEP));
  }
  function fitView() {
    setFit(true);
    if (kind === "image") {
      imageZoom.reset();
      return;
    }
    drawAt(computeFitScale());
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
