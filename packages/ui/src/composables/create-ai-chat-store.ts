// Shared chat session store for every AI surface. Built ONCE inside
// createAppState (DJA-11D) and consumed by the sidebar chat (DJA-12), inline
// actions (DJA-13) and diagram-from-text (DJA-14) so streaming, cancellation
// and history live in a single place.
//
// Engine-agnostic: it only talks to the injected `AIProvider` (the MockProvider
// in M1; a real engine in DJA-11F). It owns the AbortController, the partial
// streaming buffer, and the message list.

import { createSignal } from "solid-js";
import { MAX_CONTEXT_MESSAGES, compactMessages } from "@markdraw/ai/compaction.ts";
import type {
  AIErrorCode,
  AIMessage,
  AIProvider,
  AITool,
  ToolApprovalRequest,
} from "@markdraw/ai/types.ts";
import type { AIChatMode } from "@markdraw/core/ai-prefs.ts";
import type { AiContextItem } from "./ai-context.ts";
import { getAiDraftRegistry, joinDrafts, type AiParkedDraft } from "./create-ai-drafts.ts";

/** One tool invocation surfaced during a turn (MCP server or in-process app
 *  tool). With the non-streaming engine these arrive after the loop resolves,
 *  so `status` is usually terminal by the time the UI renders it. */
export interface ToolActivity {
  toolCallId: string;
  toolName: string;
  /** Origin server id, or "app" for in-process tools. Only a name to show. */
  source?: string;
  /** Whether the tool is the app's own (see `AITool.inApp`): only `true` is.
   *  `false` is written down for a server that is named "app"; an older kept
   *  call says nothing. */
  inApp?: boolean;
  args?: unknown;
  /** `interrupted`: the turn ended (Stop, a closed chat) before the call did,
   *  so nobody accepted, refused or saw a result of it. */
  status: "running" | "done" | "error" | "interrupted";
  result?: unknown;
  /** The file this call created or changed, located when the call ended. The
   *  path in `args` alone is not enough later: the same relative path exists
   *  in other folders, and the open folders change. */
  file?: ChatFileLocation;
}

/** A file on the disk: the folder it was opened from and the path inside it. */
export interface ChatFileLocation {
  rootPath: string;
  path: string;
}

/** Per-run telemetry captured from the provider's terminal `usage` stream
 *  part (token totals + tool-call count, all optional). */
export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  toolCalls?: number;
}

export interface ChatTurnContextItem {
  id?: string;
  kind: "file" | "folder" | "selection";
  label: string;
  path?: string;
  rootId?: string;
  rootPath?: string;
  absolutePath?: string;
}

export interface ChatContextResolution {
  preamble?: string;
  items?: ChatTurnContextItem[];
}

export type ChatContextResult = ChatContextResolution | string | undefined;

/** One URL source the model used on a turn (deduped by `url`, arrival order). */
export interface ChatTurnSource {
  id: string;
  url: string;
  title?: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  /** Accumulated reasoning text (assistant turns only, when any arrived). */
  reasoning?: string;
  /** Ms from the first `reasoning-delta` to the first following `text-delta`
   *  (or to the end of the turn, when no text followed). */
  reasoningMs?: number;
  /** URL sources used on this turn, deduped by `url` in arrival order. */
  sources?: ChatTurnSource[];
  /** The engine ended the run without a complete answer. */
  incomplete?: "empty" | "pending";
  /** The reply was stopped with a tool call still open. */
  interrupted?: true;
  /** Why this reply failed (assistant turns only). It stays with the reply:
   *  `store.error()` is only the failure of the last send. */
  error?: AiChatError;
  /** Context metadata used for this user turn. The raw context text is not
   *  stored; this is only the small display/debug snapshot shown in chat. */
  context?: ChatTurnContextItem[];
  /** Tool calls the assistant made on this turn (assistant turns only). */
  tools?: ToolActivity[];
  /** Per-run telemetry, attached when the provider reported it (assistant
   *  turns only). */
  usage?: TurnUsage;
}

/** What failed. The provider's own words come in `message`; `no_provider` is
 *  the app's, and the screen reads its text in the language of the moment. */
export type AiChatError =
  | { code: AIErrorCode; message: string }
  | { code: "no_provider"; message?: undefined };

/** The name of the app as the source of one of its own tools. Never "app": a
 *  server can have that id, and the person must tell them apart. */
