// Multi-chat session manager for the AI sidebar. Holds N independent
// `AiChatStore` instances — one per OPEN chat — so a turn streaming in a
// background tab keeps running when you switch away (each store owns its own
// AbortController). Closed/archived chats live on as metadata in the history
// until reopened. Mirrors `create-tab-store.ts` conventions (debounced persist,
// lifecycle methods) and persists through `@markdraw/core/ai-chat-sessions.ts`.
//
// Reactive ownership (load-bearing): the sidebar chat used to be a SINGLE store
// created synchronously inside `createAppState` (so it inherited that owner).
// Sessions here are created LAZILY from event handlers, where `getOwner()` is
// null. We capture the manager's owner at construction and wrap every session
// store in its own `createRoot` run under that owner via `runWithOwner` — giving
// each session an isolated disposal scope nested under the app (no detached-root
// warning; freed exactly when the session closes).

import { createEffect, createRoot, createSignal, flush, getOwner, onCleanup, runWithOwner, untrack, type Owner } from "solid-js";
import type { AIProvider, AITool, ToolApprovalRequest } from "@markdraw/ai/types.ts";
import type { AIChatMode } from "@markdraw/core/ai-prefs.ts";
import {
  type PersistedChatMessage,
  type PersistedChatSessionMeta,
  capMessages,
  deleteChatMessages,
  getChatMessages,
  hasChatStorage,
  hasStoredChatMessages,
  rewriteChatMessages,
  setChatMessages,
  setChatSessionsIndex,
  toPersistedTool,
} from "@markdraw/core/ai-chat-sessions.ts";
import {
  type AiChatError,
  type AiChatStore,
  type ChatContextResult,
  type ChatFileLocation,
  type ChatTurn,
  type DocumentPlace,
  type SentWith,
  createAiChatStore,
  settleOpenCalls,
} from "./create-ai-chat-store.ts";
import type { AiContextItem, AiFollow, AiOpenDocument } from "./ai-context.ts";
import { followDraft, getAiDraftRegistry } from "./create-ai-drafts.ts";

/** Public, reactive metadata for a chat session (strip + history). */
export type AiChatSessionMeta = PersistedChatSessionMeta;

export interface AiChatSessions {
  /** Open, non-archived sessions for the tab strip, in creation order. Reactive. */
  sessions: () => AiChatSessionMeta[];
  /** Every session incl. closed + archived — drives the history dropdown. Reactive. */
  allSessions: () => AiChatSessionMeta[];
  activeId: () => string | null;
  /** Store bound to the active session; a quiescent empty store when none. */
  activeStore: () => AiChatStore;
  /** Live store for an OPEN session, else undefined (closed/archived). */
  storeFor: (id: string) => AiChatStore | undefined;
  /** Whether a conversation, also a closed one, has a message, sent or
   *  waiting. Stored ones that cannot be read count. */
  hasMessages: (id: string) => boolean;
  /** The id that its draft is parked under. Undefined when nobody opened it
   *  since the app started: then it has no draft. */
  draftIdOf: (id: string) => string | undefined;
  /** Bumped on any structural/message change — a reactivity hook for callers. */
  version: () => number;

  createSession: (opts?: { activate?: boolean; title?: string }) => string;
  /** Duplicate a session's CURRENT messages into a NEW session (own store —
   *  no shared state with the source), opened and activated. Live sources
   *  fork their in-memory turns (incl. an in-flight partial); closed/archived
   *  ones fork their persisted messages. Returns the new id, or null when the
   *  source id is unknown. */
  forkSession: (id: string) => string | null;
  closeSession: (id: string) => void;
  activateSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  /** Pin/unpin a session (tab strip sort + bulk-close protection). */
  setPinned: (id: string, pinned: boolean) => void;
  /** The chat mode of a conversation; the last chosen one when it has none.
   *  Reactive. */
  modeOf: (id: string) => AIChatMode;
  /** Change the mode of one conversation. Saved at once: an app closed right
   *  after "Ask" must not come back in "Build". */
  setMode: (id: string, mode: AIChatMode) => void;
  archiveSession: (id: string) => void;
  /** Un-archive (if needed), reopen as a live tab, and activate. Used by the
   *  history dropdown's row-click and "Restore". */
  openFromHistory: (id: string) => void;
  restoreSession: (id: string) => void;
  deleteSession: (id: string) => void;

