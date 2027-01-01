// MRK-419: a result of "Search in files…" chosen while the pane shows Preview
// opens the bar of that pane's preview with the term, and the occurrence chosen
// is the current mark. The whole flow is the production one: the real
// FindInFiles row press, the real AppShell handler, the real PaneView and
// Preview waiting for the page of the document. `onLoadFile` here does what
// apps/desktop/src/lib/tab-actions.ts `openFile` does for one click: the file
// enters the active tab synchronously, its content may arrive later. happy-dom
// has no layout, so the place is proved here by the current mark; the visible
// part is proved by tests/e2e/tauri/search-goes-to-the-preview.e2e.ts.
import { createRoot, createSignal, flush, type Accessor } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import type { EditorMode, PaneStore } from "../composables/create-pane-store.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";
import type { FileMatch } from "./find-in-files.tsx";

vi.mock("../lib/dnd/index.ts", async (original) => ({
  ...await original<typeof import("../lib/dnd/index.ts")>(),
  useDroppable: () => ({ ref: () => {}, isDropTarget: () => false }),
}));

interface Doc { name: string; text: string; html: string }

/** The document on the screen: `needle` twice, in blocks that say different things. */
const NOTES: Doc = {
  name: "notes.md",
  text: "# Title\n\nneedle here first\n\nplain words between\n\nneedle in the chosen line",
  html: "<h1>Title</h1><p>needle here first</p><p>plain words between</p><p>needle in the chosen line</p>",
};
/** An AsciiDoc document, whose html has the paragraph of an AsciiDoc page. */
const ADOC: Doc = {
  name: "doc.adoc",
  text: "= The title\n\nintro line with needle\n\nneedle in the chosen line",
  html: '<h1>The title</h1><div class="paragraph"><p>intro line with needle</p></div>'
    + '<div class="paragraph"><p>needle in the chosen line</p></div>',
};
/** The same word in three distinct paragraphs. */
const REPEATED: Doc = {
  name: "repeated.md",
  text: "alpha needle one\n\nbeta needle two\n\ngamma needle three",
  html: "<p>alpha needle one</p><p>beta needle two</p><p>gamma needle three</p>",
};
/** Two occurrences in one line. */
const TWICE: Doc = {
  name: "twice.md",
  text: "filler above\n\nneedle then needle again",
  html: "<p>filler above</p><p>needle then needle again</p>",
};
/** Two paragraphs that say the same thing: only the place tells them apart. */
const TWIN_LINES: Doc = {
  name: "twin-lines.md",
  text: "---\ntitle: demo\n---\n\nneedle again\n\nsome words in between that take a few source characters\n\nneedle again",
  html: "<p>needle again</p><p>some words in between that take a few source characters</p><p>needle again</p>",
};
/** The occurrence chosen is of an HTML comment between the paragraphs: the
 *  page does not show it, and the place of the line says which block is near. */
const HIDDEN: Doc = {
  name: "hidden.md",
  text: "alpha needle one\n\nfiller line for a bit of distance between\n\n<!-- needle inside a comment -->\n\nbeta needle two",
  html: "<p>alpha needle one</p><p>beta needle two</p>",
};
/** The document has no occurrence the page can show. */
const NONE: Doc = {
  name: "none.md",
  text: "<!-- needle hidden -->\n\nnothing here",
  html: "<p>nothing here</p>",
};

let dispose: (() => void) | undefined;
let scrolls: number;
beforeEach(() => {
  localStorage.clear();
  scrolls = 0;
  const count = () => { scrolls += 1; };
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(count);
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(count);
});
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  localStorage.clear();
});

/** Longer than the wait of the bar before it marks the text. */
const settled = async () => {
  await new Promise((resolve) => setTimeout(resolve, 220));
  flush();
};

function show(pane: PaneStore, doc: Doc, rootId: string, mode: EditorMode = "preview") {
  const entry: FSEntry = { name: doc.name, path: doc.name, kind: "file" };
  pane.tabs.loadInActiveTab(entry, rootId);
  flush();
  pane.setSelectedFile(entry);
  pane.setSelectedRootId(rootId);
  pane.setEditorContent(doc.text);
  pane.setSavedContent(doc.text);
  pane.setHtml(doc.html);
  pane.setLoading(false);
  pane.setEditorMode(mode);
  flush();
}

