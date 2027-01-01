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
import {
  documentOfContext,
  followItems,
  isSameFile,
  type AiContextItem,
  type AiFollow,
  type AiOpenDocument,
  type FilePlace,
} from "./ai-context.ts";
import {
  createAiRead,
  followDraft,
  getAiDraftRegistry,
  joinDrafts,
  type AiMessageFiles,
  type AiParkedDraft,
  type AiRead,
  type AiReadState,
} from "./create-ai-drafts.ts";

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
  incomplete?: "empty" | "pending" | "length";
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

/** A file that goes with a message that waits. */
export interface QueuedFile extends FilePlace {
  /** Its name in the message, for `removeQueuedFile`. It stays the same when
   *  the file was read. */
  key: string;
  kind: AiContextItem["kind"];
  label: string;
  state: Exclude<AiReadState, "none">;
}

/** A message that waits: for the reply in course, for the ones before it, or
 *  for its files. */
export interface QueuedMessage {
  id: number;
  /** What will be sent. */
  text: string;
  /** What goes with it, the document that was open first. */
  files: QueuedFile[];
  /** It said that a file could not be read. It waits for the person since then
   *  (`sendQueued`), also when the file is there again. */
  held: boolean;
}

/** Where a document is, and its name to show. */
export type DocumentPlace = Pick<AiOpenDocument, "label" | "path" | "rootId">;

/** What a user turn was sent with: its attached items, its mentions, and the
 *  document that was open. */
