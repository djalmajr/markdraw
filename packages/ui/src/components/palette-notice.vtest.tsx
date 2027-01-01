import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import type { IndexedFile } from "@markdraw/core/file-index.ts";
import { CommandPalette } from "./command-palette.tsx";
import { QuickOpen } from "./quick-open.tsx";
import { SymbolPalette } from "./symbol-palette.tsx";
import { WorkspaceSymbolPalette } from "./workspace-symbol-palette.tsx";

afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
});

const readme = (rootId: string, rootName: string): IndexedFile =>
  ({ rootId, rootName, path: "README.md", name: "README.md", parentDir: "" });

describe("a search with nothing to look in", () => {
  it.each([
    ["en", "Open a folder to search its files.", "Open Folder"],
    ["pt-BR", "Abra uma pasta para buscar nos arquivos dela.", "Abrir pasta"],
    ["es", "Abre una carpeta para buscar en sus archivos.", "Abrir carpeta"],
  ] as const)("with no folder it says so in %s, and its button opens one", (locale, text, label) => {
    switchLocale(locale);
    flush();
    const onOpenFolder = vi.fn();
    render(() => <QuickOpen open noFolder files={[]} onOpenFolder={onOpenFolder} onSelect={() => {}} onClose={() => {}} />);
    expect(screen.getByText(text)).not.toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["en", "Open a document to see its symbols."],
    ["pt-BR", "Abra um documento para ver os símbolos dele."],
    ["es", "Abre un documento para ver sus símbolos."],
  ] as const)("with no document the symbols say so in %s, with no button", (locale, text) => {
    switchLocale(locale);
    flush();
    render(() => <SymbolPalette open noDocument headings={[]} onSelect={() => {}} onClose={() => {}} />);
    expect(screen.getByText(text)).not.toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});

describe("the recent files in Quick Open", () => {
  it("keep their order for a query too", () => {
    render(() => (
      <QuickOpen
        open
        files={[readme("r1", "alpha"), readme("r2", "beta")]}
        recents={new Set(["r2::README.md", "r1::README.md"])}
        onSelect={() => {}}
        onClose={() => {}}
      />
    ));
    fireEvent.input(screen.getByRole("combobox"), { target: { value: "readme" } });
    flush();
    expect(screen.getAllByRole("option").map((el) => el.textContent)).toEqual(["README.mdbeta", "README.mdalpha"]);
  });
});

describe("a space around the words of a search (MRK-421)", () => {
  const [first, second] = ["The guide", "Other notes"].map((text, line) => ({ level: 1, line, text }));
  const at = { rootId: "r1", rootName: "alpha", path: "a.md", fileName: "a.md" };
  const nothing = () => {};
  const file = (name: string): IndexedFile => ({ rootId: "r1", rootName: "alpha", path: name, name, parentDir: "" });

  it.each([
    ["Quick Open", () => <QuickOpen open files={[file("the-guide.md"), file("other.md")]} onSelect={nothing} onClose={nothing} />],
    ["the headings", () => <SymbolPalette open headings={[first!, second!]} onSelect={nothing} onClose={nothing} />],
    ["the symbols", () => <WorkspaceSymbolPalette open symbols={[{ ...at, heading: first! }, { ...at, heading: second! }]} onSelect={nothing} onClose={nothing} />],
    ["the commands", () => (
      <CommandPalette
        open
        commands={[{ id: "a", group: "Help", title: "The guide", run: nothing }, { id: "b", group: "Help", title: "Other", run: nothing }]}
        onClose={nothing}
      />
    )],
  ])("changes nothing in %s, not even what is marked", (_name, palette) => {
    render(palette);
    const field = screen.getByRole<HTMLInputElement>("combobox");
    const rows = (value: string) => {
      fireEvent.input(field, { target: { value } });
      flush();
      return screen.queryAllByRole("option").map((row) => row.innerHTML);
    };
    const all = rows("");
    const found = rows("guide");
    expect([all.length, found.length]).toEqual([2, 1]);
    for (const value of [" guide", "guide ", "  guide\t"]) expect(rows(value)).toEqual(found);
    // The field keeps what was typed: the next word comes after the space.
    expect(field.value).toBe("  guide\t");
    expect(rows("  ")).toEqual(all);
  });
});
