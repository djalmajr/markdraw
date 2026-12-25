// Per-session composer draft registry (MRK-104 + review findings F1/F3/F4).
//
// The chat pane (AiPanel) unmounts when the right panel switches to
// Outline/References — only the ACTIVE chat tab mounts the pane — and a chat
// closed and reopened from history gets a NEW store object. Draft state
// therefore cannot live inside the pane: it lives here, keyed by the store's
// SESSION id (stable per conversation for the app's lifetime, kept across a
// close + history reopen), so a draft survives any way of leaving a chat and
// coming back while the app runs. The registry is created ONCE by
// createAppState (wired to the global context items) and read by AiPanel
// through getAiDraftRegistry(). It holds plain data only — no reference to
// any store object, so a disposed session's store is never retained.
//
// F1: a parked draft takes its context with it. The panel detaches the
// context items behind the draft's live tokens from the global context before
// parking and stores the exact item objects with the draft; take() re-
// attaches those same objects when the draft is restored, so a parked
// mention or selection never surfaces in another chat's chips or rides its
// sends.
//
// MRK-238: an edit of a sent message is parked here too, next to the draft
// that it took the place of, and so is what the queue gives back (Stop, a
// closed chat, a message that could not be sent).
//
// In-memory only: drafts do not survive an app restart (owner decision,
// 2026-12-16). A DELETED session drops its entry (create-ai-chat-sessions);
// close/archive keep it.

import type { AiContextItem } from "./ai-context.ts";
import type { TrackedRef } from "../components/ai-panel.tsx";

/** One tracked composer token in parked form: the token's literal text and
 *  the ref behind it — the panel's TrackedRef union (a mention entry, or a
 *  context-item id for selection tokens), parked and restored as-is. */
export type AiDraftToken = { token: string; ref: TrackedRef };

/** A parked composer draft: the typed text, its tracked tokens, and the
 *  context item objects belonging to those tokens — detached from the global
 *  context while parked, re-attached verbatim (selection text included) when
 *  the draft is restored. */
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
}

const refKey = (ref: TrackedRef): string =>
  ref.kind === "item"
    ? `item\n${ref.itemId}`
    : `${ref.entry.kind ?? "file"}\n${ref.entry.rootId}\n${ref.entry.path}`;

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

export interface AiDraftRegistryDeps {
  /** Re-attach ONE restored draft's item to the global context — the app
   *  state wires addAiContext (id-deduped). Without it (a bare registry:
   *  tests, hosts without an app state) take() still returns the draft but
   *  cannot put its items back. */
  addContextItem?: (item: AiContextItem) => void;
}

export interface AiDraftRegistry {
  /** Park `draft` under `sessionId`, replacing any earlier entry. */
  set(sessionId: string, draft: AiParkedDraft): void;
  /** Take the draft back: remove the entry, re-attach its items (when the
   *  host wired addContextItem) and return it; undefined when none is parked. */
  take(sessionId: string): AiParkedDraft | undefined;
  /** Whether something written is parked: text, or a token. Changes nothing. */
  has(sessionId: string): boolean;
  /** Drop the draft and the edit without restoring — the session was deleted. */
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
   *  else before the parked draft. True when the composer took it. */
  giveBack(sessionId: string, draft: AiParkedDraft): boolean;
}

export function createAiDraftRegistry(deps: AiDraftRegistryDeps = {}): AiDraftRegistry {
  const entries = new Map<string, AiParkedDraft>();
  const edits = new Map<string, AiParkedEdit>();
  const composers = new Map<string, (draft: AiParkedDraft) => boolean>();
  const attachItems = (draft: AiParkedDraft): void => {
    for (const item of draft.items) deps.addContextItem?.(item);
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
      attachItems(draft);
      return draft;
    },
    has(sessionId) {
      return [entries.get(sessionId), edits.get(sessionId)].some(
        (draft) => draft !== undefined && (draft.text.trim() !== "" || draft.tokens.length > 0),
      );
    },
    drop(sessionId) {
      entries.delete(sessionId);
      edits.delete(sessionId);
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
      attachItems(edit);
      return edit;
    },
    attach(sessionId, receive) {
      composers.set(sessionId, receive);
      return () => {
        if (composers.get(sessionId) === receive) composers.delete(sessionId);
      };
    },
    giveBack(sessionId, draft) {
      if (composers.get(sessionId)?.(draft)) return true;
      prepend(sessionId, draft);
      return false;
    },
  };
}

// The app-level registry: createAppState installs it once with the host
// wiring; AiPanel reads it through getAiDraftRegistry(). A bare registry (no
// host wiring) is the fallback for surfaces without an app state: drafts
// still park/restore, context items are not moved.
let installed: AiDraftRegistry | undefined;

/** Install the app-level registry with the given host wiring (replaces any
 *  previously installed one — createAppState creates it once per app state). */
export function installAiDraftRegistry(deps: AiDraftRegistryDeps = {}): AiDraftRegistry {
  installed = createAiDraftRegistry(deps);
  return installed;
}

/** The app-level registry AiPanel reads (created by createAppState); bare
 *  when none was installed. */
export function getAiDraftRegistry(): AiDraftRegistry {
  installed ??= createAiDraftRegistry();
  return installed;
}

/** Test seam: forget the installed registry so the next getAiDraftRegistry()
 *  starts bare (or whatever the test installs). */
export function resetAiDraftRegistry(): void {
  installed = undefined;
}