export interface SentWith extends Pick<AiParkedDraft, "items" | "tokens"> {
  /** Null: none went. Undefined: not known here (see `documentOfContext`), or
   *  the host tells no document. */
  document?: AiOpenDocument | null;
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
  /** The document that goes with an edit, or null for none. Without it, the
   *  one of the message that is edited. */
  document?: AiOpenDocument | null;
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
  /** Steering: the messages that wait, in order. */
  queued: () => QueuedMessage[];
  /** Drop one waiting message without sending it. */
  cancelQueued(id: number): void;
  /** One waiting message goes without one of its files (`QueuedFile.key`), and
   *  the mention of it is plain words in the message. */
  removeQueuedFile(id: number, key: string): void;
  /** The person sends a message that is held: without the files that could not
   *  be read, and with the ones that are there again, as they are now. */
  sendQueued(id: number): void;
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
  /** Re-run the trailing user turn, with the items and the document it was sent
   *  with: drops the last assistant reply (when one is trailing) and streams a
   *  fresh one in its place. While the document is read from the disk, or when
   *  it cannot be read, it waits like a message (`queued`), and the old reply
   *  stays. Asked again meanwhile, the new one takes the place of the one that
   *  waits. No-op while streaming or when there is no trailing conversation to
   *  retry. */
  retryLast(): Promise<void>;
  /** Send a user message and stream the reply. While a turn streams, or a file
   *  of it is still being read, the text QUEUES instead (steering), after the
   *  ones that already wait, and the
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
   *  the conversation, after the cut of an engine that cuts. `document`: the
   *  one of an edit, counted when it is open; without it, the open one. */
  requestSize(
    userMessage: string,
    document?: AiOpenDocument | null,
  ): { context: number; conversation: number };
  /** Where the document of a message is now, also renamed or moved since.
   *  Absent when the host tells no document. */
  documentPlace?: (document: AiOpenDocument) => DocumentPlace;
  /** A file or a folder was renamed or moved: what the messages were sent with,
   *  and what waits, follow it. */
  followMove(follow: AiFollow): void;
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
   *  the ones it had when the person sent it, and `document` the document that
   *  was open then, with its text of now (null: none). Without `document`, the
   *  one that is open now goes. */
  getContext?: (request: {
    document?: AiContextItem | null;
    history: ChatTurn[];
    items: AiContextItem[];
    mode?: AIChatMode;
    userMessage: string;
  }) => ChatContextResult;
  /** The open document that a message sent now goes with, or null. */
  getOpenDocument?: () => AiOpenDocument | null;
  /** That document with the text it has on the screen, also when it is not
   *  saved; null when it is not open any more. */
  documentOnScreen?: (document: AiOpenDocument) => AiContextItem | null;
  /** That document with the text it has on the disk. Fails when it is gone. */
  readDocument?: (document: AiOpenDocument) => Promise<AiContextItem>;
  /** Host side of `AiChatStore.documentPlace`. */
  documentPlace?: (document: AiOpenDocument) => DocumentPlace;
  /** How many renames and moves there were (`AiOpenDocument.moves`). */
  documentMoves?: () => number;
  /** Called when a reply with text came whole (used by Plan mode to persist the
   *  produced plan). */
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

/** A message as the person sent it: what it takes is decided then. */
interface OutgoingMessage extends AiMessageFiles {
  text: string;
  opts?: SendOptions;
  /** Undefined: the host tells no document. */
  document?: AiOpenDocument | null;
  /** The document read from the disk, when it was closed since. */
  documentRead?: AiRead;
  /** The past turn that it takes the place of, with the ones after it. */
  replaces?: { turn: ChatTurn; copied?: true };
  /** Regenerate: the turn of `replaces` stays, and only its reply is replaced.
   *  Nobody wrote it, so it never goes back to the field. */
  again?: true;
}

interface WaitingMessage extends OutgoingMessage {
  id: number;
  /** Why it could not be made. It keeps its place, and comes back with the
   *  others of its kind when the rest was sent. */
  failure?: AiChatError;
  /** The files (`QueuedFile.key`) that it said could not be read, and that the
   *  person did not answer for. */
  unread: Set<string>;
  settle: (outcome: SendOutcome) => void;
}

/** The reads that can bring one file, as one: the first that ends well does. */
function stateOf(group: readonly AiRead[]): AiReadState {
  const states = group.map((read) => read.state());
  return (["ready", "reading", "failed"] as const).find((state) => states.includes(state)) ?? "none";
}
const itemOf = (group: readonly AiRead[]): AiContextItem | undefined =>
  group.find((read) => read.state() === "ready")?.item();

/** The items of a message: the ones it had, and the ones read since. */
function itemsOf(message: AiMessageFiles): AiContextItem[] {
  const items = [...message.items];
  for (const group of message.reads) {
    const item = itemOf(group);
    if (item && !items.some(({ id }) => id === item.id)) items.push(item);
  }
  return items;
}

type AnyFile = FilePlace & { kind?: string };
const kindOf = ({ kind }: AnyFile): string => (kind === "dir" ? "folder" : (kind ?? "file"));
const isSame = (a: AnyFile, b: AnyFile): boolean =>
  kindOf(a) !== "selection" && kindOf(a) === kindOf(b) && isSameFile(a, b);

const DOCUMENT_KEY = "document";

/** The files of a message, each once: the open document stands for the same
 *  file attached or mentioned, like its chip does. `document`: where that one
 *  is now. `isBack`: a file whose read failed is there again. */
function filesOf(
  message: OutgoingMessage,
  document: DocumentPlace | null | undefined,
  isBack: (file: AnyFile) => boolean,
): QueuedFile[] {
  const files: QueuedFile[] = [];
  const add = (key: string, file: AnyFile & Pick<QueuedFile, "kind" | "label">, state: AiReadState): void => {
    if (state === "none" || (document && key !== DOCUMENT_KEY && isSame(file, document))) return;
    const { kind, label, path, rootId } = file;
    files.push({
      key,
      kind,
      label,
      state: state === "failed" && isBack(file) ? "ready" : state,
      ...(path !== undefined ? { path } : {}),
      ...(rootId !== undefined ? { rootId } : {}),
    });
  };
  if (document) {
    // An empty document sends nothing, so a mention of it is waited for: its
    // one chip says that too.
    const mentioned = message.reads.find(([read]) => isSame(read!.file, document));
    const state = message.documentRead?.state() ?? (mentioned && stateOf(mentioned));
    add(DOCUMENT_KEY, { ...document, kind: "file" }, state === undefined || state === "none" ? "ready" : state);
  }
  for (const item of message.items) add(item.id, item, "ready");
  message.reads.forEach((group) => add(readsKey(group), group[0]!.file, stateOf(group)));
  return files;
}
const readsKey = ([read]: readonly AiRead[]): string =>
  ["read", read!.file.kind, read!.file.rootId, read!.file.path, read!.file.label].join("\n");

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
  let turnIncomplete: "empty" | "pending" | "length" | undefined;
  let turnError: AiChatError | undefined;
  const [streaming, setStreaming] = createSignal(false);
  const [error, setError] = createSignal<AiChatError | null>(null);
  const [shown, setShown] = createSignal<readonly WaitingMessage[]>([]);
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
  let waiting: WaitingMessage[] = [];
  let lastQueuedId = 0;
  // A turn is another object after a rename of a file that it shows, and a
  // signal shows that only on the next flush: a turn is told by its last one.
  const renamedTurns = new WeakMap<ChatTurn, ChatTurn>();
  function lastOf(turn: ChatTurn): ChatTurn {
    const next = renamedTurns.get(turn);
    return next ? lastOf(next) : turn;
  }
  const indexOfTurn = (turns: readonly ChatTurn[], turn: ChatTurn): number =>
    turns.findIndex((one) => lastOf(one) === lastOf(turn));
  /** A turn runs. Plain, as a signal shows a write only on the next flush. */
  let running = false;

