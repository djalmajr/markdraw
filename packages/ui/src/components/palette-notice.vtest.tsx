import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { switchLocale } from "@markdraw/i18n/solid";
import type { IndexedFile } from "@markdraw/core/file-index.ts";
import { QuickOpen } from "./quick-open.tsx";
import { SymbolPalette } from "./symbol-palette.tsx";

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
