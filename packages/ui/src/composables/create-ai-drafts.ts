// Per-session composer draft registry (MRK-104 + review findings F1/F3/F4).
//
// The chat pane (AiPanel) unmounts when the right panel switches to
// Outline/References — only the ACTIVE chat tab mounts the pane — and a chat
// closed and reopened from history gets a NEW store object. Draft state
// therefore cannot live inside the pane: it lives here, keyed by the store's
// SESSION id (stable per conversation for the app's lifetime, kept across a
// close + history reopen), so a draft survives any way of leaving a chat and
// coming back while the app runs. The registry is created ONCE by
// createAppState and read by AiPanel and the chat stores through
// getAiDraftRegistry(). It holds plain data only — no reference to any store
// object, so a disposed session's store is never retained.
//
// MRK-254: the attached items live here too, one list per conversation. A
// message takes a copy when the person sends it (`filesForMessage`), so what
// is attached later, or in another conversation, never goes with it.
//
// F1: a parked draft takes the items behind its tokens with it: they leave the
// list of the conversation, and take() puts the same objects back. An edit
// that has the field does not send the mentions of the draft behind it.
//
// MRK-238: an edit of a sent message is parked here too, next to the draft
// that it took the place of, and so is what the queue gives back (Stop, a
// closed chat, a message that could not be sent).
//
// MRK-279, MRK-283: each file that is being read for the chat has its own mark
// (`AiRead`), from the panel or the host that asked for it to here. A message
// sent meanwhile keeps the marks of its own reads and waits for them, so the
// end of another read of the same file changes nothing in it.
//
// In-memory only: drafts do not survive an app restart (owner decision,
// 2026-12-16). A DELETED session drops its entry (create-ai-chat-sessions);
// close/archive keep it.

import { createSignal } from "solid-js";
import { followItems, type AiContextItem, type AiFollow, type AiOpenDocument } from "./ai-context.ts";
import type { AiMentionEntry, TrackedRef } from "../components/ai-panel.tsx";

/** One tracked composer token in parked form: the token's literal text and
 *  the ref behind it — the panel's TrackedRef union (a mention entry, or a
 *  context-item id for selection tokens), parked and restored as-is. */
export type AiDraftToken = { token: string; ref: TrackedRef };

/** A parked composer draft: the typed text, its tracked tokens, and context
 *  item objects — the ones behind those tokens, or every one of a message that
 *  was not sent. They are attached again verbatim (selection text included)
 *  when the draft is restored. */
export interface AiParkedDraft {
  text: string;
  tokens: AiDraftToken[];
  items: AiContextItem[];
  /** The selection in the field, for a draft that comes back on the same
   *  screen (the end of an edit). */
  caret?: readonly [start: number, end: number];
  /** The parts the text was joined from, in order, as typed — commands and
   *  plain messages alike. A text made of one part needs no mark: it is one
   *  by itself, and the panel expands it whole. */
  parts?: string[];
}

/** An edit of a sent message that is not on the screen: the edited text, and
 *  the message it is for. A message has no id, so its place and its words tell
 *  whether it is still there. */
export interface AiParkedEdit extends AiParkedDraft {
  index: number;
  original: string;
  /** The attached items that came with the message, and are not of the
   *  conversation: they leave with the edit. */
  brought: readonly AiContextItem[];
  /** The document that goes with the edit: the one of the message, or null.
   *  Undefined when the host tells none. */
  document?: AiOpenDocument | null | undefined;
}

/** Identity of a mentioned file or folder. Labels collide across folders (two
 *  "notes.md"), so it is never the label. */
export const mentionKey = ({ kind, path, rootId }: AiMentionEntry): string =>
  `${kind === "dir" ? "folder" : "file"}\n${rootId}\n${path}`;

/** The same identity for an attached item; null when it has no place (then
 *  only the label can match), and for a selection. */
export const itemKey = ({ kind, path, rootId }: AiContextItem): string | null =>
  kind !== "selection" && path !== undefined && rootId !== undefined
    ? `${kind}\n${rootId}\n${path}`
    : null;

/** Identity of any token. "item" is not a kind of a mention. */
export const refKey = (ref: TrackedRef): string =>
  ref.kind === "item" ? `item\n${ref.itemId}` : mentionKey(ref.entry);

/** The tokens after a rename or a move. The words in the text stay as they were
 *  written. `items`: the ones that they stand for, from before it. */
