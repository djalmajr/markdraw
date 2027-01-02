import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
  useContext,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconCheck from "~icons/lucide/check";
import IconCircleAlert from "~icons/lucide/circle-alert";
import IconCopy from "~icons/lucide/copy";
import IconFilePlus from "~icons/lucide/file-plus";
import IconFileSearch from "~icons/lucide/file-search";
import IconFileText from "~icons/lucide/file-text";
import IconFolderPlus from "~icons/lucide/folder-plus";
import IconList from "~icons/lucide/list";
import IconListChecks from "~icons/lucide/list-checks";
import IconPenTool from "~icons/lucide/pen-tool";
import IconPencil from "~icons/lucide/pencil";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconSearch from "~icons/lucide/search";
import IconTrash from "~icons/lucide/trash-2";
import IconTerminal from "~icons/lucide/terminal";
import type {
  AiChatError,
  ChatFileLocation,
  ChatTurnContextItem,
  ChatTurnSource,
  ToolActivity,
  TurnUsage,
} from "../composables/create-ai-chat-store.ts";
import { toolSourceLabel } from "../composables/create-ai-chat-store.ts";
import { isInsideItsFolder } from "../composables/create-ai-chat-files.ts";
import {
  renderChatMarkdown,
  renderStreamingChatMarkdown,
} from "../lib/chat-markdown.ts";
import { ChainOfThought } from "./ai-elements/chain-of-thought.tsx";
import type { ChainOfThoughtStep } from "./ai-elements/chain-of-thought.tsx";
import { Checkpoint } from "./ai-elements/checkpoint.tsx";
import { FileTree } from "./ai-elements/file-tree.tsx";
import type { FileTreeEntry } from "./ai-elements/file-tree.tsx";
import { Reasoning } from "./ai-elements/reasoning.tsx";
import { Sources } from "./ai-elements/sources.tsx";
import { StackTrace } from "./ai-elements/stack-trace.tsx";
import { Terminal } from "./ai-elements/terminal.tsx";
import type { TerminalCommand } from "./ai-elements/terminal.tsx";
import { Tool } from "./ai-elements/tool.tsx";
import type { ToolState } from "./ai-elements/tool.tsx";
import { Bubble, BubbleContent } from "./ui/bubble.tsx";
import { Button } from "./ui/button.tsx";
import { Marker, MarkerContent, MarkerIcon } from "./ui/marker.tsx";
import { Message, MessageContent, MessageFooter } from "./ui/message.tsx";

const AI_WAITING_STATUS_MAX_DELAY_MS = 15_000;
const AI_WAITING_STATUS_MIN_DELAY_MS = 5_000;
const AI_TYPEWRITER_INTERVAL_MS = 18;
/** Consecutive read-only calls at/above which the turn collapses them into
 *  one ChainOfThought instead of one Tool line each. */
const CHAIN_OF_THOUGHT_MIN_READS = 3;
/** De-namespaced names that count as read-only research steps. */
const READ_ONLY_TOOL_NAMES = new Set([
  "read_file",
  "read",
  "search_workspace",
  "list_files",
  "read_active_doc",
]);

/** Takes the secrets of the person out of an address in an answer. The host
 *  gives it around the app: `content` comes here with the real values in it. */
export const ChatAddressGuard = createContext<(address: string) => string>((address) => address);

export interface AiMessageProps {
  content: string;
  /** Display-only transform applied to the reasoning, the tool titles, paths and
   *  output (e.g. restore scrubbed secret placeholders). The host already transforms `content`. */
  displayText?: (text: string) => string;
  role: "user" | "assistant";
  /** True for the in-flight assistant turn — renders a streaming cursor. */
  streaming?: boolean;
  /** Tool activity to surface with this turn. */
  tools?: ToolActivity[];
  /** Context snapshot used by this user turn. Raw context stays out of
   *  history; these small labels make the effective prompt auditable. */
  context?: ChatTurnContextItem[];
  /** Per-run token stats — rendered as a subtle span in the hover action bar
   *  (assistant turns, when the provider reported usage). */
  usage?: TurnUsage;
  /** Edit-and-resend this USER turn: the host loads its content into the
   *  composer for editing. The action renders only when this is provided. */
  onEdit?: () => void;
  /** Regenerate this reply. Only the host knows which turn is retryable (the
   *  last assistant one), so the action renders only when this is provided. */
  onRetry?: () => void;
  /** Accumulated reasoning text (assistant turns only, when any arrived). */
  reasoning?: string;
  /** Ms from the first reasoning chunk to the first following text chunk
   *  (or to the end of the turn, when no text followed). */
  reasoningMs?: number;
  /** Timestamp (ms) of the first reasoning chunk of the in-flight turn, or
   *  null/undefined when no reasoning has arrived. Drives the live duration
   *  while streaming. */
  reasoningStartedAt?: number | null;
  /** URL sources used on this turn, deduped by `url` upstream. */
  sources?: ChatTurnSource[];
  /** The engine ended the run without a complete answer. */
  incomplete?: "empty" | "pending" | "length";
  /** The reply was stopped with a tool call still open. */
  interrupted?: boolean;
  /** Why this reply failed. */
  error?: AiChatError;
  /** The failure is the one of the last send: announce it. A failure read
   *  again from the history is only shown. */
  errorIsNew?: boolean;
  /** Open a file that this reply created or changed. */
  onOpenFile?: (file: ChatFileLocation) => void;
  /** Restore the conversation up to this (user) turn. The action renders
   *  only when this is provided. */
  onRestoreCheckpoint?: () => void;
}