export const APP_TOOL_SOURCE = "Markdraw";

/** Where a call of the conversation says it comes from. A server says its id.
 *  A call kept by an older version has no mark: "app" there says nothing, as
 *  it did then. */
export function toolSourceLabel(tool: Pick<ToolActivity, "inApp" | "source">): string | undefined {
  if (tool.inApp) return APP_TOOL_SOURCE;
  return tool.source === "app" && tool.inApp === undefined ? undefined : tool.source || undefined;
}

/** The calls of a turn that ended: one still open will never end. */
export function settleOpenCalls(tools: ToolActivity[]): ToolActivity[] {
  return tools.map((t) => (t.status === "running" ? { ...t, status: "interrupted" as const } : t));
}

/** Whether the model gets this turn. A reply with no text (stopped, failed, or
 *  only calls or a thought) says nothing to it, and some providers refuse an
 *  empty message, which would stop the conversation for good. */
function isForTheModel(turn: ChatTurn): boolean {
  return turn.role === "user" || turn.content.trim() !== "";
}

/** A message that waits for the reply in course to end. */
export interface QueuedMessage {
  id: number;
  /** What will be sent. */
  text: string;
}

/** What a user turn was sent with: its attached items and its mentions. */
export interface SentWith extends Pick<AiParkedDraft, "items" | "tokens"> {
  /** The turn came with a duplicated chat, whose own list does not have the
   *  items: an edit of the turn has to bring them all. */
  copied?: true;
  /** Not known, only what could be found: the message is from before the app
   *  started, and just the ids of its items are stored. */
  guessed?: true;
}

/** Options of a send. */
export interface SendOptions {
  system?: string;
  /** What the person had in the field: the text as typed (a "/command" not
   *  expanded), its mentions and their items. It is what comes back when the
   *  message is not sent. */
  draft?: AiParkedDraft;
}

/** How a send ended. "returned": it was not sent and the composer on the
 *  screen has it again, with its mentions, so their items must stay. */
export type SendOutcome = "returned" | void;

export interface AiChatStore {
  /** Completed turns (user + assistant). */
  messages: () => ChatTurn[];
  /** The assistant text accumulated for the in-flight turn (empty when idle). */
  streamingText: () => string;
  /** Tool activity for the in-flight turn (cleared when it finalizes). */
  toolActivity: () => ToolActivity[];
  /** Reasoning text for the in-flight turn (empty when idle). */
  streamingReasoning: () => string;
  /** Sources for the in-flight turn, deduped by `url` (empty when idle). */
  streamingSources: () => ChatTurnSource[];
  /** Timestamp (ms) of the first `reasoning-delta` of the in-flight turn, or
   *  null when no reasoning has arrived (lets the UI count duration live). */
  reasoningStartedAt: () => number | null;
  /** True while a turn is streaming. */
  streaming: () => boolean;
  /** Last non-aborted error, or null. */
  error: () => AiChatError | null;
  /** Whether a provider is configured (drives the empty-state vs ready UI). */
  providerReady: () => boolean;
  /** Steering: the messages that wait while a turn streams, in order. */
  queued: () => QueuedMessage[];
  /** Drop one waiting message without sending it. */
  cancelQueued(id: number): void;
  /** The person took a file out of the context: the waiting messages go
   *  without it, and its mention is plain words in them. */
  withdrawQueued(matches: (file: { kind?: string; path?: string; rootId?: string }) => boolean): void;
  /** What the user turn at `index` was sent with. */
  sentWith(index: number): SentWith | undefined;
  /** The same, without a guess from the items attached now: what a chat that is
   *  closed keeps. */
  recordedSentWith(index: number): SentWith | undefined;
  /** Edit a PAST user turn and re-run from it: truncates the history to the
   *  turns before `index`, pushes the edited text as the new user turn and
   *  streams a fresh reply — everything after the edited turn is dropped.
   *  No-op while streaming, when `index` isn't a user turn, or when the text
   *  is blank. */
  editAndResend(index: number, text: string, opts?: SendOptions): Promise<SendOutcome>;
  /** Re-run the trailing user turn, with the items it was sent with: drops the
   *  last assistant reply (when one is trailing) and streams a fresh one in its
   *  place. No-op while streaming or
   *  when there is no trailing conversation to retry. */
  retryLast(): Promise<void>;
  /** Send a user message and stream the reply. While a turn streams the text
   *  QUEUES instead (steering), after the ones that already wait, and the
   *  returned promise settles only when its own turn completes — or when it
   *  leaves the queue unsent (Stop, its ×). No-op when the text is blank. */
  sendMessage(text: string, opts?: SendOptions): Promise<SendOutcome>;
  /** Abort the in-flight turn. The partial reply (if any) is kept as history.
   *  The text of the waiting messages goes back to the composer. */
  cancel(): void;
  /** Checkpoint restore: keep turns `0..index` (inclusive), drop the rest and
   *  clear the error. Sends nothing to the model and touches no files.
   *  No-op while streaming or when `index` is out of range. */
  restoreCheckpoint(index: number): void;
  /** Clear history, error and any in-flight turn. */
  clear(): void;
  /** Open a file that a reply created or changed, by the place recorded when
   *  the call ended. Absent when the host cannot open files. */
  openFile?: (file: ChatFileLocation) => void;
  /** The default system prompt applied to turns, if the host configured one
   *  (used by the context-usage display). */
  systemPrompt(): string | undefined;
  /** Characters of the next request, as it is sent: the text of the attached
   *  context (documents, selections, mentions, skills of `userMessage`), and
   *  the conversation, after the cut of an engine that cuts. */
  requestSize(userMessage: string): { context: number; conversation: number };
  /** Resolve the tools that go with a request — for the context-usage display.
   *  None when the provider takes none. Swallows errors (returns []), like the send path. */
  listTools(): Promise<AITool[]>;
  /** The conversation id this store sends with every turn (`config.sessionId`
   *  or a generated uuid), stable for the chat's lifetime — the SAME after a
   *  close + reopen from history. Per-chat composer state (the draft registry)
   *  keys by it, never by the store object. */
  sessionId: string;
}

