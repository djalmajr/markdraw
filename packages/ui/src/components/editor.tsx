import { createEffect, createSignal, onSettled, untrack } from "solid-js";
import { Annotation, Compartment, EditorState, type Extension, type Text, Transaction } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  MatchDecorator,
  type ViewUpdate,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import { defaultKeymap, history, historyField, historyKeymap, isolateHistory, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { languages as knownLanguages } from "@codemirror/language-data";
import {
  LanguageDescription,
  bracketMatching,
  defaultHighlightStyle,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { isAdocFile, isMdFile } from "@markdraw/core/utils.ts";
import {
  decodePreviewImageDrag,
  formatImageText,
  IMAGE_DRAG_TYPE,
  imageAddressForDrop,
  imageDocumentKind,
} from "../lib/image-drag.ts";
import { closestInApp } from "../lib/app-elements.ts";
import { isInputMethodKey } from "../lib/input-method.ts";
import { onEscapeLeft } from "./selection-popover.tsx";
import { asciidoc } from "../lib/adoc-language.ts";

/** The markdown language config used for .md/.adoc buffers (and as the
 *  fallback for unknown extensions): fence info strings resolve against the
 *  community registry — ~150 languages by name/alias, parser lazy-loaded. */
function markdownLanguage() {
  return markdown({ codeLanguages: knownLanguages });
}
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { findTextMatches, SearchOverlay } from "./search-overlay.tsx";
import { createSearchState, nearestResult, type SearchOptions, type SearchState } from "../composables/create-search-state.ts";
import type { EditorHistory, EditorHistoryEntry } from "../composables/create-editor-history-store.ts";
import { textChanges } from "../lib/text-changes.ts";
import {
  aiDiffCount,
  aiDiffField,
  clearAiDiffs,
  keepAllAiDiffs,
  keepAiDiff,
  nearestAiDiffId,
  proposeAiDiff,
  undoAiDiff,
} from "./editor-diff.ts";

/**
 * Marks a CodeMirror dispatch as "content swapped from outside" —
 * i.e. the parent component replaced `props.content` (file load,
 * undo-after-load, programmatic refresh). The `updateListener`
 * checks this annotation before firing `onChange`, because the
 * downstream "first keystroke pins the preview tab" rule treats
 * any onChange as a user edit. Without the annotation, opening a
 * file would instantly promote its preview tab to pinned the same
 * tick its content lands.
 */
const externalContentSwap = Annotation.define<true>();

/** Marks an edit the host made for the person (`replaceDocument`): it is an edit,
 *  but nobody typed in this pane. */
const hostEdit = Annotation.define<true>();
/** Marks a step of the search: it selects the result, and the person did not. */
const searchStep = Annotation.define<true>();

/** The state fields `EditorState.toJSON`/`fromJSON` carry across a document
 *  save/restore (MRK-126): the undo history travels with the document it was
 *  recorded on — a history is only valid against that document, so text,
 *  selection and history serialize as one unit. */
const HISTORY_JSON_FIELDS = { history: historyField };

type IndentMode = "tabs" | "spaces";

interface SearchMatch {
  from: number;
  to: number;
}

interface EditorProps {
  /** The saved text of the document: the lineage its undo history is checked
   *  against, and the document itself when `buffer` is omitted. */
  content: string;
  /** The text the document really holds, unsaved edits included. It is what
   *  the view shows (MRK-161): with only the saved text, a tab whose edits did
   *  not go through this view opened without them, and the next keystroke
   *  published the older text over the buffer. */
  buffer?: string;
  darkMode: boolean;
  /** Name of the open file — picks the syntax highlighting language by
   *  extension (md/adoc → markdown with fence languages; anything else is
   *  resolved against the language-data registry, parser lazy-loaded).
   *  Omitted/unknown → markdown, the historical default. */
  fileName?: string;
  findTrigger: number;
  indentMode: IndentMode;
  indentSize: number;
  redoTrigger: number;
  searchOpen: boolean;
  showInvisibles: boolean;
  showLineNumbers: boolean;
  syncScrollActive: boolean;
  syncScrollTargetRatio: number | null;
  syncScrollTargetVersion: number;
  /** Set this and bump `scrollToLineVersion` to scroll the editor to a
   *  specific 0-indexed line. Used by the Go-to-Symbol palette. */
  scrollToLine?: number | null;
  scrollToLineVersion?: number;
  undoTrigger: number;
  wrapText: boolean;
  /** `byHost`: the host replaced the text (`EditorApi.replaceDocument`). */
  onChange: (value: string, byHost?: boolean) => void;
  onHistoryStateChange: (historyState: { canRedo: boolean; canUndo: boolean }) => void;
  onScrollRatioChange: (ratio: number) => void;
  onSearchOpenChange: (open: boolean) => void;
  /** What the find bar looks for, kept by the pane. */
  search?: SearchState;
  /** Hands the host an imperative handle once the view is created (DJA-13/14):
   *  read the selection/cursor, anchor the inline overlay, and apply AI edits.
   *  New pattern (not the prop-driven scrollToLine) — kept narrow on purpose. */
  onReady?: (api: EditorApi) => void;
  /** Per-tab undo history (MRK-126): the pane-bound handle of the host's
   *  document store. With it, the view saves its document's serialized state
   *  under `documentKey` when the key changes or the view unmounts, and
   *  restores the saved state when the key changes back to a document whose
   *  saved content still matches (`lineage`). Omitted → every whole-document
   *  change behaves exactly as before: the MRK-75 swap, tagged out of the
   *  undo history. */
  history?: EditorHistory;
  /** The tab id whose document the view should hold — the history key
   *  (pane identity comes from the host's pane-bound `history` handle). Read
   *  only as the key to save under / restore from; the document text itself
   *  still comes from `buffer` / `content`. */
  documentKey?: string | null;
  /** Fired when the selection changes: a non-empty selection (with screen
   *  coords for anchoring a popover) or `null` when it collapses. Only emitted
   *  when a consumer is wired, so the listener stays cheap otherwise. */
  onSelectionPopover?: (
    info: { from: number; to: number; text: string; left: number; bottom: number } | null,
  ) => void;
  /** The document's path from its open folder, and that folder's id. A
   *  drop of an image from another document is written as the relative
   *  path only when both are given and the folder is the same open one;
   *  without them, such a drop writes nothing. */
  documentPath?: string | null;
  documentRootId?: string | null;
}

/** Imperative editor handle for the AI surfaces (DJA-13/14). `replaceRange`
 *  applies a USER edit (fires `onChange` → reconvert/preview), so it must NOT
 *  use the `externalContentSwap` annotation. */
export interface EditorApi {
  /** Current selection + its text, or null when the view is gone. */
  getSelection(): { from: number; to: number; text: string } | null;
  /** Replace [from,to) with `insert` and place the cursor after it. */
  replaceRange(from: number, to: number, insert: string): void;
  /** Viewport coords of a document offset, for anchoring the inline overlay. */
  coordsAtPos(pos: number): { left: number; top: number; bottom: number } | null;
  /** The current cursor offset (selection head). */
  getCursorOffset(): number;
  /** Leaves only the caret, where the selection ended. */
  clearSelection(): void;
  focus(): void;
  /** Apply an AI-proposed edit (`find → replace`, first match) optimistically and
   *  overlay a Cursor-style inline diff the user can Keep/Undo. Returns a
   *  model-visible status (e.g. "not found"). */
  proposeDiff(find: string, replace: string): { ok: boolean; message: string };
  /** Whether any inline AI diff is awaiting Keep/Undo. */
  hasPendingDiffs(): boolean;
  /** Keep the diff at/nearest the cursor (drop its decorations, keep the text). */
  keepNearestDiff(): void;
  /** Undo the diff at/nearest the cursor (restore the original text). */
  undoNearestDiff(): void;
  /** Keep every pending diff in one step. */
  keepAllDiffs(): void;
  /** Hand the document the view currently holds to its history key — but
   *  only when that key is the one the view holds (MRK-126 stage 2): a
   *  rekey site flushes before the tab's id changes, because the active
   *  tab's history lives in the live view until a key change or an unmount
   *  saves it, and a save under a dead key would be refused. */
  flushHistory(expectedKey: string): void;
  /** Whether the view is on the page and holds the document of this tab. */
  holdsDocument(key: string): boolean;
  /** Give the document another text as ONE edit: Undo brings the old one back,
   *  and `onChange` tells the host. */
  replaceDocument(text: string): void;
}

class VisibleWhitespaceWidget extends WidgetType {
  constructor(private readonly char: string) {
    super();
  }

  eq(other: VisibleWhitespaceWidget): boolean {
    return other.char === this.char;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.char === "\t" ? "cm-visible-tab" : "cm-visible-space";
    span.textContent = this.char === "\t" ? "→" : "·";
    return span;
  }
}

const visibleWhitespaceMatcher = new MatchDecorator({
  regexp: /[ \t]/g,
  decoration: (match) => Decoration.replace({ widget: new VisibleWhitespaceWidget(match[0]!) }),
});

const visibleWhitespace = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = visibleWhitespaceMatcher.createDeco(view);
    }

    update(update: ViewUpdate) {
      this.decorations = visibleWhitespaceMatcher.updateDeco(update, this.decorations);
    }
  },
  {
    decorations: (value) => value.decorations,
  },
);

