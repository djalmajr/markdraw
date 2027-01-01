import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import { FindInFiles, type FileMatch } from "./find-in-files.tsx";

afterEach(cleanup);

const SAMPLE_MATCHES: FileMatch[] = [
  { path: "src/a.ts", line_number: 4, line_text: "  needle here", column_start: 2, column_end: 8 },
  { path: "src/a.ts", line_number: 9, line_text: "another needle", column_start: 8, column_end: 14 },
  { path: "src/b.ts", line_number: 0, line_text: "needle at start", column_start: 0, column_end: 6 },
];

function makeSearch(matches: FileMatch[] = SAMPLE_MATCHES) {
  return vi.fn().mockResolvedValue(matches);
}

describe("FindInFiles", () => {
  it("renders nothing when open=false", () => {
    render(() => (
      <FindInFiles open={false} rootId="r1" search={makeSearch()} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not search until the user types — empty state shows no results", () => {
    const search = makeSearch();
    render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(search).not.toHaveBeenCalled();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("calls the search callback with the typed query (after debounce)", async () => {
    const search = makeSearch();
    render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();

    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    expect(search).toHaveBeenCalledWith("r1", "needle", { caseSensitive: false });
  });

  it("groups results by file path", async () => {
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();

    await waitFor(() => expect(screen.getByText("src/a.ts")).not.toBeNull());
    expect(screen.getByText("src/b.ts")).not.toBeNull();
    // 3 result rows in total.
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  it("Tab goes round inside the panel: the page behind is not reached", async () => {
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    const panel = input.closest(".find-in-files-panel")!;
    const last = panel.querySelectorAll<HTMLElement>("input")[1]!;
    input.focus();
    // Stepping between the stops is left to the browser; at the edges the
    // panel goes round inside itself.
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(input);
    // A press on an empty place of the panel leaves the focus on nothing.
    input.blur();
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("leaves the Enter and Escape of an input method to the word, and takes the next Enter (MRK-245)", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={onSelect} onClose={onClose} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "かな" } });
    flush();
    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Process", keyCode: 229 });
    flush();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("Enter on the active row calls onSelect with the rootId/path/line tuple", async () => {
    const onSelect = vi.fn();
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={onSelect} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();

    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
    fireEvent.keyDown(input, { key: "Enter" });
    flush();

    expect(onSelect).toHaveBeenCalledTimes(1);
    // The occurrence context (query, options, column, line text) travels with
    // the choice so a document shown in Preview can search it (MRK-419).
    expect(onSelect.mock.calls[0]![0]).toEqual({
      rootId: "r1",
      path: "src/a.ts",
      line: 4,
      column: 2,
      lineText: "  needle here",
      query: "needle",
      caseSensitive: false,
    });
  });

  it("ArrowDown moves selection through ALL matches across files", async () => {
    const onSelect = vi.fn();
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={onSelect} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getAllByRole("option").length).toBe(3));

    fireEvent.keyDown(input, { key: "ArrowDown" });
    flush();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    flush();
    // We're now on the third match — which is in src/b.ts.
    fireEvent.keyDown(input, { key: "Enter" });
    flush();
    expect(onSelect.mock.calls[0]![0]).toEqual({
      rootId: "r1",
      path: "src/b.ts",
      line: 0,
      column: 0,
      lineText: "needle at start",
      query: "needle",
      caseSensitive: false,
    });
  });

  it("Escape closes without firing onSelect", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={onSelect} onClose={onClose} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("toggling case sensitive forwards the option through to the search call", async () => {
    const search = makeSearch();
    const { baseElement } = render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const checkbox = baseElement.querySelector<HTMLInputElement>(
      ".find-in-files-option input[type='checkbox']",
    )!;
    fireEvent.click(checkbox);
    flush();

    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();

    await waitFor(() =>
      expect(search).toHaveBeenCalledWith("r1", "needle", { caseSensitive: true }),
    );
  });

  it("renders the matched substring inside a <mark> for highlighting", async () => {
    const { baseElement } = render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() =>
      expect(baseElement.querySelectorAll("mark.quick-open-hit").length).toBe(3),
    );
  });

  it("renders the empty-result state when the search returns no matches", async () => {
    const search = vi.fn().mockResolvedValue([]);
    render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getByText(/No matches/i)).not.toBeNull());
  });

  it("renders an error state when the search rejects", async () => {
    const search = vi.fn().mockRejectedValue(new Error("workspace gone"));
    render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getByText(/workspace gone/i)).not.toBeNull());
  });

  it("query and results PERSIST across an open→close→open cycle on the same root", async () => {
    // Domain rule: closing the modal is "minimize", not "reset". The user
    // expects to come back to their previous search. Mutation captured:
    // restoring the unconditional reset (`setQuery(""); setResults([])`)
    // on open would empty the input on the second render.
    const search = makeSearch();
    const { unmount } = render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input1 = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input1, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));

    // Re-mount the same component (Solid recreates state on remount, so
    // we need to test the open=false → open=true path WITHOUT remount).
    // We use the rerender pattern: keep the same component instance and
    // toggle `open` via a parent signal.
    unmount();

    // True controlled-toggle test.
    const { createSignal } = await import("solid-js");
    const [open, setOpen] = createSignal(true);
    render(() => (
      <FindInFiles open={open()} rootId="r1" search={search} onSelect={() => {}} onClose={() => setOpen(false)} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "another" } });
    flush();
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith("r1", "another", { caseSensitive: false }),
    );

    // Close and reopen.
    setOpen(false);
    flush();
    setOpen(true);
    flush();

    // Query and results must still be there.
    const inputAgain = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    expect(inputAgain.value).toBe("another");
    expect(screen.getAllByRole("option").length).toBeGreaterThan(0);
  });

  it("query and results CLEAR when the rootId changes (different workspace)", async () => {
    // Different roots → different result spaces. Persisting an "src/foo"
    // query into a workspace that doesn't contain that path would render
    // stale results from the previous root.
    const search = makeSearch();
    const { createSignal } = await import("solid-js");
    const [rootId, setRootId] = createSignal("r1");
    render(() => (
      <FindInFiles open rootId={rootId()} search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));

    setRootId("r2");
    flush();

    // Switching root resets the input and the result list.
    expect((screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement).value).toBe("");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("clicking the X button clears the query, the results, and any error", async () => {
    const search = makeSearch();
    const { baseElement } = render(() => (
      <FindInFiles open rootId="r1" search={search} onSelect={() => {}} onClose={() => {}} />
    ));
    const input = screen.getByPlaceholderText(/Search in files/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "needle" } });
    flush();
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));

    const clearBtn = baseElement.querySelector<HTMLButtonElement>(".find-in-files-clear");
    expect(clearBtn).not.toBeNull();
    fireEvent.mouseDown(clearBtn!);
    flush();

    expect(input.value).toBe("");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it.each([
    ["en", "1 match in 1 file", "2 matches in 1 file", "3 matches in 2 files"],
    ["pt-BR", "1 ocorrência em 1 arquivo", "2 ocorrências em 1 arquivo", "3 ocorrências em 2 arquivos"],
    ["es", "1 coincidencia en 1 archivo", "2 coincidencias en 1 archivo", "3 coincidencias en 2 archivos"],
  ] as const)("counts in singular and plural: %s", async (locale, ...summaries) => {
    switchLocale(locale);
    try {
      for (const [i, summary] of summaries.entries()) {
        render(() => (
          <FindInFiles open rootId="r1" search={makeSearch(SAMPLE_MATCHES.slice(0, i + 1))} onSelect={() => {}} onClose={() => {}} />
        ));
        fireEvent.input(screen.getByRole("textbox"), { target: { value: "needle" } });
        flush();
        await waitFor(() => expect(document.querySelector(".find-in-files-status")?.textContent).toBe(summary));
        cleanup();
      }
    } finally {
      switchLocale("en");
    }
  });

  it("the X button is hidden when the query is empty", () => {
    const { baseElement } = render(() => (
      <FindInFiles open rootId="r1" search={makeSearch()} onSelect={() => {}} onClose={() => {}} />
    ));
    expect(baseElement.querySelector(".find-in-files-clear")).toBeNull();
  });
});
