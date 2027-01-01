import { afterEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createAppState } from "../composables/create-app-state.ts";
import { AppShell } from "./app-shell.tsx";

afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
  localStorage.clear();
});

function mountWith(text: string) {
  let state!: ReturnType<typeof createAppState>;
  const noop = () => {};
  const view = render(() => {
    state = createAppState({
      applyTheme: noop,
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
    return (
      <AppShell
        state={state}
        showToolbar
        hasRoot
        showEditorTabs
        showNavButtons={false}
        showSidebar={false}
        toolbarFilePath="note.md"
        toolbarRootName="vault"
        onGoBack={noop}
        onGoForward={noop}
        onLoadFile={noop}
        onOpenFolder={noop}
      />
    );
  });
  const entry = { kind: "file" as const, name: "note.md", path: "note.md" };
  const pane = state.paneManager.activePane();
  const write = (value: string) => {
    pane.setEditorContent(value);
    pane.setSavedContent(value);
    flush();
  };
  pane.tabs.openTab(entry, "/vault");
  pane.setSelectedFile(entry);
  pane.setSelectedRootId("/vault");
  write(text);
  const label = () => view.container.querySelector(".status-words")?.textContent;
  return { label, write };
}

describe("status bar word count (MRK-139)", () => {
  it.each([
    { locale: "en", one: "1 word", two: "2 words" },
    { locale: "pt-BR", one: "1 palavra", two: "2 palavras" },
    { locale: "es", one: "1 palabra", two: "2 palabras" },
  ] as const)("reads $one and $two in $locale", ({ locale, one, two }) => {
    switchLocale(locale);
    flush();
    const { label, write } = mountWith("hello");
    expect(label()).toBe(one);
    write("hello there");
    expect(label()).toBe(two);
  });

  it("changes at once when the language changes, for one word and for more", () => {
    const { label, write } = mountWith("hello there");
    expect(label()).toBe("2 words");
    switchLocale("pt-BR");
    flush();
    expect(label()).toBe("2 palavras");
    write("hello");
    expect(label()).toBe("1 palavra");
    switchLocale("es");
    flush();
    expect(label()).toBe("1 palabra");
  });

  it("keeps the grouped number and shows nothing for an empty document", () => {
    const { label, write } = mountWith("word ".repeat(1234));
    expect(label()).toBe(`${(1234).toLocaleString()} words`);
    write("");
    expect(label()).toBeUndefined();
  });
});

type Config = Parameters<typeof createAppState>[0];

/** The app with the real converters, and what the person sees of a document. */
function mountDocument(over: Partial<Config> = {}) {
  let state!: ReturnType<typeof createAppState>;
  const noop = () => {};
  const adoc = vi.fn(over.convertAdoc ?? convertAdoc);
  const view = render(() => {
    state = createAppState({ applyTheme: noop, convertMarkdown, getStoredTheme: () => "system", ...over, convertAdoc: adoc });
    return (
      <AppShell
        state={state}
        showToolbar
        hasRoot
        showEditorTabs
        showNavButtons={false}
        showSidebar={false}
        toolbarFilePath="note"
        toolbarRootName="vault"
        onGoBack={noop}
        onGoForward={noop}
        onLoadFile={noop}
        onOpenFolder={noop}
      />
    );
  });
  const read = async () => null;
  const active = () => state.paneManager.activePane();
  /** Opens a file as the loader does: its text and its HTML arrive together. */
  const open = async (path: string, text: string) => {
    const pane = active();
    const entry = { kind: "file" as const, name: path, path };
    pane.tabs.openTab(entry, "/vault");
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("/vault");
    flush();
    const { html, frontmatter } = await state.convert(path, text, read);
    pane.setHtml(html);
    pane.setFrontmatter(frontmatter);
    state.notePreviewed(pane, "/vault", path, text);
    pane.setEditorContent(text);
    pane.setSavedContent(text);
    flush();
  };
  /** What the editor calls on each change. */
  const type = (text: string, pane = active()) => {
    state.debouncedConvert(text, pane.selectedFile()!.path, read, pane);
    flush();
  };
  const settle = async (ms = 400) => {
    await vi.advanceTimersByTimeAsync(ms);
    flush();
  };
  return {
    state, adoc, open, type, settle,
    words: () => view.container.querySelector(".status-words")?.textContent,
    minutes: () => view.container.querySelector(".status-reading-time")?.textContent,
    page: () => view.container.querySelector("iframe")?.getAttribute("srcdoc"),
    article: () => view.container.querySelector("article.doc-body")?.textContent?.trim(),
  };
}

describe("word count of the document (MRK-81, MRK-82)", () => {
  afterEach(() => { vi.useRealTimers(); });

  const NOTE = "---\ntitle: hidden\n---\n# Top title\n\nThree words here.\n\n## Other part\n";
  const GUIDE = "= Top title\n:toc:\n:note: hidden value\n\nThree words here.\n\n== Other part\n\n// a comment\nEnd.\n";

  it.each([
    { path: "note.md", text: NOTE, count: "7 words" },
    { path: "guide.adoc", text: GUIDE, count: "8 words" },
    { path: "page.html", text: "<title>No</title><style>a { b: c }</style><script>let no = 1;</script><p>Three <b>words</b> here.</p>", count: "3 words" },
    { path: "probe.html", text: "# Probe heading\nHello from the probe file.", count: "7 words" },
    // "= One\n:two: three" → One, two, three: "=" and ":" are marks, not words.
    { path: "data.txt", text: "= One\n:two: three", count: "3 words" },
  ])("$path has $count when opened, while an edit waits, after it and after its undo", async ({ path, text, count }) => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open(path, text);
    expect(app.words()).toBe(count);
    const more = path.endsWith(".html") && text.startsWith("<") ? `${text}<p>extra</p>` : `${text}\nextra`;
    app.type(more);
    await app.settle();
    expect(app.words()).toBe(count.replace(/\d+/, (n) => String(Number(n) + 1)));
    app.type(text);
    await app.settle();
    expect(app.words()).toBe(count);
  });

  it("does not show another number while the first conversion runs", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const app = mountDocument({
      convertAdoc: async (opts) => {
        await new Promise<void>((resolve) => { finish = resolve; });
        return convertAdoc(opts);
      },
    });
    await app.open("guide.adoc", "");
    const seen = new Set<string | undefined>();
    app.type(GUIDE);
    seen.add(app.words());
    await app.settle();
    seen.add(app.words());
    finish();
    await app.settle();
    expect(app.words()).toBe("8 words");
    expect(seen).toEqual(new Set([undefined]));
  });

  it("never gives a file that is not AsciiDoc to its converter", async () => {
    vi.useFakeTimers();
    const app = mountDocument();
    for (const path of ["page.html", "page.htm", "data.json"]) {
      await app.open(path, "some text");
      app.type("some other text");
      await app.settle();
      expect(app.words()).toBe("3 words");
    }
    expect(app.adoc).not.toHaveBeenCalled();
    await app.open("guide.adoc", "text");
    expect(app.adoc).toHaveBeenCalledTimes(1);
  });

  it("counts the document of the active pane", async () => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open("note.md", NOTE);
    app.state.paneManager.splitFromActive();
    flush();
    await app.open("page.html", "<p>only two</p>");
    expect(app.words()).toBe("2 words");
    app.state.paneManager.setActivePane(0);
    flush();
    expect(app.words()).toBe("7 words");
  });

  it("counts the source of a document that fails to convert, not the notice", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let broken = true;
    const app = mountDocument({
      convertAdoc: async (opts) => {
        if (broken) throw new Error("no converter");
        return convertAdoc(opts);
      },
    });
    // As the loader leaves a first read whose conversion failed.
    await app.open("guide.adoc", "");
    const pane = app.state.paneManager.activePane();
    pane.setHtml('<div class="error">Error converting file: a very long reason</div>');
    app.state.notePreviewFailed(pane, "/vault", "guide.adoc");
    pane.setEditorContent(":toc:\n\nfour words are here\n");
    flush();
    expect(app.words()).toBe("4 words");
    app.type(":toc:\n\nnow five words are here\n");
    // Also while the edit waits: the notice on screen is not the document.
    expect(app.words()).toBe("5 words");
    await app.settle();
    expect(app.words()).toBe("5 words");
    broken = false;
    app.type(":toc:\n\nnow it is six words long\n");
    await app.settle();
    expect(app.words()).toBe("6 words");
    // The preview keeps the last text that converted; the counter does not.
    broken = true;
    app.type(":toc:\n\nonly three left\n");
    await app.settle();
    expect(app.article()).toBe("now it is six words long");
    expect(app.words()).toBe("3 words");
    vi.restoreAllMocks();
  });

  it("the reading time follows the counter", async () => {
    vi.useFakeTimers();
    const app = mountDocument();
    // 440 words are two minutes. The table of contents would make it three.
    const heading = "h ".repeat(219).trim();
    await app.open("note.md", `# ${heading}\n\n${"w ".repeat(221)}`);
    expect([app.words(), app.minutes()]).toEqual(["440 words", "2 min"]);
  });
});