function matchFor(doc: Doc, line: number, column: number, query = "needle"): FileMatch {
  return {
    path: doc.name,
    line_number: line,
    line_text: doc.text.split("\n")[line]!,
    column_start: column,
    column_end: column + query.length,
  };
}

let results: FileMatch[] = [];

/** The shell with the document `docs[0]` of `rootIds[0]` on the screen. */
function mount(docs: Doc[], rootIds: string[], mode: EditorMode = "preview") {
  let state!: ReturnType<typeof createAppState>;
  let modalOpen: Accessor<boolean>;
  let setModal: (open: boolean) => void;
  const loaded: FSEntry[] = [];
  let contentDelay = 0;
  let holdsContent = false;
  let hostSwitches = true;
  let docFor: (entry: FSEntry, rootId: string) => Doc | undefined =
    (entry) => docs.find((doc) => doc.name === entry.name);
  dispose = createRoot((stop) => {
    dispose = stop;
    state = createAppState({
      applyTheme: () => {},
      convertAdoc: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      convertMarkdown: async ({ fileContent }) => ({ html: fileContent, frontmatter: null }),
      getStoredTheme: () => "system",
    });
    [modalOpen, setModal] = createSignal(false);
    return stop;
  });
  const roots: WorkspaceRoot[] = rootIds.map((id, index) => ({
    id,
    name: `root-${index}`,
    collapsed: false,
    entries: docs.map((doc) => ({ name: doc.name, path: doc.name, kind: "file" as const })),
  }));
  for (const root of roots) state.addRoot(root);
  show(state.paneManager.activePane(), docs[0]!, rootIds[0]!, mode);
  render(() => (
    <AppShell
      state={state} showToolbar hasRoot showEditorTabs showNavButtons showSidebar
      toolbarFilePath={null} toolbarRootName=""
      onGoBack={vi.fn()} onGoForward={vi.fn()} onOpenFolder={vi.fn()}
      onLoadFile={(entry, rootId) => {
        loaded.push(entry);
        if (!hostSwitches) return;
        const pane = state.paneManager.activePane();
        pane.tabs.loadInActiveTab(entry, rootId);
        pane.setSelectedFile(entry);
        pane.setSelectedRootId(rootId);
        const doc = docFor(entry, rootId);
        if (!doc) {
          pane.setLoading(false);
          flush();
          return;
        }
        // What tab-actions.ts does while the file is read: `pane.setLoading(true)`.
        pane.setLoading(true);
        const write = () => {
          pane.setEditorContent(doc.text);
          pane.setSavedContent(doc.text);
          pane.setHtml(doc.html);
          pane.setLoading(false);
          flush();
        };
        if (holdsContent) return;
        if (contentDelay > 0) setTimeout(write, contentDelay);
        else write();
      }}
      findInFilesOpen={modalOpen!()}
      findInFilesSearch={async () => results}
      onFindInFilesClose={() => setModal!(false)}
    />
  ));
  flush();
  const pane = () => state.paneManager.activePane();
  return {
    state,
    pane,
    loaded,
    /** The host keeps the document of the next open on its way. */
    holdContent() { holdsContent = true; },
    noHostSwitch() { hostSwitches = false; },
    slowContent(ms: number) { contentDelay = ms; },
    choosesDoc(fn: (entry: FSEntry, rootId: string) => Doc | undefined) { docFor = fn; },
    async showModal(matches: FileMatch[], query = "needle", caseSensitive = false) {
      results = matches;
      setModal!(true);
      let input: HTMLInputElement | null = null;
      await waitFor(() => { input = document.querySelector(".find-in-files-panel input"); expect(input).not.toBeNull(); });
      // The panel keeps the query of the previous opening: type another thing
      // first so the (debounced) search really runs again for the new results.
      fireEvent.input(input!, { target: { value: "\u0000" } });
      fireEvent.input(input!, { target: { value: query } });
      if (caseSensitive) fireEvent.click(input!.closest(".find-in-files-header")!.querySelector("input[type=checkbox]")!);
      flush();
    },
    /** The press on the row of the source line, as the person clicks. Waits for
     *  the row of THAT line: the search is debounced, and the old list of the
     *  previous opening says another line. */
    async chooseRow(lineNumber: number) {
      let row: HTMLElement | undefined;
      await waitFor(() => {
        row = [...document.querySelectorAll<HTMLElement>(".find-in-files-line")]
          .find((el) => el.querySelector(".find-in-files-line-number")?.textContent === String(lineNumber + 1));
        expect(row).toBeDefined();
      });
      fireEvent.mouseDown(row!);
      flush();
    },
  };
}