/** Drop the `<source>__` namespace prefix so a label reads "read_active_doc"
 *  rather than the raw "app__read_active_doc". */
function toolDisplayName(name: string): string {
  const idx = name.indexOf("__");
  return idx >= 0 ? name.slice(idx + 2) : name;
}

/** Compact count for the usage stats span: 1234 → "1.2k", 980 → "980". */
function formatTokenCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
}

/** Terminal-friendly text for a tool call: strings verbatim, everything else
 *  pretty-printed JSON. */
function formatToolValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** True when the approval gate turned this call down: the engine returns
 *  `{ rejected: true, … }` as the model-visible result without running the
 *  tool, so it arrives with status `done` (or `error` on the SDK denial
 *  path) — the result shape, not the status, says it never ran. */
function isRejectedTool(tool: ToolActivity): boolean {
  const result = tool.result;
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { rejected?: unknown }).rejected === true
  );
}

/** Raw text behind a settled call: the result when there is one, else the
 *  call itself (`<name> <args>`) — what the old expanded chip showed. */
function toolRawText(tool: ToolActivity): string {
  const result = formatToolValue(tool.result);
  if (result) return result;
  const args = formatToolValue(tool.args);
  return args
    ? `${toolDisplayName(tool.toolName)} ${args}`
    : toolDisplayName(tool.toolName);
}

type ToolActivityKind =
  | "create-file"
  | "create-folder"
  | "delete"
  | "edit-file"
  | "read-file"
  | "read-doc"
  | "list-files"
  | "search"
  | "plan"
  | "drawing"
  | "generic";

/** One of the app's own tools. Any other one, also when its name has `read_file` in it,
 *  is of a server, and the app does not know what it does. A call that an older version
 *  kept has no mark, and has the name. */
const isOfApp = (tool: ToolActivity): boolean => tool.inApp ?? tool.toolName.startsWith("app__");

function toolActivityKind(tool: ToolActivity): ToolActivityKind {
  if (!isOfApp(tool)) return "generic";
  const name = toolDisplayName(tool.toolName).toLowerCase();
  if (name.includes("create_file")) return "create-file";
  if (name.includes("create_folder")) return "create-folder";
  if (name === "delete" || name.startsWith("delete_")) return "delete";
  if (name.includes("edit_file") || name.includes("propose_edit")) return "edit-file";
  if (name.includes("read_active_doc")) return "read-doc";
  if (name.includes("read_file")) return "read-file";
  if (name.includes("list_files")) return "list-files";
  if (name.includes("search")) return "search";
  if (name.includes("update_plan")) return "plan";
  if (name.includes("excalidraw_write") || name.includes("excalidraw_generate")) return "drawing";
  return "generic";
}

function toolActivityIcon(tool: ToolActivity): JSX.Element {
  switch (toolActivityKind(tool)) {
    case "create-file":
      return <IconFilePlus width={13} height={13} />;
    case "create-folder":
      return <IconFolderPlus width={13} height={13} />;
    case "delete":
      return <IconTrash width={13} height={13} />;
    case "edit-file":
      return <IconPencil width={13} height={13} />;
    case "read-file":
      return <IconFileSearch width={13} height={13} />;
    case "read-doc":
      return <IconFileText width={13} height={13} />;
    case "list-files":
      return <IconList width={13} height={13} />;
    case "search":
      return <IconSearch width={13} height={13} />;
    case "plan":
      return <IconListChecks width={13} height={13} />;
    case "drawing":
      return <IconPenTool width={13} height={13} />;
    case "generic":
      return <IconTerminal width={13} height={13} />;
  }
}

