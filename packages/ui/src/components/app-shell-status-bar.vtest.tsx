import { afterEach, describe, expect, it } from "vitest";
import { flush } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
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