  /** A file or a folder was renamed or moved: the messages of every
   *  conversation follow it, open or not, and the stored ones too. */
  followMove: (follow: AiFollow) => void;

  /** Rebuild from persisted state on boot (instantiates only OPEN sessions).
   *  Returns the live tabs and active id actually rebuilt, so callers need not
   *  re-derive the open/archived rule from the input snapshot. */
  hydrate: (persisted: {
    sessions: PersistedChatSessionMeta[];
    activeId: string | null;
  }) => { sessions: PersistedChatSessionMeta[]; activeId: string | null };
  /** Current persistable state (for tests / external writers). */
  snapshot: () => { sessions: PersistedChatSessionMeta[]; activeId: string | null };
  /** Save now what the debounces still hold: every open chat's messages
   *  (including an in-flight partial, as closing does) and the index. */
  flushAll: () => void;
}

export interface AiChatSessionsConfig {
  getProvider: () => AIProvider | null;
  /** The last mode chosen, for a conversation without one (a new one, or one
   *  that an older version kept). */
  lastMode?: () => AIChatMode;
  /** These get the mode of the turn they serve (see `AiChatStoreConfig`). */
  system?: (mode?: AIChatMode) => string | undefined;
  getTools?: (mode?: AIChatMode) => AITool[] | Promise<AITool[]>;
  maxSteps?: number;
  /** Explicit context preamble injected into the sent message. `items` are the
   *  ones of that message, of its own conversation, and so is `document` (see
   *  `AiChatStoreConfig`). */
  getContext?: (request: {
    document?: AiContextItem | null;
    history: ChatTurn[];
    items: AiContextItem[];
    mode?: AIChatMode;
    userMessage: string;
  }) => ChatContextResult;
  /** See `AiChatStoreConfig` (forwarded to every session store). */
  getOpenDocument?: () => AiOpenDocument | null;
  documentOnScreen?: (document: AiOpenDocument) => AiContextItem | null;
  readDocument?: (document: AiOpenDocument) => Promise<AiContextItem>;
  documentPlace?: (document: AiOpenDocument) => DocumentPlace;
  documentMoves?: () => number;
  /** Called when any session's assistant turn finalizes (Plan-mode save). */
  onAssistantTurn?: (content: string, mode?: AIChatMode) => void;
  /** See `AiChatStoreConfig` (forwarded to every session store). */
  locateFile?: (path: string, inApp: boolean) => ChatFileLocation | null;
  openFile?: (file: ChatFileLocation) => void;
  /** Title generation from the first user message; injected for purity/testing. */
  deriveTitle?: (firstUserMessage: string) => string;
  /** Engine-level Accept/Reject gate, with the conversation that asks and the
   *  mode of its turn. */
  onApprovalRequest?: (
    req: ToolApprovalRequest,
    from: { conversationId: string; mode?: AIChatMode },
  ) => Promise<boolean>;
  /** The live store of a conversation is gone (closed, archived, deleted). */
  onSessionClosed?: (id: string) => void;
}

/** Derive a short tab title from the first user message (≤40 chars, one line). */
export function deriveAiChatTitle(firstUserMessage: string): string {
  const oneLine = firstUserMessage.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > 40 ? oneLine.slice(0, 39).trimEnd() + "…" : oneLine;
}