function randomWaitingStatusIndex(count: number, current?: number): number {
  if (count <= 1) return 0;
  const next = Math.floor(Math.random() * count);
  return next === current ? (next + 1) % count : next;
}

function toolTargetPath(tool: ToolActivity): string {
  const args = tool.args;
  if (typeof args !== "object" || args === null) return "";
  const path = (args as { path?: unknown }).path;
  return typeof path === "string" ? path.trim() : "";
}

function toolSearchQuery(tool: ToolActivity): string {
  const args = tool.args;
  if (typeof args !== "object" || args === null) return "";
  const query = (args as { query?: unknown }).query;
  return typeof query === "string" ? query.trim() : "";
}

/** What a line says after its verb: the path when the call has one, the text of a search,
 *  else what such a tool works on. `display` puts the person's text in the place of a mark,
 *  before the cut: half a mark would stay on the screen. */
function toolTarget(tool: ToolActivity, kind: ToolActivityKind, display: (text: string) => string): string {
  const name = toolDisplayName(tool.toolName);
  if (kind === "search") {
    const query = [...display(toolSearchQuery(tool))];
    if (query.length === 0) return display(name);
    const text = query.length > 60 ? `${query.slice(0, 60).join("")}…` : query.join("");
    return useLocale() === "es" ? `«${text}»` : `“${text}”`;
  }
  const path = toolTargetPath(tool);
  if (path) return display(path);
  switch (kind) {
    case "create-file":
    case "edit-file":
    case "read-file":
      return m.ai_message_tool_file();
    case "delete":
      return name.toLowerCase().includes("folder") ? m.ai_message_tool_folder() : m.ai_message_tool_file();
    case "create-folder":
      return m.ai_message_tool_folder();
    case "read-doc":
      return m.ai_message_tool_active_document();
    case "list-files":
      return m.ai_message_tool_files();
    case "plan":
      return m.ai_message_tool_plan();
    case "drawing":
      return m.ai_message_tool_drawing();
    case "generic":
      return display(name);
  }
}

/** The verbs of a kind: while it runs, when it is done, when it failed, and when the
 *  person declined it. */
type Verbs = readonly [running: () => string, done: () => string, failed: () => string, declined: () => string];

const READ: Verbs = [m.ai_message_tool_read_running, m.ai_message_tool_read_done, m.ai_message_tool_read_failed, m.ai_message_tool_read_rejected];
const CREATE: Verbs = [m.ai_message_tool_create_running, m.ai_message_tool_create_done, m.ai_message_tool_create_failed, m.ai_message_tool_create_rejected];
const VERBS: Record<ToolActivityKind, Verbs> = {
  "create-file": CREATE,
  "create-folder": CREATE,
  delete: [m.ai_message_tool_delete_running, m.ai_message_tool_delete_done, m.ai_message_tool_delete_failed, m.ai_message_tool_delete_rejected],
  "edit-file": [m.ai_message_tool_edit_running, m.ai_message_tool_edit_done, m.ai_message_tool_edit_failed, m.ai_message_tool_edit_rejected],
  "read-file": READ,
  "read-doc": READ,
  "list-files": [m.ai_message_tool_list_running, m.ai_message_tool_list_done, m.ai_message_tool_list_failed, m.ai_message_tool_list_rejected],
  search: [m.ai_message_tool_search_running, m.ai_message_tool_search_done, m.ai_message_tool_search_failed, m.ai_message_tool_search_rejected],
  plan: [m.ai_message_tool_plan_running, m.ai_message_tool_plan_done, m.ai_message_tool_plan_failed, m.ai_message_tool_plan_rejected],
  drawing: [m.ai_message_tool_drawing_running, m.ai_message_tool_drawing_done, m.ai_message_tool_drawing_failed, m.ai_message_tool_drawing_rejected],
  generic: [m.ai_message_tool_running, m.ai_message_tool_ran, m.ai_message_tool_failed, m.ai_message_tool_rejected],
};

/** The words of one call, the same in a line of its own and in a list of steps. */
function toolLine(tool: ToolActivity, display: (text: string) => string): { verb: string; target: string } {
  useLocale();
  const kind = toolActivityKind(tool);
  const [running, done, failed, declined] = VERBS[kind];
  const verb = tool.status === "interrupted"
    ? m.ai_message_tool_interrupted
    : isRejectedTool(tool)
      ? declined
      : tool.status === "running" ? running : tool.status === "error" ? failed : done;
  return { verb: verb(), target: toolTarget(tool, kind, display) };
}

function contextDisplayLabel(item: ChatTurnContextItem): string {
  if (item.path !== undefined && item.path !== "") return item.path;
  return item.label;
}