describe("a document without text has an empty preview (MRK-251)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { path: "guide.adoc", text: "= Title\n\n== Part\n\nold text", empty: "" },
    { path: "guide.adoc", text: "= Title\n\n== Part\n\nold text", empty: " \n\n\t\n" },
    { path: "note.md", text: "# Title\n\n## Part\n\nold text", empty: "" },
    { path: "note.md", text: "# Title\n\n## Part\n\nold text", empty: "\n \n" },
  ])("$path emptied to $empty, and its undo", async ({ path, text, empty }) => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open(path, text);
    await app.settle();
    expect(app.article()).toContain("old text");
    expect(app.state.hasToc()).toBe(true);
    expect(app.words()).toBe("4 words");

    app.type(empty);
    await app.settle();
    expect(app.article()).toBe("");
    expect(app.state.hasToc()).toBe(false);
    expect(app.words()).toBeUndefined();

    app.type(text);
    await app.settle();
    expect(app.article()).toContain("old text");
    expect(app.state.hasToc()).toBe(true);
    expect(app.words()).toBe("4 words");
  });

  it.each(["", " \n"])("page.html emptied to %j, and its undo", async (empty) => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open("page.html", "<p>old text</p>");
    await app.settle();
    expect(app.page()).toBe("<p>old text</p>");
    app.type(empty);
    await app.settle();
    expect(app.page()?.trim()).toBe("");
    expect(app.words()).toBeUndefined();
    app.type("<p>old text</p>");
    await app.settle();
    expect(app.page()).toBe("<p>old text</p>");
    expect(app.words()).toBe("2 words");
  });

  it("does not wait for a conversion of the old text, nor shows it when it ends", async () => {
    vi.useFakeTimers();
    const finish: Array<() => void> = [];
    let slow = false;
    const app = mountDocument({
      convertAdoc: async (opts) => {
        if (slow) await new Promise<void>((resolve) => { finish.push(resolve); });
        return convertAdoc(opts);
      },
    });
    await app.open("guide.adoc", "first text");
    await app.settle();
    slow = true;
    app.type("second text");
    await app.settle();
    expect(finish).toHaveLength(1);
    app.type("");
    await app.settle();
    expect(app.article()).toBe("");
    finish[0]!();
    await app.settle();
    expect(app.article()).toBe("");
    expect(app.words()).toBeUndefined();

    slow = false;
    app.type("third text");
    await app.settle();
    expect(app.article()).toBe("third text");
    expect(app.words()).toBe("2 words");
  });

  it("empties the document that was edited, not the one the pane shows now", async () => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open("guide.adoc", "old text");
    const pane = app.state.paneManager.activePane();
    const edited = pane.tabs.activeTabId()!;
    pane.tabs.pinTab(edited);
    app.type("");
    await app.open("note.md", "another document");
    await app.settle();
    expect(app.article()).toBe("another document");
    expect(app.words()).toBe("2 words");
    expect(pane.tabs.getTab(edited)).toMatchObject({ editorContent: "", html: "" });
  });
});

