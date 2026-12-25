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
// message takes a copy when the person sends it (`itemsForMessage`), so what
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
// In-memory only: drafts do not survive an app restart (owner decision,
// 2026-12-16). A DELETED session drops its entry (create-ai-chat-sessions);
// close/archive keep it.

import { createSignal } from "solid-js";
import type { AiContextItem } from "./ai-context.ts";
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
  /** The "/command"s that are a part of the text, as typed. A command alone in
   *  the field needs no mark: it is one because it begins the text. */
  commands?: string[];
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

/** The commands of a draft that becomes a part of another. */
const commandsOf = ({ commands, text }: AiParkedDraft): string[] =>
  commands ?? (/^\/[a-z0-9_-]/i.test(text.trim()) ? [text.trim()] : []);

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
    return { text: head, tokens, items, ...(first.commands ? { commands: first.commands } : {}) };
  }
  if (!head.trim()) return { ...second, tokens, items };
  const prefix = `${head.trimEnd()}\n\n`;
  return {
    text: prefix + second.text,
    tokens,
    items,
    commands: [...commandsOf({ ...first, text: head }), ...commandsOf(second)],
    ...(second.caret
      ? { caret: [second.caret[0] + prefix.length, second.caret[1] + prefix.length] as const }
      : {}),
  };
}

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
   *  it cannot take a draft now (an edit has the field). Returns the undo. */
  attach(sessionId: string, receive: (draft: AiParkedDraft) => boolean): () => void;
  /** Give back what was written and not sent: into the composer on the screen,
   *  else before the parked draft, with its items. True when the composer took
   *  it. */
  giveBack(sessionId: string, draft: AiParkedDraft): boolean;

  /** The items attached to a conversation: what its next message takes.
   *  Reactive. */
  items(sessionId: string): AiContextItem[];
  /** Attach what the host read. When a mention of the same file was sent or
   *  taken out while the file was read, that is where it goes instead. */
  addItem(sessionId: string, item: AiContextItem): void;
  /** Attach again what was attached before, whatever is being read. */
  attachItems(sessionId: string, items: readonly AiContextItem[]): void;
  removeItem(sessionId: string, id: string): void;
  /** Items whose id is in `ids` move to the end, in that order. */
  reorderItems(sessionId: string, ids: readonly string[]): void;
  /** The items a message takes, at the moment the person sends it. A file that
   *  is mentioned in it and still being read is put in this same list when it
   *  arrives, and not in the conversation. */
  itemsForMessage(sessionId: string, tokens?: readonly AiDraftToken[]): AiContextItem[];
  /** The host reads the file of a mention until `reading` ends. */
  mentionRead(sessionId: string, entry: AiMentionEntry, reading: Promise<unknown>): void;
  /** The mention was taken out: what is still being read for it is not
   *  attached when it arrives. `missing`: nothing arrived yet. */
  refuseMention(sessionId: string, entry: AiMentionEntry, missing: boolean): void;
  /** The mention is wanted again. */
  wantMention(sessionId: string, entry: AiMentionEntry): void;
  /** Take the files that `matches` out of the messages that wait for them. */
  withdrawMentions(sessionId: string, matches: (entry: AiMentionEntry) => boolean): void;
}

/** Who gets the next arrival of a file that is being read: a message that was
 *  sent with it, or nobody. */
interface Claim {
  entry: AiMentionEntry;
  to: AiContextItem[] | null;
}