export const followTokens = (
  tokens: readonly AiDraftToken[],
  items: readonly AiContextItem[],
  follow: AiFollow,
): AiDraftToken[] =>
  tokens.map(({ token, ref }) => {
    if (ref.kind === "mention") return { token, ref: { ...ref, entry: follow(ref.entry) } };
    const item = items.find(({ id }) => id === ref.itemId);
    return { token, ref: { ...ref, itemId: item ? follow(item).id : ref.itemId } };
  });

/** The items of a text and its tokens after a rename or a move. */
export const followDraft = <T extends Pick<AiParkedDraft, "items" | "tokens">>(draft: T, follow: AiFollow): T => ({
  ...draft,
  tokens: followTokens(draft.tokens, draft.items, follow),
  items: followItems(draft.items, follow),
});

/** `text` with each whole `token` written as `next`. */
function renameToken(text: string, token: string, next: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, from)) {
    const end = at + token.length;
    const whole = end === text.length || /\s/.test(text[end]!);
    out += text.slice(from, at) + (whole ? next : token);
    from = end;
  }
  return out + text.slice(from);
}

/** The parts of a draft that becomes a part of another: the ones it was
 *  already joined from, or the draft's own text, trimmed. */
const partsOf = ({ parts }: AiParkedDraft, text: string): string[] =>
  parts ?? (text.trim() ? [text.trim()] : []);

/** One draft out of two: `first`, a blank line, `second`. The caret stays on
 *  the word of `second` it was on. The same token text for two different
 *  things gets another name in `first`. */
export function joinDrafts(first: AiParkedDraft, second: AiParkedDraft): AiParkedDraft {
  const tokens = [...second.tokens];
  let head = first.text;
  for (const { token, ref } of first.tokens) {
    const twin = tokens.find((other) => other.token === token);
    if (!twin) {
      tokens.push({ token, ref });
      continue;
    }
    if (refKey(twin.ref) === refKey(ref)) continue;
    let n = 2;
    const taken = (name: string): boolean =>
      [...tokens, ...first.tokens].some((other) => other.token === name);
    while (taken(`${token}-${n}`)) n += 1;
    head = renameToken(head, token, `${token}-${n}`);
    tokens.push({ token: `${token}-${n}`, ref });
  }
  const items = [
    ...first.items,
    ...second.items.filter((item) => !first.items.some((other) => other.id === item.id)),
  ];
  if (!second.text.trim()) {
    return { text: head, tokens, items, ...(first.parts ? { parts: first.parts } : {}) };
  }
  if (!head.trim()) return { ...second, tokens, items };
  const prefix = `${head.trimEnd()}\n\n`;
  return {
    text: prefix + second.text,
    tokens,
    items,
    parts: [...partsOf(first, head), ...partsOf(second, second.text)],
    ...(second.caret
      ? { caret: [second.caret[0] + prefix.length, second.caret[1] + prefix.length] as const }
      : {}),
  };
}

/** A read that takes longer counts as one that failed. */
export const READ_LIMIT_MS = 10_000;

/** What is being read: a file or a folder, by its place, or a selection. */
export type AiReadFile = Pick<AiContextItem, "kind" | "label" | "path" | "rootId">;

/** "none": nothing came, and nothing is missing. */
export type AiReadState = "reading" | "ready" | "failed" | "none";

/** One read of one file, and the mark that ties its result to who asked. */
export interface AiRead {
  readonly file: AiReadFile;
  /** The file was renamed or moved: what the host brings of it has the name of
   *  when it began. */
  follow(follow: AiFollow): void;
  /** Who gets the result: the conversation, only the message that was sent with
   *  it, or nobody. Not part of `state`: a message can wait for a read whose
   *  result the conversation gets too. */
  to: "chat" | "message" | "nowhere";
  state(): AiReadState;
  /** The result, when it is "ready". */
  item(): AiContextItem | undefined;
  /** Whether the host is done. A read can be "failed", by its time, before. */
  ended(): boolean;
  /** Runs once, when it is not "reading" any more. */
  onSettled(run: () => void): void;
  /** The file was read. True when the conversation got it. */
  land(item: AiContextItem): boolean;
  /** The file could not be read. */
  fail(): void;
  /** It ended with nothing to attach, and that is not a failure. */
  drop(): void;
  /** Nobody waits for it: the host does not say when it ends. What it brings
   *  is taken still. */
  release(): void;
}

