import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createRoot, createSignal, flush } from "solid-js";
import { switchLocale } from "@markdraw/i18n/solid";

// The viewer's labels are i18n'd; pin English so the text assertions below
// match regardless of the host's detected locale.
beforeEach(() => switchLocale("en"));

// PDF bytes are fetched on the main thread and handed to pdf.js as `data`:
// a blob: URL fetched from the pdf.js worker gets status 0 on WebKitGTK.
// happy-dom cannot fetch asset:/blob: URLs, so stub fetch with fixed bytes.
const PDF_BYTES = new Uint8Array([37, 80, 68, 70, 45, 49]); // "%PDF-1"
const fetchMock = vi.fn(async (_src: unknown) => ({
  ok: true,
  arrayBuffer: async () => PDF_BYTES.slice().buffer,
}));
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_src: unknown) => ({
    ok: true,
    arrayBuffer: async () => PDF_BYTES.slice().buffer,
  }));
  vi.stubGlobal("fetch", fetchMock);
});

// The `?url` worker import resolves to a string asset; stub it so the
// suite never touches the real worker file path.
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "pdf.worker.js" }));

// pdf.js is heavy and canvas-bound — mock it so the suite exercises the
// viewer's own page/zoom logic, not pdf rendering. `getDocument` yields a
// 3-page doc; pages report a fixed viewport and a render task that resolves.
const getPage = vi.fn(async () => ({
  getViewport: () => ({ width: 600, height: 800 }),
  render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
  cleanup: () => true,
}));
// pdf.js 6: `getDocument` takes a `{ url }` parameter object and returns the
// loading task that owns the worker; `PDFDocumentProxy` has no `destroy`.
const destroyTask = vi.fn(async () => {});
const getDocumentArgs: unknown[] = [];
const defaultDocument = (): unknown => ({ numPages: 3, getPage });
const openDocument = vi.fn(defaultDocument);
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: (arg: unknown) => {
    getDocumentArgs.push(arg);
    return { promise: Promise.resolve(openDocument()), destroy: destroyTask };
  },
}));

import type { FSEntry } from "@markdraw/core/types.ts";
import { AppProvider } from "../context/app-context.tsx";
import { createAppState } from "../composables/create-app-state.ts";
import { createPaneManager } from "../composables/create-pane-manager.ts";
import { createFileLoader } from "../../../../apps/desktop/src/lib/file-loader.ts";
import { createTabActions } from "../../../../apps/desktop/src/lib/tab-actions.ts";
import { FileWatcher } from "../../../../apps/desktop/src/lib/watcher.ts";
import { FileTree } from "./file-tree.tsx";
import { MediaViewer } from "./media-viewer.tsx";
import { PaneView } from "./pane-view.tsx";

describe("MediaViewer — image", () => {
  it("renders an <img> pointing at the resolved asset src", () => {
    // Mutation: dropping the src binding (or hardcoding it) leaves the
    // viewer blank — the image would never resolve off disk.
    const { container } = render(() => (
      <MediaViewer kind="image" src="asset://photo.png" fileName="photo.png" />
    ));
    const img = container.querySelector<HTMLImageElement>("img.media-image");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("asset://photo.png");
    expect(img!.getAttribute("alt")).toBe("photo.png");
  });

  it("starts in fit mode and shows 'Fit', then zoom in switches to a percentage", () => {
    // Mutation: if zoomIn forgets to clear fit() the label stays "Fit"
    // and the image never leaves object-fit, so explicit zoom is dead.
    const { getByText, getByLabelText, container } = render(() => (
      <MediaViewer kind="image" src="asset://photo.png" fileName="photo.png" />
    ));
    expect(getByText("Fit")).not.toBeNull();
    expect(container.querySelector(".media-image-fit")).not.toBeNull();

    fireEvent.click(getByLabelText("Zoom in"));
    flush();
    expect(getByText("125%")).not.toBeNull();
    expect(container.querySelector(".media-image-fit")).toBeNull();
  });

  it("fit button returns to fit mode after zooming", () => {
    const { getByText, getByLabelText } = render(() => (
      <MediaViewer kind="image" src="asset://photo.png" fileName="photo.png" />
    ));
    fireEvent.click(getByLabelText("Zoom in"));
    flush();
    expect(getByText("125%")).not.toBeNull();
    fireEvent.click(getByLabelText("Fit to window"));
    flush();
    expect(getByText("Fit")).not.toBeNull();
  });

  it("loads a PDF when the same pane switches away from an image", async () => {
    const [kind, setKind] = createSignal<"image" | "pdf">("image");
    const { findByText, container } = render(() => (
      <MediaViewer kind={kind()} src="asset://doc.pdf" fileName="doc.pdf" />
    ));
    expect(container.querySelector("img.media-image")).not.toBeNull();

    setKind("pdf");
    flush();
    expect(await findByText("3 pages")).not.toBeNull();
    expect(container.querySelectorAll(".media-pdf-page").length).toBe(3);
  });

  it("shows a fallback message when the host can't resolve the src", () => {
    const { getByText } = render(() => (
      <MediaViewer kind="image" src={null} fileName="photo.png" />
    ));
    expect(getByText("Unable to load photo.png")).not.toBeNull();
  });
});