const paneAt = (index = 0) => document.querySelector<HTMLElement>(`[data-pane-index="${index}"]`)!;
const bar = () => paneAt().querySelector<HTMLElement>(".search-overlay-preview");
const isOpen = (view: ReturnType<typeof mount>) => view.state.previewSearchOpen();
const field = () => bar()!.querySelector("input")!;
const counter = () => bar()!.querySelector(".search-count")!.textContent!.trim();
const pressed = (name: string) =>
  bar()!.querySelector(`button[aria-label="${name}"]`)!.getAttribute("aria-pressed");
const marks = () => Array.from(paneAt().querySelectorAll("mark.search-highlight"), (mark) => mark.textContent);
/** The block with the current result. */
const current = () => paneAt().querySelector("mark.search-active")
  ?.closest("p, li, h1, h2, td, pre, blockquote")?.textContent;

describe("MRK-419 S1: in Preview the chosen result opens the bar with the term", () => {
  it.each([
    ["Markdown", NOTES, 6, 0, "needle in the chosen line"],
    ["AsciiDoc", ADOC, 4, 0, "needle in the chosen line"],
  ])("%s: the bar opens with the term and the occurrence chosen is the current mark", async (_name, doc, line, column, block) => {
    const view = mount([doc], ["/r"]);
    await view.showModal([matchFor(doc, line, column)]);
    scrolls = 0;
    await view.chooseRow(line);
    expect(document.querySelector(".find-in-files-panel")).toBeNull();
    await settled();
    expect(field().value).toBe("needle");
    expect(counter()).toBe("2/2");
    expect(current()).toBe(block);
    expect(scrolls).toBeGreaterThan(0);
  });
});

describe("MRK-419 S2: the occurrence chosen, not the first one", () => {
  it("the same word in many paragraphs: the current mark is in the block of the line chosen", async () => {
    const view = mount([REPEATED], ["/r"]);
    await view.showModal([matchFor(REPEATED, 2, 5)]);
    await view.chooseRow(2);
    await settled();
    expect(marks()).toEqual(["needle", "needle", "needle"]);
    expect(current()).toBe("beta needle two");
  });

  it("two in one line: the current mark is the one of the column", async () => {
    const view = mount([TWICE], ["/r"]);
    await view.showModal([matchFor(TWICE, 2, 12)]);
    await view.chooseRow(2);
    await settled();
    expect(marks()).toEqual(["needle", "needle"]);
    const active = paneAt().querySelector("mark.search-active");
    expect([...paneAt().querySelectorAll("mark.search-highlight")].indexOf(active)).toBe(1);
  });

  it.each<[string, Doc, number, number, number]>([
    ["of a block of code", {
      name: "code.md",
      text: "```ts\nconst a = needle(1);\nconst b = other(2);\nconst c = needle(3);\nconst d = needle(4);\n```",
      html: "<pre><code>const a = needle(1);\nconst b = other(2);\nconst c = needle(3);\nconst d = needle(4);\n</code></pre>",
    }, 3, 10, 1],
    ["of a paragraph written in many lines", {
      name: "wrapped.md",
      text: "The needle opens this text, and\nthen a second needle closes it, with\none last needle for the end.",
      html: "<p>The needle opens this text, and\nthen a second needle closes it, with\none last needle for the end.</p>",
    }, 1, 14, 1],
    ["of a table", {
      name: "table.md",
      text: "| Name | Use |\n| --- | --- |\n| fork | needle |\n| spoon | needle |\n| knife | needle |",
      html: "<table><thead><tr><th>Name</th>\n<th>Use</th></tr></thead><tbody><tr><td>fork</td>\n<td>needle</td>\n</tr><tr><td>spoon</td>\n<td>needle</td>\n</tr><tr><td>knife</td>\n<td>needle</td>\n</tr></tbody></table>",
    }, 3, 10, 1],
    ["beside a link with a long address", {
      name: "link.md",
      text: "A needle first.\n\nSee [the needle guide](https://example.com/a/b/c/d/e/f/g/h) now.\n\nA needle last.\n\n<!-- a long comment that moves the place of the line far from the end -->",
      html: '<p>A needle first.</p>\n<p>See <a href="https://example.com">the needle guide</a> now.</p>\n<p>A needle last.</p>',
    }, 2, 9, 1],
    ["that is a title of one word", {
      name: "title.md",
      text: "<!-- a long comment that moves the place of the line far from the start of the page, more than all of the text there is in it -->\n\n## Needle\n\nThe needle is in the text, and a needle again.",
      html: "<h2>Needle</h2>\n<p>The needle is in the text, and a needle again.</p>",
    }, 2, 3, 0],
  ])("a line %s: the one of the line, not the first of the block", async (_name, doc, line, column, chosen) => {
    const view = mount([doc], ["/r"]);
    await view.showModal([matchFor(doc, line, column)]);
    await view.chooseRow(line);
    await settled();
    const all = [...paneAt().querySelectorAll("mark.search-highlight")];
    expect(all.indexOf(paneAt().querySelector("mark.search-active")!)).toBe(chosen);
  });

  it("two blocks that say the same thing: the current mark is the one nearer to the place of the line", async () => {
    const view = mount([TWIN_LINES], ["/r"]);
    await view.showModal([matchFor(TWIN_LINES, 8, 0)]);
    await view.chooseRow(8);
    await settled();
    expect(marks()).toEqual(["needle", "needle"]);
    const active = paneAt().querySelector("mark.search-active");
    expect([...paneAt().querySelectorAll("mark.search-highlight")].indexOf(active)).toBe(1);
  });
});

