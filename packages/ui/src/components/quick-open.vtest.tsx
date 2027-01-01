import { flush, createComponent, createRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import type { IndexedFile } from "@markdraw/core/file-index.ts";
import type { FSEntry, WorkspaceRoot } from "@markdraw/core/types.ts";
import { QuickOpen } from "./quick-open.tsx";
import { AppShell } from "./app-shell.tsx";
import { createAppState } from "../composables/create-app-state.ts";

// QuickOpen mounts its content via <Portal> (default target: document.body),
// so the rendered nodes live OUTSIDE the container that `render()` returns.
// All queries below go through `screen` which scans the whole document.
afterEach(cleanup);

function f(rootId: string, rootName: string, path: string): IndexedFile {
  const slash = path.lastIndexOf("/");
  return {
    rootId,
    rootName,
    path,
    name: slash >= 0 ? path.slice(slash + 1) : path,
    parentDir: slash >= 0 ? path.slice(0, slash) : "",
  };
}

const FILES: IndexedFile[] = [
  f("r1", "alpha", "README.md"),
  f("r1", "alpha", "src/app.tsx"),
  f("r1", "alpha", "src/components/button.tsx"),
  f("r2", "beta", "README.md"),
];

describe("QuickOpen", () => {
  it("renders input + result list when open", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(screen.getByPlaceholderText(/Type a file name/i)).not.toBeNull();
    expect(screen.getAllByRole("option").length).toBe(FILES.length);
  });

  it("renders nothing when open=false", () => {
    render(() => (
      <QuickOpen open={false} files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(screen.queryByPlaceholderText(/Type a file name/i)).toBeNull();
  });

  it("clamps the active row to the last visible option when filtering narrows the list", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    for (let i = 0; i < 3; i += 1) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      flush();
    }
    fireEvent.input(input, { target: { value: "button" } });
    flush();

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
  });

  it("typing a query narrows the visible options", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "button" } });
    flush();
    const options = screen.getAllByRole("option");
    expect(options.length).toBe(1);
    expect(options[0]?.textContent).toContain("button.tsx");
  });

  it("Enter on the active row dispatches onSelect with the matched file", () => {
    const onSelect = vi.fn();
    render(() => (
      <QuickOpen open files={FILES} onSelect={onSelect} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "button" } });
    flush();
    fireEvent.keyDown(input, { key: "Enter" });
    flush();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]?.name).toBe("button.tsx");
  });

  it("ArrowDown moves the active row, Enter then picks the new active", () => {
    const onSelect = vi.fn();
    render(() => (
      <QuickOpen open files={FILES} onSelect={onSelect} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.keyDown(input, { key: "ArrowDown" });
    flush();
    fireEvent.keyDown(input, { key: "Enter" });
    flush();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]).toEqual(FILES[1]);
  });

  it("Escape dispatches onClose without onSelect", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(() => (
      <QuickOpen open files={FILES} onSelect={onSelect} onClose={onClose} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    flush();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("two roots with the same basename — meta line disambiguates by rootName", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    const readmeOptions = screen.getAllByRole("option").filter((el) =>
      el.textContent?.includes("README.md"),
    );
    expect(readmeOptions.length).toBe(2);
    const meta = readmeOptions.map((el) => el.textContent ?? "");
    expect(meta.some((t) => t.includes("alpha"))).toBe(true);
    expect(meta.some((t) => t.includes("beta"))).toBe(true);
  });

  it("clicking a row dispatches onSelect with that file", () => {
    const onSelect = vi.fn();
    render(() => (
      <QuickOpen open files={FILES} onSelect={onSelect} onClose={() => {}} />
    ));
    const buttonRow = screen.getAllByRole("option").find((el) =>
      el.textContent?.includes("button.tsx"),
    )!;
    fireEvent.mouseDown(buttonRow);
    flush();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]?.name).toBe("button.tsx");
  });

  it("empty workspace renders the 'No files in workspace' empty state", () => {
    render(() => (
      <QuickOpen open files={[]} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(screen.getByText(/No files in workspace/i)).not.toBeNull();
  });

  it("query that matches nothing renders the 'No matches' empty state", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "xyzzy" } });
    flush();
    expect(screen.getByText(/No matches/i)).not.toBeNull();
  });

  it("query and active row PERSIST across an open→close→open cycle", async () => {
    // Domain rule: closing the palette is "minimize", not "reset". The
    // user expects to come back to their previous filter — matches
    // VS Code's Cmd+P behavior. Mutation captured: re-introducing the
    // unconditional reset (`setQuery("")`) on `open=true` would empty
    // the input on the second render.
    const { createSignal } = await import("solid-js");
    const [open, setOpen] = createSignal(true);
    render(() => (
      <QuickOpen open={open()} files={FILES} onSelect={() => {}} onClose={() => setOpen(false)} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "button" } });
    flush();
    expect(screen.getAllByRole("option")).toHaveLength(1);

    setOpen(false);
    flush();
    setOpen(true);
    flush();

    const inputAgain = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    expect(inputAgain.value).toBe("button");
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("X button clears the query and restores the full list", () => {
    const { baseElement } = render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "button" } });
    flush();
    expect(screen.getAllByRole("option")).toHaveLength(1);

    const clearBtn = baseElement.querySelector<HTMLButtonElement>(".quick-open-clear");
    expect(clearBtn).not.toBeNull();
    fireEvent.mouseDown(clearBtn!);
    flush();

    expect(input.value).toBe("");
    expect(screen.getAllByRole("option").length).toBe(FILES.length);
  });

  it("X button is hidden when the query is empty", () => {
    const { baseElement } = render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(baseElement.querySelector(".quick-open-clear")).toBeNull();
  });

  it("coalesces contiguous match positions into a single <mark> — no per-char fragmentation", () => {
    // Regression: prior version emitted one <mark> per matched position, so
    // typing the prefix of a basename produced N adjacent <mark> elements
    // and the inline boundary spacing made it look like "m e t r i c".
    // Hovering a row also wasn't enough — the fix must hold without focus.
    const file = f("r1", "alpha", "metrics.tsx");
    render(() => (
      <QuickOpen open files={[file]} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "metric" } });
    flush();

    const row = screen.getByRole("option");
    const marks = row.querySelectorAll("mark.quick-open-hit");
    // 6 contiguous chars must collapse to exactly one <mark>, not six.
    expect(marks.length).toBe(1);
    expect(marks[0]?.textContent).toBe("metric");
  });
});

