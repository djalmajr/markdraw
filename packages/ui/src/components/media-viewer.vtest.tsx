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
}));
// pdf.js 6: `getDocument` takes a `{ url }` parameter object and returns the
// loading task that owns the worker; `PDFDocumentProxy` has no `destroy`.
const destroyTask = vi.fn(async () => {});
const getDocumentArgs: unknown[] = [];
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: (arg: unknown) => {
    getDocumentArgs.push(arg);
    return { promise: Promise.resolve({ numPages: 3, getPage }), destroy: destroyTask };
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