describe("MediaViewer — pdf continuous scroll", () => {
  it("renders one canvas per page stacked in a column (no page navigation)", async () => {
    // Mutation: hardcoding a single canvas (or rendering only the current
    // page) drops the continuous-scroll contract — the user would be back
    // to paging. The count must track the doc's numPages.
    const { findByText, container, queryByLabelText } = render(() => (
      <MediaViewer kind="pdf" src="asset://doc.pdf" fileName="doc.pdf" />
    ));

    expect(await findByText("3 pages")).not.toBeNull();
    expect(container.querySelectorAll(".media-pdf-page").length).toBe(3);
    // No page-navigation controls in continuous mode.
    expect(queryByLabelText("Next page")).toBeNull();
    expect(queryByLabelText("Previous page")).toBeNull();
  });

  it("tells that a PDF or an image is on the screen, and not one that failed", async () => {
    const said: string[] = [];
    const [kind, setKind] = createSignal<"pdf" | "image">("pdf");
    const { container } = render(() => (
      <MediaViewer kind={kind()} src={`asset://${kind()}`} fileName="file"
        onLoaded={() => said.push(`${kind()} shown`)} onFailedChange={(failed) => { if (failed) said.push(`${kind()} failed`); }} />
    ));
    await vi.waitFor(() => expect(said).toEqual(["pdf shown"]));
    setKind("image");
    flush();
    fireEvent.error(container.querySelector("img.media-image")!);
    expect(said).toEqual(["pdf shown", "image failed"]);
    const pdfjs = await import("pdfjs-dist");
    const spy = vi.spyOn(pdfjs, "getDocument").mockReturnValue({
      promise: Promise.reject(new Error("not a PDF")), destroy: () => Promise.resolve(),
    } as unknown as ReturnType<typeof pdfjs.getDocument>);
    setKind("pdf");
    flush();
    await vi.waitFor(() => expect(said).toEqual(["pdf shown", "image failed", "pdf failed"]));
    spy.mockRestore();
  });

  it("renders the PDF fit control as 'Fit width' (not the image label)", async () => {
    const { findByText, getByLabelText } = render(() => (
      <MediaViewer kind="pdf" src="asset://doc.pdf" fileName="doc.pdf" />
    ));
    await findByText("3 pages");
    expect(getByLabelText("Fit width")).not.toBeNull();
  });

  it("open-media-and-diagram-files: loads a blob PDF from fetched bytes, not its URL", async () => {
    // Regression: pdf.js fetched the blob: URL from its worker and
    // WebKitGTK answered status 0 ("Unexpected server response (0)"),
    // so the viewer showed "Unable to display sample.pdf".
    getDocumentArgs.length = 0;
    fetchMock.mockClear();
    const { findByText } = render(() => (
      <MediaViewer kind="pdf" src="blob:http://127.0.0.1:2446/sample.pdf" fileName="sample.pdf" />
    ));
    await findByText("3 pages");
    expect(fetchMock).toHaveBeenCalledWith("blob:http://127.0.0.1:2446/sample.pdf");
    expect(getDocumentArgs[0]).toEqual({ data: PDF_BYTES });
    expect(getDocumentArgs[0]).not.toEqual(expect.objectContaining({ url: expect.anything() }));
  });

  it("open-media-and-diagram-files: a load superseded during the fetch never reaches pdf.js", async () => {
    // Mutation: dropping the mid-await supersede check lets the stale
    // file's bytes load after the user already switched away.
    getDocumentArgs.length = 0;
    let releaseSlowFetch!: () => void;
    const slowBytes = new Uint8Array([9, 9, 9]);
    const fastBytes = new Uint8Array([37, 80, 68, 70]);
    fetchMock.mockImplementation(async (src: unknown) => ({
      ok: true,
      arrayBuffer:
        src === "blob:slow"
          ? () => new Promise<ArrayBuffer>((r) => (releaseSlowFetch = () => r(slowBytes.slice().buffer)))
          : async () => fastBytes.slice().buffer,
    }));
    const [src, setSrc] = createSignal<string | null>("blob:slow");
    const { findByText } = render(() => (
      <MediaViewer kind="pdf" src={src()} fileName="doc.pdf" />
    ));
    // The slow file is really being fetched when the pane switches.
    await vi.waitFor(() => expect(releaseSlowFetch).toBeTypeOf("function"));
    setSrc("blob:fast");
    flush();
    await findByText("3 pages");
    releaseSlowFetch();
    await Promise.resolve();
    await Promise.resolve();
    expect(getDocumentArgs).toEqual([{ data: fastBytes }]);
  });

  it("open-media-and-diagram-files: a load superseded while pdf.js loads destroys its task", async () => {
    // Mutation: dropping the supersede check after `task.promise` leaves
    // the stale document installed over the newer file.
    const pdfjs = await import("pdfjs-dist");
    const destroyStale = vi.fn(async () => {});
    let releaseStale!: (doc: unknown) => void;
    const stalePromise = new Promise<unknown>((r) => (releaseStale = r));
    const [src, setSrc] = createSignal<string | null>("blob:stale");
    const spy = vi.spyOn(pdfjs, "getDocument").mockImplementation(((arg: unknown) => {
      if ((arg as { data?: Uint8Array })?.data?.[0] === 8) {
        return { promise: stalePromise, destroy: destroyStale };
      }
      return { promise: Promise.resolve({ numPages: 3, getPage }), destroy: destroyTask };
    }) as typeof pdfjs.getDocument);
    fetchMock.mockImplementation(async (s: unknown) => ({
      ok: true,
      arrayBuffer: async () => (s === "blob:stale" ? new Uint8Array([8]).buffer : PDF_BYTES.slice().buffer),
    }));
    const { findByText } = render(() => (
      <MediaViewer kind="pdf" src={src()} fileName="doc.pdf" />
    ));
    // Let the stale load reach pdf.js, then switch away mid-await.
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    setSrc("blob:fresh");
    flush();
    await findByText("3 pages");
    releaseStale({ numPages: 3, getPage });
    await Promise.resolve();
    await Promise.resolve();
    expect(destroyStale).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("releases the loading task when the viewer unmounts", async () => {
    // The loading task owns the pdf.js worker; pdf.js 6 removed
    // `PDFDocumentProxy.destroy`, so this is the only release path left.
    destroyTask.mockClear();
    const { findByText, unmount } = render(() => (
      <MediaViewer kind="pdf" src="asset://doc.pdf" fileName="doc.pdf" />
    ));
    await findByText("3 pages");
    unmount();
    expect(destroyTask).toHaveBeenCalled();
  });

  it("surfaces a load error instead of a blank canvas and releases the task", async () => {
    getPage.mockClear();
    // Re-mock getDocument to reject for this case only. The task already owns
    // a pdf.js worker, so a corrupt file must still destroy it.
    const pdfjs = await import("pdfjs-dist");
    const destroyBroken = vi.fn(async () => {});
    const spy = vi
      .spyOn(pdfjs, "getDocument")
      .mockReturnValueOnce({
        promise: Promise.reject(new Error("bad pdf")),
        destroy: destroyBroken,
      } as unknown as ReturnType<typeof pdfjs.getDocument>);

    const { findByText, unmount } = render(() => (
      <MediaViewer kind="pdf" src="asset://broken.pdf" fileName="broken.pdf" />
    ));
    await waitFor(() =>
      expect(findByText("Unable to display broken.pdf")).resolves.not.toBeNull(),
    );
    // At once, not only when the file is left.
    expect(destroyBroken).toHaveBeenCalledTimes(1);
    unmount();
    expect(destroyBroken).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("destroys the task once when the first page fails to load", async () => {
    // The task is stored before getPage(1); the error path and the unmount
    // cleanup must not both destroy it.
    const pdfjs = await import("pdfjs-dist");
    const destroyOnce = vi.fn(async () => {});
    const failingPage = vi.fn(async () => {
      throw new Error("page failed");
    });
    const spy = vi
      .spyOn(pdfjs, "getDocument")
      .mockReturnValueOnce({
        promise: Promise.resolve({ numPages: 1, getPage: failingPage }),
        destroy: destroyOnce,
      } as unknown as ReturnType<typeof pdfjs.getDocument>);

    const { findByText, unmount } = render(() => (
      <MediaViewer kind="pdf" src="asset://page.pdf" fileName="page.pdf" />
    ));
    await findByText("Unable to display page.pdf");
    unmount();
    expect(destroyOnce).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("MediaViewer — blob fallback (confined read)", () => {
  // URL.createObjectURL / revokeObjectURL are not implemented by jsdom.
  let counter = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  beforeEach(() => {
    counter = 0;
    created.length = 0;
    revoked.length = 0;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:test/${++counter}`;
      created.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
  });

  it("shows the image from a blob: URL when src is null and loadBlob resolves", async () => {
    // Mutation: ignoring loadBlob leaves the 'unable to load' message.
    const loadBlob = vi.fn(async () => new Blob([new Uint8Array([1])], { type: "image/png" }));
    const { container } = render(() => (
      <MediaViewer kind="image" src={null} loadBlob={loadBlob} fileName="img.png" />
    ));
    await waitFor(() =>
      expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("blob:test/1"),
    );
    expect(loadBlob).toHaveBeenCalledTimes(1);
  });

  it("does not call loadBlob when the host already resolved an asset src", () => {
    const loadBlob = vi.fn(async () => new Blob([]));
    const { container } = render(() => (
      <MediaViewer kind="image" src="asset://photo.png" loadBlob={loadBlob} fileName="photo.png" />
    ));
    expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("asset://photo.png");
    expect(loadBlob).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  it("revokes the blob URL when the viewer switches to another file", async () => {
    // Mutation: dropping revokeBlob() in the effect leaks the first URL.
    const first = vi.fn(async () => new Blob([new Uint8Array([1])]));
    const second = vi.fn(async () => new Blob([new Uint8Array([2])]));
    const [loader, setLoader] = createSignal({ fn: first });
    const { container } = render(() => (
      <MediaViewer kind="image" src={null} loadBlob={loader().fn} fileName="a.png" />
    ));
    await waitFor(() => expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("blob:test/1"));
    setLoader({ fn: second });
    flush();
    await waitFor(() => expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("blob:test/2"));
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("revokes the blob URL on unmount", async () => {
    // Mutation: dropping revokeBlob() from onCleanup leaks the URL.
    const loadBlob = vi.fn(async () => new Blob([new Uint8Array([1])]));
    const { container, unmount } = render(() => (
      <MediaViewer kind="image" src={null} loadBlob={loadBlob} fileName="a.png" />
    ));
    await waitFor(() => expect(container.querySelector("img.media-image")).not.toBeNull());
    unmount();
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("a slow load superseded by a newer file never publishes (or leaks) its URL", async () => {
    // Mutation: dropping the generation guard shows the stale file.
    let releaseSlow!: (b: Blob) => void;
    const slow = () => new Promise<Blob>((r) => (releaseSlow = r));
    const fast = async () => new Blob([new Uint8Array([2])]);
    const [loader, setLoader] = createSignal({ fn: slow });
    const { container } = render(() => (
      <MediaViewer kind="image" src={null} loadBlob={loader().fn} fileName="a.png" />
    ));
    setLoader({ fn: fast });
    flush();
    await waitFor(() => expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("blob:test/1"));
    releaseSlow(new Blob([new Uint8Array([9])]));
    await Promise.resolve();
    await Promise.resolve();
    expect(created).toEqual(["blob:test/1"]);
    expect(container.querySelector("img.media-image")?.getAttribute("src")).toBe("blob:test/1");
  });

  it("a failing read shows the unable-to-load message and logs only the code", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const loadBlob = vi.fn(async () => {
      throw { code: "not_allowed", message: "Path is not allowed" };
    });
    const { findByText } = render(() => (
      <MediaViewer kind="image" src={null} loadBlob={loadBlob} fileName="a.png" />
    ));
    await findByText("Unable to load a.png");
    expect(err).toHaveBeenCalledWith("[MediaViewer] failed to read file:", "not_allowed");
    err.mockRestore();
  });

  it("a PDF loads from fetched bytes of the blob URL through pdf.js", async () => {
    getDocumentArgs.length = 0;
    const loadBlob = vi.fn(async () => new Blob([new Uint8Array([1])], { type: "application/pdf" }));
    const { findAllByText } = render(() => (
      <MediaViewer kind="pdf" src={null} loadBlob={loadBlob} fileName="d.pdf" />
    ));
    await findAllByText(/3 pages/);
    expect(fetchMock).toHaveBeenCalledWith("blob:test/1");
    expect(getDocumentArgs.at(-1)).toEqual({ data: PDF_BYTES });
  });
});

/**
 * MRK-215: one pane, one viewer, several files. Each file is what the pane
 * hands the viewer in one step: the kind, the name and the loader change
 * together. `disk` answers when the test says so, in the order it says so, and
 * a revoked `blob:` URL fails the way the browser makes it fail.
 */
describe("MediaViewer — change of file in the same pane (MRK-215)", () => {
  interface OpenFile { kind: "image" | "pdf"; name: string; src?: string }
  const PNG: OpenFile = { kind: "image", name: "photo.png" };
  const GIF: OpenFile = { kind: "image", name: "anim.gif" };
  const PDF: OpenFile = { kind: "pdf", name: "doc.pdf" };
  const live = new Set<string>();
  const fetched: string[] = [];
  let urls = 0;

  beforeEach(() => {
    live.clear();
    fetched.length = 0;
    urls = 0;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:file/${++urls}`;
      live.add(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => void live.delete(url));
    fetchMock.mockImplementation(async (src: unknown) => {
      fetched.push(String(src));
      if (String(src).startsWith("blob:") && !live.has(String(src))) throw new TypeError("Load failed");
      return { ok: true, arrayBuffer: async () => PDF_BYTES.slice().buffer };
    });
    destroyTask.mockClear();
  });

  function mount(first: OpenFile) {
    const reads: { name: string; answer: () => void; refuse: () => void }[] = [];
    // Like PaneView: every read of the prop makes a new loader.
    const loaderOf = (file: OpenFile) => () =>
      new Promise<Blob>((resolve, reject) => {
        reads.push({
          name: file.name,
          answer: () => resolve(new Blob([new Uint8Array([1])])),
          refuse: () => reject({ code: "gone" }),
        });
      });
    const [current, setCurrent] = createSignal(first);
    const view = render(() => (
      <MediaViewer
        kind={current().kind}
        src={current().src ?? null}
        loadBlob={current().src ? null : loaderOf(current())}
        fileName={current().name}
      />
    ));
    return {
      ...view,
      reads,
      open(file: OpenFile) {
        setCurrent({ ...file });
        flush();
      },
      image: () => view.container.querySelector<HTMLImageElement>("img.media-image"),
      messages: () => [...view.container.querySelectorAll(".media-message")].map((el) => el.textContent),
      pages: () => view.container.querySelectorAll("canvas.media-pdf-page").length,
      count: () => view.container.querySelector(".media-page-value")?.textContent?.trim() ?? null,
    };
  }

  /** Lets every answer that is already due reach the screen. */
  async function settle() {
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
  }

  it("image, PDF and image again each show their own file", async () => {
    const view = mount(PNG);
    view.reads[0]!.answer();
    await settle();
    expect(view.image()?.getAttribute("src")).toBe("blob:file/1");

    view.open(PDF);
    view.reads[1]!.answer();
    await settle();
    expect(view.image()).toBeNull();
    expect(view.messages()).toEqual([]);
    expect(view.count()).toBe("3 pages");
    expect(view.pages()).toBe(3);

    view.open(GIF);
    expect(view.count()).toBeNull();
    view.reads[2]!.answer();
    await settle();
    expect(view.messages()).toEqual([]);
    expect(view.image()?.getAttribute("src")).toBe("blob:file/3");
    expect(view.image()?.getAttribute("alt")).toBe("anim.gif");
    expect([...live]).toEqual(["blob:file/3"]);
  });

  it("an image followed by a PDF never tries the address of the image", async () => {
    const view = mount(PNG);
    view.reads[0]!.answer();
    await settle();
    view.open(PDF);
    await settle();
    expect(fetched).toEqual([]);
    expect(view.messages()).toEqual(["Loading…"]);
    view.reads[1]!.answer();
    await settle();
    expect(fetched).toEqual(["blob:file/2"]);
    expect(view.messages()).toEqual([]);
    expect(view.count()).toBe("3 pages");
  });

  it("a PDF followed by an image never puts the address of the PDF on the image", async () => {
    const view = mount(PDF);
    view.reads[0]!.answer();
    await settle();
    const tried: (string | null)[] = [];
    const watcher = new MutationObserver(() => tried.push(view.image()?.getAttribute("src") ?? null));
    watcher.observe(view.container, { childList: true, subtree: true, attributes: true });
    view.open(PNG);
    await settle();
    expect(view.messages()).toEqual(["Loading…"]);
    view.reads[1]!.answer();
    await settle();
    watcher.disconnect();
    expect(new Set(tried.filter(Boolean))).toEqual(new Set(["blob:file/2"]));
  });

  it("the late failure of a PDF that was left says nothing about the next PDF", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let failOld!: () => void;
    fetchMock.mockImplementation((src: unknown) =>
      src === "asset://old.pdf"
        ? new Promise((_, reject) => (failOld = () => reject(new TypeError("Load failed"))))
        : Promise.resolve({ ok: true, arrayBuffer: async () => PDF_BYTES.slice().buffer }));
    const view = mount({ kind: "pdf", name: "old.pdf", src: "asset://old.pdf" });
    await vi.waitFor(() => expect(failOld).toBeTypeOf("function"));
    view.open({ kind: "pdf", name: "new.pdf", src: "asset://new.pdf" });
    await settle();
    expect(view.count()).toBe("3 pages");
    failOld();
    await settle();
    expect(view.messages()).toEqual([]);
    expect(view.count()).toBe("3 pages");
    expect(view.pages()).toBe(3);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("the late error of an image that was left says nothing about the next image", async () => {
    const view = mount(PNG);
    view.reads[0]!.answer();
    await settle();
    const left = view.image()!;
    view.open(GIF);
    view.reads[1]!.answer();
    await settle();
    fireEvent.error(left);
    await settle();
    expect(view.messages()).toEqual([]);
    expect(view.image()?.getAttribute("src")).toBe("blob:file/2");
  });

  it("every order of three answers leaves the last file on the screen", async () => {
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const files of [[PNG, PDF, GIF], [PDF, PNG, PDF]]) {
      for (const order of orders) {
        const view = mount(files[0]!);
        view.open(files[1]!);
        view.open(files[2]!);
        expect(view.reads.map((read) => read.name)).toEqual(files.map((file) => file.name));
        for (const index of order) {
          view.reads[index]!.answer();
          await settle();
        }
        const label = `${files.map((file) => file.name)} answered ${order}`;
        expect(view.messages(), label).toEqual([]);
        expect(view.image()?.getAttribute("alt") ?? null, label).toBe(files[2]!.kind === "image" ? "anim.gif" : null);
        expect(view.count(), label).toBe(files[2]!.kind === "pdf" ? "3 pages" : null);
        view.unmount();
        expect([...live], label).toEqual([]);
      }
    }
  });

  it("a broken file says so, and the next one opens", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = mount(PNG);
    view.reads[0]!.answer();
    await settle();
    fireEvent.error(view.image()!);
    flush();
    expect(view.messages()).toEqual(["Unable to display photo.png"]);

    fetchMock.mockImplementationOnce(async () => { throw new TypeError("Load failed"); });
    view.open(PDF);
    expect(view.messages()).toEqual(["Loading…"]);
    view.reads[1]!.answer();
    await settle();
    expect(view.messages()).toEqual(["Unable to display doc.pdf"]);

    view.open(GIF);
    view.reads[2]!.answer();
    await settle();
    expect(view.messages()).toEqual([]);
    expect(view.image()?.getAttribute("src")).toBe("blob:file/3");
    error.mockRestore();
  });

  it("a file that failed is tried again when it is opened again", async () => {
    const photo: OpenFile = { kind: "image", name: "photo.png", src: "asset://photo.png" };
    const view = mount(photo);
    fireEvent.error(view.image()!);
    flush();
    expect(view.messages()).toEqual(["Unable to display photo.png"]);
    // The same file handed over again, with the same address.
    view.open(photo);
    expect(view.messages()).toEqual([]);
    expect(view.image()?.getAttribute("src")).toBe("asset://photo.png");
    // And after another file.
    fireEvent.error(view.image()!);
    flush();
    view.open(PDF);
    view.open(photo);
    expect(view.messages()).toEqual([]);
    expect(view.image()?.getAttribute("src")).toBe("asset://photo.png");
  });

  it("a PDF handed over again is read from the disk again", async () => {
    // The file can have changed there: its address stays the same.
    const doc: OpenFile = { kind: "pdf", name: "doc.pdf", src: "asset://doc.pdf" };
    const view = mount(doc);
    await settle();
    expect(fetched).toEqual(["asset://doc.pdf"]);
    view.open(doc);
    await settle();
    expect(fetched).toEqual(["asset://doc.pdf", "asset://doc.pdf"]);
    expect(view.count()).toBe("3 pages");
  });

  it("leaving a PDF releases its worker once and its blob", async () => {
    const view = mount(PDF);
    view.reads[0]!.answer();
    await settle();
    expect(destroyTask).not.toHaveBeenCalled();
    view.open(PNG);
    await settle();
    expect(destroyTask).toHaveBeenCalledTimes(1);
    expect([...live]).toEqual([]);
    view.unmount();
    expect(destroyTask).toHaveBeenCalledTimes(1);
  });
});

/**
 * MRK-267: the zoom and the position belong to the tab. The real panes, tabs and
 * viewer; happy-dom has no layout, so a stage is `stageWidth` wide and scrolled by
 * its `scrollTop`, and a page has the size its style asks for, 16px from the next.
 * The
 * stage is `stageHeight` high, by default enough for the pages all to be in reach.
 */
describe("open-media-and-diagram-files: an image and a PDF keep their zoom and place (MRK-267)", () => {
  const PAGE = { width: 600, height: 800 };
  /** Size of a page at 100%. */
  let pageSize: (number: number) => { width: number; height: number } = () => PAGE;
  let stageWidth = 632;
  let stageHeight = 5000;
  let resize: () => void = () => {};
  let rendered: number[] = [];
  let pageTotal = 5;
  let holdPage: (number: number) => Promise<void> | undefined = () => undefined;
  let holdPdf: Promise<void> | null = null;
  let disposeApp: (() => void) | undefined;

  beforeEach(() => {
    localStorage.clear();
    stageWidth = 632;
    stageHeight = 5000;
    rendered = [];
    pageTotal = 5;
    pageSize = () => PAGE;
    holdPdf = null;
    holdPage = () => undefined;
    const watchers = new Set<() => void>();
    resize = () => { for (const watcher of [...watchers]) watcher(); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe() { watchers.add(this.callback); }
      unobserve() {}
      disconnect() { watchers.delete(this.callback); }
    });
    const isStage = (el: Element) => el.classList.contains("media-stage");
    for (const name of ["clientWidth", "offsetWidth"] as const) {
      vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(function (this: HTMLElement) {
        return isStage(this) ? stageWidth : 0;
      });
    }
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);
    // The end of the stage, for who asks if it was reached.
    const pagesOf = (stage: Element) => [...stage.querySelectorAll("canvas.media-pdf-page")];
    const nativeHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      if (!isStage(this) || pagesOf(this).length === 0) return nativeHeight.call(this);
      return pagesOf(this).at(-1)!.getBoundingClientRect().bottom + this.scrollTop + 16;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return isStage(this) ? stageHeight : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const box = (top: number, height: number) =>
        ({ top, height, bottom: top + height, left: 0, right: stageWidth, width: stageWidth, x: 0, y: top }) as DOMRect;
      if (!this.classList.contains("media-pdf-page")) return box(0, stageHeight);
      const pages = [...this.parentElement!.children] as HTMLCanvasElement[];
      const before = pages.slice(0, pages.indexOf(this as HTMLCanvasElement));
      const height = (page: HTMLCanvasElement) => {
        const [w, h] = (page.style.aspectRatio || `${page.width} / ${page.height}`).split("/").map(Number) as [number, number];
        return (Number.parseFloat(page.style.width) || page.width) * (h / w);
      };
      const top = before.reduce((sum, page) => sum + height(page) + 16, 16);
      return box(top - this.closest(".media-stage")!.scrollTop, height(this as HTMLCanvasElement));
    });
    fetchMock.mockImplementation(async (_src: unknown) => {
      await holdPdf;
      return { ok: true, arrayBuffer: async () => PDF_BYTES.slice().buffer };
    });
    openDocument.mockImplementation(() => ({
      numPages: pageTotal,
      getPage: async (number: number) => {
        await holdPage(number);
        return {
          getViewport: ({ scale }: { scale: number }) => ({ width: pageSize(number).width * scale, height: pageSize(number).height * scale }),
          render: () => { rendered.push(number); return { promise: Promise.resolve(), cancel: () => {} }; },
          cleanup: () => true,
        };
      },
    }));
  });
  afterEach(() => {
    cleanup();
    disposeApp?.();
    openDocument.mockReset();
    openDocument.mockImplementation(defaultDocument);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function settle() {
    for (let turn = 0; turn < 12; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flush();
    }
  }

  /** The width stopped changing, and the pages are drawn for it. */
  async function widthSettles() {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
  }

  /** What the host does when the app asks it to print. */
  let printPage: () => void | Promise<void> = () => {};
  function mountPanes(count: 1 | 2 = 1) {
    printPage = () => {};
    const { state, dispose } = createRoot((dispose) => ({
      dispose,
      state: createAppState({
        paneManager: createPaneManager(),
        getStoredTheme: () => "light",
        applyTheme: () => {},
        convertAdoc: async () => { throw new Error("unexpected"); },
        convertMarkdown: async () => { throw new Error("unexpected"); },
        printPage: () => printPage(),
      }),
    }));
    disposeApp = dispose;
    if (count === 2) state.paneManager.splitFromActive();
    flush();
    return state.paneManager.panes().map((pane, index) => {
      const { container } = render(() => (
        <AppProvider state={state}>
          <PaneView pane={pane} paneIndex={index} isActive state={state} resolveFileSrc={(_rootId, path) => `asset://${path}`} />
        </AppProvider>
      ));
      const paths = new Map<string, string>();
      // As in the tree: one entry for each file, whatever tab shows it.
      const entries = new Map<string, FSEntry>();
      // In the same turn as the tab, as the app does.
      const show = async (path: string) => {
        if (!entries.has(path)) entries.set(path, { kind: "file", name: path, path });
        pane.setSelectedFile(entries.get(path)!);
        pane.setSelectedRootId("r1");
        await settle();
      };
      const press = (label: string) => {
        fireEvent.click(container.querySelector(`.media-toolbar [aria-label="${label}"]`)!);
        flush();
      };
      const stage = () => container.querySelector<HTMLElement>(".media-stage")!;
      return {
        pane,
        exportPdf: () => state.handleExportPdf(),
        /** What the viewer says that it is doing. */
        says: () => container.querySelector('.media-toolbar [role="status"]')?.textContent ?? null,
        async open(name: string) {
          const id = pane.tabs.openTab({ kind: "file", name, path: name }, "r1");
          paths.set(id, name);
          await show(name);
          return id;
        },
        async go(id: string) {
          pane.tabs.activateTab(id);
          await show(paths.get(id)!);
        },
        async rename(id: string, name: string) {
          pane.tabs.updateTabFile(id, name, name);
          await show(name);
        },
        press,
        stage,
        /** As a person: the browser moves the stage, and tells. */
        scroll(top: number) {
          stage().scrollTop = top;
          stage().dispatchEvent(new Event("scroll"));
        },
        /** The tree was read again: same file, another entry. */
        async treeRead(id: string) {
          entries.delete(paths.get(id)!);
          await show(paths.get(id)!);
        },
        /** Page at the top of the stage, and how far into it. */
        place() {
          const pages = [...container.querySelectorAll("canvas.media-pdf-page")].map((page) => page.getBoundingClientRect());
          const page = pages.findIndex((box) => box.bottom > 0);
          if (page < 0) return "past the end";
          return [page + 1, Math.round((-pages[page]!.top / pages[page]!.height) * 1000) / 1000];
        },
        drag(x: number, y: number) {
          stage().setPointerCapture = () => {};
          const pointer = (type: string, clientX: number, clientY: number) =>
            stage().dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX, clientY }));
          pointer("pointerdown", 0, 0);
          flush();
          pointer("pointermove", x, y);
          pointer("pointerup", x, y);
          flush();
        },
        label: () => container.querySelector(".zoom-controls-label")!.textContent,
        transform: () => container.querySelector<HTMLElement>("img.media-image")?.style.transform ?? null,
        fitted: () => container.querySelector(".media-image-fit") !== null,
        heights: () => [...container.querySelectorAll<HTMLCanvasElement>("canvas.media-pdf-page")].map((page) => page.height),
      };
    });
  }

  it("an image comes back with its zoom and where it was dragged to", async () => {
    const [app] = mountPanes();
    const photo = await app!.open("photo.png");
    app!.press("Zoom in");
    app!.drag(40, -25);
    const left = app!.transform();
    expect(left).toBe("translate(40px, -25px) scale(1.25)");

    await app!.open("other.png");
    expect(app!.label()).toBe("Fit");
    expect(app!.fitted()).toBe(true);

    await app!.go(photo);
    expect(app!.label()).toBe("125%");
    expect(app!.transform()).toBe(left);
  });

  it("a fitted image comes back fitted", async () => {
    const [app] = mountPanes();
    const photo = await app!.open("photo.png");
    app!.press("Zoom in");
    app!.press("Fit to window");
    await app!.open("other.png");
    app!.press("Zoom in");
    await app!.go(photo);
    expect(app!.label()).toBe("Fit");
    expect(app!.fitted()).toBe(true);
  });

  it("a PDF comes back with its zoom, at the same place, and draws that page first", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.press("Zoom out");
    await settle();
    expect(app!.label()).toBe("75%");
    // Page 3 of 600px pages starts at 1248: 150px into it.
    app!.stage().scrollTop = 1398;
    app!.stage().scrollLeft = 33;

    await app!.open("photo.png");
    rendered = [];
    await app!.go(doc);
    expect(app!.label()).toBe("75%");
    expect(app!.heights()).toEqual([600, 600, 600, 600, 600]);
    expect(app!.stage().scrollTop).toBe(1398);
    expect(app!.stage().scrollLeft).toBe(33);
    expect(rendered).toEqual([3, 4, 5, 1, 2]);
  });

  it("a PDF left while it still loads keeps the place it had", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.press("Zoom out");
    await settle();
    app!.stage().scrollTop = 1398;
    const photo = await app!.open("photo.png");

    const read = Promise.withResolvers<void>();
    holdPdf = read.promise;
    await app!.go(doc);
    expect(app!.heights()).toEqual([]);
    await app!.go(photo);
    read.resolve();
    await settle();
    await app!.go(doc);
    expect(app!.label()).toBe("75%");
    expect(app!.stage().scrollTop).toBe(1398);
  });

  it("a PDF that lost pages meanwhile opens at its last one", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.stage().scrollTop = 16 + 4 * 816;
    await app!.open("photo.png");
    pageTotal = 2;
    await app!.go(doc);
    expect(app!.heights()).toEqual([800, 800]);
    expect(app!.stage().scrollTop).toBe(832);
  });

  it("the same image in two panes, and in two tabs of one pane, has a zoom for each", async () => {
    const [left, right] = mountPanes(2);
    const first = await left!.open("photo.png");
    await right!.open("photo.png");
    left!.press("Zoom in");
    expect([left!.label(), right!.label()]).toEqual(["125%", "Fit"]);
    right!.press("Zoom out");
    expect([left!.label(), right!.label()]).toEqual(["125%", "80%"]);

    const twin = await left!.open("photo.png");
    expect(twin).not.toBe(first);
    expect(left!.label()).toBe("Fit");
    await left!.go(first);
    expect(left!.label()).toBe("125%");
    await left!.go(twin);
    expect(left!.label()).toBe("Fit");
  });

  it("an image renamed on the screen keeps its zoom", async () => {
    const [app] = mountPanes();
    const photo = await app!.open("photo.png");
    app!.press("Zoom in");
    app!.drag(12, 34);
    await app!.rename(photo, "renamed.png");
    expect(app!.transform()).toBe("translate(12px, 34px) scale(1.25)");
  });

  it("an edit of the tab list does not start the viewer over", async () => {
    const [app] = mountPanes();
    const photo = await app!.open("photo.png");
    const stage = app!.stage();
    app!.press("Zoom in");
    app!.pane.tabs.updateTabContent(photo, { includePaths: [] });
    await settle();
    expect(app!.stage()).toBe(stage);
    expect(app!.label()).toBe("125%");
  });

  it("a fitted PDF follows the width of the window at the same place", async () => {
    const [app] = mountPanes();
    await app!.open("doc.pdf");
    expect(app!.label()).toBe("100%");
    // A quarter into page 4.
    app!.scroll(16 + 3 * 816 + 200);
    expect(app!.place()).toEqual([4, 0.25]);
    stageWidth = 332;
    resize();
    expect(app!.place()).toEqual([4, 0.25]);
    await widthSettles();
    expect(app!.label()).toBe("50%");
    expect(app!.heights()).toEqual([400, 400, 400, 400, 400]);
    expect(app!.place()).toEqual([4, 0.25]);
  });

  it("a dragged width keeps the place at every step, and draws once, when it stops", async () => {
    const [app] = mountPanes();
    await app!.open("doc.pdf");
    app!.scroll(16 + 3 * 816 + 200);
    rendered = [];
    for (const width of [600, 432, 332, 832, 482]) {
      stageWidth = width;
      // What the browser tells of the pages that shrank is not the person's.
      app!.stage().dispatchEvent(new Event("scroll"));
      resize();
      app!.stage().dispatchEvent(new Event("scroll"));
      await settle();
      expect(app!.place()).toEqual([4, 0.25]);
      // The pages keep what was drawn, stretched to the new width.
      expect(app!.heights()).toEqual([800, 800, 800, 800, 800]);
      expect(app!.stage().querySelector("canvas")!.style.width).toBe(`${width - 32}px`);
      expect(rendered).toEqual([]);
      // A browser may round where it scrolls to: that must not add up.
      app!.scroll(Math.floor(app!.stage().scrollTop));
    }
    await widthSettles();
    expect(app!.label()).toBe("75%");
    expect(rendered).toEqual([4, 5, 1, 2, 3]);
    expect(app!.place()).toEqual([4, 0.25]);
  });

  it("a width that comes back before the pages were drawn leaves them as they were", async () => {
    const [app] = mountPanes();
    await app!.open("doc.pdf");
    app!.scroll(16 + 3 * 816 + 200);
    rendered = [];
    for (const width of [332, 632]) {
      stageWidth = width;
      resize();
    }
    await widthSettles();
    expect(rendered).toEqual([]);
    expect(app!.stage().querySelector("canvas")!.style.width).toBe("600px");
    expect(app!.place()).toEqual([4, 0.25]);
  });

  describe("a scroll whose event did not arrive yet is the person's too", () => {
    /** Page 2, a quarter into it, and a scroll of 860px that nobody told of. */
    async function scrolled() {
      stageHeight = 500;
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      app!.scroll(16 + 816 + 200);
      expect(app!.place()).toEqual([2, 0.25]);
      return app!;
    }

    it("before the pages are drawn for the new width", async () => {
      const app = await scrolled();
      stageWidth = 332;
      resize();
      // Page 4 of 400px pages, half way: the timer comes before the event.
      app.stage().scrollTop = 16 + 3 * 416 + 200;
      await widthSettles();
      expect(app.label()).toBe("50%");
      expect(app.place()).toEqual([4, 0.5]);
    });

    it("in the same frame as another width", async () => {
      const app = await scrolled();
      // One page and 16px down, plus a quarter of a page: page 3, half way.
      app.stage().scrollTop += 816 + 200;
      stageWidth = 532;
      app.stage().dispatchEvent(new Event("scroll"));
      resize();
      expect(app.place()).toEqual([3, 0.5]);
      // And back up, half of this 666px page and half of the one above.
      app.stage().scrollTop -= 333 + 16 + 333;
      stageWidth = 632;
      resize();
      expect(app.place()).toEqual([2, 0.5]);
      await widthSettles();
      expect(app.place()).toEqual([2, 0.5]);
    });

    it("control: a stage that the browser stopped at its new end goes back to the place", async () => {
      const app = await scrolled();
      app.scroll(16 + 3 * 816 + 200);
      stageWidth = 332;
      app.stage().scrollTop = app.stage().scrollHeight - 500;
      resize();
      expect(app.place()).toEqual([4, 0.25]);
    });
  });

  describe("a drawn page is shown at the size of its pixels", () => {
    const A4 = { width: 595.28, height: 841.89 };
    const A4_ON_ITS_SIDE = { width: 841.89, height: 595.28 };
    const sizes = (app: { stage: () => HTMLElement }) =>
      [...app.stage().querySelectorAll<HTMLCanvasElement>("canvas.media-pdf-page")].map((page) => {
        const [width, height] = page.style.aspectRatio.split("/").map(Number);
        return { pixels: [page.width, page.height], shown: [Number.parseFloat(page.style.width), height], ratioOf: width };
      });
    const expectSharp = (app: { stage: () => HTMLElement }, first: [number, number]) => {
      const all = sizes(app);
      expect(all).toHaveLength(5);
      expect(all[0]!.pixels).toEqual(first);
      for (const { pixels, shown, ratioOf } of all) {
        expect(shown).toEqual(pixels);
        expect(ratioOf).toBe(pixels[0]);
      }
    };
    beforeEach(() => { pageSize = (number) => (number === 3 ? A4_ON_ITS_SIDE : A4); });

    it("opened, zoomed, with another width, and back in its tab", async () => {
      const [app] = mountPanes();
      stageWidth = 872;
      const doc = await app!.open("doc.pdf");
      expectSharp(app!, [840, 1187]);
      app!.press("Zoom out");
      await settle();
      expectSharp(app!, [691, 977]);
      app!.press("Fit width");
      await settle();
      // 366px: 595.28 at the scale for it comes out as 365.99999999999994.
      stageWidth = 398;
      resize();
      await widthSettles();
      expectSharp(app!, [366, 517]);
      app!.scroll(900);
      const place = app!.place();
      await app!.open("photo.png");
      await app!.go(doc);
      expectSharp(app!, [366, 517]);
      expect(app!.place()).toEqual(place);
    });

    it("a page drawn while another width arrives is stretched, and then drawn for it", async () => {
      const [app] = mountPanes();
      stageWidth = 872;
      const hold = Promise.withResolvers<void>();
      holdPage = (number) => (number > 1 ? hold.promise : undefined);
      await app!.open("doc.pdf");
      stageWidth = 700;
      resize();
      holdPage = () => undefined;
      hold.resolve();
      await settle();
      const [first, second] = sizes(app!);
      for (const page of [first!, second!]) {
        expect(page.pixels).toEqual([840, 1187]);
        expect(page.shown).toEqual([668, 944]);
      }
      await widthSettles();
      expectSharp(app!, [668, 944]);
    });
  });

  /**
   * MRK-271. The stage of these cases has the scrollbars of the browser: 8px, on
   * the side when the pages are higher than it, and at the bottom when one is
   * wider. A page starts at the left of the stage, or in the middle when it is
   * narrower. `density` is the scale of the screen.
   */
  describe("open-media-and-diagram-files: a PDF past the pane, on any screen, of any length (MRK-271)", () => {
    const A4 = { width: 595.28, height: 841.89 };
    let density = 1;
    /** Tells who asked for the scale of the screen that it changed. */
    let screenChanged: () => void = () => {};
    let cleaned: number[] = [];
    let drawings: { number: number; cancelled: boolean; finish: () => void }[] = [];
    let holdDrawing = false;

    const canvases = (stage: Element) => [...stage.querySelectorAll<HTMLCanvasElement>("canvas.media-pdf-page")];
    const shownSize = (page: HTMLCanvasElement) => {
      const [w, h] = page.style.aspectRatio.split("/").map(Number) as [number, number];
      const width = Number.parseFloat(page.style.width);
      return { width, height: width * (h / w) };
    };

    beforeEach(() => {
      density = 1;
      cleaned = [];
      drawings = [];
      holdDrawing = false;
      stageWidth = 900;
      stageHeight = 600;
      pageSize = () => A4;
      vi.stubGlobal("devicePixelRatio", 1);
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: () => density });
      const asked = new Map<string, Set<() => void>>();
      vi.spyOn(window, "matchMedia").mockImplementation(((query: string) => {
        const listeners = asked.get(query) ?? new Set();
        asked.set(query, listeners);
        return {
          matches: query === `(resolution: ${density}dppx)`,
          addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
          removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
        } as unknown as MediaQueryList;
      }) as typeof window.matchMedia);
      let last = density;
      screenChanged = () => {
        const told = [last, density].flatMap((scale) => [...(asked.get(`(resolution: ${scale}dppx)`) ?? [])]);
        for (const listeners of asked.values()) listeners.clear();
        last = density;
        for (const listener of told) listener();
      };
      const isStage = (el: Element) => el.classList.contains("media-stage");
      // Summed once for the sizes the pages have: a long document asks thousands of times.
      let summed = { sizes: "", tops: [16], widest: 0 };
      const layout = (pages: HTMLCanvasElement[]) => {
        const sizes = pages.map((page) => `${page.style.width} ${page.style.aspectRatio}`).join();
        if (sizes === summed.sizes) return summed;
        const tops = [16];
        let widest = 0;
        for (const page of pages) {
          const { width, height } = shownSize(page);
          tops.push(tops.at(-1)! + (height || 0) + 16);
          widest = Math.max(widest, width || 0);
        }
        return (summed = { sizes, tops, widest });
      };
      const topsOf = (pages: HTMLCanvasElement[]) => layout(pages).tops;
      const high = (stage: Element) => (canvases(stage).length === 0 ? 0 : topsOf(canvases(stage)).at(-1)!);
      const wide = (stage: Element) => layout(canvases(stage)).widest + 32;
      const inner = (stage: Element) => stageWidth - (high(stage) > stageHeight ? 8 : 0);
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
        return isStage(this) ? inner(this) : 0;
      });
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
        return isStage(this) ? stageHeight - (wide(this) > inner(this) && this.style.overflowX !== "hidden" ? 8 : 0) : 0;
      });
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const box = (left: number, top: number, width: number, height: number) =>
          ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
        if (!this.classList.contains("media-pdf-page")) return box(0, 0, stageWidth, stageHeight);
        const stage = this.closest(".media-stage")!;
        const pages = canvases(stage);
        const index = pages.indexOf(this as HTMLCanvasElement);
        const top = topsOf(pages)[index]!;
        const { width, height } = shownSize(this as HTMLCanvasElement);
        const column = Math.max(inner(stage), wide(stage));
        return box((column - width) / 2 - stage.scrollLeft, top - stage.scrollTop, width, height);
      });
      openDocument.mockImplementation(() => ({
        numPages: pageTotal,
        getPage: async (number: number) => {
          await holdPage(number);
          const { width, height } = pageSize(number);
          return {
            getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: height * scale, scale }),
            render: ({ viewport, canvas }: { viewport: { width: number }; canvas: HTMLCanvasElement }) => {
              rendered.push(number);
              // What is drawn fills the canvas, but for the part of a pixel it has no room for.
              expect(viewport.width - canvas.width).toBeGreaterThan(-0.001);
              expect(viewport.width - canvas.width).toBeLessThan(1);
              const { promise, resolve, reject } = Promise.withResolvers<void>();
              const drawing = { number, cancelled: false, finish: resolve };
              drawings.push(drawing);
              if (!holdDrawing) resolve();
              return { promise, cancel: () => { drawing.cancelled = true; reject(new Error("cancelled")); } };
            },
            cleanup: () => { cleaned.push(number); return true; },
          };
        },
      }));
    });
    afterEach(() => { Reflect.deleteProperty(window, "devicePixelRatio"); });

    type App = ReturnType<typeof mountPanes>[number];
    const pagesOf = (app: App) => canvases(app.stage());
    /** Numbers of the pages that have pixels. */
    const alive = (app: App) => pagesOf(app).flatMap((page, index) => (page.width * page.height > 0 ? [index + 1] : []));
    const pixelsAlive = (app: App) => pagesOf(app).reduce((sum, page) => sum + page.width * page.height, 0);
    /** Every page with pixels has one for each pixel of the screen. */
    const expectSharp = (app: App) => {
      expect(alive(app).length).toBeGreaterThan(0);
      for (const number of alive(app)) {
        const page = pagesOf(app)[number - 1]!;
        const { width, height } = shownSize(page);
        expect(width * density).toBeCloseTo(page.width, 4);
        expect(height * density).toBeCloseTo(page.height, 4);
      }
    };
    const first = (app: App) => [pagesOf(app)[0]!.width, pagesOf(app)[0]!.height];
    /** The point in the middle of the view: page, and how far across and down it. */
    const middle = (app: App) => {
      const stage = app.stage();
      const boxes = pagesOf(app).map((page) => page.getBoundingClientRect());
      const y = stage.clientHeight / 2;
      const page = boxes.findIndex((box) => box.bottom > y);
      const box = boxes[page]!;
      return [page + 1, (stage.clientWidth / 2 - box.left) / box.width, (y - box.top) / box.height] as const;
    };

    it("zoomed past the pane, the page is as wide as its zoom says, and keeps the middle of the view", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      // 900 less the scrollbar and the padding.
      expect(shownSize(pagesOf(app!)[0]!).width).toBe(860);
      app!.scroll(3000);
      await settle();
      for (const [label, width] of [["169%", 1008], ["194%", 1157], ["219%", 1306]] as const) {
        const before = middle(app!);
        app!.press("Zoom in");
        await settle();
        expect(app!.label()).toBe(label);
        expect(shownSize(pagesOf(app!)[2]!).width).toBe(width);
        const after = middle(app!);
        expect(after[0]).toBe(before[0]);
        expect(after[1]).toBeCloseTo(before[1], 2);
        expect(after[2]).toBeCloseTo(before[2], 2);
        expectSharp(app!);
      }
      expect(app!.stage().scrollLeft).toBeGreaterThan(0);
    });

    it("the zoom keeps a point that is not in the middle of the page", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      for (let press = 0; press < 4; press++) app!.press("Zoom in");
      await settle();
      app!.stage().scrollLeft = 20;
      app!.scroll(4000);
      const before = middle(app!);
      expect(before[1]).toBeLessThan(0.4);
      for (const label of ["Zoom in", "Zoom out"]) {
        app!.press(label);
        await settle();
        expect(middle(app!)[0]).toBe(before[0]);
        expect(middle(app!)[1]).toBeCloseTo(before[1], 2);
        expect(middle(app!)[2]).toBeCloseTo(before[2], 2);
      }
    });

    it("the stage scrolls sideways only with a zoom, and the tab keeps how far", async () => {
      const [app] = mountPanes();
      const doc = await app!.open("doc.pdf");
      expect(app!.stage().style.overflowX).toBe("hidden");
      app!.press("Zoom in");
      await settle();
      expect(app!.stage().style.overflowX).toBe("");
      app!.stage().scrollLeft = 140;
      app!.scroll(2500);
      const place = app!.place();
      await app!.open("photo.png");
      await app!.go(doc);
      expect(app!.stage().scrollLeft).toBe(140);
      expect(app!.place()).toEqual(place);
      expect(app!.stage().style.overflowX).toBe("");
      app!.press("Fit width");
      await settle();
      expect(app!.stage().style.overflowX).toBe("hidden");
      expect(shownSize(pagesOf(app!)[0]!).width).toBe(860);
    });

    it("the style sheet leaves a page as wide as the viewer makes it", async () => {
      const { readFileSync } = await import("node:fs");
      const css = readFileSync("src/styles/index.css", "utf8");
      const rule = (name: string) => css.match(new RegExp(`\\n\\.${name} \\{([^}]*)\\}`))![1]!;
      expect(rule("media-pdf-page")).not.toMatch(/max-width|width/);
      expect(rule("media-pdf-doc")).toMatch(/flex-shrink: 0;/);
      expect(rule("media-stage")).toMatch(/overflow: auto;/);
    });

    it.each([
      [1, [860, 1216], [711, 1005], [660, 933]],
      [1.25, [1075, 1520], [888, 1257], [825, 1166]],
      [1.5, [1290, 1824], [1066, 1508], [990, 1400]],
      [2, [1720, 2432], [1422, 2011], [1320, 1866]],
    ])("on a screen with a scale of %s each pixel of the screen has its own", async (scale, opened, zoomed, narrowed) => {
      density = scale;
      const [app] = mountPanes();
      const doc = await app!.open("doc.pdf");
      expect(first(app!)).toEqual(opened);
      expectSharp(app!);
      app!.press("Zoom out");
      app!.scroll(0);
      await settle();
      expect(first(app!)).toEqual(zoomed);
      expectSharp(app!);
      app!.press("Fit width");
      app!.scroll(0);
      stageWidth = 700;
      resize();
      await widthSettles();
      expect(first(app!)).toEqual(narrowed);
      expectSharp(app!);
      await app!.open("photo.png");
      await app!.go(doc);
      expect(first(app!)).toEqual(narrowed);
      expectSharp(app!);
    });

    it("a window that goes to another screen, and back, draws its pages again at the same place", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      app!.scroll(2700);
      await settle();
      const place = app!.place();
      for (const [scale, width] of [[2, 1720], [1.25, 1075], [1, 860]] as const) {
        density = scale;
        rendered = [];
        screenChanged();
        await settle();
        expect(new Set(rendered)).toEqual(new Set(alive(app!)));
        expect(pagesOf(app!)[2]!.width).toBe(width);
        expectSharp(app!);
        expect(app!.place()).toEqual(place);
        expect(app!.label()).toBe("144%");
      }
      app!.press("Zoom in");
      await settle();
      density = 2;
      screenChanged();
      await settle();
      expect(app!.label()).toBe("169%");
      expectSharp(app!);
    });

    it("fits the width that the scrollbar leaves, drawn once", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      expect(first(app!)).toEqual([860, 1216]);
      expect(rendered.filter((number) => number === 1)).toEqual([1]);
    });

    it("fits the whole width without a scrollbar, and settles when each width undoes the other", async () => {
      pageTotal = 1;
      pageSize = () => ({ width: 600, height: 300 });
      const [app] = mountPanes();
      await app!.open("low.pdf");
      expect(first(app!)).toEqual([868, 434]);
      // At 868 it is 570.4 high, which with the padding takes a scrollbar; at 860 it is not.
      pageSize = () => ({ width: 600, height: (600 * 567) / 863 });
      await app!.open("edge.pdf");
      expect(shownSize(pagesOf(app!)[0]!).width).toBe(860);
      expect(app!.stage().clientWidth).toBe(900);
      rendered = [];
      resize();
      await widthSettles();
      expect(first(app!)).toEqual([860, 565]);
      expect(rendered).toEqual([]);
      // From a zoom the scrollbar is there already, and goes with the first width.
      app!.press("Zoom in");
      await settle();
      expect(app!.stage().clientWidth).toBe(892);
      app!.press("Fit width");
      await settle();
      expect(first(app!)).toEqual([860, 565]);
    });

    it("a scrollbar that goes when the window gets higher gives its width to the page", async () => {
      pageTotal = 1;
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      expect(first(app!)).toEqual([860, 1216]);
      stageHeight = 2000;
      resize();
      await widthSettles();
      expect(first(app!)).toEqual([868, 1227]);
    });

    it("draws the pages near the view and lets go of the far ones, which keep their size", async () => {
      density = 2;
      pageTotal = 200;
      const [app] = mountPanes();
      await app!.open("long.pdf");
      const sizes = () => pagesOf(app!).map((page) => [page.style.width, page.style.aspectRatio].join());
      const all = sizes();
      expect(new Set(all)).toEqual(new Set(["860px,1720 / 2432"]));
      const PAGE_PIXELS = 1720 * 2432;
      expect(alive(app!)).toEqual([1]);
      expect(rendered).toEqual([1]);

      // Half way: page 101 starts at 16 + 100 * 1232.
      app!.scroll(16 + 100 * 1232 + 300);
      await settle();
      expect(alive(app!)).toEqual([100, 101, 102]);
      // The one in the view first.
      expect(rendered).toEqual([1, 101, 102, 100]);
      expect(cleaned).toEqual([1]);
      expect(pixelsAlive(app!)).toBe(3 * PAGE_PIXELS);

      let most = 0;
      for (let top = app!.stage().scrollTop; top < 120 * 1232; top += 900) {
        app!.scroll(top);
        await Promise.resolve();
        most = Math.max(most, pixelsAlive(app!));
      }
      await settle();
      app!.scroll(16 + 199 * 1232 + 648);
      await settle();
      expect(alive(app!)).toEqual([200]);
      // 600 of view and as much on each side touch three pages of 1216 at the most.
      expect(most).toBeLessThanOrEqual(3 * PAGE_PIXELS);
      expect(sizes()).toEqual(all);

      app!.scroll(0);
      await settle();
      expect(alive(app!)).toEqual([1]);
      expectSharp(app!);
    });

    it("a higher window has more pages in reach", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      expect(alive(app!)).toEqual([1]);
      stageHeight = 1300;
      resize();
      await settle();
      expect(alive(app!)).toEqual([1, 2, 3]);
    });

    it("a page still being drawn stops when it goes out of reach, and is drawn when it comes back", async () => {
      pageTotal = 50;
      holdDrawing = true;
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      expect(drawings.map((drawing) => drawing.number)).toEqual([1]);
      app!.scroll(16 + 30 * 1232 + 650);
      await settle();
      expect(drawings.map((drawing) => [drawing.number, drawing.cancelled])).toEqual([[1, true], [31, false]]);
      expect(alive(app!)).toEqual([31]);
      holdDrawing = false;
      drawings[1]!.finish();
      await settle();
      expect(alive(app!)).toEqual([31, 32]);
      app!.scroll(0);
      await settle();
      expect(alive(app!)).toEqual([1]);
      expect(drawings.at(-1)).toMatchObject({ number: 1, cancelled: false });
    });

    it("a page still being drawn when the zoom changes is drawn at the new one", async () => {
      holdDrawing = true;
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      app!.press("Zoom out");
      await settle();
      expect(drawings.map((drawing) => [drawing.number, drawing.cancelled])).toEqual([[1, true], [1, false]]);
      expect(first(app!)).toEqual([711, 1005]);
      expectSharp(app!);
    });

    it("leaving the file stops the drawing and frees the pixels", async () => {
      holdDrawing = true;
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      const [page] = pagesOf(app!);
      expect(page!.width).toBe(860);
      await app!.open("photo.png");
      expect(drawings.map((drawing) => drawing.cancelled)).toEqual([true]);
      expect(page!.width * page!.height).toBe(0);
    });

    it("a page that cannot be read does not stop the others, and is not tried for ever", async () => {
      stageHeight = 5000;
      const tried: number[] = [];
      holdPage = (number) => {
        tried.push(number);
        return number === 2 ? Promise.reject(new Error("broken page")) : undefined;
      };
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      expect(alive(app!)).toEqual([1, 3, 4, 5]);
      expect(tried.filter((number) => number === 2).length).toBeLessThanOrEqual(2);
    });

    it("pages of different sizes fit the pane each, and take their size without moving the view", async () => {
      const wide = { width: 841.89, height: 595.28 };
      const small = { width: 300, height: 400 };
      pageSize = (number) => (number === 2 ? wide : number === 4 ? small : A4);
      const hold = Promise.withResolvers<void>();
      holdPage = (number) => (number === 2 || number === 4 ? hold.promise : undefined);
      const [app] = mountPanes();
      await app!.open("mixed.pdf");
      const widths = () => pagesOf(app!).map((page) => Math.round(shownSize(page).width));
      expect(widths()).toEqual([860, 860, 860, 860, 860]);
      // Page 3, half way, while page 2 still has the size of the first.
      app!.scroll(16 + 2 * 1232 + 608);
      expect(app!.place()).toEqual([3, 0.5]);
      hold.resolve();
      await settle();
      expect(widths()).toEqual([860, 860, 860, 433, 860]);
      expect(Math.round(shownSize(pagesOf(app!)[1]!).height)).toBe(608);
      expect(app!.place()).toEqual([3, 0.5]);
      expectSharp(app!);
      app!.press("Zoom in");
      await settle();
      // 169% of each page, the one on its side too.
      expect(widths()).toEqual([1008, 1426, 1008, 508, 1008]);
    });

    it("a pane narrower than the padding leaves the pages as they were, and they fit it again after", async () => {
      const [app] = mountPanes();
      await app!.open("doc.pdf");
      app!.scroll(1500);
      const place = app!.place();
      stageWidth = 20;
      resize();
      await widthSettles();
      expect(app!.label()).toBe("144%");
      expect(shownSize(pagesOf(app!)[0]!).width).toBe(860);
      stageWidth = 700;
      resize();
      await widthSettles();
      expect(app!.label()).toBe("111%");
      expect(app!.place()).toEqual(place);
      expectSharp(app!);
    });

    it.each([
      ["an A4 page at 800% on a screen of 2", A4, 2 ** 25],
      ["a page much longer than wide", { width: 200, height: 14000 }, 2 ** 25],
    ])("%s is drawn with what a canvas can have, at its size", async (_name, size, limit) => {
      density = 2;
      pageTotal = 1;
      pageSize = () => size;
      const [app] = mountPanes();
      await app!.open("big.pdf");
      for (let press = 0; press < 32; press++) app!.press("Zoom in");
      await settle();
      expect(app!.label()).toBe("800%");
      const page = pagesOf(app!)[0]!;
      expect(shownSize(page).width).toBeCloseTo(size.width * 8, 0);
      expect(shownSize(page).height).toBeCloseTo(size.height * 8, -1);
      expect(page.width * page.height).toBeLessThanOrEqual(limit);
      expect(Math.max(page.width, page.height)).toBeLessThanOrEqual(16384);
      // As many as the limits let it have.
      expect(page.width * page.height > limit * 0.99 || Math.max(page.width, page.height) === 16384).toBe(true);
      expect(page.width / page.height).toBeCloseTo(size.width / size.height, 2);
      expect(rendered.at(-1)).toBe(1);
    });

    describe("export-pdf: an open PDF goes to the paper whole", () => {
      /** An A4 page with 200 pixels for each inch. */
      const ON_PAPER = [1654, 2339];
      let printed: { sizes: number[][]; says: string | null }[] = [];
      const sizes = (app: App) => pagesOf(app).map((page) => [page.width, page.height]);
      const tell = (type: "beforeprint" | "afterprint") => { window.dispatchEvent(new Event(type)); flush(); };
      const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
      /** Long after a print that ended, or never began. */
      const LONG_AFTER = 10_000;
      const touch = (type: "pointerdown" | "keydown") => { document.body.dispatchEvent(new Event(type, { bubbles: true })); flush(); };
      /** The dialog closed some time ago, and the person goes on in the window. */
      const personBack = async (type: "pointerdown" | "keydown" = "pointerdown") => { await pass(LONG_AFTER); touch(type); await pass(1); };
      const looks = (app: App) => ({ place: app.place(), left: app.stage().scrollLeft, zoom: app.label(), sizes: sizes(app), shown: pagesOf(app).map((page) => page.style.width) });

      /** The file open on the screen, and time in the hands of the test. */
      async function opened(name = "doc.pdf") {
        const [app] = mountPanes();
        await app!.open(name);
        app!.scroll(1500);
        await settle();
        printed = [];
        printPage = () => { printed.push({ sizes: sizes(app!), says: app!.says() }); };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        return app!;
      }
      afterEach(() => { vi.useRealTimers(); });

      it("every page is drawn when the print is asked, and the far ones go after it ended", async () => {
        pageTotal = 9;
        const app = await opened();
        const before = looks(app);
        expect(alive(app)).toEqual([1, 2, 3]);
        const exported = app.exportPdf();
        await pass(1);
        await exported;
        expect(printed).toEqual([{ sizes: Array(9).fill(ON_PAPER), says: null }]);
        // The call returned, and the engine prints for as long as it needs.
        await pass(500);
        tell("beforeprint");
        await pass(LONG_AFTER);
        expect(sizes(app)).toEqual(Array(9).fill(ON_PAPER));
        tell("afterprint");
        await personBack();
        expect(looks(app)).toEqual(before);
        // What pdf.js kept of each page is let go too.
        expect(new Set(cleaned)).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]));
      });

      it("an engine that prints before its call returns, twice, has the pages to the end", async () => {
        const app = await opened();
        const before = looks(app);
        const returned = Promise.withResolvers<void>();
        printPage = () => { tell("beforeprint"); return returned.promise; };
        const exported = app.exportPdf();
        await pass(1);
        returned.resolve();
        await pass(LONG_AFTER);
        await exported;
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        // The preview, and then the paper.
        tell("afterprint");
        await pass(100);
        tell("beforeprint");
        await pass(LONG_AFTER);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        tell("afterprint");
        await personBack();
        expect(looks(app)).toEqual(before);
      });

      it("a print that was cancelled lets the pages go", async () => {
        const app = await opened();
        const before = looks(app);
        void app.exportPdf();
        await pass(1);
        expect(printed).toHaveLength(1);
        await personBack();
        expect(looks(app)).toEqual(before);
      });

      it.each(["pointerdown", "keydown"] as const)("a dialog open for long has every page, each time it takes them, until a %s in the window", async (type) => {
        const app = await opened();
        const before = looks(app);
        void app.exportPdf();
        await pass(1);
        // The key that chose the command is still down.
        touch("keydown");
        await pass(60_000);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        tell("beforeprint");
        tell("afterprint");
        await pass(60_000);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        tell("beforeprint");
        // A print that goes on in a window that can be used.
        await personBack(type);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        tell("afterprint");
        await personBack(type);
        expect(looks(app)).toEqual(before);
      });

      it("with nobody back at the window, the pages go after ten minutes", async () => {
        const app = await opened();
        const before = looks(app);
        void app.exportPdf();
        await pass(1);
        await pass(9 * 60_000);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        await pass(2 * 60_000);
        expect(looks(app)).toEqual(before);
      });

      it("a print that failed lets the pages go at once, and the next one works", async () => {
        const app = await opened();
        const before = looks(app);
        printPage = () => Promise.reject(new Error("no printer"));
        const failed = expect(app.exportPdf()).rejects.toThrow("no printer");
        await pass(1);
        await failed;
        expect(looks(app)).toEqual(before);
        printPage = () => { printed.push({ sizes: sizes(app), says: null }); };
        await Promise.all([app.exportPdf(), pass(1)]);
        expect(printed[0]!.sizes).toEqual(Array(5).fill(ON_PAPER));
      });

      it("a print asked while the last one goes on keeps the pages of both", async () => {
        const app = await opened();
        await Promise.all([app.exportPdf(), pass(1)]);
        tell("beforeprint");
        rendered = [];
        await Promise.all([app.exportPdf(), pass(1)]);
        expect(printed).toHaveLength(2);
        expect(rendered).toEqual([]);
        await pass(LONG_AFTER);
        expect(sizes(app)).toEqual(Array(5).fill(ON_PAPER));
        tell("afterprint");
        await personBack();
        expect(alive(app)).toEqual([1, 2, 3]);
      });

      it("200 pages share 768 MB, and none is blank", async () => {
        pageTotal = 200;
        const app = await opened();
        await Promise.all([app.exportPdf(), pass(1)]);
        const pixels = printed[0]!.sizes.map(([width, height]) => width! * height!);
        const bytes = pixels.reduce((sum, page) => sum + page * 4, 0);
        expect(bytes).toBeLessThanOrEqual(768 * 2 ** 20);
        expect(bytes).toBeGreaterThan(760 * 2 ** 20);
        expect(printed[0]!.sizes).toEqual(Array(200).fill([843, 1193]));
        await personBack();
        expect(alive(app)).toEqual([1, 2, 3]);
      });

      it("with a zoom, and on any screen, the pages have the pixels of the paper", async () => {
        density = 2;
        const app = await opened();
        for (let press = 0; press < 6; press++) app.press("Zoom in");
        await pass(1);
        app.stage().scrollLeft = 300;
        app.scroll(2000);
        await pass(1);
        const before = looks(app);
        await Promise.all([app.exportPdf(), pass(1)]);
        expect(printed[0]!.sizes).toEqual(Array(5).fill(ON_PAPER));
        await personBack();
        expect(looks(app)).toEqual(before);
      });

      it("a small page and a long one have what the paper takes and a canvas can have", async () => {
        const small = { width: 300, height: 400 };
        const long = { width: 200, height: 14000 };
        pageSize = (number) => (number === 2 ? small : number === 3 ? long : A4);
        const app = await opened();
        await Promise.all([app.exportPdf(), pass(1)]);
        expect(printed[0]!.sizes).toEqual([ON_PAPER, [1654, 2205], [234, 16384], ON_PAPER, ON_PAPER]);
      });

      it("the print waits for every page, says so, and a second click does nothing", async () => {
        holdDrawing = true;
        const app = await opened();
        expect(app.says()).toBeNull();
        void app.exportPdf();
        void app.exportPdf();
        for (let page = 0; page < 5; page++) {
          await pass(1);
          expect(app.says()).toBe("Loading…");
          expect(printed).toEqual([]);
          drawings.at(-1)!.finish();
        }
        await pass(1);
        expect(printed).toHaveLength(1);
        expect(printed[0]!.says).toBeNull();
        await personBack();
        expect(printed).toHaveLength(1);
      });

      it("a zoom and a scroll during the drawing change the view, and not the paper", async () => {
        holdDrawing = true;
        pageTotal = 8;
        const app = await opened();
        void app.exportPdf();
        await pass(1);
        app.press("Zoom in");
        await pass(1);
        app.scroll(9000);
        await pass(1);
        // The page that was being drawn for the paper goes on.
        const onPaper = drawings.at(-1)!;
        expect(onPaper.cancelled).toBe(false);
        const place = app.place();
        holdDrawing = false;
        onPaper.finish();
        await pass(1);
        expect(printed[0]!.sizes).toEqual(Array(8).fill(ON_PAPER));
        await personBack();
        expect(app.label()).toBe("169%");
        expect(app.place()).toEqual(place);
        expectSharp(app);
        expect(alive(app).length).toBeLessThan(4);
      });

      it("asked while the file opens, it waits for the size of every page", async () => {
        const [app] = mountPanes();
        const hold = Promise.withResolvers<void>();
        const read = Promise.withResolvers<void>();
        holdPdf = read.promise;
        holdPage = (number) => (number === 4 ? hold.promise : undefined);
        await app!.open("doc.pdf");
        const seen: number[][][] = [];
        printPage = () => { seen.push(sizes(app!)); };
        const exported = app!.exportPdf();
        await settle();
        read.resolve();
        await settle();
        expect(pagesOf(app!)).toHaveLength(5);
        expect(seen).toEqual([]);
        hold.resolve();
        await settle();
        await exported;
        expect(seen).toEqual([Array(5).fill(ON_PAPER)]);
      });

      it.each([
        ["another tab", async (app: App) => { await app.open("photo.png"); }],
        ["another PDF", async (app: App) => { await app.open("other.pdf"); }],
      ])("%s during the drawing ends the export, and the next one works", async (_name, leave) => {
        holdDrawing = true;
        const [app] = mountPanes();
        const asked = vi.fn();
        printPage = asked;
        await app!.open("doc.pdf");
        const exported = app!.exportPdf();
        await settle();
        const old = pagesOf(app!);
        holdDrawing = false;
        await leave(app!);
        await exported;
        expect(asked).not.toHaveBeenCalled();
        expect(old.map((page) => page.width)).toEqual(Array(5).fill(0));
        expect(app!.says()).toBeNull();
        await app!.exportPdf();
        expect(asked).toHaveBeenCalledTimes(1);
      });

      it("a file left while a page is still read ends the export", async () => {
        const [app] = mountPanes();
        const asked = vi.fn();
        printPage = asked;
        await app!.open("doc.pdf");
        holdPage = () => new Promise(() => {});
        const exported = app!.exportPdf();
        await settle();
        await app!.open("photo.png");
        await exported;
        expect(asked).not.toHaveBeenCalled();
      });

      it("a PDF opened in the other pane during the drawing ends the export", async () => {
        const [one, two] = mountPanes(2);
        await one!.open("one.pdf");
        const asked = vi.fn();
        printPage = asked;
        const hold = Promise.withResolvers<void>();
        holdPage = (number) => (number === 5 ? hold.promise : undefined);
        const exported = one!.exportPdf();
        await settle();
        holdPage = () => undefined;
        await two!.open("two.pdf");
        hold.resolve();
        await exported;
        expect(asked).not.toHaveBeenCalled();
      });

      it("a second click while the dialog is open does not ask for another print", async () => {
        const [app] = mountPanes();
        const dialog = Promise.withResolvers<void>();
        const asked = vi.fn(() => dialog.promise);
        printPage = asked;
        await app!.open("photo.png");
        const exported = app!.exportPdf();
        await settle();
        await app!.exportPdf();
        expect(asked).toHaveBeenCalledTimes(1);
        dialog.resolve();
        await exported;
        await app!.exportPdf();
        expect(asked).toHaveBeenCalledTimes(2);
      });

      it("a page that cannot be drawn is blank, and the others are printed", async () => {
        holdPage = (number) => (number === 4 ? Promise.reject(new Error("broken page")) : undefined);
        const app = await opened();
        await Promise.all([app.exportPdf(), pass(1)]);
        expect(printed[0]!.sizes).toEqual([ON_PAPER, ON_PAPER, ON_PAPER, [0, 0], ON_PAPER]);
      });

      it("a file that cannot be opened, and an image, do not hold the print", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const [app] = mountPanes();
        const asked = vi.fn();
        printPage = asked;
        openDocument.mockImplementationOnce(() => { throw new Error("bad pdf"); });
        await app!.open("bad.pdf");
        await app!.exportPdf();
        expect(asked).toHaveBeenCalledTimes(1);
        await app!.open("photo.png");
        await app!.exportPdf();
        expect(asked).toHaveBeenCalledTimes(2);
        error.mockRestore();
      });

      it("two panes go to the paper together, and share its limit", async () => {
        pageTotal = 60;
        const [one, two] = mountPanes(2);
        await one!.open("one.pdf");
        await two!.open("two.pdf");
        const seen: number[] = [];
        printPage = () => { seen.push(...[one!, two!].map((app) => pixelsAlive(app) * 4), alive(one!).length, alive(two!).length); };
        await one!.exportPdf();
        expect(seen.slice(2)).toEqual([60, 60]);
        expect(seen[0]! + seen[1]!).toBeLessThanOrEqual(768 * 2 ** 20);
        expect(seen[0]! + seen[1]!).toBeGreaterThan(760 * 2 ** 20);
      });

      it("a pane that was drawn and shows another file before the other one is ready ends the export", async () => {
        const [one, two] = mountPanes(2);
        pageTotal = 2;
        await one!.open("one.pdf");
        pageTotal = 5;
        await two!.open("two.pdf");
        const asked = vi.fn();
        printPage = asked;
        const hold = Promise.withResolvers<void>();
        holdPage = (number) => (number === 5 ? hold.promise : undefined);
        const exported = one!.exportPdf();
        await settle();
        expect([one!, two!].map((app) => [alive(app).length, app.says()])).toEqual([[2, null], [4, "Loading…"]]);
        await one!.open("photo.png");
        hold.resolve();
        await exported;
        await settle();
        expect(asked).not.toHaveBeenCalled();
        expect(alive(two!).length).toBeLessThan(5);
      });

      it("the scroll that the layout of the paper takes comes back after the print", async () => {
        const app = await opened();
        app.scroll(2700);
        const place = app.place();
        tell("beforeprint");
        app.scroll(0);
        await pass(1);
        tell("afterprint");
        expect(app.place()).toEqual(place);
        // And the scroll of the person counts again.
        await pass(1);
        expect(alive(app)).not.toContain(5);
        app.scroll(5000);
        await pass(1);
        expect(alive(app)).toContain(5);
      });

      it("the style sheet fits a page to the paper", async () => {
        const { readFileSync } = await import("node:fs");
        const css = readFileSync("src/styles/index.css", "utf8");
        const print = css.slice(css.indexOf("@media print {"), css.indexOf("\n}\n", css.indexOf("@media print {")));
        const rule = (name: string) => print.match(new RegExp(`\\n  \\.${name} \\{([^}]*)\\}`))![1]!;
        expect(rule("media-pdf-page")).toMatch(/max-width: 100%;/);
        expect(rule("media-pdf-doc")).toMatch(/flex-shrink: 1;/);
      });
    });
  });

  it("the person goes on scrolling between two widths", async () => {
    const [app] = mountPanes();
    await app!.open("doc.pdf");
    app!.scroll(16 + 3 * 816 + 200);
    stageWidth = 332;
    resize();
    // Page 2 of 400px pages, half way.
    app!.scroll(16 + 416 + 200);
    expect(app!.place()).toEqual([2, 0.5]);
    stageWidth = 482;
    resize();
    await widthSettles();
    expect(app!.place()).toEqual([2, 0.5]);
  });

  it("a PDF with zoom keeps its scale and its place when the width changes", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.press("Zoom in");
    await settle();
    app!.scroll(16 + 3 * 1016 + 250);
    expect(app!.place()).toEqual([4, 0.25]);
    rendered = [];
    stageWidth = 332;
    resize();
    await widthSettles();
    expect(app!.label()).toBe("125%");
    expect(app!.place()).toEqual([4, 0.25]);
    expect(rendered).toEqual([]);

    app!.press("Fit width");
    await settle();
    expect(app!.label()).toBe("50%");
    stageWidth = 632;
    resize();
    // The zoom starts from the size on the screen, drawn or not.
    app!.press("Zoom out");
    await widthSettles();
    expect(app!.label()).toBe("75%");
    expect(app!.pane.tabs.placeOf(doc).mediaView).toMatchObject({ fit: false, scale: 0.75 });
  });

  it("a width that changes twice while the PDF is still drawn keeps the place", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.scroll(16 + 3 * 816 + 200);
    await app!.open("photo.png");
    const hold = Promise.withResolvers<void>();
    holdPage = (number) => (number > 2 ? hold.promise : undefined);
    await app!.go(doc);
    for (const width of [332, 482]) {
      stageWidth = width;
      resize();
      await settle();
    }
    expect(app!.pane.tabs.placeOf(doc).mediaView).toMatchObject({ page: 3, offset: 0.25 });
    hold.resolve();
    await widthSettles();
    expect(app!.label()).toBe("75%");
    expect(app!.heights()).toEqual([600, 600, 600, 600, 600]);
    expect(app!.place()).toEqual([4, 0.25]);
  });

  it("left in the middle of a drag, the tab keeps the place from before it", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.scroll(16 + 3 * 816 + 200);
    stageWidth = 332;
    // The observer did not come yet.
    expect(app!.pane.tabs.placeOf(doc).mediaView).toMatchObject({ page: 3, offset: 0.25 });
  });

  describe("a PDF that comes back does not move a person who already scrolls (F3)", () => {
    /** The PDF again, left at page 3, while its pages are still measured. */
    async function comingBack() {
      const [app] = mountPanes();
      const doc = await app!.open("doc.pdf");
      app!.scroll(16 + 2 * 816 + 200);
      await app!.open("photo.png");
      const hold = Promise.withResolvers<void>();
      holdPage = (number) => (number > 3 ? hold.promise : undefined);
      await app!.go(doc);
      expect(app!.heights()).toHaveLength(5);
      return { app: app!, doc, async measured() { hold.resolve(); await settle(); } };
    }

    it("a scroll wins, and the tab keeps it", async () => {
      const { app, doc, measured } = await comingBack();
      app.scroll(100);
      await measured();
      expect(app.stage().scrollTop).toBe(100);
      expect(app.pane.tabs.placeOf(doc).mediaView).toMatchObject({ page: 0 });
    });

    it.each([
      ["wheel", (stage: HTMLElement) => stage.dispatchEvent(new Event("wheel"))],
      ["touchstart", (stage: HTMLElement) => stage.dispatchEvent(new Event("touchstart"))],
      ["touchmove", (stage: HTMLElement) => stage.dispatchEvent(new Event("touchmove"))],
      ["pointerdown", (stage: HTMLElement) => stage.dispatchEvent(new Event("pointerdown"))],
      ["PageDown", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }))],
    ] as const)("%s wins too", async (_name, gesture) => {
      const { app, measured } = await comingBack();
      gesture(app.stage());
      await measured();
      expect(app.stage().scrollTop).toBe(0);
    });

    it("a scroll the browser made because the pages shrank is not the person's", async () => {
      const { app, measured } = await comingBack();
      stageWidth = 332;
      app.scroll(50);
      resize();
      await measured();
      await widthSettles();
      expect(app.place()).toEqual([3, 0.25]);
    });

    it("control: another key, and no gesture, leave the place to the tab", async () => {
      const { app, measured } = await comingBack();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      await measured();
      expect(app.place()).toEqual([3, 0.25]);
    });
  });

  it("the tab clicked again after the tree was read keeps what is on the screen (F5)", async () => {
    const [app] = mountPanes();
    const photo = await app!.open("photo.png");
    app!.press("Zoom in");
    await app!.treeRead(photo);
    expect(app!.label()).toBe("125%");
    const doc = await app!.open("doc.pdf");
    app!.scroll(16 + 2 * 816 + 200);
    await app!.treeRead(doc);
    expect(app!.place()).toEqual([3, 0.25]);
  });

  it("a PDF left fitted fits the width the window has when it comes back", async () => {
    const [app] = mountPanes();
    const doc = await app!.open("doc.pdf");
    app!.stage().scrollTop = 1648;
    await app!.open("photo.png");
    stageWidth = 332;
    await app!.go(doc);
    expect(app!.label()).toBe("50%");
    // The top of page 3 again.
    expect(app!.stage().scrollTop).toBe(848);
  });
});