export interface AiChatStoreConfig {
  /** Returns the active provider, or null when none is configured. */
  getProvider: () => AIProvider | null;
  /** The chat mode of this conversation. Read once, when a turn begins: the
   *  callbacks below get the mode of the turn they serve, and a change during
   *  a reply is for the next message. */
  getMode?: () => AIChatMode;
  /** Optional default system prompt applied to every turn. */
  system?: (mode?: AIChatMode) => string | undefined;
  /** Tools the assistant may call this turn (MCP servers + in-process app
   *  tools). Resolved lazily per send so newly-connected MCP servers are
   *  picked up. Errors here are swallowed — the turn proceeds tool-less. */
  getTools?: (mode?: AIChatMode) => AITool[] | Promise<AITool[]>;
  /** Max tool-calling steps, forwarded to the engine (default 30). */
  maxSteps?: number;
  /** Restored turns to seed history on construction (multi-chat hydration).
   *  Omitted for the single-session and inline stores. */
  initialMessages?: ChatTurn[];
  /** What each of `initialMessages` was sent with, by index, when the app still
   *  knows (a chat duplicated, or opened from the history). */
  initialSentWith?: readonly (SentWith | undefined)[];
  /** Stable per-conversation id, forwarded as `sessionId` on every chat call
   *  (OpenCode Go needs it as `x-opencode-session`). Without one, the store
   *  generates an id once on creation and reuses it for all its turns. */
  sessionId?: string;
  /** Explicit context preamble (attached files/selections) injected into the
   *  message SENT to the model. The displayed turn stays clean — only the
   *  outgoing copy carries it. Resolved when the message leaves; `items` are
   *  the ones it had when the person sent it. */
  getContext?: (request: {
    history: ChatTurn[];
    items: AiContextItem[];
    mode?: AIChatMode;
    userMessage: string;
  }) => ChatContextResult;
  /** Called when an assistant turn finalizes with non-empty text (used by Plan
   *  mode to persist the produced plan). */
  onAssistantTurn?: (content: string, mode?: AIChatMode) => void;
  /** Where the path of a finished tool call is on the disk, or null when the
   *  host cannot tell. `inApp`: the call was to a tool of the app itself. */
  locateFile?: (path: string, inApp: boolean) => ChatFileLocation | null;
  /** Host side of `AiChatStore.openFile`. */
  openFile?: (file: ChatFileLocation) => void;
  /** Engine-level Accept/Reject gate for prompt-tier tools, forwarded into
   *  ChatOptions. When set, pass UNWRAPPED tools (the engine enforces). */
  onApprovalRequest?: (req: ToolApprovalRequest, mode?: AIChatMode) => Promise<boolean>;
}