function contextTitle(item: ChatTurnContextItem): string {
  useLocale();
  const lines: string[] = [
    item.absolutePath
      ? m.ai_message_context_absolute_path({ path: item.absolutePath })
      : undefined,
    item.path !== undefined
      ? m.ai_message_context_workspace_path({ path: item.path })
      : undefined,
    item.rootPath ? m.ai_message_context_workspace_root({ path: item.rootPath }) : undefined,
  ].filter((line) => line !== undefined);
  return lines.join("\n");
}

function AiWaitingIndicator(): JSX.Element {
  const statuses = (): string[] => {
    useLocale();
    return [
      m.ai_message_waiting_mapping_context(),
      m.ai_message_waiting_reading_workspace(),
      m.ai_message_waiting_checking_paths(),
      m.ai_message_waiting_weighing_edits(),
      m.ai_message_waiting_drafting_answer(),
      m.ai_message_waiting_verifying(),
    ];
  };
  const [statusIndex, setStatusIndex] = createSignal(
    randomWaitingStatusIndex(untrack(statuses).length),
  );
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  function nextDelay(): number {
    return (
      AI_WAITING_STATUS_MIN_DELAY_MS +
      Math.floor(
        Math.random() * (AI_WAITING_STATUS_MAX_DELAY_MS - AI_WAITING_STATUS_MIN_DELAY_MS),
      )
    );
  }

  function scheduleNextStatus(): void {
    statusTimer = setTimeout(() => {
      setStatusIndex((index) => randomWaitingStatusIndex(statuses().length, index));
      scheduleNextStatus();
    }, nextDelay());
  }

  scheduleNextStatus();
  onCleanup(() => clearTimeout(statusTimer));

  const status = (): string => {
    const values = statuses();
    return (values[statusIndex() % values.length] ?? "").replace(/[\s.\u2026]+$/u, "");
  };

  return (
    <span class="ai-message-waiting" aria-live="polite" role="status">
      <span class="ai-message-waiting-text">{status()}</span>
      <span class="ai-message-waiting-dots" aria-hidden="true">
        <span>.</span>
        <span>.</span>
        <span>.</span>
      </span>
    </span>
  );
}

/** The `command` string of a shell tool call, when the args carry one. */
function toolCommand(tool: ToolActivity): string | undefined {
  const args = tool.args;
  if (typeof args !== "object" || args === null) return undefined;
  const command = (args as { command?: unknown }).command;
  return typeof command === "string" && command.trim() ? command : undefined;
}

function isReadOnlyTool(tool: ToolActivity): boolean {
  return READ_ONLY_TOOL_NAMES.has(toolDisplayName(tool.toolName).toLowerCase());
}

/** True when the error text carries stack frames (`    at …` lines). */
function hasStackFrames(text: string): boolean {
  return text.split("\n").some((line) => line.startsWith("    at "));
}

type ToolSegment =
  | { kind: "tool"; tool: ToolActivity }
  | { kind: "cot"; tools: ToolActivity[] }
  | { kind: "terminal"; tool: ToolActivity; command: string };

/** Partition the turn's calls: runs of 3+ consecutive read-only calls
 *  collapse into one ChainOfThought; a shell call (`command` in args)
 *  becomes a Terminal; everything else stays a single Tool line. A grouped
 *  run never swallows a shell call — the run breaks there. */
function partitionTools(tools: ToolActivity[]): ToolSegment[] {
  const segments: ToolSegment[] = [];
  let run: ToolActivity[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    if (run.length >= CHAIN_OF_THOUGHT_MIN_READS) {
      segments.push({ kind: "cot", tools: run });
    } else {
      for (const tool of run) segments.push({ kind: "tool", tool });
    }
    run = [];
  };
  for (const tool of tools) {
    const command = toolCommand(tool);
    if (command !== undefined) {
      flushRun();
      segments.push({ kind: "terminal", tool, command });
    } else if (isReadOnlyTool(tool)) {
      run.push(tool);
    } else {
      flushRun();
      segments.push({ kind: "tool", tool });
    }
  }
  flushRun();
  return segments;
}

/** Canonical spelling of a target path for FileTree dedupe: backslashes
 *  become `/` and empty/`.` segments drop, so `./docs/a.md`, `docs//a.md`
 *  and `docs\a.md` are the same file as `docs/a.md`. */
function normalizeFileTreePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

/** True when the tool itself answered that it did not do it: the app's tools end with
 *  `{ status: "error" }` or `{ ok: false }`, which the engine reports as `done`. */