const EDITOR_HISTORY_MIN_DEPTH = 100;

/** Whether the document already is `text`. CodeMirror stores line breaks as
 *  `\n`, so a CRLF file is compared by its lines. */
function sameText(doc: Text, text: string): boolean {
  return doc.toString() === (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);
}

export function Editor(props: EditorProps) {
  const ownSearch = createSearchState();
  const search = () => props.search ?? ownSearch;
  const [matchCount, setMatchCount] = createSignal(0);
  const [currentMatchIndex, setCurrentMatchIndex] = createSignal(0);

  let containerRef: HTMLDivElement | undefined;
  let scopeRef: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  let lastFindTrigger = untrack(() => props.findTrigger);
  let lastRedoTrigger = untrack(() => props.redoTrigger);
  let lastSearchOpen = untrack(() => props.searchOpen);
  // Only a real `props.content` change may replace the document. Search
  // state is read as a snapshot in the apply phase, never as a trigger.
  let lastAppliedExternalContent: string | undefined;
  // The key whose document the view actually holds (MRK-126): set when a
  // state is installed — at mount, by a content swap or by a restore — never
  // on a bare key change. The outgoing save goes under THIS key, not under
  // the live `props.documentKey`, which a close/switch in the same flush has
  // already moved to the next document.
  let installedKey: string | undefined;
  let lastSyncScrollTargetVersion = untrack(() => props.syncScrollTargetVersion);
  let lastScrollToLineVersion = untrack(() => props.scrollToLineVersion ?? 0);
  let lastUndoTrigger = untrack(() => props.undoTrigger);
  let matches: SearchMatch[] = [];
  let searchRefreshQueued = false;
  let lastSearched: { query: string; options: SearchOptions } | undefined;
  let suppressScrollCallback = false;
  let popoverShown = false;

  const themeCompartment = new Compartment();
  const languageCompartment = new Compartment();
  const lineNumbersCompartment = new Compartment();

  // Highlighting language resolved from the file's extension. md/adoc keep
  // the markdown config; other files resolve against the language-data
  // registry (parser lazy-loaded — the generation guard drops a load that
  // lands after the user already switched files); no match → plain text
  // (markdown headings/emphasis would be false positives in a .txt/.log).
  let languageGeneration = 0;
  function syncLanguage(name: string | undefined): void {
    const generation = ++languageGeneration;
    const apply = (extension: Extension): void => {
      if (generation !== languageGeneration || !view) return;
      view.dispatch({ effects: languageCompartment.reconfigure(extension) });
    };
    const lower = name?.toLowerCase() ?? "";
    // Markdown goes through OUR config (registry-backed fences), not the
    // registry's bare markdown entry; no name keeps the historical default.
    if (!name || isMdFile(lower)) {
      apply(markdownLanguage());
      return;
    }
    // AsciiDoc gets the hand-rolled stream highlighter — no grammar exists in
    // the registry, and the markdown parser misses every adoc construct.
    if (isAdocFile(lower)) {
      apply(asciidoc());
      return;
    }
    const desc = LanguageDescription.matchFilename(knownLanguages, name);
    if (!desc) {
      apply([]);
      return;
    }
    void desc.load().then(
      (support) => apply(support),
      () => apply([]),
    );
  }

  createEffect(
    () => props.fileName,
    (name) => syncLanguage(name),
    { defer: true },
  );
  const invisiblesCompartment = new Compartment();
  const indentCompartment = new Compartment();
  const wrapCompartment = new Compartment();
  const searchHighlightCompartment = new Compartment();

  const darkTheme = EditorView.theme({
    "&": {
      backgroundColor: "hsl(235 21% 13%)",
      color: "hsl(226 64% 88%)",
    },
    ".cm-gutters": {
      backgroundColor: "hsl(234 20% 15%)",
      color: "hsl(229 21% 57%)",
      borderRight: "1px solid hsl(233 16% 22%)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "hsl(var(--primary) / 0.15)",
    },
    ".cm-activeLine": {
      backgroundColor: "hsl(var(--primary) / 0.1)",
    },
    ".cm-cursor": {
      borderLeftColor: "hsl(226 64% 88%)",
    },
    ".cm-content::selection, .cm-content *::selection": {
      backgroundColor: "hsl(var(--primary) / 0.45) !important",
    },
    ".cm-visible-space, .cm-visible-tab": {
      color: "hsl(229 21% 57% / 0.8)",
      pointerEvents: "none",
    },
    ".cm-search-match": {
      backgroundColor: "hsl(188 52% 24% / 0.45)",
      borderRadius: "2px",
    },
    ".cm-search-match-active": {
      backgroundColor: "hsl(188 52% 24% / 0.65)",
      outline: "1px solid hsl(188 72% 55% / 0.8)",
    },
  }, { dark: true });

  const lightTheme = EditorView.theme({
    "&": {
      backgroundColor: "hsl(0 0% 100%)",
      color: "hsl(240 10% 3.9%)",
    },
    ".cm-gutters": {
      backgroundColor: "hsl(220 14% 96%)",
      color: "hsl(220 9% 46%)",
      borderRight: "1px solid hsl(220 13% 91%)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "hsl(var(--primary) / 0.15)",
    },
    ".cm-activeLine": {
      backgroundColor: "hsl(var(--primary) / 0.1)",
    },
    ".cm-content::selection, .cm-content *::selection": {
      backgroundColor: "hsl(var(--primary) / 0.3) !important",
    },
    ".cm-visible-space, .cm-visible-tab": {
      color: "hsl(220 9% 46% / 0.75)",
      pointerEvents: "none",
    },
    ".cm-search-match": {
      backgroundColor: "hsl(188 65% 86% / 0.55)",
      borderRadius: "2px",
    },
    ".cm-search-match-active": {
      backgroundColor: "hsl(188 65% 76% / 0.8)",
      outline: "1px solid hsl(186 80% 40% / 0.7)",
    },
  });

  function buildSearchHighlightExtension(activeIndex: number) {
    if (matches.length === 0) return [];
    const ranges = matches.map((match, index) =>
      Decoration.mark({ class: index === activeIndex ? "cm-search-match cm-search-match-active" : "cm-search-match" })
        .range(match.from, match.to),
    );
    return EditorView.decorations.of(Decoration.set(ranges, true));
  }

  function updateSearchHighlights(activeIndex: number) {
    if (!view) return;
    view.dispatch({
      effects: searchHighlightCompartment.reconfigure(buildSearchHighlightExtension(activeIndex)),
    });
  }

  function setActiveMatch(index: number, scroll: boolean) {
    if (matches.length === 0) return;
    setCurrentMatchIndex(index);
    untrack(search).place = { key: installedKey ?? null, offset: matches[index]!.from };
    updateSearchHighlights(index);
    if (scroll) applyMatch(index);
  }

  function applyMatch(index: number) {
    if (!view || matches.length === 0) return;
    const target = matches[index];
    if (!target) return;
    view.dispatch({
      annotations: searchStep.of(true),
      selection: { anchor: target.from, head: target.to },
      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
    });
  }

  /** The current result stays the nearest to its place in the same document;
   *  without a place, or in another document, it is the first one. */
  function recomputeMatches(query: string, options: SearchOptions) {
    if (!view || !query) {
      matches = [];
      setMatchCount(0);
      setCurrentMatchIndex(0);
      updateSearchHighlights(0);
      return;
    }

    const doc = view.state.doc.toString();
    matches = findTextMatches(doc, query, options);
    setMatchCount(matches.length);

    if (matches.length === 0) {
      setCurrentMatchIndex(0);
      updateSearchHighlights(0);
      return;
    }

    const place = untrack(search).place;
    const index = place && place.key === (installedKey ?? null)
      ? nearestResult(matches.map((match) => match.from), place.offset)
      : 0;
    setActiveMatch(index, false);
  }

  function openFind() {
    props.onSearchOpenChange(true);
  }

  function closeFind() {
    props.onSearchOpenChange(false);
    matches = [];
    setMatchCount(0);
    setCurrentMatchIndex(0);
    updateSearchHighlights(0);
    view?.focus();
  }

  function goNextMatch() {
    if (matches.length === 0) return;
    const next = (currentMatchIndex() + 1) % matches.length;
    setActiveMatch(next, true);
  }

  function goPrevMatch() {
    if (matches.length === 0) return;
    const prev = (currentMatchIndex() - 1 + matches.length) % matches.length;
    setActiveMatch(prev, true);
  }

  function handleSearchChange(query: string, options: SearchOptions) {
    // The bar says it when it comes with its pane too: only another term or
    // other options go back to the first result.
    if (lastSearched && (lastSearched.query !== query || lastSearched.options !== options)) {
      untrack(search).place = null;
    }
    lastSearched = { query, options };
    recomputeMatches(query, options);
  }

  function emitHistoryState(state: EditorState) {
    props.onHistoryStateChange({
      canRedo: redoDepth(state) > 0,
      canUndo: undoDepth(state) > 0,
    });
  }

  function computeScrollRatio(scrollTop: number, scrollHeight: number, clientHeight: number): number {
    const maxScrollTop = scrollHeight - clientHeight;
    if (maxScrollTop <= 0) return 0;
    const ratio = scrollTop / maxScrollTop;
    return Math.max(0, Math.min(1, ratio));
  }

  /** The view's extension set — built once per state install (mount, content
   *  swap, MRK-126 restore) so a restored state carries the same compartments
   *  a freshly mounted one would. */
  function buildExtensions(): Extension[] {
    return [
      lineNumbersCompartment.of(props.showLineNumbers ? lineNumbers() : []),
      history({ minDepth: EDITOR_HISTORY_MIN_DEPTH }),
      bracketMatching(),
      highlightActiveLine(),
      syntaxHighlighting(defaultHighlightStyle),
      languageCompartment.of(markdownLanguage()),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      invisiblesCompartment.of(props.showInvisibles ? visibleWhitespace : []),
      indentCompartment.of([
        EditorState.tabSize.of(props.indentSize),
        indentUnit.of(props.indentMode === "tabs" ? "\t" : " ".repeat(props.indentSize)),
      ]),
      themeCompartment.of(props.darkMode ? darkTheme : lightTheme),
      wrapCompartment.of(props.wrapText ? EditorView.lineWrapping : []),
      searchHighlightCompartment.of([]),
      aiDiffField,
      EditorView.updateListener.of((update) => {
        emitHistoryState(update.state);
        // Selection popover (Add to chat / Quick Edit). Lazy: only when wired,
        // and only on a real selection change.
        if (props.onSelectionPopover && update.selectionSet) {
          const sel = update.state.selection.main;
          const text = sel.empty ? "" : update.state.doc.sliceString(sel.from, sel.to);
          const coords = sel.empty ? null : update.view.coordsAtPos(sel.to);
          const isStep = update.transactions.some((t) => t.annotation(searchStep));
          const info = !sel.empty && !isStep && text.trim() && coords
            ? { from: sel.from, to: sel.to, text, left: coords.left, bottom: coords.bottom }
            : null;
          popoverShown = info !== null;
          props.onSelectionPopover(info);
        } else if (update.docChanged) {
          // Changed from outside, on the disk or by the host: the button is about
          // text that is not there, or not in the same lines.
          leaveSelection();
        }
        if (update.docChanged) {
          // Skip onChange when the doc swap came from the parent
          // setting `props.content` (file load, etc.). Otherwise
          // the pin-on-edit rule in pane-view treats every file
          // open as the user's first keystroke.
          const isExternalSwap = update.transactions.some((t) =>
            t.annotation(externalContentSwap),
          );
          if (!isExternalSwap) {
            const text = update.state.doc.toString();
            if (update.transactions.some((t) => t.annotation(hostEdit))) props.onChange(text, true);
            else props.onChange(text);
          }
          const place = untrack(search).place;
          if (place) {
            untrack(search).place = isExternalSwap ? null : { ...place, offset: update.changes.mapPos(place.offset) };
          }
          // CodeMirror forbids dispatching another update inside its listener.
          // Defer the search refresh and read the latest query once it runs.
          if (!searchRefreshQueued) {
            searchRefreshQueued = true;
            queueMicrotask(() => {
              searchRefreshQueued = false;
              if (!view) return;
              refreshSearch();
            });
          }
        }
      }),
      // An image dragged from the preview is written as the document has
      // it, in the language of this document. Without the preview's type
      // the drop is left to CodeMirror: text, links and files from outside.
      EditorView.domEventHandlers({
        dragover: (event) => {
          if (!event.dataTransfer?.types.includes(IMAGE_DRAG_TYPE)) return false;
          event.preventDefault();
          return true;
        },
        drop: (event, view) => {
          const dataTransfer = event.dataTransfer;
          if (!dataTransfer?.types.includes(IMAGE_DRAG_TYPE)) return false;
          event.preventDefault();
          const payload = decodePreviewImageDrag(dataTransfer.getData(IMAGE_DRAG_TYPE));
          if (!payload || view.state.readOnly) return true;
          const kind = imageDocumentKind(props.fileName);
          const address = imageAddressForDrop(payload, {
            kind,
            fileName: props.fileName,
            documentPath: props.documentPath,
            documentRootId: props.documentRootId,
            documentKey: props.documentKey,
            docText: view.state.doc.toString(),
          });
          if (address === null) return true;
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false)
            ?? view.state.selection.main.head;
          const line = view.state.doc.lineAt(pos);
          // In AsciiDoc the block form is only an image with nothing but empty lines
          // around it; next to a text, or in it, the image is a part of the text.
          const isEmpty = (n: number) => n < 1 || n > view.state.doc.lines || view.state.doc.line(n).length === 0;
          const isAlone = [line.number - 1, line.number, line.number + 1].every(isEmpty);
          const insert = formatImageText(kind, address, payload.alt, isAlone ? "block" : "inline");
          // One change, one undo step, and the cursor after the image.
          view.dispatch({
            changes: { from: pos, to: pos, insert },
            selection: { anchor: pos + insert.length },
            userEvent: "input.drop",
          });
          view.focus();
          return true;
        },
      }),
    ];
  }

  /** Rebuild a saved document (text, selection, undo history) from its
   *  serialized state. Corrupt or foreign JSON yields undefined — a saved
   *  history is never applied to text it was not recorded on; the caller
   *  drops the entry and starts fresh. */
  function restoreState(entry: EditorHistoryEntry): EditorState | undefined {
    try {
      return EditorState.fromJSON(entry.json, { extensions: buildExtensions() }, HISTORY_JSON_FIELDS);
    } catch {
      return undefined;
    }
  }

  /** The saved state of `key`'s document, when it still is that document: its
   *  lineage matches the saved content and its text is the one the tab holds.
   *  Any other entry (the content changed while the view was away — disk
   *  wins —, the buffer was replaced by another version of the file, or the
   *  payload is corrupt) is dropped: a history is never applied to text it was
   *  not recorded on, and there is no undo into the older text. */
  function takeSavedState(key: string | undefined, content: string, text: string): EditorState | undefined {
    const store = untrack(() => props.history);
    const entry = key !== undefined ? store?.load(key) : undefined;
    if (!entry || key === undefined) return undefined;
    const restored = entry.lineage === content ? restoreState(entry) : undefined;
    // Without `buffer` the host cannot say what the tab holds: the entry does.
    if (restored && (untrack(() => props.buffer) === undefined || sameText(restored.doc, text))) return restored;
    store?.drop(key);
    return undefined;
  }

  /** Record what the view was just given. */
  function noteInstalled(key: string | undefined, content: string): void {
    installedKey = key;
    lastAppliedExternalContent = content;
  }

  /** Hand the live view's document to its history key (MRK-126). Under
   *  `installedKey` — the key whose document the view actually holds — never
   *  the live `props.documentKey`, which a close/switch in the same flush has
   *  already moved on. No-op on an unwired editor. */
  function saveLiveHistory(): void {
    untrack(() => {
      const key = installedKey;
      const store = props.history;
      if (!view || key === undefined || !store) return;
      store.save(key, {
        lineage: lastAppliedExternalContent ?? "",
        json: view.state.toJSON(HISTORY_JSON_FIELDS),
      });
    });
  }

  /** Re-run an open find against the document that just landed (mount, edit,
   *  swap or restore). Snapshot: opening/finding/changing options must never become
   *  a document-swap trigger and clobber unsaved edits. */
  function refreshSearch(): void {
    const { open, query, options } = untrack(() => ({
      open: props.searchOpen, query: search().query(), options: search().options(),
    }));
    if (open && query) recomputeMatches(query, options);
  }

  onSettled(() => {
    if (!containerRef) return;

    // The key whose document this view is about to hold (MRK-126): when the
    // store holds this tab's own document — its buffer, which may legitimately
    // differ from `content` while an edit is unsaved, with its history — it is
    // installed back. Otherwise the document starts on the text the tab holds,
    // with an empty history.
    const mountKey = untrack(() => props.documentKey ?? undefined);
    const text = props.buffer ?? props.content;
    const state = takeSavedState(mountKey, props.content, text)
      ?? EditorState.create({ doc: text, extensions: buildExtensions() });

    view = new EditorView({ state, parent: containerRef });
    noteInstalled(mountKey, props.content);
    emitHistoryState(state);
    // The bar came first, when there was no text to look in.
    refreshSearch();
    // The compartment's initial value is markdown; a non-document file opened
    // directly (the fileName effect is deferred) still needs its language.
    syncLanguage(props.fileName);

    props.onReady?.({
      getSelection: () => {
        if (!view) return null;
        const sel = view.state.selection.main;
        return {
          from: sel.from,
          to: sel.to,
          text: view.state.doc.sliceString(sel.from, sel.to),
        };
      },
      replaceRange: (from, to, insert) => {
        // User edit (not externalContentSwap) so onChange fires and the
        // preview reconverts.
        view?.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
        });
      },
      coordsAtPos: (pos) => {
        const c = view?.coordsAtPos(pos);
        return c ? { left: c.left, top: c.top, bottom: c.bottom } : null;
      },
      getCursorOffset: () => view?.state.selection.main.head ?? 0,
      clearSelection: () => view?.dispatch({ selection: { anchor: view.state.selection.main.head } }),
      focus: () => view?.focus(),
      flushHistory: (expectedKey) => {
        // Only the document the view actually holds — a save never goes
        // under a key whose document the view does not hold (stage 1).
        if (installedKey === expectedKey) saveLiveHistory();
      },
      holdsDocument: (key) => view !== undefined && installedKey === key,
      replaceDocument: (text) => {
        if (!view) return;
        const old = view.state.doc.toString();
        // Only what differs, so the caret and the scroll stay in the rest.
        const shortest = Math.min(old.length, text.length);
        let from = 0;
        while (from < shortest && old[from] === text[from]) from += 1;
        let tail = 0;
        while (tail < shortest - from && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
        if (from + tail === old.length && old.length === text.length) return;
        view.dispatch({
          changes: { from, to: old.length - tail, insert: text.slice(from, text.length - tail) },
          // Not joined with what was typed before it, nor with what comes after.
          annotations: [isolateHistory.of("full"), hostEdit.of(true)],
          // A pending AI diff belongs to the text that leaves.
          effects: clearAiDiffs.of(null),
        });
      },
      proposeDiff: (find, replace) =>
        view
          ? proposeAiDiff(view, find, replace)
          : { ok: false, message: "No active editor is available to apply the edit." },
      hasPendingDiffs: () => (view ? aiDiffCount(view.state) > 0 : false),
      keepNearestDiff: () => {
        if (!view) return;
        const id = nearestAiDiffId(view.state);
        if (id) keepAiDiff(view, id);
      },
      undoNearestDiff: () => {
        if (!view) return;
        const id = nearestAiDiffId(view.state);
        if (id) undoAiDiff(view, id);
      },
      keepAllDiffs: () => {
        if (view) keepAllAiDiffs(view);
      },
    });

    const scrollEl = view.scrollDOM;
    let scrollRaf = 0;
    const onScroll = () => {
      if (suppressScrollCallback || !props.syncScrollActive) return;
      cancelAnimationFrame(scrollRaf);
      scrollRaf = requestAnimationFrame(() => {
        props.onScrollRatioChange(computeScrollRatio(scrollEl.scrollTop, scrollEl.scrollHeight, scrollEl.clientHeight));
      });
    };

    scrollEl.addEventListener("scroll", onScroll, { passive: true });

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isInputMethodKey(e)) return;

      const active = document.activeElement as HTMLElement | null;
      // The keys are of THIS pane's editor, not of any pane that has one
      // (MRK-73): the panel of this component, and the bar it shows.
      const ownPanel = scopeRef ? closestInApp(scopeRef, ".editor-panel") : null;
      const inEditorPanel = view?.hasFocus === true || (!!ownPanel && !!active && ownPanel.contains(active));

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && (view?.hasFocus || inEditorPanel)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        props.onSearchOpenChange(!props.searchOpen);
        return;
      }

      if (!props.searchOpen) return;
      if (!inEditorPanel) return;

      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.shiftKey) {
          goPrevMatch();
        } else {
          goNextMatch();
        }
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    const stopEscape = onEscapeLeft((e) => {
      const ownPanel = scopeRef ? closestInApp(scopeRef, ".editor-panel") : null;
      if (!props.searchOpen || !ownPanel || !ownPanel.contains(document.activeElement)) return;
      e.preventDefault();
      closeFind();
    });
    return () => {
      // The view's document history goes out under the key the view actually
      // held (MRK-126) — before the view is destroyed.
      saveLiveHistory();
      leaveSelection();
      cancelAnimationFrame(scrollRaf);
      scrollEl.removeEventListener("scroll", onScroll);
      window.removeEventListener("keydown", onWindowKeyDown);
      stopEscape();
      view?.destroy();
      view = undefined;
    };
  });

  /** Give the document the text that came from outside (not a user edit). The
   *  same document of a tab changes only where the text is another (the other
   *  pane, or another program, saved it): the person can still undo what they
   *  wrote here, and the caret stays (MRK-420). Without a key it may be the text
   *  of another file, and nothing of the one before is left to undo. */
  function swapDocument(text: string, key: string | undefined): void {
    if (!view) return;
    const changes = key === undefined
      ? { from: 0, to: view.state.doc.length, insert: text }
      : textChanges(view.state.doc.toString(), text.replace(/\r\n?/g, "\n"));
    view.dispatch({
      changes,
      // Tag the dispatch so updateListener can skip onChange —
      // this is a content swap from the parent, not a user edit.
      // Keep it out of the undo history too (MRK-75): a file/tab swap
      // is not an edit. Recorded, it lights up Undo on a pristine
      // document whose first press swaps another file's text in —
      // which autosave then persists across files.
      annotations: [externalContentSwap.of(true), Transaction.addToHistory.of(false)],
      // A pending AI diff belongs to the old document — drop it on swap.
      effects: clearAiDiffs.of(null),
    });
  }

  /** The selected text leaves the view, alone or with its document. */
  function leaveSelection(): void {
    if (popoverShown) props.onSelectionPopover?.(null);
    popoverShown = false;
  }

  /** Install a whole state. setState, not a dispatch: the install is not a
   *  change OF this document, so no onChange fires and the swap annotations
   *  never come into play. It skips the updateListener and resets the
   *  compartments, so the toolbar and the language are synced here. */
  function installState(state: EditorState): void {
    if (!view) return;
    leaveSelection();
    view.setState(state);
    emitHistoryState(view.state);
    syncLanguage(untrack(() => props.fileName));
  }

  // The document this view holds: `props.content` / `props.buffer` swaps
  // (MRK-75: tagged out of the undo history) and `props.documentKey` changes
  // (MRK-126: the outgoing document's history is saved under the key the view
  // actually holds, and the incoming document's is restored when its lineage
  // still matches). ONE effect, so the outgoing save always reads the outgoing
  // lineage before the incoming content is applied — the order the signal
  // writes of a tab switch arrive in is not the Editor's choice.
  createEffect(
    () => ({ content: props.content, buffer: props.buffer, key: props.documentKey }),
    ({ content, buffer, key }) => {
      if (!view) return;
      const text = buffer ?? content;
      const nextKey = key ?? undefined;
      if (nextKey !== installedKey) {
        saveLiveHistory();
        const restored = takeSavedState(nextKey, content, text);
        // No restorable entry for the new key: the view must still end up
        // holding the NEW key's document, in a fresh state even when its text
        // equals the current document's (MRK-126 review F1: the equal-content
        // early return left `installedKey` on the outgoing key). The outgoing
        // document — buffer and history — was saved under its own key above
        // and leaves the view whole: mapped through a swap, the undo of a
        // deletion would write the outgoing file's text into this one.
        installState(restored ?? EditorState.create({
          doc: text,
          // With identical text the outgoing selection is valid here and the
          // caret stays where the user left it (MRK-126 stage 1 review 2 F1).
          selection: sameText(view.state.doc, text) ? view.state.selection : undefined,
          extensions: buildExtensions(),
        }));
        noteInstalled(nextKey, content);
        refreshSearch();
        return;
      }

      // Without `buffer`, the document may hold unsaved edits the host never
      // reported here: only a real change of the content replaces it.
      if (buffer === undefined && content === lastAppliedExternalContent) return;
      lastAppliedExternalContent = content;
      // The user's own typing coming back, or a save that ended: the view
      // already holds the text.
      if (sameText(view.state.doc, text)) return;
      if (text !== content) {
        // Somebody else wrote unsaved text into this document (the collapse
        // moves the closing pane's version into this tab, MRK-161). It brings
        // its own undo steps or none: the steps of the text it replaces would
        // rebuild pieces of that text inside this one.
        installState(takeSavedState(nextKey, content, text)
          ?? EditorState.create({ doc: text, extensions: buildExtensions() }));
      } else {
        swapDocument(text, nextKey);
      }
      refreshSearch();
    },
  );

  createEffect(
    () => props.searchOpen,
    (open) => {
      if (!open) {
        matches = [];
        setMatchCount(0);
        setCurrentMatchIndex(0);
        updateSearchHighlights(0);
        untrack(search).place = null;
      }

      if (lastSearchOpen && !open) {
        queueMicrotask(() => view?.focus());
      }
      lastSearchOpen = open;
    },
  );

  createEffect(
    () => props.wrapText,
    (wrapText) => {
      if (!view) return;
      view.dispatch({
        effects: wrapCompartment.reconfigure(wrapText ? EditorView.lineWrapping : []),
      });
    },
  );

  createEffect(
    () => props.darkMode,
    (darkMode) => {
      if (!view) return;
      view.dispatch({
        effects: themeCompartment.reconfigure(darkMode ? darkTheme : lightTheme),
      });
    },
  );

  createEffect(
    () => props.showLineNumbers,
    (showLineNumbers) => {
      if (!view) return;
      view.dispatch({
        effects: lineNumbersCompartment.reconfigure(showLineNumbers ? lineNumbers() : []),
      });
    },
  );

  createEffect(
    () => props.showInvisibles,
    (showInvisibles) => {
      if (!view) return;
      view.dispatch({
        effects: invisiblesCompartment.reconfigure(showInvisibles ? visibleWhitespace : []),
      });
    },
  );

  createEffect(
    () => ({ mode: props.indentMode, size: props.indentSize }),
    ({ mode, size }) => {
      if (!view) return;
      view.dispatch({
        effects: indentCompartment.reconfigure([
          EditorState.tabSize.of(size),
          indentUnit.of(mode === "tabs" ? "\t" : " ".repeat(size)),
        ]),
      });
    },
  );

  createEffect(
    () => props.findTrigger,
    (trigger) => {
      if (trigger === lastFindTrigger) return;
      lastFindTrigger = trigger;
      openFind();
    },
  );

  createEffect(
    () => ({
      version: props.syncScrollTargetVersion,
      active: props.syncScrollActive,
      ratio: props.syncScrollTargetRatio,
    }),
    ({ version, active, ratio }) => {
      if (version === lastSyncScrollTargetVersion) return;
      lastSyncScrollTargetVersion = version;

      if (!view || !active || ratio === null) return;

      const scrollEl = view.scrollDOM;
      const maxScrollTop = scrollEl.scrollHeight - scrollEl.clientHeight;
      const targetTop = maxScrollTop <= 0 ? 0 : Math.max(0, Math.min(1, ratio)) * maxScrollTop;

      suppressScrollCallback = true;
      scrollEl.scrollTop = targetTop;
      requestAnimationFrame(() => {
        suppressScrollCallback = false;
      });
    },
  );

  createEffect(
    () => props.undoTrigger,
    (trigger) => {
      if (trigger === lastUndoTrigger) return;
      lastUndoTrigger = trigger;
      if (!view) return;
      undo(view);
      emitHistoryState(view.state);
      view.focus();
    },
  );

  // Go-to-Symbol scroll: caller bumps `scrollToLineVersion` with the
  // 0-indexed line set in `scrollToLine`. We dispatch a CodeMirror
  // selection + scrollIntoView so the line is centered AND focused.
  createEffect(
    () => ({ version: props.scrollToLineVersion ?? 0, line: props.scrollToLine ?? null }),
    ({ version, line: lineIndex }) => {
      if (version === lastScrollToLineVersion) return;
      lastScrollToLineVersion = version;
      if (!view || lineIndex === null || lineIndex < 0) return;

      const total = view.state.doc.lines;
      // Lines are 1-indexed in CodeMirror's `doc.line(n)` API, but our
      // descriptor uses 0-indexed lines (matches everything else in the
      // codebase). Clamp to the valid range to survive a stale palette
      // pointing past EOF.
      const cmLine = Math.min(Math.max(1, lineIndex + 1), total);
      const lineInfo = view.state.doc.line(cmLine);

      view.dispatch({
        selection: { anchor: lineInfo.from, head: lineInfo.from },
        effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
      });
      view.focus();
    },
  );

  createEffect(
    () => props.redoTrigger,
    (trigger) => {
      if (trigger === lastRedoTrigger) return;
      lastRedoTrigger = trigger;
      if (!view) return;
      redo(view);
      emitHistoryState(view.state);
      view.focus();
    },
  );

  return (
    <div class="editor-search-scope" ref={scopeRef}>
      <SearchOverlay
        class="search-overlay-editor"
        currentIndex={currentMatchIndex()}
        matchCount={matchCount()}
        placeholder={(useLocale(), m.search_editor_placeholder())}
        search={props.search ?? ownSearch}
        visible={props.searchOpen}
        onClose={closeFind}
        onNext={goNextMatch}
        onPrev={goPrevMatch}
        onSearchChange={handleSearchChange}
      />
      <div class="editor-container" ref={containerRef} />
    </div>
  );
}