  function setWaiting(next: WaitingMessage[]): void {
    waiting = next;
    for (const message of next) for (const { key } of failedFiles(message)) message.unread.add(key);
    setShown([...next]);
  }

  /** Where the document of a message is now. A file is compared with it by the
   *  names of now: the items follow a rename too (`followMove`). */
  const placeOf = (document: AiOpenDocument): DocumentPlace => config.documentPlace?.(document) ?? document;
  const filesNow = (message: OutgoingMessage, isBack: (file: AnyFile) => boolean): QueuedFile[] =>
    filesOf(message, message.document && placeOf(message.document), isBack);

  /** The files of a message that could not be read. Not its document when that
   *  has a text on the screen by now: the text goes. */
  function failedFiles(message: OutgoingMessage): QueuedFile[] {
    const { document } = message;
    const isOpen = (file: AnyFile): boolean =>
      !!document && isSame(file, placeOf(document)) && textOnScreen(document) !== undefined;
    return filesNow(message, isOpen).filter(({ state }) => state === "failed");
  }

  /** The rows follow the screen: a file that failed can be there again, and be
   *  gone once more. What a row says that failed waits for the person from
   *  then on, also when nothing else moves the queue meanwhile. */
  function queued(): QueuedMessage[] {
    return shown().map((message) => {
      const files = filesNow(message, (file) => foundAgain(message, file) !== undefined);
      for (const { key, state } of files) if (state === "failed") message.unread.add(key);
      return { id: message.id, text: message.text, files, held: message.unread.size > 0 };
    });
  }

  /** The document as it is on the screen, when it has a text. */
  function textOnScreen(document: AiOpenDocument): AiContextItem | undefined {
    const item = config.documentOnScreen?.(document);
    return item?.content.trim() ? item : undefined;
  }

  /** A file of a message whose read failed, as the person has it now: the
   *  document open again, or the file attached to the conversation by a new
   *  read. An empty one is not there. */
  function foundAgain({ document }: OutgoingMessage, file: AnyFile): AiContextItem | undefined {
    const open = document && isSame(file, placeOf(document)) ? textOnScreen(document) : undefined;
    return open ?? getAiDraftRegistry().items(sessionId).find((item) => isSame(item, file) && item.content.trim() !== "");
  }

  /** Something of a waiting message changed: its row shows it, and it goes when
   *  that was all it waited for. */
  function waitingChanged(message: WaitingMessage): void {
    if (!waiting.includes(message)) return;
    setWaiting(waiting);
    void drainQueue();
  }

  /** Give the text of what was not sent back to the person, with its files. */
  function giveBack(messages: OutgoingMessage[]): SendOutcome {
    if (messages.length === 0) return;
    const drafts = messages.map((message): AiParkedDraft => ({
      text: message.text,
      tokens: [],
      ...message.opts?.draft,
      items: itemsOf(message),
    }));
    const reads = messages.flatMap((message) => message.reads.flat());
    if (getAiDraftRegistry().giveBack(sessionId, drafts.reduce(joinDrafts), reads)) return "returned";
  }

  /** Give an edit back as the edit it was. False when it can only be a draft:
   *  the message it is of is gone, or another edit has the place. */
  function giveBackEdit(message: OutgoingMessage): boolean {
    const { replaces } = message;
    const index = replaces ? indexOfTurn(messages(), replaces.turn) : -1;
    if (!replaces || index < 0) return false;
    return getAiDraftRegistry().giveBackEdit(
      sessionId,
      {
        text: message.text,
        tokens: [],
        ...message.opts?.draft,
        items: itemsOf(message),
        document: message.document,
        index,
        original: replaces.turn.content,
      },
      message.reads.flat(),
    );
  }