function answeredError(tool: ToolActivity): boolean {
  if (typeof tool.result !== "object" || tool.result === null) return false;
  const result = tool.result as { ok?: unknown; status?: unknown };
  return result.status === "error" || result.ok === false;
}

/** A call as the conversation shows it: one of the app's tools that answered with an error
 *  failed, and its line cannot say "Edited". */
const asShown = (tool: ToolActivity): ToolActivity =>
  tool.status === "done" && isOfApp(tool) && answeredError(tool) ? { ...tool, status: "error" } : tool;

/** Files created/edited in the turn, deduped by normalized path (first
 *  wins). Only `done` calls count: a running, failed or rejected
 *  create/edit never touched the file, so it must not show up as
 *  added/modified. */
function changedFiles(
  tools: ToolActivity[],
  openFile: ((file: ChatFileLocation) => void) | undefined,
  display: (text: string) => string,
): FileTreeEntry[] {
  const seen = new Set<string>();
  const files: FileTreeEntry[] = [];
  for (const tool of tools) {
    if (tool.status !== "done" || isRejectedTool(tool) || answeredError(tool)) continue;
    const name = toolDisplayName(tool.toolName).toLowerCase();
    const status =
      name === "create_file" || name === "create_folder"
        ? "added"
        : name === "edit_file"
          ? "modified"
          : undefined;
    if (!status) continue;
    const path = normalizeFileTreePath(display(toolTargetPath(tool)));
    if (!path) continue;
    // One row for one file. The recorded place says which file it is; without
    // one, the same words of two servers can be two files.
    const file = tool.file && isInsideItsFolder(tool.file) ? tool.file : undefined;
    const identity = file
      ? `${file.rootPath}\n${file.path}`
      : `${tool.source ?? ""}\n${toolTargetPath(tool).startsWith("/") ? "/" : ""}${path}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    files.push({
      path,
      status,
      ...(name === "create_folder"
        ? { folder: true }
        : file && openFile
          ? { onSelect: () => openFile(file) }
          : // The app does not know which file it is, or it is out of reach.
            { inert: true }),
    });
  }
  return files;
}

/** A single chat bubble. Kept separate from AiPanel so it's the extension point
 *  for markdown rendering / citation chips in M2. */
export function AiMessage(props: AiMessageProps): JSX.Element {
  // Copy feedback: the button briefly swaps to a check + "Copied" after a
  // successful clipboard write, then reverts.
  const [copied, setCopied] = createSignal(false);
  const [visibleContent, setVisibleContent] = createSignal(props.streaming ? "" : props.content);
  const [now, setNow] = createSignal(Date.now());
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let typewriterTimer: ReturnType<typeof setInterval> | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;

  function stopTypewriter(): void {
    clearInterval(typewriterTimer);
    typewriterTimer = undefined;
  }

  function startTypewriter(): void {
    if (typewriterTimer) return;
    typewriterTimer = setInterval(() => {
      const target = props.content;
      const current = visibleContent();
      if (!props.streaming || !target.startsWith(current)) {
        setVisibleContent(target);
        stopTypewriter();
        return;
      }
      const lag = target.length - current.length;
      if (lag <= 0) {
        stopTypewriter();
        return;
      }
      const step = Math.min(14, Math.max(1, Math.ceil(lag / 18)));
      const next = target.slice(0, current.length + step);
      setVisibleContent(next);
      if (next.length >= target.length) stopTypewriter();
    }, AI_TYPEWRITER_INTERVAL_MS);
  }

  createEffect(
    () => ({ target: props.content, streaming: props.streaming, current: visibleContent() }),
    ({ target, streaming, current }) => {
      if (!streaming) {
        stopTypewriter();
        setVisibleContent(target);
        return;
      }
      if (!target.startsWith(current)) {
        stopTypewriter();
        setVisibleContent(target);
        return;
      }
      if (target.length > current.length) startTypewriter();
    },
  );

  // Live reasoning clock: while the turn streams and the first reasoning
  // chunk has a timestamp, tick so the elapsed duration tracks wall time.
  createEffect(
    () => ({ streaming: props.streaming, startedAt: props.reasoningStartedAt }),
    ({ streaming, startedAt }) => {
      clearInterval(clockTimer);
      clockTimer = undefined;
      if (!streaming || startedAt === null || startedAt === undefined) return;
      setNow(Date.now());
      clockTimer = setInterval(() => setNow(Date.now()), 200);
    },
  );

  onCleanup(() => {
    clearTimeout(copiedTimer);
    stopTypewriter();
    clearInterval(clockTimer);
  });

  function copyMessage(): void {
    // clipboard is undefined in non-secure contexts (and write can be denied);
    // same defensive idiom as the file tree's copy-path action.
    void navigator.clipboard
      ?.writeText(props.content)
      .then(() => {
        setCopied(true);
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  }

  const copyLabel = (): string =>
    copied() ? (useLocale(), m.ai_message_copied()) : (useLocale(), m.ai_message_copy());
  const hasContent = (): boolean => visibleContent().trim().length > 0;
  const contextItems = (): ChatTurnContextItem[] => props.context ?? [];
  const display = (text: string): string => props.displayText?.(text) ?? text;
  const hideInAddress = useContext(ChatAddressGuard);

  // Per-run stats for the hover bar — arrows + compact numbers only (no i18n),
  // with the raw token counts in the title. Hidden unless a token count exists.
  const usageStats = (): { text: string; title: string } | undefined => {
    const usage = props.usage;
    if (!usage || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
      return undefined;
    }
    const compact: string[] = [];
    const raw: string[] = [];
    if (usage.inputTokens !== undefined) {
      compact.push(`↑${formatTokenCount(usage.inputTokens)}`);
      raw.push(`↑ ${usage.inputTokens}`);
    }
    if (usage.outputTokens !== undefined) {
      compact.push(`↓${formatTokenCount(usage.outputTokens)}`);
      raw.push(`↓ ${usage.outputTokens}`);
    }
    return { text: compact.join(" "), title: raw.join(" · ") };
  };

  const segments = createMemo(() => partitionTools((props.tools ?? []).map(asShown)));
  const files = createMemo(() => changedFiles(props.tools ?? [], props.onOpenFile, display));
  const reasoningDurationSeconds = (): number | undefined => {
    if (props.streaming) {
      const startedAt = props.reasoningStartedAt;
      if (startedAt === null || startedAt === undefined) return undefined;
      return Math.max(0, (now() - startedAt) / 1000);
    }
    if (props.reasoningMs !== undefined) return props.reasoningMs / 1000;
    const startedAt = props.reasoningStartedAt;
    return startedAt === null || startedAt === undefined
      ? undefined
      : Math.max(0, (now() - startedAt) / 1000);
  };
  // Memoized so each clock tick publishes a fresh duration value to
  // Reasoning as a reactive read of the `now` signal.
  const liveReasoningSeconds = createMemo(() => reasoningDurationSeconds());

  const terminalLabels = () => {
    useLocale();
    return {
      ran: m.ai_message_tool_ran(),
      running: m.ai_message_tool_running(),
      failedToRun: m.ai_message_tool_failed(),
      rejected: m.ai_message_tool_rejected(),
      interrupted: m.ai_message_tool_interrupted(),
      exitedWithCode: m.ai_message_terminal_exited_with_code(),
    };
  };
  const cotLabels = () => {
    useLocale();
    return {
      researching: m.ai_message_cot_researching(),
      researched: (steps: number, failed: number) =>
        failed > 0
          ? m.ai_message_cot_researched_failed({ steps, failed })
          : m.ai_message_cot_researched({ steps }),
      opensInNewTab: m.ai_message_opens_in_new_tab(),
    };
  };
  const stackLabels = () => {
    useLocale();
    return {
      failed: m.ai_message_stack_failed(),
      frameworkFrames: m.ai_message_stack_framework_frames(),
      emptyStack: m.ai_message_stack_empty(),
      frameIn: m.ai_message_stack_frame_in(),
    };
  };

  function renderToolSegment(segment: ToolSegment): JSX.Element {
    if (segment.kind === "cot") {
      const raws = segment.tools.map((tool) => display(toolRawText(tool)));
      const steps = segment.tools.map((tool, index): ChainOfThoughtStep => {
        const raw = raws[index]!;
        const rejected = isRejectedTool(tool);
        return {
          // Read on the screen: a change of language changes the text, and the row that
          // the person opened stays the same one.
          get title() {
            const line = toolLine(tool, display);
            return `${line.verb} ${line.target}`;
          },
          // `pending` is the trace's muted state: a declined step neither
          // succeeded (check) nor failed (alert, counted in the header).
          status: rejected || tool.status === "interrupted"
            ? "pending"
            : tool.status === "running"
              ? "running"
              : tool.status === "error"
                ? "error"
                : undefined,
          errorText: !rejected && tool.status === "error" ? raw : undefined,
          output: !rejected && tool.status === "done" && formatToolValue(tool.result)
            ? { kind: "text", text: raw }
            : undefined,
        };
      });
      // Framed errors also get a parsed StackTrace sibling below the COT,
      // like the Tool/Terminal branches: the step's own slot only shows
      // the raw error text, collapsed.
      const stacks = segment.tools.flatMap((tool, index) =>
        tool.status === "error" && !isRejectedTool(tool) && hasStackFrames(raws[index]!)
          ? [raws[index]!]
          : [],
      );
      return (
        <div>
          <ChainOfThought
            steps={steps}
            streaming={!!props.streaming}
            answering={hasContent()}
            labels={cotLabels()}
          />
          <For each={stacks}>
            {(text) => <StackTrace stack={text} labels={stackLabels()} />}
          </For>
        </div>
      );
    }
    const tool = segment.tool;
    const rejected = isRejectedTool(tool);
    const raw = display(toolRawText(tool));
    const stack =
      !rejected && tool.status === "error" && hasStackFrames(raw) ? raw : undefined;
    if (segment.kind === "terminal") {
      const command = display(segment.command);
      const entry: TerminalCommand = rejected
        ? { command, rejected: true }
        : tool.status === "interrupted"
          ? { command, interrupted: true }
        : tool.status === "running"
          ? {
              command,
              running: true,
              output: formatToolValue(tool.result) ? raw : undefined,
            }
          : tool.status === "error"
            ? { command, errorText: raw }
            : { command, exitCode: 0, output: raw };
      return (
        <div>
          <Terminal commands={[entry]} labels={terminalLabels()} />
          <Show when={stack}>{(text) => <StackTrace stack={text()} labels={stackLabels()} />}</Show>
        </div>
      );
    }
    const state: ToolState = rejected
      ? "output-denied"
      : tool.status === "interrupted"
        ? "interrupted"
      : tool.status === "running"
        ? "input-available"
        : tool.status === "error"
          ? "output-error"
          : "output-available";
    // Only a server says its id: the app's name in every row would be noise.
    const source = tool.inApp ? undefined : toolSourceLabel(tool);
    const sourceSuffix = source ? ` · ${source}` : "";
    const line = createMemo(() => toolLine(tool, display));
    return (
      <div>
        <Tool
          state={state}
          verb={line().verb}
          title={`${line().target}${sourceSuffix}`}
          icon={toolActivityIcon(tool)}
          streaming={
            rejected || tool.status === "interrupted"
              ? false
              : !!props.streaming || tool.status === "running"
          }
          output={!rejected && tool.status === "done" ? raw : undefined}
          errorText={!rejected && tool.status === "error" ? raw : undefined}
        />
        <Show when={stack}>{(text) => <StackTrace stack={text()} labels={stackLabels()} />}</Show>
      </div>
    );
  }

  function renderActionsFooter(): JSX.Element {
    return (
      <MessageFooter>
        <Show when={usageStats()}>
          {(stats) => (
            <span class="ai-msg-usage" title={stats().title}>
              {stats().text}
            </span>
          )}
        </Show>
        <Show when={!props.streaming}>
          <Button
            aria-label={copyLabel()}
            title={copyLabel()}
            variant="ghost"
            size="icon"
            onClick={copyMessage}
          >
            <Show when={copied()} fallback={<IconCopy width={13} height={13} />}>
              <IconCheck width={13} height={13} />
            </Show>
          </Button>
          <Show when={props.onEdit}>
            <Button
              aria-label={(useLocale(), m.ai_message_edit())}
              title={(useLocale(), m.ai_message_edit())}
              variant="ghost"
              size="icon"
              onClick={() => props.onEdit?.()}
            >
              <IconPencil width={13} height={13} />
            </Button>
          </Show>
          <Show when={props.onRetry}>
            <Button
              aria-label={(useLocale(), m.ai_message_regenerate())}
              title={(useLocale(), m.ai_message_regenerate())}
              variant="ghost"
              size="icon"
              onClick={() => props.onRetry?.()}
            >
              <IconRefreshCw width={13} height={13} />
            </Button>
          </Show>
        </Show>
      </MessageFooter>
    );
  }

  return (
    <Show
      when={props.role === "user"}
      fallback={
        <Message>
          <MessageContent class="gap-2">
            <Show when={props.reasoning}>
              {(text) => (
                <Reasoning
                  text={display(text())}
                  streaming={!!props.streaming}
                  durationSeconds={liveReasoningSeconds()}
                  showDurationWhileStreaming
                  labels={{
                    thinking: (useLocale(), m.ai_message_reasoning_thinking()),
                    thought: (useLocale(), m.ai_message_reasoning_thought()),
                    duration: (seconds) =>
                      m.ai_message_reasoning_duration({
                        seconds: Math.round(seconds * 10) / 10,
                      }),
                  }}
                />
              )}
            </Show>
            <For each={segments()}>{(segment) => renderToolSegment(segment)}</For>
            <Show when={files().length > 0}>
              <FileTree
                files={files()}
                // A row opens its file; it is never the selected one of a list.
                selectedPath=""
                labels={{
                  file: (path, status) =>
                    (useLocale(), m.ai_message_file_open({ path, status: status ?? "" })),
                  empty: (useLocale(), m.ai_message_file_tree_empty()),
                  added: (useLocale(), m.ai_message_file_tree_added()),
                  modified: (useLocale(), m.ai_message_file_tree_modified()),
                  deleted: (useLocale(), m.ai_message_file_tree_deleted()),
                }}
              />
            </Show>
            <Show when={hasContent()}>
              {/* `html: false` in the chat markdown renderer escapes raw HTML,
                  so this innerHTML never injects model/tool markup. While the
                  reply streams, the partial-source variant closes open markup
                  first; once complete, the plain renderer applies. */}
              <div
                class="ai-markdown"
                innerHTML={
                  props.streaming
                    ? renderStreamingChatMarkdown(visibleContent(), { hideInAddress })
                    : renderChatMarkdown(visibleContent(), { hideInAddress })
                }
              />
            </Show>
            <Show when={props.streaming}>
              <AiWaitingIndicator />
            </Show>
            <Show when={props.sources && props.sources.length > 0}>
              <Sources
                sources={props.sources!.map((s) => ({ url: s.url, title: s.title }))}
                labels={{
                  usedSources: (count) => {
                    useLocale();
                    return count === 1
                      ? m.ai_message_sources_used_one()
                      : m.ai_message_sources_used({ count });
                  },
                  opensInNewTab: (useLocale(), m.ai_message_opens_in_new_tab()),
                }}
              />
            </Show>
            <Show when={props.incomplete || (props.interrupted && !props.error)}>
              <Marker>
                <MarkerIcon>
                  <IconCircleAlert width={13} height={13} />
                </MarkerIcon>
                <MarkerContent>
                  {props.incomplete === "length"
                    ? (useLocale(), m.ai_message_incomplete_length())
                    : (useLocale(), m.ai_message_incomplete())}
                </MarkerContent>
                <Show when={props.onRetry}>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => props.onRetry?.()}
                  >
                    {(useLocale(), m.ai_message_regenerate())}
                  </Button>
                </Show>
              </Marker>
            </Show>
            <Show when={props.error}>
              {(error) => (
                <>
                  <Marker>
                    <MarkerIcon>
                      <IconCircleAlert width={13} height={13} />
                    </MarkerIcon>
                    <MarkerContent>{(useLocale(), m.ai_message_failed())}</MarkerContent>
                  </Marker>
                  <div
                    class="ai-error [overflow-wrap:anywhere]"
                    role={props.errorIsNew ? "alert" : undefined}
                  >
                    {(useLocale(), error().message || m.ai_error_generic())}
                  </div>
                </>
              )}
            </Show>
            {renderActionsFooter()}
            {/* Checkpoint lives between exchanges: rendered at the end of a
                complete assistant reply, never before a user turn (restoring
                to just before a question would strand it answer-less). */}
            <Show when={props.onRestoreCheckpoint && !props.streaming}>
              <Checkpoint
                label={(useLocale(), m.ai_message_checkpoint())}
                onRestore={() => props.onRestoreCheckpoint?.()}
                labels={{
                  restore: (useLocale(), m.ai_message_checkpoint_restore()),
                  restoreTo: (label) =>
                    (useLocale(), m.ai_message_checkpoint_restore_to({ label })),
                }}
              />
            </Show>
          </MessageContent>
        </Message>
      }
    >
      <Message align="end">
        <MessageContent class="gap-2">
          <Bubble align="end" variant="outline">
            {/* The lines as typed (Shift+Enter): the text is plain, not markdown. */}
            <BubbleContent class="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {props.content}
            </BubbleContent>
          </Bubble>
          <Show when={contextItems().length > 0}>
            <div
              class="ai-message-context-used"
              aria-label={(useLocale(), m.ai_message_context_used())}
            >
              <span class="ai-message-context-used-label">
                {(useLocale(), m.ai_message_context())}
              </span>
              <For each={contextItems()}>
                {(item) => (
                  <span class="ai-message-context-chip" title={contextTitle(item)}>
                    {contextDisplayLabel(item)}
                  </span>
                )}
              </For>
            </div>
          </Show>
          {renderActionsFooter()}
        </MessageContent>
      </Message>
    </Show>
  );
}