export function createAiDraftRegistry(): AiDraftRegistry {
  const entries = new Map<string, AiParkedDraft>();
  const edits = new Map<string, AiParkedEdit>();
  const composers = new Map<string, (draft: AiParkedDraft) => boolean>();
  // Plain data behind one version signal: a send right after an attachment
  // must see it, and a signal shows a write only on the next flush.
  const lists = new Map<string, AiContextItem[]>();
  const [version, setVersion] = createSignal(0);
  const claims = new Map<string, Claim[]>();
  /** Reads not ended yet, by conversation and file. */
  const reads = new Map<string, number>();
  const readKey = (sessionId: string, entry: AiMentionEntry): string =>
    `${sessionId}\n${mentionKey(entry)}`;

  const setItems = (sessionId: string, items: AiContextItem[]): void => {
    if (items.length > 0) lists.set(sessionId, items);
    else lists.delete(sessionId);
    setVersion((n) => n + 1);
  };
  const attachItems = (sessionId: string, items: readonly AiContextItem[]): void => {
    const list = lists.get(sessionId) ?? [];
    const added = items.filter((item) => !list.some((other) => other.id === item.id));
    if (added.length > 0) setItems(sessionId, [...list, ...added]);
  };
  const claimsOn = (sessionId: string, entry: AiMentionEntry): Claim[] =>
    (claims.get(sessionId) ?? []).filter((claim) => mentionKey(claim.entry) === mentionKey(entry));
  const dropClaims = (sessionId: string, dropped: readonly Claim[]): void => {
    claims.set(sessionId, (claims.get(sessionId) ?? []).filter((claim) => !dropped.includes(claim)));
  };
  /** One claim for each read of `entry` that nobody claimed. A host that does
   *  not say when it reads gets one when the file is `missing`. */
  const claim = (sessionId: string, entry: AiMentionEntry, to: Claim["to"], missing: boolean): void => {
    const running = reads.get(readKey(sessionId, entry)) ?? 0;
    const count = running > 0 ? running - claimsOn(sessionId, entry).length : missing ? 1 : 0;
    const added = Array.from({ length: Math.max(0, count) }, (): Claim => ({ entry, to }));
    if (added.length > 0) claims.set(sessionId, [...(claims.get(sessionId) ?? []), ...added]);
  };
  const prepend = (sessionId: string, draft: AiParkedDraft): void => {
    const behind = entries.get(sessionId);
    entries.set(sessionId, behind ? joinDrafts(draft, behind) : draft);
  };
  return {
    set(sessionId, draft) {
      entries.set(sessionId, draft);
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
      entries.delete(sessionId);
      edits.delete(sessionId);
      claims.delete(sessionId);
      setItems(sessionId, []);
    },
    setEdit(sessionId, edit) {
      edits.set(sessionId, edit);
    },
    takeEdit(sessionId, stillThere) {
      const edit = edits.get(sessionId);
      if (!edit) return undefined;
      edits.delete(sessionId);
      if (!stillThere(edit)) {
        prepend(sessionId, { text: edit.text, tokens: edit.tokens, items: edit.items, commands: [] });
        return undefined;
      }
      attachItems(sessionId, edit.items);
      return edit;
    },
    attach(sessionId, receive) {
      composers.set(sessionId, receive);
      return () => {
        if (composers.get(sessionId) === receive) composers.delete(sessionId);
      };
    },
    giveBack(sessionId, draft) {
      const taken = composers.get(sessionId)?.(draft) ?? false;
      // A file of it that is still being read is for the conversation again.
      for (const { ref } of draft.tokens) {
        if (ref.kind !== "mention") continue;
        dropClaims(sessionId, claimsOn(sessionId, ref.entry).filter(({ to }) => to !== null));
      }
      if (taken) {
        // Like its text, before what the field has.
        const behind = lists.get(sessionId) ?? [];
        const back = draft.items.filter((item) => !behind.some(({ id }) => id === item.id));
        setItems(sessionId, [...back, ...behind]);
      } else prepend(sessionId, draft);
      return taken;
    },
    items(sessionId) {
      version();
      return lists.get(sessionId) ?? [];
    },
    addItem(sessionId, item) {
      const key = itemKey(item);
      const first = (claims.get(sessionId) ?? []).find(({ entry }) => mentionKey(entry) === key);
      if (!first) {
        // Added again while its chip is there: it stays as it is, but it is
        // the person's now, and no more the one that an edit brought and takes
        // away (that one is told by the object, see `AiParkedEdit.brought`).
        const list = lists.get(sessionId) ?? [];
        if (list.some(({ id }) => id === item.id)) {
          setItems(sessionId, list.map((one) => (one.id === item.id ? { ...one } : one)));
        } else attachItems(sessionId, [item]);
        return;
      }
      dropClaims(sessionId, [first]);
      if (first.to && !first.to.some(({ id }) => id === item.id)) first.to.push(item);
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
    itemsForMessage(sessionId, tokens = []) {
      const items = [...(lists.get(sessionId) ?? [])];
      for (const { ref } of tokens) {
        if (ref.kind !== "mention") continue;
        const landed = items.some((item) =>
          itemKey(item) === null
            ? item.kind !== "selection" && item.label === ref.entry.label
            : itemKey(item) === mentionKey(ref.entry),
        );
        claim(sessionId, ref.entry, items, !landed);
      }
      return items;
    },
    mentionRead(sessionId, entry, reading) {
      const key = readKey(sessionId, entry);
      reads.set(key, (reads.get(key) ?? 0) + 1);
      const ended = (): void => {
        const left = (reads.get(key) ?? 1) - 1;
        if (left > 0) reads.set(key, left);
        else reads.delete(key);
        // A read that ended with no file (it cannot be read): nothing arrives
        // for its claim, which would take the file when it is added again.
        const waiting = claimsOn(sessionId, entry);
        dropClaims(sessionId, waiting.slice(0, Math.max(0, waiting.length - left)));
      };
      void reading.then(ended, ended);
    },
    refuseMention(sessionId, entry, missing) {
      claim(sessionId, entry, null, missing && !claimsOn(sessionId, entry).some(({ to }) => to === null));
    },
    wantMention(sessionId, entry) {
      dropClaims(sessionId, claimsOn(sessionId, entry).filter(({ to }) => to === null));
    },
    withdrawMentions(sessionId, matches) {
      for (const one of claims.get(sessionId) ?? []) if (matches(one.entry)) one.to = null;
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