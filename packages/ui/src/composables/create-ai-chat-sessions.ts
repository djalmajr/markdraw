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
  enforceSessionCap,
  getChatMessages,
  hasStoredChatMessages,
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
  const hasStorage = () => typeof localStorage !== "undefined";

  function schedulePersistIndex(): void {
    if (hydrating) return;
    clearTimeout(indexTimer);
    indexTimer = setTimeout(() => {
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

  // The messages of a closed chat as they are stored, and what each was sent
  // with. In memory only.
  const closedSentWith = new Map<string, { stored: PersistedChatMessage; sent: SentWith | undefined }[]>();
  function keepSentWith(id: string, store: AiChatStore): void {
    const turns = durableTurns(store);
    const stored = capMessages(mapTurns(turns));
    // Only the last messages of a long chat are stored.
    const cut = turns.length - stored.length;
    closedSentWith.set(
      id,
      stored.map((message, i) => ({ stored: message, sent: store.recordedSentWith(cut + i) })),
    );
  }
  const isSameMessage = (a: PersistedChatMessage, b: PersistedChatMessage | undefined): boolean =>
    a.role === b?.role &&
    a.content === b.content &&
    (a.context ?? []).map(({ id }) => id).join("\n") === (b.context ?? []).map(({ id }) => id).join("\n");
  /** The stored messages of a closed chat, and what each was sent with. When
   *  they are not the ones it had (the storage was full, and older ones stayed),
   *  nothing is known: a message must not get the files of another. */
  function closedTurns(id: string): { turns: ChatTurn[]; sent: (SentWith | undefined)[] } {
    const messages = getChatMessages(id);
    const kept = closedSentWith.get(id) ?? [];
    const same =
      kept.length === messages.length && kept.every(({ stored }, i) => isSameMessage(stored, messages[i]));
    return { turns: hydrateTurns(messages), sent: same ? kept.map(({ sent }) => sent) : [] };
  }

  /** The chats whose messages changed only by a rename. */
  const renamedIn = new Set<string>();
  function followMove(follow: AiFollow): void {
    const followed = (message: PersistedChatMessage): PersistedChatMessage =>
      message.context ? { ...message, context: message.context.map(follow) } : message;
    for (const [id, { store }] of records) if (store.followMove(follow)) renamedIn.add(id);
    for (const [id, kept] of closedSentWith) {
      closedSentWith.set(
        id,
        kept.map(({ stored, sent }) => ({ stored: followed(stored), sent: sent && followDraft(sent, follow) })),
      );
    }
    if (!hasStorage()) return;
    for (const { id } of untrack(metas)) {
      if (records.has(id)) continue;
      const stored = getChatMessages(id);
      const isIn = stored.some(({ context }) => context?.some((item) => follow(item) !== item));
      if (isIn) setChatMessages(id, stored.map(followed));
    }
  }

  function flushIndex(): void {
    const { index, evictedIds } = enforceSessionCap({ sessions: metas(), activeId: activeId() });
    for (const id of evictedIds) {
      // Eviction DELETES the session (cap enforcement) — its parked draft
      // goes with it (close/archive keep drafts).
      const wireId = records.get(id)?.store.sessionId ?? wireIds.get(id);
      records.get(id)?.store.cancel();
      records.get(id)?.dispose();
      records.delete(id);
      config.onSessionClosed?.(id);
      if (wireId) getAiDraftRegistry().drop(wireId);
      wireIds.delete(id);
      closedSentWith.delete(id);
      deleteChatMessages(id);
    }
    if (evictedIds.length) setMetas((ms) => ms.filter((m) => !evictedIds.includes(m.id)));
    setChatSessionsIndex(index);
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
        if (hasStorage()) setChatMessages(id, mapTurns(turns));
      }, 500),
    );
  }

  /** Write a session's messages immediately (used before disposing a store so a
   *  partial in-flight reply isn't lost). */
  function flushMessages(id: string, turns: ChatTurn[]): void {
    clearTimeout(msgTimers.get(id));
    setChatMessages(id, mapTurns(turns));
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
            // A rename is no activity of the chat: it keeps its place in the
            // history.
            const { lastActiveAt, ...patch } = change.patch;
            patchMeta(id, renamedIn.delete(id) ? patch : { ...patch, lastActiveAt: lastActiveAt! });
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
    patchMeta(id, { title: title.trim() });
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
  };
}