export function createAiChatSessions(config: AiChatSessionsConfig): AiChatSessions {
  const rootOwner: Owner | null = getOwner();
  const deriveTitle = config.deriveTitle ?? deriveAiChatTitle;

  const [metas, setMetas] = createSignal<PersistedChatSessionMeta[]>([]);
  const [activeId, setActiveId] = createSignal<string | null>(null);
  const [version, setVersion] = createSignal(0);
  const records = new Map<string, { store: AiChatStore; dispose: () => void }>();
  let hydrating = false;
  let counter = 0;

  const bump = () => setVersion((v) => v + 1);
  const newId = () => `chat-${Date.now().toString(36)}-${(counter++).toString(36)}`;

  // A throwaway store so AiPanel never receives undefined when there is no
  // active chat (e.g. only the TOC tab is open). Created in the manager root.
  const EMPTY_STORE = createAiChatStore({ getProvider: config.getProvider });

  function patchMeta(id: string, patch: Partial<PersistedChatSessionMeta>): void {
    setMetas((ms) => ms.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  }

  // ── Persistence (debounced, mirrors create-tab-store.ts) ──────────────────
  let indexTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last write of the index failed. */
  let indexUnsaved = false;
  const msgTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // A debounced save must not outlive the manager: once its owner is disposed
  // (a test teardown, a hot reload) the page that would read the save is gone.
  if (rootOwner) {
    onCleanup(() => {
      clearTimeout(indexTimer);
      for (const timer of msgTimers.values()) clearTimeout(timer);
      msgTimers.clear();
    });
  }
  const hasStorage = () => hasChatStorage();

  function schedulePersistIndex(): void {
    if (hydrating) return;
    clearTimeout(indexTimer);
    indexTimer = setTimeout(() => {
      indexTimer = undefined;
      if (hasStorage()) flushIndex();
    }, 500);
  }

  // OpenCode Go routes and caches by a per-conversation id. Never the local
  // `chat-…` id (it encodes the creation time): one random UUID per
  // conversation, kept here so closing a chat and reopening it from history
  // keeps the same id for the rest of this run. A fork is another conversation
  // and gets its own.
  const wireIds = new Map<string, string>();
  function wireIdFor(id: string): string {
    let wireId = wireIds.get(id);
    if (!wireId) {
      wireId = crypto.randomUUID();
      wireIds.set(id, wireId);
    }
    return wireId;
  }

  // The messages of a closed chat as they are stored, as they are now (a rename
  // that had no room in the store is only here), and what each was sent with.
  // In memory only.
  type ClosedMessage = { stored: PersistedChatMessage; now: PersistedChatMessage; sent: SentWith | undefined };
  const closedSentWith = new Map<string, ClosedMessage[]>();
  function keepSentWith(id: string, store: AiChatStore): void {
    const turns = durableTurns(store);
    const last = capMessages(mapTurns(turns));
    // Only the last messages of a long chat are stored.
    const cut = turns.length - last.length;
    // With no room for a new name, the store has the old one.
    const stored = getChatMessages(id);
    const isStored = !unsaved.has(id) && hasSameWords(stored, last);
    closedSentWith.set(
      id,
      last.map((now, i) => ({ stored: isStored ? stored[i]! : now, now, sent: store.recordedSentWith(cut + i) })),
    );
  }
  const isSameMessage = (a: PersistedChatMessage, b: PersistedChatMessage | undefined): boolean =>
    a.role === b?.role &&
    a.content === b.content &&
    (a.context ?? []).map(({ id }) => id).join("\n") === (b.context ?? []).map(({ id }) => id).join("\n");
  /** The messages of a closed chat, and what each was sent with. When the stored
   *  ones are not the ones it had (the storage was full, and older ones stayed),
   *  nothing is known: a message must not get the files of another. */
  function closedTurns(id: string): { turns: ChatTurn[]; sent: (SentWith | undefined)[] } {
    const messages = closedMessages(id);
    return { turns: hydrateTurns(messages.map(({ now }) => now)), sent: messages.map(({ sent }) => sent) };
  }
  function closedMessages(id: string): ClosedMessage[] {
    const messages = getChatMessages(id);
    const kept = closedSentWith.get(id) ?? [];
    const same =
      kept.length === messages.length && kept.every(({ stored }, i) => isSameMessage(stored, messages[i]));
    return same ? kept : messages.map((stored) => ({ stored, now: stored, sent: undefined }));
  }

  function followMove(follow: AiFollow): void {
    for (const { store } of records.values()) store.followMove(follow);
    for (const { id } of untrack(metas)) {
      if (records.has(id)) continue;
      try {
        followClosed(id, follow);
      } catch {
        // The store cannot be read: the rename goes on without this chat.
      }
    }
  }
  function followClosed(id: string, follow: AiFollow): void {
    if (!hasStorage()) return;
    const before = closedMessages(id);
    const after = before.map(({ now, sent, stored }): ClosedMessage => {
      const isIn = now.context?.some((item) => follow(item) !== item);
      return {
        stored,
        now: isIn ? { ...now, context: now.context!.map(follow) } : now,
        sent: sent && followDraft(sent, follow),
      };
    });
    if (after.every(({ now }, i) => now === before[i]!.now)) return;
    const isStored = rewriteChatMessages(id, after.map(({ now }) => now));
    // With no room the chat has its new names until the app ends.
    closedSentWith.set(id, isStored ? after.map((message) => ({ ...message, stored: message.now })) : after);
  }

  function flushIndex(): void {
    clearTimeout(indexTimer);
    indexTimer = undefined;
    // No session cap and no eviction: every chat stays, and only the person
    // deletes one (deleteSession). The index is written as it is.
    try {
      setChatSessionsIndex({ sessions: metas(), activeId: activeId() });
      indexUnsaved = false;
    } catch {
      // No room: the next change, or a flush, writes it again.
      indexUnsaved = true;
    }
  }

  function mapTurns(turns: ChatTurn[]): PersistedChatMessage[] {
    return turns.map((t) => ({
      role: t.role,
      content: t.content,
      ...(t.context && t.context.length ? { context: t.context } : {}),
      ...(t.tools && t.tools.length ? { tools: t.tools.map(toPersistedTool) } : {}),
      ...(t.usage ? { usage: t.usage } : {}),
      ...(t.reasoning ? { reasoning: t.reasoning } : {}),
      ...(t.reasoningMs !== undefined ? { reasoningMs: t.reasoningMs } : {}),
      ...(t.sources && t.sources.length ? { sources: t.sources.map((s) => ({ ...s })) } : {}),
      ...(t.incomplete ? { incomplete: t.incomplete } : {}),
      ...(t.interrupted ? { interrupted: true } : {}),
      ...(t.error ? { error: { ...t.error } } : {}),
    }));
  }

  function persistMessages(id: string, turns: ChatTurn[]): void {
    if (hydrating) return;
    clearTimeout(msgTimers.get(id));
    msgTimers.set(
      id,
      setTimeout(() => {
        msgTimers.delete(id);
        if (hasStorage()) writeMessages(id, turns);
      }, 500),
    );
  }

  /** The open chats with something that the person or a reply did, and that is
   *  not in the store: it waits for its save, or had no room. */
  const unsaved = new Set<string>();

  /** The one place that stores the messages of an open chat. With the same
   *  words in the store already, at most a file has another name, so the
   *  non-destructive rewrite is used; anything new is a plain write. A write
   *  that fails keeps the chat unsaved: the next change, a flush, or quit
   *  tries it again — the desktop storage retries the file write too. */
  function writeMessages(id: string, turns: ChatTurn[]): void {
    const messages = capMessages(mapTurns(turns));
    const isStored = () => {
      const stored = getChatMessages(id);
      return stored.length === messages.length && messages.every((message, i) => isSameMessage(message, stored[i]));
    };
    if (!unsaved.has(id)) {
      // Nobody did anything here. With no message, the store can have a text that this
      // version cannot read: that chat is not empty, and only the person clears one.
      if (messages.length === 0 || isStored()) return;
      if (hasSameWords(getChatMessages(id), messages)) {
        rewriteChatMessages(id, messages);
        return;
      }
    }
    try {
      setChatMessages(id, messages);
    } catch {
      unsaved.add(id);
      return;
    }
    if (isStored()) unsaved.delete(id);
  }

  /** Save what the debounces still hold, as closing a chat does: every open
   *  store's messages with its in-flight partial, then the index. */
  function flushAll(): void {
    if (!hasStorage()) return;
    for (const [id, rec] of records) flushMessages(id, durableTurns(rec.store));
    // Only when it waits: before the chats are on the screen, this index is empty.
    if (indexTimer !== undefined || indexUnsaved) flushIndex();
  }

  /** Whether a rename is all that made `after` out of `before`: it changes the
   *  context of a turn and nothing else. */
  function isRename(before: readonly ChatTurn[], after: readonly ChatTurn[]): boolean {
    const isSameTurn = (a: ChatTurn, b: ChatTurn): boolean =>
      [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
        (key) => key === "context" || a[key as keyof ChatTurn] === b[key as keyof ChatTurn],
      );
    return (
      before.length === after.length &&
      before.some((turn, i) => turn !== after[i]) &&
      before.every((turn, i) => turn === after[i] || isSameTurn(turn, after[i]!))
    );
  }
  /** Whether `stored` has the messages of `turns`, whatever their files are
   *  called. */
  function hasSameWords(stored: PersistedChatMessage[], turns: PersistedChatMessage[]): boolean {
    const words = (messages: PersistedChatMessage[]): string =>
      JSON.stringify(messages.map(({ content, role }) => [role, content]));
    return words(stored) === words(capMessages(turns));
  }

  /** Write a session's messages immediately (used before disposing a store so a
   *  partial in-flight reply isn't lost). */
  function flushMessages(id: string, turns: ChatTurn[]): void {
    clearTimeout(msgTimers.get(id));
    writeMessages(id, turns);
  }

  /** Messages including the in-flight partial reply (so close/archive persist
   *  what was streaming). */
  function durableTurns(store: AiChatStore): ChatTurn[] {
    const base = store.messages();
    const hasPartial =
      store.streamingText() !== "" ||
      store.streamingReasoning() !== "" ||
      store.streamingSources().length > 0 ||
      store.toolActivity().length > 0;
    if (store.streaming() && hasPartial) {
      const tools = settleOpenCalls(store.toolActivity());
      return [
        ...base,
        {
          role: "assistant",
          content: store.streamingText(),
          ...(store.streamingReasoning() ? { reasoning: store.streamingReasoning() } : {}),
          ...(store.streamingSources().length ? { sources: store.streamingSources() } : {}),
          ...(tools.length ? { tools } : {}),
          ...(tools.some((t) => t.status === "interrupted") ? { interrupted: true as const } : {}),
        },
      ];
    }
    return base;
  }

  // ── Store instantiation (owner-aware) ─────────────────────────────────────
  function instantiate(
    id: string,
    initial: ChatTurn[],
    initialSentWith?: readonly (SentWith | undefined)[],
  ): { store: AiChatStore; dispose: () => void } {
    const make = () =>
      createRoot((dispose) => {
        const store = createAiChatStore({
          getProvider: config.getProvider,
          ...(config.lastMode ? { getMode: () => modeOf(id) } : {}),
          ...(config.system ? { system: config.system } : {}),
          ...(config.getTools ? { getTools: config.getTools } : {}),
          ...(config.maxSteps != null ? { maxSteps: config.maxSteps } : {}),
          ...(config.getContext ? { getContext: config.getContext } : {}),
          ...(config.getOpenDocument ? { getOpenDocument: config.getOpenDocument } : {}),
          ...(config.documentOnScreen ? { documentOnScreen: config.documentOnScreen } : {}),
          ...(config.readDocument ? { readDocument: config.readDocument } : {}),
          ...(config.documentPlace ? { documentPlace: config.documentPlace } : {}),
          ...(config.documentMoves ? { documentMoves: config.documentMoves } : {}),
          ...(config.onAssistantTurn ? { onAssistantTurn: config.onAssistantTurn } : {}),
          ...(config.locateFile ? { locateFile: config.locateFile } : {}),
          ...(config.openFile ? { openFile: config.openFile } : {}),
          ...(config.onApprovalRequest
            ? {
                onApprovalRequest: (req: ToolApprovalRequest, mode?: AIChatMode) =>
                  config.onApprovalRequest!(req, { conversationId: id, ...(mode ? { mode } : {}) }),
              }
            : {}),
          sessionId: wireIdFor(id),
          initialMessages: initial,
          ...(initialSentWith ? { initialSentWith } : {}),
        });

        let saved: readonly ChatTurn[] = initial;
        // Persist + auto-title when this session's turns change. Tracks ONLY the
        // store signals in the compute half; the metas read is untracked to avoid
        // a write→read loop (the apply half calls patchMeta, which writes metas).
        createEffect(
          () => {
            const msgs = store.messages();
            store.streaming(); // re-run on turn finalize / cancel
            if (hydrating) return null;
            const patch: Partial<PersistedChatSessionMeta> = { lastActiveAt: Date.now() };
            const cur = untrack(() => metas()).find((m) => m.id === id);
            if (cur && cur.title === "") {
              const firstUser = msgs.find((t) => t.role === "user");
              if (firstUser) {
                const t = deriveTitle(firstUser.content);
                if (t) patch.title = t;
              }
            }
            return { msgs, patch };
          },
          (change) => {
            if (!change) return;
            const before = saved;
            saved = change.msgs;
            // A rename is no activity of the chat: it keeps its place in the
            // history.
            if (isRename(before, change.msgs)) {
              // A message that waits to be saved takes the names with it.
              if (msgTimers.has(id)) persistMessages(id, change.msgs);
              else rewriteChatMessages(id, mapTurns(change.msgs));
              bump();
              return;
            }
            if (change.msgs !== before) unsaved.add(id);
            patchMeta(id, change.patch);
            persistMessages(id, change.msgs);
            schedulePersistIndex();
            bump();
          },
        );

        return { store, dispose };
      });
    return rootOwner ? runWithOwner(rootOwner, make)! : make();
  }

  function hydrateTurns(msgs: PersistedChatMessage[]): ChatTurn[] {
    const parse = (json: string): unknown => {
      try {
        return JSON.parse(json);
      } catch {
        return undefined;
      }
    };
    return msgs.map((m) => {
      // Nothing runs in a kept message: a call kept as "running" was cut.
      const cut = m.tools?.some((t) => t.status === "running") ?? false;
      return {
        role: m.role,
        content: m.content,
        ...(m.context && m.context.length ? { context: m.context } : {}),
        ...(m.tools && m.tools.length
          ? {
              tools: m.tools.map((t) => ({
                toolCallId: t.toolCallId,
                toolName: t.toolName,
                ...(t.source !== undefined ? { source: t.source } : {}),
                ...(t.inApp !== undefined ? { inApp: t.inApp } : {}),
                status:
                  t.interrupted || t.status === "running" ? ("interrupted" as const) : t.status,
                ...(t.argsJson != null ? { args: parse(t.argsJson) } : {}),
                ...(t.resultJson != null ? { result: parse(t.resultJson) } : {}),
                ...(t.file ? { file: t.file } : {}),
              })),
            }
          : {}),
        ...(m.usage ? { usage: m.usage } : {}),
        ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        ...(m.reasoningMs !== undefined ? { reasoningMs: m.reasoningMs } : {}),
        ...(m.sources && m.sources.length ? { sources: m.sources.map((s) => ({ ...s })) } : {}),
        ...(m.incomplete ? { incomplete: m.incomplete } : {}),
        ...(m.interrupted || cut ? { interrupted: true as const } : {}),
        ...(m.error ? { error: { ...m.error } as AiChatError } : {}),
      };
    });
  }

  // ── Neighbor selection on close/archive/delete of the active session ──────
  function pickNeighbor(leavingId: string): string | null {
    const openIds = metas()
      .filter((m) => m.isOpen && !m.isArchived)
      .map((m) => m.id);
    const idx = openIds.indexOf(leavingId);
    const remaining = openIds.filter((x) => x !== leavingId);
    if (remaining.length === 0) return null;
    return remaining[Math.min(idx < 0 ? remaining.length - 1 : idx, remaining.length - 1)] ?? null;
  }

  function teardown(id: string, persistPartial: boolean): void {
    const rec = records.get(id);
    if (rec) {
      if (persistPartial) {
        flushMessages(id, durableTurns(rec.store));
        keepSentWith(id, rec.store);
      }
      rec.store.cancel();
      rec.dispose();
      records.delete(id);
      unsaved.delete(id);
      config.onSessionClosed?.(id);
    }
  }

  // ── Mode ───────────────────────────────────────────────────────────────────
  /** The `mode` of an open conversation: its own, else the last one chosen. */
  function withMode(own: AIChatMode | undefined): { mode?: AIChatMode } {
    const mode = own ?? config.lastMode?.();
    return mode ? { mode } : {};
  }

  function modeOf(id: string): AIChatMode {
    return metas().find((m) => m.id === id)?.mode ?? config.lastMode?.() ?? "build";
  }

  function setMode(id: string, mode: AIChatMode): void {
    patchMeta(id, { mode });
    bump();
    // Solid 2 commits a write on the next flush, and the save reads it back.
    flush();
    clearTimeout(indexTimer);
    if (hasStorage()) flushIndex();
  }

  // ── Public lifecycle ──────────────────────────────────────────────────────
  function createSession(opts?: { activate?: boolean; title?: string }): string {
    const id = newId();
    const now = Date.now();
    setMetas((ms) => [
      ...ms,
      {
        id,
        title: opts?.title ?? "",
        createdAt: now,
        lastActiveAt: now,
        isArchived: false,
        isOpen: true,
        isPinned: false,
        ...withMode(undefined),
      },
    ]);
    records.set(id, instantiate(id, []));
    if (opts?.activate ?? true) setActiveId(id);
    bump();
    schedulePersistIndex();
    return id;
  }

  /** Duplicate `id`'s current messages into a brand-new session. The copy is
   *  instantiated like createSession/hydrate do (its OWN store seeded via
   *  `initialMessages`), so the fork and the source evolve independently. */
  function forkSession(id: string): string | null {
    const src = metas().find((x) => x.id === id);
    if (!src) return null;
    // Live source → its in-memory turns (incl. an in-flight partial);
    // closed/archived source → its persisted messages.
    const rec = records.get(id);
    const source = rec
      ? { turns: durableTurns(rec.store).map((t) => ({ ...t })), sent: durableTurns(rec.store).map((_, i) => rec.store.sentWith(i)) }
      : closedTurns(id);
    const { turns } = source;
    // The messages of the copy were sent with what they had in the source. The
    // attached list of the copy starts empty.
    const sent = turns.map((turn, i): SentWith | undefined =>
      turn.role === "user"
        ? { ...(source.sent[i] ?? { items: [], tokens: [], guessed: true }), copied: true }
        : undefined,
    );
    const firstUser = turns.find((t) => t.role === "user");
    const forkId = newId();
    const now = Date.now();
    setMetas((ms) => [
      ...ms,
      {
        id: forkId,
        title: src.title || (firstUser ? deriveTitle(firstUser.content) : ""),
        createdAt: now,
        lastActiveAt: now,
        isArchived: false,
        isOpen: true,
        isPinned: false,
        ...withMode(src.mode),
      },
    ]);
    records.set(forkId, instantiate(forkId, turns, sent));
    // Make the copied turns durable immediately (same write path teardown
    // uses) — the per-store effect only persists on the debounce.
    flushMessages(forkId, turns);
    setActiveId(forkId);
    bump();
    schedulePersistIndex();
    return forkId;
  }

  function activateSession(id: string): void {
    if (activeId() === id) return;
    const m = metas().find((x) => x.id === id);
    if (!m) return;
    if (!m.isOpen || m.isArchived) {
      openFromHistory(id);
      return;
    }
    patchMeta(id, { lastActiveAt: Date.now() });
    setActiveId(id);
    bump();
    schedulePersistIndex();
  }

  function openFromHistory(id: string): void {
    const m = metas().find((x) => x.id === id);
    if (!m) return;
    patchMeta(id, {
      isOpen: true,
      isArchived: false,
      lastActiveAt: Date.now(),
      ...withMode(m.mode),
    });
    if (!records.has(id)) {
      const { turns, sent } = closedTurns(id);
      records.set(id, instantiate(id, turns, sent));
      closedSentWith.delete(id);
    }
    setActiveId(id);
    bump();
    schedulePersistIndex();
  }

  function restoreSession(id: string): void {
    openFromHistory(id);
  }

  function closeSession(id: string): void {
    const neighbor = activeId() === id ? pickNeighbor(id) : null;
    teardown(id, true);
    patchMeta(id, { isOpen: false });
    if (activeId() === id) setActiveId(neighbor);
    bump();
    schedulePersistIndex();
  }

  function archiveSession(id: string): void {
    const neighbor = activeId() === id ? pickNeighbor(id) : null;
    teardown(id, true);
    patchMeta(id, { isArchived: true, isOpen: false });
    if (activeId() === id) setActiveId(neighbor);
    bump();
    schedulePersistIndex();
  }

  function deleteSession(id: string): void {
    const neighbor = activeId() === id ? pickNeighbor(id) : null;
    // MRK-104: a DELETED chat drops its parked draft (close/archive keep it —
    // reopen-from-history restores). The registry keys by the conversation id
    // the store carries; a closed session has no record, but its wire id
    // outlives the close.
    const wireId = records.get(id)?.store.sessionId ?? wireIds.get(id);
    // The teardown gives back what waited in the queue, so it comes first.
    teardown(id, false);
    if (wireId) getAiDraftRegistry().drop(wireId);
    clearTimeout(msgTimers.get(id));
    msgTimers.delete(id);
    wireIds.delete(id);
    closedSentWith.delete(id);
    deleteChatMessages(id); // immediate — destructive, must not be lost to a debounce
    setMetas((ms) => ms.filter((m) => m.id !== id));
    if (activeId() === id) setActiveId(neighbor);
    bump();
    schedulePersistIndex();
  }

  function renameSession(id: string, title: string): void {
    // With no name, a chat has the one of its first message again.
    const turns = (): readonly ChatTurn[] => {
      const store = records.get(id)?.store;
      return store ? durableTurns(store) : closedTurns(id).turns;
    };
    const first = title.trim() ? undefined : turns().find((turn) => turn.role === "user");
    patchMeta(id, { title: title.trim() || (first ? deriveTitle(first.content) : "") });
    bump();
    schedulePersistIndex();
  }

  function setPinned(id: string, pinned: boolean): void {
    patchMeta(id, { isPinned: pinned });
    bump();
    schedulePersistIndex();
  }

  function activeStore(): AiChatStore {
    const id = activeId();
    return (id !== null && records.get(id)?.store) || EMPTY_STORE;
  }

  function storeFor(id: string): AiChatStore | undefined {
    return records.get(id)?.store;
  }

  function hasMessages(id: string): boolean {
    const store = records.get(id)?.store;
    if (store && (store.messages().length > 0 || store.queued().length > 0 || store.streaming())) return true;
    return hasStoredChatMessages(id);
  }

  function draftIdOf(id: string): string | undefined {
    return wireIds.get(id);
  }

  function sessions(): AiChatSessionMeta[] {
    return metas().filter((m) => m.isOpen && !m.isArchived);
  }

  function allSessions(): AiChatSessionMeta[] {
    return metas();
  }

  function hydrate(persisted: {
    sessions: PersistedChatSessionMeta[];
    activeId: string | null;
  }): { sessions: PersistedChatSessionMeta[]; activeId: string | null } {
    // An open conversation gets its own mode now, or it would follow the next
    // change made in another one.
    const stored = persisted.sessions.map((m) => ({
      ...m,
      ...(m.isOpen && !m.isArchived ? withMode(m.mode) : {}),
    }));
    const restored: PersistedChatSessionMeta[] = [];
    let active: string | null = null;
    hydrating = true;
    try {
      setMetas(stored);
      for (const m of stored) {
        if (m.isOpen && !m.isArchived) {
          records.set(m.id, instantiate(m.id, hydrateTurns(getChatMessages(m.id))));
          restored.push(m);
        }
      }
      active = persisted.activeId !== null && records.has(persisted.activeId) ? persisted.activeId : null;
      setActiveId(active);
    } finally {
      hydrating = false;
    }
    bump();
    return { sessions: restored, activeId: active };
  }

  function snapshot(): { sessions: PersistedChatSessionMeta[]; activeId: string | null } {
    return { sessions: metas(), activeId: activeId() };
  }

  return {
    sessions,
    allSessions,
    activeId,
    activeStore,
    storeFor,
    hasMessages,
    draftIdOf,
    version,
    createSession,
    forkSession,
    closeSession,
    activateSession,
    renameSession,
    setPinned,
    modeOf,
    setMode,
    archiveSession,
    openFromHistory,
    restoreSession,
    deleteSession,
    followMove,
    hydrate,
    snapshot,
    flushAll,
  };
}