/** `attach` gives the result to the conversation. */
export function createAiRead(file: AiReadFile, attach: (item: AiContextItem) => void = () => {}): AiRead {
  const asked = file;
  let state: AiReadState = "reading";
  let found: AiContextItem | undefined;
  let ended = false;
  let watchers: (() => void)[] = [];
  const settle = (next: AiReadState): void => {
    clearTimeout(limit);
    state = next;
    const told = watchers;
    watchers = [];
    for (const run of told) run();
  };
  const limit = setTimeout(() => settle("failed"), READ_LIMIT_MS);
  const follows: AiFollow[] = [];
  const read: AiRead = {
    get file() {
      return file;
    },
    follow(follow) {
      follows.push(follow);
      file = follow(file);
      found &&= follow(found);
    },
    to: "chat",
    state: () => state,
    item: () => found,
    ended: () => ended,
    onSettled(run) {
      if (state === "reading") watchers.push(run);
    },
    land(brought) {
      if (ended) return false;
      ended = true;
      // A host can leave the folder out: it is the one that was asked for.
      const item = follows.reduce(
        (one, follow) => follow(one),
        asked.rootId !== undefined && brought.rootId === undefined && brought.path === asked.path
          ? { ...brought, rootId: asked.rootId }
          : brought,
      );
      const attached = read.to === "chat";
      if (attached) attach(item);
      // Too late for a message: it told the person that the file did not come.
      if (state !== "failed") {
        found = item;
        settle("ready");
      }
      return attached;
    },
    fail() {
      if (ended) return;
      ended = true;
      if (state !== "failed") settle("failed");
    },
    drop() {
      ended = true;
      read.release();
    },
    release() {
      if (state === "reading") settle("none");
    },
  };
  return read;
}

/** What a message takes from its conversation: the items that are there, and
 *  for each file still being read, the reads that can bring it. */
export interface AiMessageFiles {
  items: AiContextItem[];
  reads: AiRead[][];
}

/** The composer on the screen follows a move. `items`: the ones of its
 *  conversation, from before it. */
type ComposerFollow = (follow: AiFollow, items: readonly AiContextItem[]) => void;

export interface AiDraftRegistry {
  /** Park `draft` under `sessionId`, replacing any earlier entry. */
  set(sessionId: string, draft: AiParkedDraft): void;
  /** Take the draft back: remove the entry, attach its items again and return
   *  it; undefined when none is parked. */
  take(sessionId: string): AiParkedDraft | undefined;
  /** Whether something written is parked: text, or a token. Changes nothing. */
  has(sessionId: string): boolean;
  /** Drop the draft and the edit without restoring: the field was emptied. */
  dropDraft(sessionId: string): void;
  /** Drop all of a conversation, its attached items too: it was deleted. */
  drop(sessionId: string): void;
  /** Park an edit in progress. The draft behind it is the entry of `set`. */
  setEdit(sessionId: string, edit: AiParkedEdit): void;
  /** Take the edit back, with its items, like `take`. When `stillThere` says
   *  that its message is gone, the edited text goes before the draft behind it
   *  and the answer is undefined: `take` gives both. */
  takeEdit(sessionId: string, stillThere: (edit: AiParkedEdit) => boolean): AiParkedEdit | undefined;
  /** The composer on the screen for `sessionId`. `receive` answers false when
   *  it cannot take a draft now (an edit has the field). With `edit`, the draft
   *  is that edit of a sent message. Returns the undo. */
  attach(
    sessionId: string,
    receive: (draft: AiParkedDraft, edit?: AiParkedEdit) => boolean,
    followMove?: ComposerFollow,
  ): () => void;
  /** A file or a folder was renamed or moved: what is attached, parked, in the
   *  field and being read follows it, in every conversation. */
  followMove(follow: AiFollow): void;
  /** Give back what was written and not sent: into the composer on the screen,
   *  else before the parked draft, with its items. What `reads` still bring is
   *  for the conversation again. True when the composer took it. */
  giveBack(sessionId: string, draft: AiParkedDraft, reads?: readonly AiRead[]): boolean;

  /** Give back an edit that was sent and did not leave, as the edit it was.
   *  `sent` has all the items of the message. False when another edit has the
   *  place. */
  giveBackEdit(
    sessionId: string,
    sent: AiParkedDraft & Pick<AiParkedEdit, "document" | "index" | "original">,
    reads: readonly AiRead[],
  ): boolean;