// MRK-123-5: two panes and one file — the modes and the status line describe
// the pane that holds the focus, and a split takes the focus to its new,
// still empty pane. The note saw the empty pane, not a pane that lost its file.
describe("the chrome follows the focused pane across a split (MRK-123-5)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("the empty pane answers for modes and status line; the file pane brings them back", async () => {
    vi.useFakeTimers();
    const app = mountDocument();
    await app.open("note.md", "---\ntitle: hidden\n---\n# Top title\n\nThree words here.\n\n## Other part\n");
    expect(app.words()).toBe("7 words");

    app.state.paneManager.splitFromActive();
    flush();
    // A split focuses the new pane (create-pane-manager.ts:145).
    expect(app.state.paneManager.activePaneIndex()).toBe(1);
    // With the empty pane focused: no number, every mode off.
    expect(app.words()).toBeUndefined();
    const tabs = () => [...document.querySelectorAll('.toolbar-center [role="tab"]')];
    for (const tab of tabs()) expect(tab.getAttribute("aria-disabled")).toBe("true");

    // The pane with the document answers for the chrome once it has the focus.
    app.state.paneManager.setActivePane(0);
    flush();
    expect(app.words()).toBe("7 words");
    expect(tabs().some((t) => t.getAttribute("aria-disabled") !== "true")).toBe(true);
  });
});