// The real tree, tab actions, file loader and pane: what a click goes through.
describe("open-file-from-tree: a click in the tree on the media already open", () => {
  const ENTRIES: FSEntry[] = ["photo.png", "doc.pdf"].map((name) => ({ name, path: name, kind: "file" }));
  let disposeApp: (() => void) | undefined;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async () => 1,
      transformCallback: () => 1,
      convertFileSrc: (path: string) => path,
    });
    vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: () => {} });
  });
  afterEach(() => {
    cleanup();
    disposeApp?.();
    vi.unstubAllGlobals();
  });

  async function settle() {
    for (let turn = 0; turn < 10; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flush();
    }
  }

  function mountApp(blob?: () => Promise<Blob>) {
    const { state, actions } = createRoot((dispose) => {
      disposeApp = dispose;
      const state = createAppState({
        paneManager: createPaneManager(),
        getStoredTheme: () => "light",
        applyTheme: () => {},
        convertAdoc: async () => { throw new Error("unexpected"); },
        convertMarkdown: async () => { throw new Error("unexpected"); },
      });
      const rootPaths = () => new Map([["r1", "/ws"]]);
      const loader = createFileLoader({ state, rootPaths, watcher: new FileWatcher(() => {}) });
      return { state, actions: createTabActions({ state, rootPaths, ...loader }) };
    });
    const pane = state.paneManager.activePane();
    const { container } = render(() => (
      <AppProvider state={state}>
        <FileTree
          roots={[{ id: "r1", name: "ws", entries: ENTRIES, collapsed: false }]}
          selectedPath={state.selectedFile()?.path ?? null}
          selectedRootId={state.selectedRootId()}
          showAllFiles
          onSelect={(entry, rootId) => { void actions.openFile(entry, rootId); }}
        />
        <PaneView
          pane={pane}
          paneIndex={0}
          isActive
          state={state}
          resolveFileSrc={(_rootId, path) => (blob ? null : `asset://${path}`)}
          resolveFileBlob={() => blob ?? null}
        />
      </AppProvider>
    ));
    return {
      pane,
      /** A second pane, on its own, and active from now on. */
      split() {
        const other = state.paneManager.splitFromActive()!;
        flush();
        const view = render(() => (
          <AppProvider state={state}>
            <PaneView pane={other} paneIndex={1} isActive state={state} resolveFileSrc={(_rootId, path) => `asset://${path}`} />
          </AppProvider>
        ));
        this.activate(other);
        return view.container;
      },
      activate(target: typeof pane) {
        state.paneManager.setActivePane(state.paneManager.panes().indexOf(target));
        flush();
      },
      async click(path: string) {
        fireEvent.click(container.querySelector(`.tree-item[data-path="${path}"]`)!);
        await settle();
      },
      image: () => container.querySelector<HTMLImageElement>("img.media-image"),
      message: () => container.querySelector(".media-message")?.textContent ?? null,
      pages: () => container.querySelectorAll("canvas.media-pdf-page").length,
      canvas: () => container.querySelector("canvas.media-pdf-page"),
      zoom: () => container.querySelector(".media-toolbar")!.textContent,
      zoomIn: () => { fireEvent.click(container.querySelector('.media-toolbar [aria-label="Zoom in"]')!); flush(); },
    };
  }

  it("tries an image that failed again, each time", async () => {
    const app = mountApp();
    await app.click("photo.png");
    for (let round = 0; round < 2; round++) {
      fireEvent.error(app.image()!);
      flush();
      expect(app.message()).toBe("Unable to display photo.png");
      await app.click("photo.png");
      expect(app.message()).toBeNull();
      expect(app.image()?.getAttribute("src")).toBe("asset://photo.png");
    }
  });

  it("tries a PDF that failed again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementationOnce(async () => { throw new TypeError("Load failed"); });
    const app = mountApp();
    await app.click("doc.pdf");
    expect(app.message()).toBe("Unable to display doc.pdf");
    await app.click("doc.pdf");
    expect(app.message()).toBeNull();
    expect(app.pages()).toBe(3);
    error.mockRestore();
  });

  it("leaves a file alone that failed once and is fine now", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementationOnce(async () => { throw new TypeError("Load failed"); });
    const app = mountApp();
    await app.click("doc.pdf");
    expect(app.message()).toBe("Unable to display doc.pdf");
    await app.click("photo.png");
    await app.click("doc.pdf");
    expect(app.pages()).toBe(3);
    const page = app.canvas();
    fetchMock.mockClear();
    await app.click("doc.pdf");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(app.canvas()).toBe(page);
    error.mockRestore();
  });

  it("the late error of an image that was left does not make a click reload the PDF", async () => {
    const app = mountApp();
    await app.click("photo.png");
    const left = app.image()!;
    await app.click("doc.pdf");
    fireEvent.error(left);
    await settle();
    fetchMock.mockClear();
    await app.click("doc.pdf");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(app.pages()).toBe(3);
  });

  it("an error in one pane does not make a click in the other pane reload its PDF", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = mountApp();
    await app.click("photo.png");
    fireEvent.error(app.image()!);
    flush();
    const broken = app.pane;
    const good = app.split();
    await app.click("doc.pdf");
    const page = good.querySelector("canvas.media-pdf-page");
    expect(page).not.toBeNull();
    expect(app.message()).toBe("Unable to display photo.png");
    fetchMock.mockClear();
    await app.click("doc.pdf");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(good.querySelector("canvas.media-pdf-page")).toBe(page);

    // The pane with the error still tries its own file again.
    app.activate(broken);
    await app.click("photo.png");
    expect(app.message()).toBeNull();
    error.mockRestore();
  });

  it("the late read failure of a file that was left does not make a click reload the next one", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => "blob:test/next");
    URL.revokeObjectURL = vi.fn();
    let refuse!: () => void;
    const read = vi.fn(async () => new Blob([new Uint8Array([1])]));
    read.mockImplementationOnce(() => new Promise((_, reject) => (refuse = () => reject({ code: "gone" }))));
    const app = mountApp(read);
    await app.click("photo.png");
    await app.click("doc.pdf");
    refuse();
    await settle();
    expect(app.pages()).toBe(3);
    const page = app.canvas();
    read.mockClear();
    await app.click("doc.pdf");
    expect(read).not.toHaveBeenCalled();
    expect(app.canvas()).toBe(page);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("tries a file that could not be read again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => "blob:test/again");
    URL.revokeObjectURL = vi.fn();
    const read = vi.fn(async () => new Blob([new Uint8Array([1])]));
    read.mockRejectedValueOnce({ code: "gone" });
    const app = mountApp(read);
    await app.click("photo.png");
    expect(app.message()).toBe("Unable to load photo.png");
    await app.click("photo.png");
    expect(app.message()).toBeNull();
    expect(app.image()?.getAttribute("src")).toBe("blob:test/again");
    error.mockRestore();
  });

  it("leaves a PDF and an image that are fine as they are, zoom included", async () => {
    const app = mountApp();
    await app.click("doc.pdf");
    app.zoomIn();
    const page = app.canvas();
    const zoom = app.zoom();
    expect(page).not.toBeNull();
    expect(zoom).toContain("125%");
    fetchMock.mockClear();
    await app.click("doc.pdf");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(app.canvas()).toBe(page);
    expect(app.zoom()).toBe(zoom);

    await app.click("photo.png");
    app.zoomIn();
    const image = app.image();
    await app.click("photo.png");
    expect(app.image()).toBe(image);
    expect(app.zoom()).toContain("125%");
  });
});

describe("MediaViewer — i18n", () => {
  it("renders labels in pt-BR after switchLocale", async () => {
    // Mutation captured: reverting any label to a hardcoded English
    // string (e.g. aria-label="Zoom in", or "{n} pages") leaves it
    // English under pt-BR and these queries fail. Pins the
    // (useLocale(), m.x()) tracking too — drop the comma-operator and
    // the node freezes on the en value from the previous test.
    switchLocale("pt-BR");
    const { findByText, getByLabelText } = render(() => (
      <MediaViewer kind="pdf" src="asset://doc.pdf" fileName="doc.pdf" />
    ));
    expect(await findByText("3 páginas")).not.toBeNull();
    expect(getByLabelText("Aumentar zoom")).not.toBeNull();
    expect(getByLabelText("Diminuir zoom")).not.toBeNull();
    expect(getByLabelText("Ajustar à largura")).not.toBeNull();
    switchLocale("en");
  });
});