  /** The items attached to a conversation: what its next message takes.
   *  Reactive. */
  items(sessionId: string): AiContextItem[];
  /** Attach an item. A host that does not use the mark of a mention gives its
   *  file here: it is the end of the first read of that file. */
  addItem(sessionId: string, item: AiContextItem): void;
  /** Attach again what was attached before, whatever is being read. */
  attachItems(sessionId: string, items: readonly AiContextItem[]): void;
  removeItem(sessionId: string, id: string): void;
  /** Items whose id is in `ids` move to the end, in that order. */
  reorderItems(sessionId: string, ids: readonly string[]): void;
  /** What a message takes, at the moment the person sends it. The mentions of
   *  it that are being read are its own from here on; any other file that is
   *  being read goes with it and stays attached to the conversation. */
  filesForMessage(sessionId: string, tokens?: readonly AiDraftToken[]): AiMessageFiles;
  /** `ask` has the host read the file of a mention. The entry it gets is the
   *  one of this read (`readOf`). When it answers with a promise, its end is
   *  the end of the read; a host that answers nothing holds no message. */
  mentionRead(sessionId: string, entry: AiMentionEntry, ask: (entry: AiMentionEntry) => unknown): void;
  /** The read that a mention asked for with this very entry. */
  readOf(entry: object): AiRead | undefined;
  /** The host reads something that no mention asked for. A selection goes with
   *  one message, as its word in the text; a file stays attached. */
  hostRead(sessionId: string, file: AiReadFile): AiRead;
  /** A read that began with no chat is of this one from here on. */
  adoptRead(sessionId: string, read: AiRead): void;
  /** The last read of the mention failed, and nothing else reads it. */
  mentionFailed(sessionId: string, entry: AiMentionEntry): boolean;
  /** The mention was taken out: what is still being read for it is not
   *  attached when it arrives. */
  refuseMention(sessionId: string, entry: AiMentionEntry): void;
  /** The mention is wanted again. */
  wantMention(sessionId: string, entry: AiMentionEntry): void;
}

interface KnownRead {
  read: AiRead;
  /** `mentionKey` of the file; null for what has no place. */
  key: string | null;
  mention: boolean;
}