function appendTextDelta(current: string, delta: string): string {
  if (!delta) return current;
  if (!current) return delta;
  if (delta.startsWith(current)) return delta;
  return current + delta;
}

interface RunTurnOptions {
  context: ChatContextResolution;
  system?: string;
}

function normalizeContextResult(result: ChatContextResult): ChatContextResolution {
  if (typeof result === "string") return result ? { preamble: result } : {};
  return result ?? {};
}

export function createAiChatStore(config: AiChatStoreConfig): AiChatStore {
  const [messages, setMessages] = createSignal<ChatTurn[]>(config.initialMessages ?? []);
  const [streamingText, setStreamingText] = createSignal("");
  const [streamingReasoning, setStreamingReasoning] = createSignal("");
  const [streamingSources, setStreamingSources] = createSignal<ChatTurnSource[]>([]);
  const [reasoningStartedAt, setReasoningStartedAt] = createSignal<number | null>(null);
  const [toolActivity, setToolActivity] = createSignal<ToolActivity[]>([]);
  // Per-turn state mirrored outside `runTurn` so `clear()` can drop it even
  // while the turn's finally-append is still pending.
  let turnReasoningMs: number | undefined;
  let turnIncomplete: "empty" | "pending" | undefined;
  let turnError: AiChatError | undefined;
  const [streaming, setStreaming] = createSignal(false);
  const [error, setError] = createSignal<AiChatError | null>(null);
  const [queued, setQueued] = createSignal<QueuedMessage[]>([]);
  let controller: AbortController | null = null;
  const sessionId = config.sessionId || crypto.randomUUID();
  // What each user turn was sent with. In memory only, like the attached items.
  const sentWith = new WeakMap<ChatTurn, SentWith>();
  config.initialMessages?.forEach((turn, i) => {
    const sent = config.initialSentWith?.[i];
    if (sent) sentWith.set(turn, sent);
  });
  // A send made while a turn streams must NOT settle at queue time: it did not
  // run yet. This list is the queue; the signal above shows it.
  let waiting: (QueuedMessage & {
    /** The attached items, as they were when the person sent it. */
    items: AiContextItem[];
    opts?: SendOptions;
    /** Why it could not be made. It keeps its place, and comes back with the
     *  others of its kind when the rest was sent. */
    failure?: AiChatError;
    settle: (outcome: SendOutcome) => void;
  })[] = [];
  let lastQueuedId = 0;

  function setWaiting(next: typeof waiting): void {
    waiting = next;
    setQueued(next.map(({ id, text }) => ({ id, text })));
  }

  /** Give the text of what was not sent back to the person. */
  function giveBack(drafts: AiParkedDraft[]): SendOutcome {
    if (drafts.length === 0) return;
    if (getAiDraftRegistry().giveBack(sessionId, drafts.reduce(joinDrafts))) return "returned";
  }

  /** Empty the queue without sending, and give its text back. */
  function giveBackWaiting(): void {
    const unsent = waiting;
    if (unsent.length === 0) return;
    setWaiting([]);
    const outcome = giveBack(
      unsent.map(({ items, opts, text }) => ({ text, tokens: [], ...opts?.draft, items })),
    );
    for (const message of unsent) message.settle(outcome);
  }

  function providerReady(): boolean {
    return config.getProvider() !== null;
  }

  function resolveContext(history: ChatTurn[], items: AiContextItem[]): ChatContextResolution {
    const lastIndex = history.length - 1;
    const mode = config.getMode?.();
    return normalizeContextResult(
      config.getContext?.({
        history,
        items,
        ...(mode ? { mode } : {}),
        userMessage: history[lastIndex]?.content ?? "",
      }),
    );
  }

  function appendUserTurn(
    base: ChatTurn[],
    content: string,
    sent: SentWith,
  ): { context: ChatContextResolution; history: ChatTurn[] } {
    const draft: ChatTurn[] = [...base, { role: "user", content }];
    const context = resolveContext(draft, sent.items);
    const userTurn: ChatTurn = {
      role: "user",
      content,
      ...(context.items && context.items.length ? { context: context.items } : {}),
    };
    sentWith.set(userTurn, sent);
    return { context, history: [...base, userTurn] };
  }

  /** Send the waiting messages, one turn each, once the current turn settled.
   *  Each sender settles after its own turn, also a failed one, and a failure
   *  does not stop the ones behind it. The ones that could not be made come
   *  back together at the end, in the order they were written. */
  async function drainQueue(): Promise<void> {
    while (waiting.length > 0 && !streaming()) {
      const next = waiting.find((message) => !message.failure);
      if (!next || !providerReady()) {
        // None can go: all come back, in their order.
        setError(next ? { code: "no_provider" } : waiting.at(-1)!.failure!);
        giveBackWaiting();
        return;
      }
      const turn = makeTurn(messages(), next.text, {
        items: next.items,
        tokens: next.opts?.draft?.tokens ?? [],
      });
      if ("failure" in turn) {
        waiting = waiting.map((m) => (m === next ? { ...m, failure: turn.failure } : m));
        continue;
      }
      setWaiting(waiting.filter((message) => message !== next));
      try {
        await sendTurn(turn, next.opts);
      } finally {
        next.settle();
      }
    }
  }

  /** The user turn after `base`, or why it cannot be made (no provider, a
   *  failure while its context is read): the typed message is NOT pushed into
   *  the history when nothing can answer it. */
  function makeTurn(
    base: ChatTurn[],
    text: string,
    sent: SentWith,
  ): ReturnType<typeof appendUserTurn> | { failure: AiChatError } {
    if (!providerReady()) return { failure: { code: "no_provider" } };
    try {
      return appendUserTurn(base, text, sent);
    } catch (e) {
      return { failure: { code: "unknown", message: e instanceof Error ? e.message : String(e) } };
    }
  }

  async function sendTurn(turn: ReturnType<typeof appendUserTurn>, opts?: SendOptions): Promise<void> {
    setError(null);
    setMessages(turn.history);
    await runTurn(turn.history, {
      ...(opts?.system !== undefined ? { system: opts.system } : {}),
      context: turn.context,
    });
  }

  /** What a message takes from its conversation, at the moment it is sent. */
  function attachedItems(opts?: SendOptions): AiContextItem[] {
    return getAiDraftRegistry().itemsForMessage(sessionId, opts?.draft?.tokens);
  }

  /** What a turn of the conversation was sent with. A turn from before the app
   *  started only left the ids of its items: the ones attached now go, then the
   *  ones that were found when the chat was duplicated, and never one that it
   *  did not have. It is looked up each time, as they can be attached later. */
  function sentWithOf(turn: ChatTurn): SentWith {
    const known = sentWith.get(turn);
    if (known && !known.guessed) return known;
    const found = [...getAiDraftRegistry().items(sessionId), ...(known?.items ?? [])];
    return {
      tokens: [],
      ...known,
      items: (turn.context ?? []).flatMap(({ id }) => found.find((item) => item.id === id) ?? []),
      guessed: true,
    };
  }

  /** Send now, then what waits. When it cannot be made, nothing changes in the
   *  conversation, and what the person wrote comes back. */
  async function sendNow(
    base: ChatTurn[],
    text: string,
    opts?: SendOptions,
    copied?: true,
  ): Promise<SendOutcome> {
    const items = attachedItems(opts);
    const tokens = opts?.draft?.tokens ?? [];
    const turn = makeTurn(base, text, { items, tokens, ...(copied ? { copied } : {}) });
    if ("failure" in turn) {
      setError(turn.failure);
      return giveBack(opts?.draft ? [{ ...opts.draft, items }] : []);
    }
    await sendTurn(turn, opts);
    await drainQueue();
  }

  async function sendMessage(text: string, opts?: SendOptions): Promise<SendOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return;
    // Steering: typing during a turn queues the message instead of dropping
    // it — it auto-sends when the in-flight turn finishes. The returned
    // promise settles when its own turn ran (drainQueue) or it leaves the
    // queue, NOT at queue time.
    if (streaming()) {
      return new Promise<SendOutcome>((settle) => {
        lastQueuedId += 1;
        setWaiting([
          ...waiting,
          { id: lastQueuedId, text: trimmed, items: attachedItems(opts), settle, ...(opts ? { opts } : {}) },
        ]);
      });
    }
    return sendNow(messages(), trimmed, opts);
  }

  /** Re-run the trailing user turn: drops the last assistant reply (when one is
   *  trailing) and streams a fresh one. The user turn stays in place — no new
   *  turn is pushed. */
  async function retryLast(): Promise<void> {
    if (streaming()) return;
    // Check the provider BEFORE truncating: the slice below persists through
    // the sessions effect, so a no-provider retry would otherwise permanently
    // delete the old reply and leave only an error behind.
    if (!providerReady()) {
      setError({ code: "no_provider" });
      return;
    }
    const turns = messages();
    if (turns.length === 0) return;
    const history = turns.at(-1)?.role === "assistant" ? turns.slice(0, -1) : [...turns];
    // Without a trailing user turn there is nothing to re-ask.
    const asked = history.at(-1);
    if (asked?.role !== "user") return;
    const context = resolveContext(history, sentWithOf(asked).items);
    setError(null);
    setMessages(history);
    await runTurn(history, { context });
    await drainQueue();
  }

  /** Edit a past user turn and re-run the conversation from it: drops the
   *  edited turn and everything after it, pushes the edited text as the new
   *  user turn and streams a fresh reply. */
  async function editAndResend(
    index: number,
    text: string,
    opts?: SendOptions,
  ): Promise<SendOutcome> {
    if (streaming()) return;
    if (messages()[index]?.role !== "user") return;
    const trimmed = text.trim();
    if (!trimmed) return;
    // The history is cut only when the new turn exists (sendNow): the cut
    // persists through the sessions effect, so a no-provider edit would
    // otherwise permanently delete the later turns.
    return sendNow(messages().slice(0, index), trimmed, opts, sentWithOf(messages()[index]!).copied);
  }

  /** The `file` of a finished call that names one, or nothing to add. The app's
   *  edit tool answers with `editedPath` when it edited another path than the
   *  one it was asked for. */
  function locatedFile(activity: ToolActivity, result: unknown): { file?: ChatFileLocation } {
    const field = (value: unknown, name: string): unknown =>
      typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
    const edited = activity.inApp ? field(result, "editedPath") : undefined;
    const path = edited ?? field(activity.args, "path");
    if (typeof path !== "string" || !path.trim()) return {};
    const file = config.locateFile?.(path.trim(), activity.inApp === true);
    return file ? { file } : {};
  }

  /** Streams one assistant turn for `history` (which must end with the user
   *  turn being answered): provider resolution, the streaming buffer, tool
   *  activity, and the finally-append of the consolidated reply. Shared by
   *  sendTurn and retryLast. */
  async function runTurn(history: ChatTurn[], opts: RunTurnOptions): Promise<void> {
    const provider = config.getProvider();
    if (!provider) {
      setError({ code: "no_provider" });
      return;
    }

    setStreamingText("");
    setStreamingReasoning("");
    setStreamingSources([]);
    setReasoningStartedAt(null);
    turnReasoningMs = undefined;
    turnIncomplete = undefined;
    turnError = undefined;
    setToolActivity([]);
    setStreaming(true);
    controller = new AbortController();
    const { signal } = controller;
    // The whole turn runs in this mode. `resolveContext` read the same one:
    // nothing is awaited between the send and this line.
    const mode = config.getMode?.();
    // Per-run telemetry (the `usage` part precedes `done`); attached to the
    // finalized assistant turn in the finally-append below.
    let turnUsage: TurnUsage | undefined;

    // Inject the explicit context (attached files/selections) into the latest
    // user message that's SENT to the model — the stored/displayed turn above
    // stays clean so the chat doesn't show the raw context dump.
    const { context } = opts;
    const sent = history.filter(isForTheModel);
    const lastIndex = sent.length - 1;
    const aiMessages: AIMessage[] = sent.map((t, i) => ({
      role: t.role,
      content: i === lastIndex && context.preamble ? `${context.preamble}\n\n${t.content}` : t.content,
    }));

    // Resolve tools lazily so newly-connected MCP servers are picked up. A
    // failure to list tools must not block the chat — proceed tool-less.
    let tools: AITool[] | undefined;
    try {
      tools = config.getTools ? await config.getTools(mode) : undefined;
    } catch {
      tools = undefined;
    }

    try {
      const stream = provider.chat(aiMessages, {
        system: opts.system ?? config.system?.(mode),
        signal,
        sessionId,
        ...(tools && tools.length
          ? {
              tools,
              ...(config.maxSteps != null ? { maxSteps: config.maxSteps } : {}),
              // Engine-level approval gate (F3): tools arrive unwrapped and
              // the engine asks before running prompt-tier ones.
              ...(config.onApprovalRequest
                ? {
                    onApprovalRequest: (req: ToolApprovalRequest) =>
                      config.onApprovalRequest!(req, mode),
                  }
                : {}),
            }
          : {}),
      });
      for await (const part of stream) {
        if (part.type === "text-delta") {
          if (reasoningStartedAt() !== null && turnReasoningMs === undefined) {
            turnReasoningMs = Date.now() - reasoningStartedAt()!;
          }
          setStreamingText((prev) => appendTextDelta(prev, part.text));
        } else if (part.type === "reasoning-delta") {
          if (reasoningStartedAt() === null) setReasoningStartedAt(Date.now());
          setStreamingReasoning((prev) => appendTextDelta(prev, part.text));
        } else if (part.type === "source") {
          // Deduped by url (providers may repeat a url under different ids);
          // the url is stored as-is — scheme validation is the UI's job.
          const source: ChatTurnSource = {
            id: part.id,
            url: part.url,
            ...(part.title !== undefined ? { title: part.title } : {}),
          };
          setStreamingSources((prev) =>
            prev.some((s) => s.url === source.url) ? prev : [...prev, source],
          );
        } else if (part.type === "incomplete") {
          turnIncomplete = part.reason;
        } else if (part.type === "tool-call") {
          setToolActivity((prev) => [
            ...prev,
            {
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              source: part.source,
              ...(part.inApp ? { inApp: true } : part.source === "app" ? { inApp: false } : {}),
              args: part.args,
              status: "running",
            },
          ]);
        } else if (part.type === "tool-result") {
          const isError =
            part.isError === true ||
            (typeof part.result === "object" &&
              part.result !== null &&
              (part.result as { isError?: boolean }).isError === true);
          // Stop settles an open request as "not approved". Nobody refused it:
          // the call stays open here and ends with the turn, below.
          const unanswered =
            signal.aborted &&
            typeof part.result === "object" &&
            part.result !== null &&
            (part.result as { rejected?: unknown }).rejected === true;
          if (unanswered) continue;
          setToolActivity((prev) =>
            prev.map((a) =>
              // Only the open call: some providers use the same id again in the
              // next step, and a call that ended keeps its own result.
              a.toolCallId === part.toolCallId && a.status === "running"
                ? {
                    ...a,
                    status: isError ? "error" : "done",
                    result: part.result,
                    ...(isError ? {} : locatedFile(a, part.result)),
                  }
                : a,
            ),
          );
        } else if (part.type === "usage") {
          turnUsage = {
            ...(part.inputTokens !== undefined ? { inputTokens: part.inputTokens } : {}),
            ...(part.outputTokens !== undefined ? { outputTokens: part.outputTokens } : {}),
            ...(part.toolCalls !== undefined ? { toolCalls: part.toolCalls } : {}),
          };
        } else if (part.type === "error") {
          // `aborted` is user-initiated — keep the partial reply, no error UI.
          if (part.code !== "aborted") {
            turnError = { code: part.code, message: part.message };
          }
          break;
        } else if (part.type === "done") {
          break;
        }
        // `citation` parts are ignored until file:line grounding lands.
      }
    } catch (e) {
      turnError = {
        code: "unknown",
        message: e instanceof Error ? e.message : String(e),
      };
    } finally {
      const finalText = streamingText();
      const turnTools = settleOpenCalls(toolActivity());
      const interrupted = signal.aborted && turnTools.some((t) => t.status === "interrupted");
      const finalReasoning = streamingReasoning();
      const finalSources = streamingSources();
      const startedAt = reasoningStartedAt();
      const finalReasoningMs =
        turnReasoningMs ?? (startedAt !== null ? Date.now() - startedAt : undefined);
      const finalIncomplete = turnIncomplete;
      const finalError = turnError;
      if (finalError) setError(finalError);
      if (
        finalText.length > 0 ||
        turnTools.length > 0 ||
        finalReasoning.length > 0 ||
        finalSources.length > 0 ||
        finalIncomplete !== undefined ||
        finalError !== undefined
      ) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: finalText,
            ...(finalReasoning.length > 0 ? { reasoning: finalReasoning } : {}),
            ...(finalReasoning.length > 0 && finalReasoningMs !== undefined
              ? { reasoningMs: finalReasoningMs }
              : {}),
            ...(finalSources.length > 0 ? { sources: finalSources } : {}),
            ...(finalIncomplete !== undefined ? { incomplete: finalIncomplete } : {}),
            ...(interrupted ? { interrupted: true as const } : {}),
            ...(finalError !== undefined ? { error: finalError } : {}),
            ...(turnTools.length ? { tools: turnTools } : {}),
            ...(turnUsage ? { usage: turnUsage } : {}),
          },
        ]);
      }
      if (finalText.trim().length > 0) config.onAssistantTurn?.(finalText, mode);
      setStreamingText("");
      setStreamingReasoning("");
      setStreamingSources([]);
      setReasoningStartedAt(null);
      turnReasoningMs = undefined;
      turnIncomplete = undefined;
      turnError = undefined;
      setToolActivity([]);
      setStreaming(false);
      controller = null;
    }
  }

  function cancel(): void {
    // Stop means stop: a waiting message must not fire right after.
    giveBackWaiting();
    controller?.abort();
  }

  function cancelQueued(id: number): void {
    const dropped = waiting.find((message) => message.id === id);
    if (!dropped) return;
    setWaiting(waiting.filter((message) => message !== dropped));
    dropped.settle();
  }

  function withdrawQueued(
    matches: (file: { kind?: string; path?: string; rootId?: string }) => boolean,
  ): void {
    setWaiting(
      waiting.map((message) => {
        const draft = message.opts?.draft;
        // The same list: another file of the message can still arrive in it.
        message.items.splice(0, Infinity, ...message.items.filter((item) => !matches(item)));
        return {
          ...message,
          ...(draft
            ? {
                opts: {
                  ...message.opts,
                  draft: {
                    ...draft,
                    tokens: draft.tokens.filter(({ ref }) => ref.kind !== "mention" || !matches(ref.entry)),
                  },
                },
              }
            : {}),
        };
      }),
    );
    // Also the ones that did not arrive yet.
    getAiDraftRegistry().withdrawMentions(sessionId, matches);
  }

  function clear(): void {
    cancel();
    setMessages([]);
    setStreamingText("");
    setStreamingReasoning("");
    setStreamingSources([]);
    setReasoningStartedAt(null);
    turnReasoningMs = undefined;
    turnIncomplete = undefined;
    turnError = undefined;
    setToolActivity([]);
    setError(null);
  }

  function restoreCheckpoint(index: number): void {
    if (streaming()) return;
    const turns = messages();
    if (!Number.isInteger(index) || index < 0 || index >= turns.length) return;
    // A fresh list (slice) — a snapshot taken before the restore is never
    // mutated. Nothing is sent to the model; no file is touched.
    setMessages(turns.slice(0, index + 1));
    setError(null);
  }

  function systemPrompt(): string | undefined {
    return config.system?.(config.getMode?.());
  }

  function requestSize(userMessage: string): { context: number; conversation: number } {
    const context =
      resolveContext(
        [...messages(), { role: "user", content: userMessage }],
        getAiDraftRegistry().items(sessionId),
      ).preamble ?? "";
    const request: AIMessage[] = [
      ...messages().filter(isForTheModel).map(({ role, content }) => ({ role, content })),
      { role: "user", content: context },
    ];
    // An engine that cuts does it with the attached text included.
    const sent = config.getProvider()?.keepsWholeHistory
      ? request
      : compactMessages(request, MAX_CONTEXT_MESSAGES);
    return {
      context: context.length,
      conversation: sent.slice(0, -1).reduce((n, message) => n + message.content.length, 0),
    };
  }

  async function listTools(): Promise<AITool[]> {
    try {
      if (config.getProvider()?.ignoresTools) return [];
      return config.getTools ? await config.getTools(config.getMode?.()) : [];
    } catch {
      return [];
    }
  }

  return {
    messages,
    streamingText,
    streamingReasoning,
    streamingSources,
    reasoningStartedAt,
    toolActivity,
    streaming,
    error,
    providerReady,
    queued,
    cancelQueued,
    withdrawQueued,
    sentWith: (index) => {
      const turn = messages()[index];
      return turn?.role === "user" ? sentWithOf(turn) : undefined;
    },
    recordedSentWith: (index) => {
      const turn = messages()[index];
      return turn && sentWith.get(turn);
    },
    editAndResend,
    retryLast,
    sendMessage,
    cancel,
    restoreCheckpoint,
    clear,
    ...(config.openFile ? { openFile: config.openFile } : {}),
    systemPrompt,
    requestSize,
    listTools,
    sessionId,
  };
}
