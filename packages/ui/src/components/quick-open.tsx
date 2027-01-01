import { createMemo, For, Show } from "solid-js";
import type { IndexedFile } from "@markdraw/core/file-index.ts";
import { fuzzyFilter, type RankedResult } from "@markdraw/core/fuzzy.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { Palette } from "./palette.tsx";

export interface QuickOpenProps {
  open: boolean;
  files: readonly IndexedFile[];
  /** Set of `${rootId}::${path}` keys; the caller passes the recents map
   *  built from `getRecentFiles()` so recently-opened files surface ahead
   *  of equal-quality matches, in the order of the set. */
  recents?: ReadonlySet<string>;
  /** No folder is open, so there is no file to look for. */
  noFolder?: boolean;
  onOpenFolder?: () => void;
  onSelect: (file: IndexedFile) => void;
  onClose: () => void;
}

const VISIBLE_LIMIT = 50;

/** The list has the files as they are, with no copy of each one: a workspace can have
 *  hundreds of thousands. Only the rows that `filter` gives are ranked. */
type PaletteItem = IndexedFile | RankedResult;

function fileOf(item: PaletteItem): IndexedFile {
  return "file" in item ? item.file : item;
}

export function QuickOpen(props: QuickOpenProps) {
  // The ranker puts the recent files first, but keeps the order it receives.
  const files = createMemo<readonly IndexedFile[]>(() => {
    const rank = new Map([...(props.recents ?? [])].map((key, index) => [key, index]));
    if (rank.size === 0) return props.files;
    const rankOf = (file: IndexedFile) => rank.get(`${file.rootId}::${file.path}`) ?? rank.size;
    return [...props.files].sort((a, b) => rankOf(a) - rankOf(b));
  });
  return (
    <Palette<PaletteItem>
      open={props.open}
      items={files()}
      filter={(query) =>
        fuzzyFilter(query, files(), {
          recents: props.recents,
          limit: VISIBLE_LIMIT,
        })
      }
      getKey={(item) => {
        const file = fileOf(item);
        return `${file.rootId}::${file.path}`;
      }}
      placeholder={(useLocale(), m.find_placeholder())}
      ariaLabel={(useLocale(), m.find_placeholder())}
      emptyItemsMessage={(useLocale(), m.quick_open_empty())}
      notice={props.noFolder
        ? { text: (useLocale(), m.search_needs_folder()), onOpenFolder: props.onOpenFolder }
        : undefined}
      emptyResultsMessage={(useLocale(), m.find_in_files_no_results())}
      renderRow={(item) => (
        <Row
          result={
            "file" in item
              ? item
              : { file: item, score: 0, namePositions: [], pathPositions: [] }
          }
        />
      )}
      onSelect={(item) => props.onSelect(fileOf(item))}
      onClose={props.onClose}
    />
  );
}

function Row(props: { result: RankedResult }) {
  return (
    <>
      <div class="quick-open-row-name">
        {renderHighlighted(props.result.file.name.normalize(), props.result.namePositions)}
      </div>
      <div class="quick-open-row-meta">
        {renderRowMeta(props.result)}
      </div>
    </>
  );
}

function renderHighlighted(text: string, positions: readonly number[]) {
  if (positions.length === 0) return <>{text}</>;
  const chunks: Array<{ text: string; mark: boolean }> = [];
  let cursor = 0;
  let i = 0;
  // Coalesce contiguous positions into a single <mark> so adjacent matched
  // characters render as one continuous highlight (avoids the inline gap
  // between sibling <mark> elements that produces a "m e t r i c" look).
  while (i < positions.length) {
    const start = positions[i]!;
    let end = start + 1;
    while (i + 1 < positions.length && positions[i + 1] === end) {
      end += 1;
      i += 1;
    }
    if (start > cursor) chunks.push({ text: text.slice(cursor, start), mark: false });
    chunks.push({ text: text.slice(start, end), mark: true });
    cursor = end;
    i += 1;
  }
  if (cursor < text.length) chunks.push({ text: text.slice(cursor), mark: false });
  return (
    <>
      <For each={chunks}>
        {(chunk) => chunk.mark ? <mark class="quick-open-hit">{chunk.text}</mark> : <>{chunk.text}</>}
      </For>
    </>
  );
}

function renderRowMeta(result: RankedResult) {
  const file = result.file;
  // The folder alone: the name of the file is already beside it.
  // The search counts its positions on the composed letters.
  const folder = file.parentDir.normalize();
  const folderPositions = result.pathPositions.filter((p) => p < folder.length);
  return (
    <>
      <span class="quick-open-row-root">{file.rootName}</span>
      <Show when={folder.length > 0}>
        <span class="quick-open-row-sep">·</span>
        <span>{renderHighlighted(folder, folderPositions)}</span>
      </Show>
    </>
  );
}
