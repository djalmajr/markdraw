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
  /** Drop the entry without restoring — the session was deleted, or the chat
   *  was left while editing a sent turn (F3: a stale parked draft must never
   *  resurface). */
  drop(sessionId: string): void;
}

export function createAiDraftRegistry(deps: AiDraftRegistryDeps = {}): AiDraftRegistry {
  const entries = new Map<string, AiParkedDraft>();
  return {
    set(sessionId, draft) {
      entries.set(sessionId, draft);
    },
    take(sessionId) {
      const draft = entries.get(sessionId);
      if (!draft) return undefined;
      entries.delete(sessionId);
      for (const item of draft.items) deps.addContextItem?.(item);
      return draft;
    },
    drop(sessionId) {
      entries.delete(sessionId);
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