describe("MRK-419 S3: the jump waits for the page of that document", () => {
  it("a file that opens now and takes long to be read: the bar comes with the page", async () => {
    const view = mount([NOTES, REPEATED], ["/r"]);
    view.slowContent(60);
    await view.showModal([matchFor(REPEATED, 2, 5)]);
    await view.chooseRow(2);
    // The document entered the tab, but the read has not returned: the page on
    // the screen is still the previous document's, and the bar does not fire
    // there.
    expect(isOpen(view)).toBe(false);
    await settled();
    expect(field().value).toBe("needle");
    expect(current()).toBe("beta needle two");
    expect(marks()).toEqual(["needle", "needle", "needle"]);
  });

  it("the jump only reads the tabs: a write there is refused by Solid, with an error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = mount([NOTES, REPEATED], ["/r"]);
    await view.showModal([matchFor(REPEATED, 2, 5)]);
    await view.chooseRow(2);
    await settled();
    expect(current()).toBe("beta needle two");
    expect(errors.mock.calls.flat().map(String).filter((said) => said.includes("REACTIVE_WRITE_IN_OWNED_SCOPE"))).toEqual([]);
    errors.mockRestore();
  });

  it("another document that comes in between does not pay the jump", async () => {
    const view = mount([NOTES, REPEATED], ["/r"]);
    view.holdContent();
    await view.showModal([matchFor(REPEATED, 2, 5)]);
    await view.chooseRow(2);
    // The person opens another file before the first one is read.
    show(view.pane(), TWICE, "/r");
    await settled();
    expect(isOpen(view)).toBe(false);
    expect(marks()).toEqual([]);
  });

  it("one open in another tab of the pane: activating it takes the jump", async () => {
    const view = mount([NOTES, REPEATED], ["/r"]);
    const tab = view.pane().tabs.openTab({ name: REPEATED.name, path: REPEATED.name, kind: "file" }, "/r");
    view.pane().tabs.pinTab(tab);
    flush();
    await view.showModal([matchFor(REPEATED, 4, 6)]);
    await view.chooseRow(4);
    await settled();
    expect(view.pane().tabs.activeTabId()).toBe(tab);
    expect(field().value).toBe("needle");
    expect(current()).toBe("gamma needle three");
  });

  it("a second result of the same file moves the current mark", async () => {
    const view = mount([REPEATED], ["/r"]);
    await view.showModal([matchFor(REPEATED, 0, 6)]);
    await view.chooseRow(0);
    await settled();
    expect(current()).toBe("alpha needle one");
    await view.showModal([matchFor(REPEATED, 4, 6)]);
    await view.chooseRow(4);
    await settled();
    expect(current()).toBe("gamma needle three");
    expect(counter()).toBe("3/3");
  });

  it("two results chosen one after the other, fast: the last one wins", async () => {
    const view = mount([NOTES, REPEATED], ["/r"]);
    view.slowContent(600);
    await view.showModal([matchFor(REPEATED, 0, 6)]);
    await view.chooseRow(0);
    expect(isOpen(view)).toBe(false);
    // The person changes their mind while the file is still being read: the
    // jump on the way is replaced, not kept.
    await view.showModal([matchFor(REPEATED, 4, 6)]);
    await view.chooseRow(4);
    await new Promise((resolve) => setTimeout(resolve, 900));
    flush();
    expect(field().value).toBe("needle");
    expect(current()).toBe("gamma needle three");
  });
});

