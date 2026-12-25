// The bar of Keep and Undo of an edit under review, in the real editor (MRK-93).
import { cleanup, render } from "@solidjs/testing-library";
import { EditorView } from "@codemirror/view";
import { switchLocale } from "@markdraw/i18n/solid";
import { createSignal, flush, type ComponentProps } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "./editor.tsx";

type EditorProps = ComponentProps<typeof Editor>;
type Api = Parameters<NonNullable<EditorProps["onReady"]>>[0];

const noop = () => {};
const doc = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");

beforeEach(() => {
  // happy-dom fires selectionchange inside a CodeMirror update when the editor has the focus.
  vi.spyOn(EditorView.prototype, "focus").mockImplementation(noop);
});
afterEach(() => {
  cleanup();
  switchLocale("en");
  flush();
  vi.restoreAllMocks();
});

function mount() {
  const [changed, setChanged] = createSignal<Partial<EditorProps>>({});
  let api: Api | undefined;
  render(() => (
    <Editor
      content={doc}
      darkMode={changed().darkMode ?? false}
      findTrigger={0}
      indentMode="spaces"
      indentSize={2}
      redoTrigger={0}
      searchOpen={false}
      showInvisibles={changed().showInvisibles ?? false}
      showLineNumbers={changed().showLineNumbers ?? true}
      syncScrollActive={false}
      syncScrollTargetRatio={null}
      syncScrollTargetVersion={0}
      undoTrigger={changed().undoTrigger ?? 0}
      wrapText={changed().wrapText ?? true}
      scrollToLine={changed().scrollToLine ?? null}
      scrollToLineVersion={changed().scrollToLineVersion ?? 0}
      onReady={(ready) => { api = ready; }}
      onChange={noop}
      onHistoryStateChange={noop}
      onScrollRatioChange={noop}
      onSearchOpenChange={noop}
    />
  ));
  flush();
  expect(api!.proposeDiff("line 3\n", "LINE\n").ok).toBe(true);
  expect(bar()).toEqual(["Undo", "Keep"]);
  return (next: Partial<EditorProps>) => {
    setChanged((before) => ({ ...before, ...next }));
    flush();
  };
}
const bar = () => [...document.querySelectorAll(".cm-ai-diff-btn")].map((b) => b.textContent!.replace(/ \(.*/, ""));
const speak = (locale: "en" | "pt-BR" | "es") => {
  switchLocale(locale);
  flush();
};

describe("an edit under review", () => {
  it.each<[string, Partial<EditorProps>]>([
    ["the wrap", { wrapText: false }],
    ["the theme", { darkMode: true }],
    ["the line numbers", { showLineNumbers: false }],
    ["the invisibles", { showInvisibles: true }],
    ["undo", { undoTrigger: 1 }],
  ])("the bar follows the language after a change of %s", (_name, change) => {
    const set = mount();
    set(change);
    speak("pt-BR");
    expect(bar()).toEqual(["Desfazer", "Manter"]);
  });

  it("the bar comes back, in the language of the moment, when the person goes to another heading and returns", () => {
    const set = mount();
    set({ scrollToLine: 1900, scrollToLineVersion: 1 });
    expect(bar()).toEqual([]);
    speak("pt-BR");
    set({ scrollToLine: 3, scrollToLineVersion: 2 });
    expect(bar()).toEqual(["Desfazer", "Manter"]);
    // The bar made on the way back follows the language too.
    speak("es");
    expect(bar()).toEqual(["Deshacer", "Mantener"]);
  });
});