// MRK-95 (QO0): a row matched through its path must not repeat the file name
// in its meta suffix — every row shows the folder alone, whatever matched.
describe("Quick Open row meta stays folder-only on a path match (MRK-95)", () => {
  const FILES = [
    f("r1", "alpha", "partials/intro.adoc"),
    f("r1", "alpha", "src/guide.adoc"),
  ];

  function metaOf(name: string): Element {
    const row = screen.getAllByRole("option").find((el) =>
      el.querySelector(".quick-open-row-name")?.textContent === name,
    )!;
    const meta = row.querySelector(".quick-open-row-meta");
    expect(meta).not.toBeNull();
    return meta!;
  }

  it("the meta suffix of every row is the folder alone, with the matched folder letters marked", () => {
    render(() => (
      <QuickOpen open files={FILES} onSelect={() => {}} onClose={() => {}} />
    ));
    // Control: with no query the suffix is already folder-only.
    expect(metaOf("intro.adoc").textContent).toBe("alpha·partials");

    const input = screen.getByPlaceholderText(/Type a file name/i) as HTMLInputElement;
    // "s" hits both paths (partials, src) and neither basename.
    fireEvent.input(input, { target: { value: "s" } });
    flush();

    // Obligation: the suffix never repeats the basename, whatever row or match.
    expect(metaOf("intro.adoc").textContent).toBe("alpha·partials");
    expect(metaOf("guide.adoc").textContent).toBe("alpha·src");
    // One piece in the row, which puts a space between its pieces.
    expect(metaOf("intro.adoc").children).toHaveLength(3);
    // The letters that matched in the folder stay marked.
    const introMarks = metaOf("intro.adoc").querySelectorAll("mark.quick-open-hit");
    expect(introMarks).toHaveLength(1);
    expect(introMarks[0]?.textContent).toBe("s");
    const guideMarks = metaOf("guide.adoc").querySelectorAll("mark.quick-open-hit");
    expect(guideMarks).toHaveLength(1);
    expect(guideMarks[0]?.textContent).toBe("s");
  });

  it("a name with its accents apart has the whole letter marked", () => {
    render(() => (
      <QuickOpen open files={[f("r1", "alpha", "cafe\u0301/intro.adoc"), f("r1", "alpha", "src/pa\u0303o.md")]} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Type a file name/i);
    const marked = (query: string) => {
      fireEvent.input(input, { target: { value: query } });
      flush();
      return [...document.querySelectorAll("mark.quick-open-hit")].map((mark) => mark.textContent);
    };
    expect(marked("\u00e9")).toEqual(["\u00e9"]);
    expect(marked("\u00e3o.md")).toEqual(["\u00e3o.md"]);
  });
});

// MRK-96 (Q5): the Quick Open file source honours the tree's "Show All
// Files" preference — with it off, only the file types the tree shows are
// listed (bugbash QO4). These mount the real AppShell so the test walks the
// production path state → quickOpenFiles memo → <QuickOpen files>.
describe("QuickOpen file source honours Show All Files (MRK-96)", () => {
  function makeState(): ReturnType<typeof createAppState> {
    return createAppState({
      applyTheme: () => {},
      convertAdoc: async () => ({ html: "", frontmatter: null }),
      convertMarkdown: async () => ({ html: "", frontmatter: null }),
      getStoredTheme: () => "system",
    });
  }

  function mixedRoot(): WorkspaceRoot {
    const entries: FSEntry[] = [
      { kind: "file", name: "guide.adoc", path: "guide.adoc" },
      { kind: "file", name: "scene.excalidraw", path: "scene.excalidraw" },
      {
        kind: "directory",
        name: "media",
        path: "media",
        children: [{ kind: "file", name: "sample.png", path: "media/sample.png" }],
      },
    ];
    return { id: "r1", name: "vault", collapsed: false, entries };
  }

  // Solid 2 scope rules: createAppState's cleanup-returning effects need an
  // owner (createRoot provides one), but signal WRITES (addRoot, pref
  // toggles) must happen outside any owned scope's execution. So the state
  // is born in a throwaway root and mutated from the test body.
  function mountShell(
    mutate?: (state: ReturnType<typeof createAppState>) => void,
    hasRoot = true,
  ): ReturnType<typeof createAppState> {
    let state!: ReturnType<typeof createAppState>;
    createRoot(() => {
      state = makeState();
    });
    mutate?.(state);
    render(() =>
      createComponent(AppShell, {
        state, showToolbar: false, showWindowControls: false, windowFrameToolbar: true,
        hasRoot, showEditorTabs: true, showNavButtons: false, showSidebar: false,
        toolbarFilePath: null, toolbarRootName: "", onGoBack: vi.fn(), onGoForward: vi.fn(),
        onLoadFile: vi.fn(), onOpenFolder: vi.fn(),
        quickOpenOpen: true,
      }),
    );
    return state;
  }

  function optionTexts(): string[] {
    return screen.getAllByRole("option").map((el) => el.textContent ?? "");
  }

  it("first render with the pref on lists every file type, nested ones included", () => {
    mountShell((s) => {
      s.addRoot(mixedRoot());
      s.setShowAllFiles(true);
    });
    flush();

    const texts = optionTexts();
    expect(texts.some((t) => t.includes("guide.adoc"))).toBe(true);
    expect(texts.some((t) => t.includes("scene.excalidraw"))).toBe(true);
    expect(texts.some((t) => t.includes("sample.png"))).toBe(true);
  });

  it("first render with the pref off lists only the types the tree shows", () => {
    mountShell((s) => {
      s.addRoot(mixedRoot());
      s.setShowAllFiles(false);
    });
    flush();

    const texts = optionTexts();
    // Documents and excalidraw/html stay; images and other kinds go.
    expect(texts.some((t) => t.includes("guide.adoc"))).toBe(true);
    expect(texts.some((t) => t.includes("scene.excalidraw"))).toBe(true);
    expect(texts.some((t) => t.includes("sample.png"))).toBe(false);
  });

  it("toggling the pref while the overlay is open updates the list both ways", () => {
    const state = mountShell((s) => {
      s.addRoot(mixedRoot());
      s.setShowAllFiles(true);
    });
    flush();
    expect(optionTexts().some((t) => t.includes("sample.png"))).toBe(true);

    state.setShowAllFiles(false);
    flush();
    expect(optionTexts().some((t) => t.includes("sample.png"))).toBe(false);
    expect(optionTexts().some((t) => t.includes("guide.adoc"))).toBe(true);

    state.setShowAllFiles(true);
    flush();
    expect(optionTexts().some((t) => t.includes("sample.png"))).toBe(true);
  });

  it("empty case: no roots and the overlay open asks for a folder", () => {
    mountShell(undefined, false);
    flush();
    expect(screen.getByText("Open a folder to search its files.")).not.toBeNull();
    expect(screen.queryByText(/No files in workspace/i)).toBeNull();
  });

  it("empty case: an open folder with no files renders 'No files in workspace'", () => {
    mountShell((s) => s.addRoot({ ...mixedRoot(), entries: [] }));
    flush();
    expect(screen.getByText(/No files in workspace/i)).not.toBeNull();
    expect(screen.queryByText("Open a folder to search its files.")).toBeNull();
  });
});