describe("MRK-419 S4: an occurrence the page does not show", () => {
  it("goes to the nearest block, with no error, and the bar says what it finds", async () => {
    const view = mount([HIDDEN], ["/r"]);
    await view.showModal([matchFor(HIDDEN, 4, 5)]);
    await view.chooseRow(4);
    await settled();
    expect(field().value).toBe("needle");
    expect(counter()).toBe("2/2");
    // The comment sits after most of the document: the nearest shown block is
    // the paragraph that follows it.
    expect(current()).toBe("beta needle two");
  });

  describe("with none on the page yet", () => {
    const LATE: Doc = {
      name: "late.md",
      text: `needle in a diagram\n\n${"words between them. ".repeat(20)}\n\n<!-- needle hidden -->\n\nneedle in another diagram`,
      html: `<p>one</p><p>${"words between them. ".repeat(20)}</p><p>two</p>`,
    };
    /** The line of the comment is chosen, near the end, and the bar says 0/0. */
    async function choose() {
      const view = mount([LATE], ["/r"]);
      await view.showModal([matchFor(LATE, 4, 5)]);
      await view.chooseRow(4);
      await settled();
      expect(counter()).toBe("0/0");
      return {
        /** The diagrams end, and their text is on the page. */
        async draws(first: string, last: string) {
          view.pane().setHtml(LATE.html.replace("one", first).replace("two", last));
          flush();
          await settled();
          return [counter(), current()];
        },
      };
    }

    it("the place of the line waits for the page that has it", async () => {
      const page = await choose();
      expect(await page.draws("needle in a diagram", "needle in another diagram")).toEqual(["2/2", "needle in another diagram"]);
    });

    it("it does not wait for other words, typed in the bar meanwhile", async () => {
      const page = await choose();
      fireEvent.input(field(), { target: { value: "other" } });
      flush();
      await settled();
      expect(counter()).toBe("0/0");
      expect(await page.draws("the other one", "the other two")).toEqual(["1/2", "the other one"]);
    });
  });

  it("a hidden line that shares one word with a far one does not go to the far one", async () => {
    const doc: Doc = {
      ...HIDDEN,
      text: HIDDEN.text.replace("needle inside a comment", "needle one more idea kept for later"),
      html: HIDDEN.html.replace("</p><p>", "</p>\n<p>"),
    };
    const view = mount([doc], ["/r"]);
    await view.showModal([matchFor(doc, 4, 5)]);
    await view.chooseRow(4);
    await settled();
    // "alpha needle one" has the word after it, and is at the other end.
    expect(current()).toBe("beta needle two");
  });

  it("no occurrence at all: the bar says 0/0 with no error", async () => {
    const view = mount([NONE], ["/r"]);
    await view.showModal([matchFor(NONE, 0, 9)]);
    await view.chooseRow(0);
    await settled();
    expect(field().value).toBe("needle");
    expect([counter(), marks()]).toEqual(["0/0", []]);
  });
});

describe("MRK-419 S5: the options of the search go to the bar", () => {
  const CASE: Doc = { name: "case.md", text: "Needle here\nplain needle there", html: "<p>Needle here</p><p>plain needle there</p>" };

  it("case sensitive on: the bar searches the way the files were searched", async () => {
    const view = mount([CASE], ["/r"]);
    await view.showModal([matchFor(CASE, 0, 0, "Needle")], "Needle", true);
    await view.chooseRow(0);
    await settled();
    expect(pressed("Ignore case")).toBe("false");
    expect(marks()).toEqual(["Needle"]);
    expect(current()).toBe("Needle here");
  });

  it("case sensitive off: the bar ignores the case", async () => {
    const view = mount([CASE], ["/r"]);
    await view.showModal([matchFor(CASE, 0, 0, "Needle")], "Needle", false);
    await view.chooseRow(0);
    await settled();
    expect(pressed("Ignore case")).toBe("true");
    expect(counter()).toBe("1/2");
    expect(current()).toBe("Needle here");
  });

  it("what the person chose for the accents stays, and the current one is the one chosen", async () => {
    const doc: Doc = { name: "accents.md", text: "café first\ncafe second", html: "<p>café first</p><p>cafe second</p>" };
    const view = mount([doc], ["/r"]);
    await view.showModal([matchFor(doc, 1, 0, "cafe")], "cafe");
    await view.chooseRow(1);
    await settled();
    expect(pressed("Ignore accents")).toBe("true");
    expect(counter()).toBe("2/2");
    expect(current()).toBe("cafe second");
  });
});