  /** Empty the queue without sending, and give its text back: an edit last, so
   *  that the drafts are behind it. A Regenerate only ends: its question and
   *  its old reply are in the conversation. */
  function giveBackWaiting(): void {
    const unsent = waiting;
    if (unsent.length === 0) return;
    setWaiting([]);
    const isEdit = ({ replaces }: OutgoingMessage): boolean => replaces !== undefined;
    const written = unsent.filter((message) => !message.again);
    let outcome = giveBack(written.filter((message) => !isEdit(message)));
    for (const message of written.filter(isEdit)) {
      outcome = giveBackEdit(message) ? "returned" : giveBack([message]);
    }
    for (const message of unsent) message.settle(outcome);
  }

  function providerReady(): boolean {
    return config.getProvider() !== null;
  }

  function resolveContext(
    history: ChatTurn[],
    items: AiContextItem[],
    document?: AiContextItem | null,
  ): ChatContextResolution {
    const lastIndex = history.length - 1;
    const mode = config.getMode?.();
    return normalizeContextResult(
      config.getContext?.({
        ...(document !== undefined ? { document } : {}),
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
    document?: AiContextItem | null,
    items = sent.items,
  ): { context: ChatContextResolution; history: ChatTurn[] } {
    const draft: ChatTurn[] = [...base, { role: "user", content }];
    const context = resolveContext(draft, items, document);
    const userTurn: ChatTurn = {
      role: "user",
      content,
      ...(context.items && context.items.length ? { context: context.items } : {}),
    };
    sentWith.set(userTurn, sent);
    return { context, history: [...base, userTurn] };
  }

  /** What a message takes from its conversation, at the moment it is sent. */
  function compose(
    text: string,
    opts: SendOptions | undefined,
    replaces?: OutgoingMessage["replaces"],
  ): OutgoingMessage {
    const document = opts?.document === undefined ? config.getOpenDocument?.() : opts.document;
    const files = getAiDraftRegistry().filesForMessage(sessionId, opts?.draft?.tokens);
    // The text of the open document goes in the place of the same file: a
    // reading of it changes nothing.
    const onScreen = document && config.documentOnScreen?.(document);
    const reads = onScreen?.content.trim()
      ? files.reads.filter(([read]) => !isSame(read!.file, placeOf(document!)))
      : files.reads;
    return {
      text,
      items: files.items,
      reads,
      ...(document !== undefined ? { document } : {}),
      ...(opts ? { opts } : {}),
      ...(replaces ? { replaces } : {}),
    };
  }

  /** Whether the message can leave now: each file of it was read. The text of
   *  the document is of this moment, so it is read only when nothing else is
   *  missing: `begin` starts to read one that is not open any more. */
  function isReady(message: OutgoingMessage, begin?: () => void): boolean {
    const { document } = message;
    if (message.reads.some((group) => stateOf(group) === "reading") || failedFiles(message).length > 0) return false;
    if (!document || !config.documentOnScreen || config.documentOnScreen(document)) return true;
    if (!message.documentRead) begin?.();
    return message.documentRead?.state() === "ready";
  }

  function documentOf({ document, documentRead }: OutgoingMessage): AiContextItem | null | undefined {
    return document ? (config.documentOnScreen?.(document) ?? documentRead?.item() ?? null) : document;
  }

  function readDocumentOf(message: WaitingMessage): void {
    const document = message.document!;
    const read = createAiRead({ ...placeOf(document), kind: "file" });
    message.documentRead = read;
    const reading = config.readDocument?.(document) ?? Promise.reject(new Error("no reader"));
    reading.then(read.land, read.fail);
    read.onSettled(() => waitingChanged(message));
    setWaiting(waiting);
  }

  /** Send the waiting messages, one turn each, in the order they were written:
   *  one whose files are not there yet holds the ones behind it. Each sender
   *  settles after its own turn, also a failed one, and a failure does not stop
   *  the ones behind it. The ones that could not be made come back together at
   *  the end, in the order they were written. */
  async function drainQueue(): Promise<void> {
    while (waiting.length > 0 && !running) {
      const next = waiting.find((message) => !message.failure);
      if (!next || !providerReady()) {
        // None can go: all come back, in their order.
        setError(next ? { code: "no_provider" } : waiting.at(-1)!.failure!);
        giveBackWaiting();
        return;
      }
      // After a failure it is for the person to send it.
      if (next.unread.size > 0) return;
      if (!isReady(next, () => readDocumentOf(next))) {
        // A document that is empty again: its row says that the read failed.
        setWaiting(waiting);
        return;
      }
      const turn = makeTurn(baseOf(next), next);
      if ("failure" in turn) {
        next.failure = turn.failure;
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

  /** The turns that a message goes after. The one it is of is there: see
   *  `cutTo`. */
  function baseOf({ again, replaces }: OutgoingMessage): ChatTurn[] {
    if (!replaces) return messages();
    return messages().slice(0, indexOfTurn(messages(), replaces.turn) + (again ? 1 : 0));
  }

  /** The conversation is `turns` from here on. What waits and is of a turn that
   *  is not there any more leaves the queue at once, whatever its row says: it
   *  would hold the ones behind it for nothing. The text of an edit stays, as a
   *  draft. */
  function cutTo(turns: ChatTurn[]): void {
    setMessages(turns.map(lastOf));
    const over = waiting.filter(({ replaces }) => replaces && indexOfTurn(turns, replaces.turn) < 0);
    if (over.length === 0) return;
    setWaiting(waiting.filter((message) => !over.includes(message)));
    const outcome = giveBack(over.filter(({ again }) => !again));
    for (const message of over) message.settle(message.again ? undefined : outcome);
  }

  /** The user turn after `base` (the last one of it, for a Regenerate), or why
   *  it cannot be made (no provider, a failure while its context is read): the
   *  typed message is NOT pushed into the history when nothing can answer it. */
  function makeTurn(
    base: ChatTurn[],
    message: OutgoingMessage,
  ): ReturnType<typeof appendUserTurn> | { failure: AiChatError } {
    if (!providerReady()) return { failure: { code: "no_provider" } };
    const sent: SentWith = {
      items: itemsOf(message),
      tokens: message.opts?.draft?.tokens ?? [],
      ...(message.document !== undefined ? { document: message.document } : {}),
      ...(message.replaces?.copied ? { copied: true } : {}),
    };
    const document = documentOf(message);
    // The same file attached is the document: only the text of now goes.
    const others = document?.content.trim()
      ? sent.items.filter((item) => !isSame(item, placeOf(message.document!)))
      : sent.items;
    try {
      if (message.again) return { context: resolveContext(base, others, document), history: base };
      return appendUserTurn(base, message.text, sent, document, others);
    } catch (e) {
      return { failure: { code: "unknown", message: e instanceof Error ? e.message : String(e) } };
    }
  }

  async function sendTurn(turn: ReturnType<typeof appendUserTurn>, opts?: SendOptions): Promise<void> {
    setError(null);
    cutTo(turn.history);
    await runTurn(turn.history, {
      ...(opts?.system !== undefined ? { system: opts.system } : {}),
      context: turn.context,
    });
  }

  /** What a turn of the conversation was sent with. A turn from before the app
   *  started only left the ids of its items: the ones attached now go, then the
   *  ones that were found when the chat was duplicated, and never one that it
   *  did not have. It is looked up each time, as they can be attached later.
   *  Its document is told by the names stored with the turn. */
  function sentWithOf(turn: ChatTurn): SentWith {
    const known = sentWith.get(lastOf(turn));
    if (known && !known.guessed) return known;
    const document =
      known?.document ?? (config.getOpenDocument ? documentOfContext(lastOf(turn).context, config.documentMoves?.()) : undefined);
    const found = [...getAiDraftRegistry().items(sessionId), ...(known?.items ?? [])];
    return {
      tokens: [],
      ...known,
      items: (lastOf(turn).context ?? []).flatMap(({ id }) => found.find((item) => item.id === id) ?? []),
      ...(document !== undefined ? { document } : {}),
      guessed: true,
    };
  }

  /** Send now, then what waits; or wait, when a file of it is not there yet.
   *  When it cannot be made, nothing changes in the conversation, and what the
   *  person wrote comes back. */
  async function sendOrWait(message: OutgoingMessage): Promise<SendOutcome> {
    // An edit, or a Regenerate, is of a past turn, so it does not wait for the
    // messages behind.
    const first = message.replaces !== undefined || waiting.length === 0;
    if (running || !first || (providerReady() && !isReady(message))) return enqueue(message);
    const turn = makeTurn(baseOf(message), message);
    if ("failure" in turn) {
      setError(turn.failure);
      return giveBack(message.opts?.draft ? [message] : []);
    }
    await sendTurn(turn, message.opts);
    await drainQueue();
  }

  function enqueue(message: OutgoingMessage): Promise<SendOutcome> {
    return new Promise<SendOutcome>((settle) => {
      lastQueuedId += 1;
      const queuedMessage: WaitingMessage = { ...message, id: lastQueuedId, unread: new Set(), settle };
      for (const read of message.reads.flat()) read.onSettled(() => waitingChanged(queuedMessage));
      setWaiting(message.replaces ? [queuedMessage, ...waiting] : [...waiting, queuedMessage]);
      void drainQueue();
    });
  }

  async function sendMessage(text: string, opts?: SendOptions): Promise<SendOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return;
    // Steering: typing during a turn queues the message instead of dropping
    // it — it auto-sends when the in-flight turn finishes. The returned
    // promise settles when its own turn ran (drainQueue) or it leaves the
    // queue, NOT at queue time.
    return sendOrWait(compose(trimmed, opts));
  }

  /** Re-run the trailing user turn: drops the last assistant reply (when one is
   *  trailing) and streams a fresh one. The user turn stays in place — no new
   *  turn is pushed. The reply is dropped only when the request leaves
   *  (sendOrWait): the cut persists through the sessions effect. */
  async function retryLast(): Promise<void> {
    if (running) return;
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
    // One at a time: the last press reads the document again.
    const before = waiting.find(({ again }) => again);
    if (before) {
      setWaiting(waiting.filter((message) => message !== before));
      before.settle();
    }
    const { document, items } = sentWithOf(asked);
    await sendOrWait({
      text: asked.content,
      items,
      reads: [],
      ...(document !== undefined ? { document } : {}),
      replaces: { turn: asked },
      again: true,
    });
  }

  /** Edit a past user turn and re-run the conversation from it: drops the
   *  edited turn and everything after it, pushes the edited text as the new
   *  user turn and streams a fresh reply. */
  async function editAndResend(
    index: number,
    text: string,
    opts?: SendOptions,
  ): Promise<SendOutcome> {
    if (running) return;
    const edited = messages()[index];
    if (edited?.role !== "user") return;
    const trimmed = text.trim();
    if (!trimmed) return;
    // The history is cut only when the new turn exists (sendOrWait): the cut
    // persists through the sessions effect, so a no-provider edit would
    // otherwise permanently delete the later turns.
    const { copied, document } = sentWithOf(edited);
    return sendOrWait(
      compose(trimmed, { ...(document !== undefined ? { document } : {}), ...opts }, {
        turn: edited,
        ...(copied ? { copied } : {}),
      }),
    );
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
    running = true;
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
      // What came of a reply that failed, or that the person stopped, stays in
      // the chat only.
      const isWhole = !signal.aborted && finalError === undefined && finalIncomplete === undefined;
      if (isWhole && finalText.trim().length > 0) config.onAssistantTurn?.(finalText, mode);
      setStreamingText("");
      setStreamingReasoning("");
      setStreamingSources([]);
      setReasoningStartedAt(null);
      turnReasoningMs = undefined;
      turnIncomplete = undefined;
      turnError = undefined;
      setToolActivity([]);
      // A document read for a message that did not leave is of an earlier moment.
      for (const message of waiting) {
        if (message.documentRead?.state() === "ready") delete message.documentRead;
      }
      running = false;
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
    // It can be the one that held the others.
    void drainQueue();
  }

  /** Takes the files with these keys out of the message. */
  function removeFiles(message: WaitingMessage, keys: ReadonlySet<string>): void {
    const files = filesNow(message, () => false).filter(({ key }) => keys.has(key));
    for (const { key } of files) message.unread.delete(key);
    const isGone = (file: AnyFile, key?: string): boolean =>
      files.some((gone) => gone.key === key || isSame(gone, file));
    if (message.document && isGone(placeOf(message.document), DOCUMENT_KEY)) {
      message.document = null;
      delete message.documentRead;
    }
    message.items = message.items.filter((item) => !isGone(item, item.id));
    message.reads = message.reads.filter((group) => !isGone(group[0]!.file, readsKey(group)));
    const draft = message.opts?.draft;
    if (draft) {
      const tokens = draft.tokens.filter(({ ref }) =>
        ref.kind === "mention" ? !isGone(ref.entry) : !isGone({ kind: "selection" }, ref.itemId),
      );
      message.opts = { ...message.opts, draft: { ...draft, tokens } };
    }
  }

  function removeQueuedFile(id: number, key: string): void {
    const message = waiting.find((one) => one.id === id);
    if (!message) return;
    removeFiles(message, new Set([key]));
    waitingChanged(message);
  }

  function sendQueued(id: number): void {
    const message = waiting.find((one) => one.id === id);
    if (!message) return;
    const { document } = message;
    message.reads = message.reads.filter((group) => {
      const item = stateOf(group) === "failed" ? foundAgain(message, group[0]!.file) : undefined;
      if (item && !(document && isSame(item, placeOf(document)))) message.items = [...message.items, item];
      return !item;
    });
    if (document && message.documentRead?.state() === "failed") {
      const item = foundAgain(message, placeOf(document));
      if (item) delete message.documentRead;
      if (item && !textOnScreen(document)) {
        message.documentRead = createAiRead({ ...placeOf(document), kind: "file" });
        message.documentRead.land(item);
      }
    }
    const failed = filesNow(message, () => false).filter(({ state }) => state === "failed");
    removeFiles(message, new Set(failed.map(({ key }) => key)));
    message.unread.clear();
    waitingChanged(message);
  }

  function followMove(follow: AiFollow): void {
    // `turns` has also what the signal does not show yet.
    setMessages((turns) => {
      let shows = false;
      const next = turns.map((turn) => {
        const sent = sentWith.get(turn);
        const context = turn.context?.map(follow);
        const isIn = context?.some((item, i) => item !== turn.context![i]) ?? false;
        const now = isIn ? { ...turn, context: context! } : turn;
        if (isIn) renamedTurns.set(turn, now);
        if (sent) sentWith.set(now, followDraft(sent, follow));
        shows ||= isIn;
        return now;
      });
      return shows ? next : turns;
    });
    for (const message of waiting) {
      const keys = new Map(message.items.map((item) => [item.id, follow(item).id]));
      message.items = followItems(message.items, follow);
      for (const group of message.reads) {
        const before = readsKey(group);
        for (const read of group) read.follow(follow);
        keys.set(before, readsKey(group));
      }
      message.unread = new Set([...message.unread].map((key) => keys.get(key) ?? key));
      const draft = message.opts?.draft;
      if (draft) message.opts = { ...message.opts, draft: followDraft(draft, follow) };
      // The document is read again from where it is. One that failed waits for
      // the person still.
      const read = message.documentRead;
      if (read && read.state() !== "failed" && follow(read.file) !== read.file) delete message.documentRead;
    }
    if (waiting.length > 0) {
      // After the tabs have the new name: with the old one, an open document
      // looks closed.
      void Promise.resolve().then(() => {
        setWaiting(waiting);
        return drainQueue();
      });
    }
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
    if (running) return;
    const turns = messages();
    if (!Number.isInteger(index) || index < 0 || index >= turns.length) return;
    // A fresh list (slice) — a snapshot taken before the restore is never
    // mutated. Nothing is sent to the model; no file is touched.
    cutTo(turns.slice(0, index + 1));
    setError(null);
    // One that left can have held the others. The next flush shows the cut.
    void Promise.resolve().then(drainQueue);
  }

  function systemPrompt(): string | undefined {
    return config.system?.(config.getMode?.());
  }

  function requestSize(
    userMessage: string,
    document?: AiOpenDocument | null,
  ): { context: number; conversation: number } {
    const context =
      resolveContext(
        [...messages(), { role: "user", content: userMessage }],
        getAiDraftRegistry().items(sessionId),
        document && (config.documentOnScreen?.(document) ?? null),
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
    removeQueuedFile,
    sendQueued,
    sentWith: (index) => {
      const turn = messages()[index];
      return turn?.role === "user" ? sentWithOf(turn) : undefined;
    },
    recordedSentWith: (index) => {
      const turn = messages()[index];
      return turn && sentWith.get(lastOf(turn));
    },
    editAndResend,
    retryLast,
    sendMessage,
    cancel,
    restoreCheckpoint,
    clear,
    ...(config.openFile ? { openFile: config.openFile } : {}),
    ...(config.documentPlace ? { documentPlace: config.documentPlace } : {}),
    followMove,
    systemPrompt,
    requestSize,
    listTools,
    sessionId,
  };
}