export function createAiDraftRegistry(): AiDraftRegistry {
  const entries = new Map<string, AiParkedDraft>();
  const edits = new Map<string, AiParkedEdit>();
  const composers = new Map<
    string,
    { receive: (draft: AiParkedDraft, edit?: AiParkedEdit) => boolean; followMove?: ComposerFollow | undefined }
  >();
  // Plain data behind one version signal: a send right after an attachment
  // must see it, and a signal shows a write only on the next flush.
  const lists = new Map<string, AiContextItem[]>();
  const [version, setVersion] = createSignal(0);
  /** The reads of each conversation: the ones that did not end, and the last
   *  of a mention when it failed. */
  const reads = new Map<string, KnownRead[]>();
  const readByEntry = new WeakMap<object, AiRead>();
  /** The deleted conversations. Their panel leaves the screen after that, and what it
   *  parks then is for nobody: an id does not come back. */
  const gone = new Set<string>();

  const setItems = (sessionId: string, items: AiContextItem[]): void => {
    if (items.length > 0 && !gone.has(sessionId)) lists.set(sessionId, items);
    else lists.delete(sessionId);
    setVersion((n) => n + 1);
  };
  const attachItems = (sessionId: string, items: readonly AiContextItem[]): void => {
    const list = lists.get(sessionId) ?? [];
    const added = items.filter((item) => !list.some((other) => other.id === item.id));
    if (added.length > 0) setItems(sessionId, [...list, ...added]);
  };
  const attachItem = (sessionId: string, item: AiContextItem): void => {
    // Added again while its chip is there: it stays as it is, but it is the
    // person's now, and no more the one that an edit brought and takes away
    // (that one is told by the object, see `AiParkedEdit.brought`).
    const list = lists.get(sessionId) ?? [];
    if (list.some(({ id }) => id === item.id)) {
      setItems(sessionId, list.map((one) => (one.id === item.id ? { ...one } : one)));
    } else attachItems(sessionId, [item]);
  };
  const know = (sessionId: string, read: AiRead, key: string | null, mention: boolean): AiRead => {
    const kept = (reads.get(sessionId) ?? []).filter(
      (known) => !known.read.ended() || (known.mention && known.read.state() === "failed" && !(mention && known.key === key)),
    );
    reads.set(sessionId, [...kept, { read, key, mention }]);
    return read;
  };
  const begin = (sessionId: string, file: AiReadFile, key: string | null, mention: boolean): AiRead =>
    know(sessionId, createAiRead(file, (item) => attachItem(sessionId, item)), key, mention);
  const placeOf = (file: AiReadFile): string | null => itemKey({ id: "", content: "", ...file });
  const mentionReads = (sessionId: string, key: string | null): AiRead[] =>
    (reads.get(sessionId) ?? []).flatMap((known) => (known.mention && known.key === key ? [known.read] : []));
  const prepend = (sessionId: string, draft: AiParkedDraft): void => {
    if (gone.has(sessionId)) return;
    const behind = entries.get(sessionId);
    entries.set(sessionId, behind ? joinDrafts(draft, behind) : draft);
  };
  return {
    set(sessionId, draft) {
      if (!gone.has(sessionId)) entries.set(sessionId, draft);
    },
    take(sessionId) {
      const draft = entries.get(sessionId);
      if (!draft) return undefined;
      entries.delete(sessionId);
      attachItems(sessionId, draft.items);
      return draft;
    },
    has(sessionId) {
      return [entries.get(sessionId), edits.get(sessionId)].some(
        (draft) => draft !== undefined && (draft.text.trim() !== "" || draft.tokens.length > 0),
      );
    },
    dropDraft(sessionId) {
      entries.delete(sessionId);
      edits.delete(sessionId);
    },
    drop(sessionId) {
      gone.add(sessionId);
      entries.delete(sessionId);
      edits.delete(sessionId);
      for (const { read } of reads.get(sessionId) ?? []) read.to = "nowhere";
      reads.delete(sessionId);
      setItems(sessionId, []);
    },
    setEdit(sessionId, edit) {
      if (!gone.has(sessionId)) edits.set(sessionId, edit);
    },
    takeEdit(sessionId, stillThere) {
      const edit = edits.get(sessionId);
      if (!edit) return undefined;
      edits.delete(sessionId);
      if (!stillThere(edit)) {
        prepend(sessionId, { text: edit.text, tokens: edit.tokens, items: edit.items, parts: [] });
        return undefined;
      }
      attachItems(sessionId, edit.items);
      return edit;
    },
    attach(sessionId, receive, followMove) {
      const composer = { receive, followMove };
      composers.set(sessionId, composer);
      return () => {
        if (composers.get(sessionId) === composer) composers.delete(sessionId);
      };
    },
    followMove(follow) {
      for (const [id, composer] of composers) composer.followMove?.(follow, lists.get(id) ?? []);
      for (const [id, draft] of entries) entries.set(id, followDraft(draft, follow));
      for (const [id, edit] of edits) {
        edits.set(id, { ...followDraft(edit, follow), brought: edit.brought.map(follow) });
      }
      for (const [id, items] of lists) lists.set(id, followItems(items, follow));
      for (const known of [...reads.values()].flat()) {
        known.read.follow(follow);
        if (known.key !== null) known.key = placeOf(known.read.file);
      }
      setVersion((n) => n + 1);
    },
    giveBack(sessionId, draft, unread = []) {
      const taken = composers.get(sessionId)?.receive(draft) ?? false;
      for (const read of unread) if (read.to === "message") read.to = "chat";
      if (taken) {
        // Like its text, before what the field has.
        const behind = lists.get(sessionId) ?? [];
        const back = draft.items.filter((item) => !behind.some(({ id }) => id === item.id));
        setItems(sessionId, [...back, ...behind]);
      } else prepend(sessionId, draft);
      return taken;
    },
    giveBackEdit(sessionId, { document, index, original, ...draft }, unread) {
      if (edits.has(sessionId)) return false;
      const attached = lists.get(sessionId) ?? [];
      const own = draft.items.filter((item) =>
        draft.tokens.some(({ ref }) => (ref.kind === "item" ? ref.itemId === item.id : mentionKey(ref.entry) === itemKey(item))),
      );
      // What is attached to the conversation has its chip there. The rest came
      // with the message: taken out of the field since, or never in a copy.
      const brought = draft.items.filter(
        (item) => !own.includes(item) && !attached.some(({ id }) => id === item.id),
      );
      const edit: AiParkedEdit = { ...draft, document, index, original, brought, items: [...brought, ...own] };
      const receive = composers.get(sessionId)?.receive;
      if (receive && !receive(edit, edit)) return false;
      if (!receive) edits.set(sessionId, edit);
      for (const read of unread) if (read.to === "message") read.to = "chat";
      return true;
    },
    items(sessionId) {
      version();
      return lists.get(sessionId) ?? [];
    },
    addItem(sessionId, item) {
      const key = itemKey(item);
      const asked = key === null ? undefined : mentionReads(sessionId, key).find((read) => !read.ended());
      if (asked) asked.land(item);
      else attachItem(sessionId, item);
    },
    attachItems,
    removeItem(sessionId, id) {
      const list = lists.get(sessionId) ?? [];
      if (list.some((item) => item.id === id)) setItems(sessionId, list.filter((item) => item.id !== id));
    },
    reorderItems(sessionId, ids) {
      const list = lists.get(sessionId) ?? [];
      const rank = new Map(ids.map((id, i) => [id, i]));
      setItems(sessionId, [
        ...list.filter((item) => !rank.has(item.id)),
        ...list.filter((item) => rank.has(item.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!),
      ]);
    },
    filesForMessage(sessionId, tokens = []) {
      const items = [...(lists.get(sessionId) ?? [])];
      const groups = new Map<string | AiRead, AiRead[]>();
      const add = (key: string | null, read: AiRead): void => {
        if (key === null) groups.set(read, [read]);
        else groups.set(key, [...(groups.get(key) ?? []), read]);
      };
      for (const { ref } of tokens) {
        if (ref.kind !== "mention") continue;
        const key = mentionKey(ref.entry);
        const landed = items.some((item) =>
          itemKey(item) === null
            ? item.kind !== "selection" && item.label === ref.entry.label
            : itemKey(item) === key,
        );
        for (const read of mentionReads(sessionId, key)) {
          if (read.to !== "chat") continue;
          read.to = "message";
          if (!landed) add(key, read);
        }
      }
      for (const { read, key, mention } of reads.get(sessionId) ?? []) {
        if (mention || read.to !== "chat" || read.ended()) continue;
        if (key !== null && items.some((item) => itemKey(item) === key)) continue;
        add(key, read);
        if (read.file.kind === "selection") read.to = "message";
      }
      return { items, reads: [...groups.values()] };
    },
    mentionRead(sessionId, entry, ask) {
      const asked = { ...entry };
      const file: AiReadFile = {
        kind: entry.kind === "dir" ? "folder" : "file",
        label: entry.label,
        path: entry.path,
        rootId: entry.rootId,
      };
      const read = begin(sessionId, file, mentionKey(entry), true);
      readByEntry.set(asked, read);
      const reading = ask(asked);
      if (reading instanceof Promise) reading.then(read.fail, read.fail);
      else read.release();
    },
    readOf: (entry) => readByEntry.get(entry),
    hostRead: (sessionId, file) => begin(sessionId, file, placeOf(file), false),
    adoptRead(sessionId, read) {
      know(sessionId, read, placeOf(read.file), false);
    },
    mentionFailed(sessionId, entry) {
      const states = mentionReads(sessionId, mentionKey(entry)).flatMap((read) =>
        read.to === "chat" ? [read.state()] : [],
      );
      return states.length > 0 && states.every((state) => state === "failed");
    },
    refuseMention(sessionId, entry) {
      for (const read of mentionReads(sessionId, mentionKey(entry))) if (read.to === "chat") read.to = "nowhere";
    },
    wantMention(sessionId, entry) {
      for (const read of mentionReads(sessionId, mentionKey(entry))) {
        if (read.to === "nowhere" && !read.ended()) read.to = "chat";
      }
    },
  };
}

// The app-level registry: createAppState installs it once; AiPanel and the
// chat stores read it through getAiDraftRegistry(). Surfaces without an app
// state get one made on demand.
let installed: AiDraftRegistry | undefined;

/** Install the app-level registry (replaces any previously installed one —
 *  createAppState creates it once per app state). */
export function installAiDraftRegistry(): AiDraftRegistry {
  installed = createAiDraftRegistry();
  return installed;
}

/** The app-level registry (created by createAppState), or a new one when none
 *  was installed. */
export function getAiDraftRegistry(): AiDraftRegistry {
  installed ??= createAiDraftRegistry();
  return installed;
}

/** Test seam: forget the installed registry so the next getAiDraftRegistry()
 *  starts empty (or is whatever the test installs). */
export function resetAiDraftRegistry(): void {
  installed = undefined;
}