describe("MRK-419 S6: in Edit and Edit & Preview all stays as today", () => {
  it.each(["edit", "split"] as const)("the bar of the preview does not open in %s, the editor goes to the line", async (mode) => {
    const view = mount([NOTES], ["/r"], mode);
    const pane = view.pane() as PaneStore & { setScrollToLine?: (line: number) => void };
    const lines: number[] = [];
    const scrollToLine = pane.setScrollToLine!;
    pane.setScrollToLine = (line) => { lines.push(line); scrollToLine(line); };
    await view.showModal([matchFor(NOTES, 4, 0)]);
    await view.chooseRow(4);
    await settled();
    expect(isOpen(view)).toBe(false);
    expect(marks()).toEqual([]);
    // What the choice did before MRK-419 and does still: the line of the editor.
    expect(lines).toEqual([4]);
  });
});

describe("MRK-419 S8: a file that is not text on the page", () => {
  const PNG: Doc = { name: "photo.png", text: "", html: "" };

  it("opens as today, with no bar", async () => {
    const view = mount([NOTES, PNG], ["/r"]);
    // What the choice of a non-text file still does today: the editor path,
    // the line of the source, the same setter the pane attaches.
    const pane = view.pane() as PaneStore & { setScrollToLine?: (line: number) => void };
    const lines: number[] = [];
    const scrollToLine = pane.setScrollToLine!;
    pane.setScrollToLine = (line) => { lines.push(line); scrollToLine(line); };
    await view.showModal([{ path: "photo.png", line_number: 0, line_text: "needle in the alt", column_start: 0, column_end: 6 }]);
    await view.chooseRow(0);
    expect(view.loaded).toEqual([{ name: "photo.png", path: "photo.png", kind: "file" }]);
    await settled();
    expect(isOpen(view)).toBe(false);
    expect(marks()).toEqual([]);
    expect(lines).toEqual([0]);
  });
});

describe("MRK-419 S7: the keyboard", () => {
  it("after the choice the focus is on the field of the bar, Enter goes to the next one from the one chosen, Escape closes", async () => {
    const view = mount([REPEATED], ["/r"]);
    await view.showModal([matchFor(REPEATED, 2, 5)]);
    await view.chooseRow(2);
    await settled();
    expect(document.activeElement).toBe(field());
    fireEvent.keyDown(field(), { key: "Enter" });
    flush();
    expect(counter()).toBe("3/3");
    expect(current()).toBe("gamma needle three");
    fireEvent.keyDown(field(), { key: "Escape" });
    flush();
    expect(isOpen(view)).toBe(false);
    expect(marks()).toEqual([]);
  });
});

describe("MRK-419 [identity]: a file with the same name in another folder is another one", () => {
  const A: Doc = { name: "twin.md", text: "mark alpha needle", html: "<p>mark alpha needle</p>" };
  const B: Doc = { name: "twin.md", text: "mark beta needle", html: "<p>mark beta needle</p>" };

  it("the bar and the jump are of the document opened, of the root the result came from", async () => {
    const view = mount([A, B], ["/a", "/b"]);
    view.choosesDoc((_entry, rootId) => rootId === "/b" ? B : A);
    // The person switches the workspace root to /b before searching: the search
    // and the choice are of /b, while the document on the screen is the twin.
    view.pane().setSelectedRootId("/b");
    flush();
    await view.showModal([matchFor(B, 0, 10)]);
    await view.chooseRow(0);
    await settled();
    expect(field().value).toBe("needle");
    expect(current()).toBe("mark beta needle");
  });

  it("a twin on the screen from another root does not pay a jump of the other root", async () => {
    const view = mount([A], ["/a", "/b"]);
    view.noHostSwitch();
    view.pane().setSelectedRootId("/b");
    flush();
    await view.showModal([matchFor(B, 0, 5)]);
    await view.chooseRow(0);
    // The document on the screen stays the twin of /a, and stays so.
    await settled();
    expect(isOpen(view)).toBe(false);
    expect(marks()).toEqual([]);
  });
});
