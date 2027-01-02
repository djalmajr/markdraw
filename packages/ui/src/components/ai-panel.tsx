import { For, Match, Show, Switch, createEffect, createMemo, createSignal, flush, onCleanup, onSettled, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import IconSparkles from "~icons/lucide/sparkles";
import IconArrowUp from "~icons/lucide/arrow-up";
import IconSquare from "~icons/lucide/square";
import IconX from "~icons/lucide/x";
import IconFileText from "~icons/lucide/file-text";
import IconFolder from "~icons/lucide/folder";
import IconTextSelect from "~icons/lucide/text-select";
import type { AIChatMode } from "@markdraw/core/ai-prefs.ts";
import { isHtmlFile, isSupportedFile } from "@markdraw/core/utils.ts";
import { expandSlashCommand, type SlashCommandDef } from "@markdraw/ai/slash-commands.ts";
import type { AITool } from "@markdraw/ai/types.ts";
import type { AiChatStore, ChatTurn, QueuedMessage } from "../composables/create-ai-chat-store.ts";
import type { AiContextItem, AiFollow, AiInlineReference } from "../composables/ai-context.ts";
import {
  followTokens,
  getAiDraftRegistry,
  itemKey,
  joinDrafts,
  mentionKey,
  refKey,
  type AiParkedDraft,
  type AiParkedEdit,
} from "../composables/create-ai-drafts.ts";
import {
  getSentContextItems,
  isSameFile,
  type AiInlineReferenceHost,
} from "../composables/create-app-state.ts";
import { Button } from "./ui/button.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "./ui/input-group.tsx";
import { Context } from "./ai-elements/context.tsx";
import {
  createMessageScrollerController,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerViewport,
} from "./ui/message-scroller.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty.tsx";
import { Suggestions } from "./ai-elements/suggestion.tsx";
import {
  ModelPicker,
  type ModelCacheStatus,
  type ModelGroup,
} from "./model-picker.tsx";
import { AiMessage } from "./ai-message.tsx";
import { AiPlan, type AiPlanItemModel } from "./ai-plan.tsx";
import { PillPicker } from "./pill-picker.tsx";
import { decoded, isExternalLink } from "../lib/html-fragment.ts";
import { isInputMethodKey } from "../lib/input-method.ts";

/** A workspace entry offered by the @-mention autocomplete. `kind: "dir"`
 *  marks a folder (or a workspace root — `path: ""`) whose mention attaches a
 *  subtree listing instead of file content; omitted kind means a file. */
export interface AiMentionEntry {
  kind?: "dir" | "file";
  label: string;
  path: string;
  rootId: string;
  /** Display-only disambiguation hint: the owning root's name, set by the
   *  host when more than one workspace root is open. */
  rootLabel?: string;
}

export interface AiSkillEntry {
  id: string;
  name: string;
  description?: string;
  slashCommands?: string[];
  scope: "global" | "project";
}

/** A tracked composer token: an @-mention (whose context item the host
 *  resolves ASYNC) or a direct context-item reference (selection chips — the
 *  item exists synchronously when the token is born). Exported for the draft
 *  registry (type-only), which parks and restores the composer's tracked
 *  tokens as-is. */
export type TrackedRef = { entry: AiMentionEntry; kind: "mention" } | { itemId: string; kind: "item" };
type SlashMatch =
  | { command: SlashCommandDef; description?: string; kind: "command"; name: string }
  | { description?: string; kind: "skill"; name: string; skill: AiSkillEntry };

export interface AiPanelProps {
  store: AiChatStore;
  /** Increment to focus the composer (driven by ⌘L via the host). */
  focusTrigger?: number;
  /** Display label for the active provider/model, or null when none is set.
   *  Used as the footer fallback when no `models` are provided. */
  providerLabel?: string | null;
  /** Available models grouped by provider (OpenCode-style picker). When any
   *  group has models the footer shows the model picker instead of the static
   *  "connected" chip. */
  modelGroups?: ModelGroup[];
  /** Currently selected model ref (`providerId/modelId`). */
  currentModel?: string;
  /** Context window (tokens) of the active model — drives the usage ring. */
  contextLimit?: number;
  /** Transform message text for DISPLAY only (e.g. restore scrubbed secret
   *  placeholders) — the store keeps the original text untouched. */
  displayText?: (text: string) => string;
  /** Persist a model selection. */
  onSelectModel?: (modelRef: string) => void;
  /** "⚙" in the picker — open Settings → AI (manage models / connect providers). */
  onManageModels?: () => void;
  /** Refresh the current model's provider list through the shared orchestrator. */
  onRefreshModels?: (providerIds: string[]) => void | Promise<void>;
  /** Connected providers with a working model source. */
  refreshableProviders?: string[];
  /** Per-provider cache timestamps for the refresh tooltip. */
  modelCacheInfo?: Record<string, ModelCacheStatus>;
  /** Reasoning effort for the chosen model (an OpenCode-style label, e.g.
   *  "default"|"low"|"high"|"max") + handler. Rendered next to the model picker
   *  — it only applies to the selected model, so it lives by the model, not in
   *  global Settings. */
  reasoningEffort?: string;
  /** The effort levels the active model actually exposes, in display order.
   *  Empty/undefined ⇒ the model has no reasoning control and the picker hides
   *  (e.g. a model that bakes the level into its name). */
  reasoningLevels?: string[];
  onReasoningEffortChange?: (value: string) => void;
  /** Explicit context items (attached files / selections) shown as chips. */
  contextItems?: AiContextItem[];
  /** The exact context projection sent by the host's getContext path. The
   *  app shell supplies it so the suggestion count cannot drift from sending. */
  sentContextItems?: () => AiContextItem[];
  /** The active-document chip (read via tool, shown for awareness), or null.
   *  Sending and counting use the host-provided sentContextItems projection;
   *  this chip remains the display-only active-file indicator. */
  activeFileContext?: { label: string; path?: string; rootId?: string } | null;
  /** Host side of host-requested inline references (a selection chip →
   *  composer "@token"): this panel registers a consumer on mount and the
   *  host hands each request to it. A request made while no composer was
   *  mounted (⌘I with the chat tab closed) waits in the host and is taken
   *  here once this panel exists. */
  inlineReferenceHost?: AiInlineReferenceHost;
  onRemoveContext?: (id: string) => void;
  /** The context-item IDS behind the composer's inline tokens, in TEXTUAL
   *  order, emitted right before a send — the host reorders its context array
   *  to match (the preamble injects items in array order, so this is the
   *  order the model receives the references in). */
  onReorderContext?: (ids: string[]) => void;
  onDismissActiveFile?: () => void;
  /** Handle a file dropped onto the composer (host reads it + adds context). */
  onContextDrop?: (e: DragEvent) => void;
  /** Workspace files + folders (and the roots themselves) for @-mention autocomplete
   *  in the composer, made when a mention starts. Absent with no folder open. */
  mentionFiles?: () => AiMentionEntry[];
  /** An entry was @-mentioned — host resolves it (file content / folder
   *  listing) + attaches it as a context chip. */
  onMention?: (file: AiMentionEntry) => void | Promise<void>;
  /** File-backed slash commands for the composer's "/" autocomplete. A sent
   *  "/name args" expands the matching template before reaching the store. */
  slashCommands?: SlashCommandDef[];
  /** The "/" autocomplete just opened (closed→open transition) — the host can
   *  refresh `slashCommands`; the open list reads the prop reactively, so a
   *  late-arriving fresh list updates it in place. */
  onSlashMenuOpen?: () => void;
  /** Auto-discovered agent skills for the composer's "$" autocomplete. A sent
   *  "$name" token remains in the user's text; the host/orchestrator uses it to
   *  inject the matching skill instructions. */
  skills?: AiSkillEntry[];
  /** The "$" autocomplete just opened — the host can refresh discovered skills. */
  onSkillsMenuOpen?: () => void;
  /** Opens Settings → AI (empty-state CTA). */
  onOpenSettings?: () => void;
  /** Open an http(s) link from a chat reply in the OS browser. Clicks on chat
   *  links are ALWAYS intercepted — without this the webview itself would
   *  navigate away to the link target (hijacking the whole app). */
  onOpenExternal?: (url: string) => void;
  /** Open what a document link emitted inside a chat reply points to, in the
   *  app and never in the webview. The path is as the reply wrote it: the host
   *  asks the person before it leaves the open folders. */
  onNavigateDocument?: (path: string, fragment?: string | null) => void;
  /** Active chat mode (Plan = no tools, Build = auto, Ask = tool prompts).
   *  When provided the composer shows a mode toggle. */
  mode?: AIChatMode;
  /** Live plan items (app__update_plan) — when non-empty the checklist card
   *  renders above the composer. */
  planItems?: AiPlanItemModel[];
  /** Dismiss the plan card entirely. */
  onClearPlan?: () => void;
  /** Inline tool-approval prompt (the host's MCP approval queue head),
   *  rendered at the end of the thread so the user answers it in the
   *  conversation. Undefined when nothing is waiting. */
  approval?: JSX.Element;
  /** Persist a mode change. */
  onModeChange?: (mode: AIChatMode) => void;
  /** User checked/unchecked a plan item. */
  onTogglePlanItem?: (index: number) => void;
}

function isSupportedChatDocumentHref(href: string): boolean {
  const path = stripDocumentLocationSuffix(href.split("#")[0] ?? "");
  if (!path) return false;
  if (isSupportedFile(path)) return true;
  if (isHtmlFile(path)) return true;
  if (path.includes("://")) return false;
  const lastSegment = path.split("/").pop() ?? "";
  return path.includes("/") && !lastSegment.includes(".");
}

function stripDocumentLocationSuffix(path: string): string {
  return path.replace(
    /(\.(?:adoc\.txt|asciidoc|markdown|mdown|adoc|asc|ad|md)):\d+(?::\d+)?$/i,
    "$1",
  );
}

function normalizeChatDocumentHref(href: string): { path: string; fragment: string | null } {
  const hashIdx = href.indexOf("#");
  let path = stripDocumentLocationSuffix(hashIdx >= 0 ? href.slice(0, hashIdx) : href);
  const fragment = hashIdx >= 0 ? decoded(href.slice(hashIdx + 1)) : null;
  if (path.endsWith(".html")) path = path.slice(0, -5) + ".adoc";
  return { path, fragment: fragment || null };
}

/**
 * The AI sidebar chat. Header-less (the tab already says it's the assistant):
 * a scrollable message list over a composer "box" — the textarea with the
 * provider/model chip and an embedded send arrow in its footer (modern-editor
 * style). Reads everything from `props.store` (the active chat session's store).
 */
export function AiPanel(props: AiPanelProps): JSX.Element {
  // Every user-initiated send takes the conversation to the end and sticks
  // there again (common chat behaviour): relying on stickToEnd alone left
  // the view stranded when a send followed an animated scroll-to-end or a
  // previous send, with the new turn below the fold.
  const scrollerController = createMessageScrollerController();
  const [input, setInput] = createSignal("");
  let textarea: HTMLTextAreaElement | undefined;
  let highlightEl: HTMLDivElement | undefined;
  let mentionListEl: HTMLDivElement | undefined;

  createEffect(() => props.focusTrigger, () => textarea?.focus());

  // ── Edit-and-resend (a past user turn loaded into the composer) ─────────
  // The draft it takes the place of waits in the draft registry.
  const [editing, setEditing] = createSignal<Pick<AiParkedEdit, "brought" | "document" | "index" | "original"> | null>(null);
  // During an edit the document of the field is the one of the message, whatever
  // is open; it changes only when the person takes it out. Else, the open one.
  /** The document of the chip of the field, or null. */
  const fieldDocument = createMemo(() => {
    const document = editing()?.document;
    if (document === undefined) return props.activeFileContext ?? null;
    return document && (props.store.documentPlace?.(document) ?? document);
  });

  /** Whether the message of an edit is still in the conversation of `store`. */
  const isStillThere = (store: AiChatStore, edit: { index: number; original: string }): boolean => {
    const turn = store.messages()[edit.index];
    return turn?.role === "user" && turn.content === edit.original;
  };

  /** How many messages after the edited one the resend replaces. */
  const replacedCount = (): number => {
    const edit = editing();
    return edit ? Math.max(0, props.store.messages().length - edit.index - 1) : 0;
  };

  // The panel is a single instance fed the ACTIVE session's store, and what
  // the person wrote belongs to its conversation (MRK-104, MRK-238): the draft,
  // and an edit in progress with the message it is for and the draft behind
  // it, survive ANY way of leaving the chat and coming back while the app runs
  // — switching chats, switching the right panel to Outline/References (which
  // unmounts this pane) or closing it. So they do NOT live here: they live in
  // the app-state draft registry (create-ai-drafts.ts), keyed by the store's
  // SESSION id — stable per conversation, so a chat closed and reopened from
  // history (a NEW store object) gets them back, and the registry holds no
  // reference to any disposed store. In-memory only: they do not survive an
  // app restart.
  const draftRegistry = getAiDraftRegistry();
  // The store at setup — a switch that beats the effect's first run still
  // parks the setup-time session's composer state.
  let outgoingStore: AiChatStore = props.store;
  let firstRun = true;
  let detachComposer = (): void => {};
  // NOT deferred: a deferred effect never runs until its source changes
  // (probe: reports/decchatfix-impl-20261216T143606.probe-defer.txt), and
  // the MOUNT restore below needs the initial run. The initial run happens
  // on the first flush after mount; effect callbacks may write signals.
  createEffect(
      () => props.store,
      (store) =>
        untrack(() => {
          const from = outgoingStore;
          outgoingStore = store;
          const first = firstRun;
          firstRun = false;
          if (first || from !== store) {
            detachComposer();
            detachComposer = draftRegistry.attach(store.sessionId, receiveDraft, followMove);
            // The wait after a double press is for the text that was here.
            filledAt = -Infinity;
          }
          if (first) {
            if (from === store) {
              // Mount with no switch before the first run: restore any draft
              // parked under this session's id — the pane may have mounted
              // AFTER the draft was parked (the Outline/References unmount).
              restoreDraft(store);
              return;
            }
            // A switch beat the first run: park the setup-time session's
            // composer state (it was showing when the pane mounted) and
            // restore the incoming one.
            parkDraft(from);
            restoreDraft(store);
            return;
          }
          if (from === store) return;
          // Park the outgoing chat's draft (text + tokens + the context items
          // behind them — F1: those items LEAVE the global context with the
          // draft), then restore the incoming chat's own draft (or none).
          parkDraft(from);
          restoreDraft(store);
          // The autocomplete popovers close on every switch: they belong to
          // the outgoing caret state, not to the draft text.
          setMentionQuery(null);
          setSlashQuery(null);
          setSkillQuery(null);
        }),
    );

  // The pane unmounts when the right panel leaves the chat tab (or closes):
  // park the live composer state on the way out, keyed by the session id —
  // it comes back when the pane mounts again (restoreDraft below). The store
  // is the one that the composer shows: the prop can be another one already.
  onCleanup(() => {
    detachComposer();
    parkDraft(outgoingStore);
  });

  function startEditing(index: number, content: string): void {
    // A second "Edit" leaves the first one, like its ×: the draft behind both
    // is the same.
    if (editing()) {
      clearTrackedTokens();
      dropBrought();
    } else parkDraft(props.store);
    setInput(content);
    rememberParts();
    // Loading the turn bypasses the textarea's input event (where syncSlash /
    // syncSkill run) — open popovers from the abandoned draft would otherwise
    // capture the edit's Enter.
    closeLists();
    // The mentions of the message come with its text, and their items with
    // them. One attached to the conversation has its chip, which stays. In a
    // duplicated chat nothing is attached, so the other items come as chips.
    const sent = props.store.sentWith(index);
    const attached = draftRegistry.items(props.store.sessionId);
    const refs = new Map<string, TrackedRef>();
    const items: AiContextItem[] = [];
    for (const { ref, token } of sent?.tokens ?? []) {
      const item = findItem(ref, sent!.items);
      if (!item || !hasTokenWithBoundary(content, token)) continue;
      if (attached.some(({ id }) => id === item.id)) continue;
      refs.set(token, ref);
      items.push(item);
    }
    const brought = (sent?.copied ? sent.items : []).filter(
      (item) => !items.includes(item) && !attached.some(({ id }) => id === item.id),
    );
    draftRegistry.attachItems(props.store.sessionId, [...brought, ...items]);
    setEditing({ index, original: content, brought, document: sent?.document });
    setInlineRefs(refs);
    filledAt = performance.now();
    textarea?.focus();
  }

  // Empty-state suggestion: load the text into the composer WITHOUT sending,
  // through the same steps startEditing uses to load a turn (set the input,
  // close the bypassed autocomplete popovers, focus). MRK-63: a suggestion
  // must never discard an unsent draft — a non-empty composer gets the
  // suggestion APPENDED on a new line (the draft's tracked tokens ride along
  // with its text), caret at the end.
  function fillComposer(text: string): void {
    const draft = untrack(input);
    if (draft.trim()) {
      setInput(`${draft}\n${text}`);
    } else {
      setInput(text);
      // The empty draft has no tokens of its own to keep; a stale tracked
      // set (if any) still dies with the fill.
      clearTrackedTokens();
    }
    setSlashQuery(null);
    setSkillQuery(null);
    // The value commits on flush — place the caret at the END of the merged
    // text from a microtask, after the write lands (the insertItemToken
    // pattern); a synchronous focus() would run against the old value.
    queueMicrotask(() => {
      if (!textarea) return;
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
  }

  /** The autocomplete popovers belong to the text that leaves the field: left
   *  open they would keep capturing arrows/Enter over the next one. */
  function closeLists(): void {
    setMentionQuery(null);
    setSlashQuery(null);
    setSkillQuery(null);
  }

  function cancelEditing(): void {
    // The mentions made during the edit die with it — their items too.
    clearTrackedTokens();
    dropBrought();
    endEditing();
  }

  /** The attached items that came with the edited message leave with the edit. */
  function dropBrought(): void {
    for (const item of broughtIn(props.contextItems ?? [])) props.onRemoveContext?.(item.id);
  }

  /** The edit is over: the draft it took the place of has the field again. */
  function endEditing(): void {
    setEditing(null);
    closeLists();
    placeCaret(restoreDraft(props.store));
    filledAt = performance.now();
  }

  // The Enter of a double press must not send what the first one just put in
  // the field: a draft that came back, or a message to edit. The time is the one of a double click; writing anything ends it.
  const DOUBLE_PRESS_MS = 500;
  let filledAt = -Infinity;

  /** Focus the field with this selection, once its value landed. */
  function placeCaret(caret: AiParkedDraft["caret"]): void {
    queueMicrotask(() => {
      if (!textarea) return;
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(caret?.[0] ?? end, caret?.[1] ?? end);
    });
  }

  function submit(): void {
    const text = input();
    if (!text.trim()) return;
    const edit = editing();
    if (edit) {
      // editAndResend is a no-op while streaming — keep the editing state and
      // the typed text instead of silently discarding the edit.
      if (props.store.streaming()) return;
      if (!isStillThere(props.store, edit)) {
        // Nothing to replace: the edited text stays, as a draft.
        parkDraft(props.store);
        endEditing();
        return;
      }
      if (!props.store.providerReady()) {
        // Only tells the reason: nothing is sent, and the edit stays open.
        void props.store.editAndResend(edit.index, text);
        return;
      }
      // Editing replaces the turn at `edit.index` (later turns drop) instead
      // of appending a new one. Deliberately NO slash expansion here: an
      // edited turn was already expanded at its original send. Its mentions go
      // with it like in a normal send.
      const draft = currentDraft();
      readFailedMentions(draft);
      const tracked = takeTokens(text);
      scrollerController.scrollToEnd();
      const { document } = edit;
      void props.store.editAndResend(edit.index, text, { draft, ...(document !== undefined ? { document } : {}) });
      releaseSentItems(tracked);
      dropBrought();
      // After the send took its items: the ones of the draft that comes back
      // now are not for it.
      endEditing();
      return;
    }
    // While a turn streams, the store queues the message (steering) — the
    // composer clears either way so the user keeps typing. A send-button click
    // bypasses the textarea's input event, so the autocomplete popovers must
    // close explicitly or they'd float over the streaming reply.
    const draft = currentDraft();
    readFailedMentions(draft);
    setInput("");
    rememberParts();
    closeLists();
    // The sent text keeps the inline tokens VERBATIM — the reorder runs before
    // the send so the preamble matches the tokens' order.
    const tracked = takeTokens(text);
    // A send that fails at once writes the text in the field again.
    flush();
    scrollerController.scrollToEnd();
    void props.store.sendMessage(expandCommands(text, draft.parts ?? []), { draft });
    releaseSentItems(tracked);
  }

  // ── "/" slash commands ─────────────────────────────────────────────────
  /** A whole-message slash invocation: "/name" optionally followed by args. */
  const SLASH_SUBMIT_RE = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i;

  /** Text actually sent for a (non-editing) submit: "/name args" expands the
   *  matching command's template; an unknown name passes through unchanged
   *  (the model sees the raw "/name args" text). */
  function expandIfSlashCommand(text: string): string {
    const match = SLASH_SUBMIT_RE.exec(text.trim());
    if (!match) return text;
    const name = match[1]!.toLowerCase();
    const command = props.slashCommands?.find((c) => c.name === name);
    if (!command) return text;
    return expandSlashCommand(command.template, match[2] ?? "");
  }

  // The parts of a text made of several (joinDrafts), in order. They read as they
  // were typed, and each command is expanded in its place when the text is sent.
  let joinedParts: string[] = [];
  /** The person wrote a text of their own over the joined one. */
  let isRewritten = false;
  function rememberParts(parts: string[] = []): void {
    joinedParts = parts;
    isRewritten = false;
  }

  /** The name of the command that `text` begins with; "" when it begins with none. */
  const commandName = (text = ""): string => /^\s*(\/\S+)/.exec(text)?.[1]!.toLowerCase() ?? "";
  const paragraphsOf = (text: string): string[] => text.split("\n\n");

  /** With no name of a joined command in the field, its text is a new one. An undo
   *  that brings the commands back makes it the joined one again. */
  function followParts(text: string): void {
    if (!text.trim()) rememberParts();
    const commands = joinedParts.filter(commandName);
    if (commands.every((command) => text.includes(command))) isRewritten = false;
    else if (!paragraphsOf(text).some((line) => commands.some((command) => commandName(command) === commandName(line)))) isRewritten = true;
  }

  /** `text` as it is sent. A joined command is a command still, also after the person
   *  changed its words, and keeps its paragraphs: it ends where the next part begins,
   *  when that one is there letter for letter, else after as many as it had. What
   *  begins the text is a command by its place, and a new one there goes up to the
   *  next joined part. */
  function expandCommands(text: string, parts: string[]): string {
    if (parts.length === 0) return expandIfSlashCommand(text);
    const paragraphs = paragraphsOf(text);
    const slice = (from: number, size: number): string => paragraphs.slice(from, from + size).join("\n\n");
    const isAt = (part: string, from: number): boolean => slice(from, paragraphsOf(part).length).trim() === part;
    const names = new Set(parts.map(commandName).filter(Boolean));
    const out: string[] = [];
    let left = parts;
    for (let from = 0, size: number; from < paragraphs.length; from += size) {
      /** The first place after this one that `is` true of. */
      const after = (is: (at: number) => boolean): number => {
        for (let at = from + 1; at < paragraphs.length; at += 1) if (is(at)) return at;
        return Infinity;
      };
      const exact = left.findIndex((part) => isAt(part, from));
      if (exact >= 0) {
        const part = left[exact]!;
        size = paragraphsOf(part).length;
        // One that is before it in the list, and after it in the text, was moved.
        left = left.filter((other, i) => i > exact || (i < exact && after((at) => isAt(other, at)) < Infinity));
        out.push(commandName(part) ? expandIfSlashCommand(slice(from, size)) : slice(from, size));
        continue;
      }
      const name = commandName(paragraphs[from]);
      if (!name || (from > 0 && !names.has(name))) {
        out.push(slice(from, (size = 1)));
        continue;
      }
      const same = left.findIndex((part) => commandName(part) === name);
      const count = same < 0 ? 1 : paragraphsOf(left[same]!).length;
      const end = after((at) => names.has(commandName(paragraphs[at])) || left.some((part) => isAt(part, at)));
      // It is the joined one with other words, unless that one, or one before it, comes later.
      if (same >= 0 && left.slice(0, same + 1).every((part) => after((at) => isAt(part, at)) === Infinity)) {
        const next = left[same + 1];
        left = left.slice(same + 1);
        const nextAt = next === undefined ? Infinity : after((at) => isAt(next, at));
        size = next !== undefined && isAt(next, from + count) ? count : (nextAt < Infinity ? nextAt : Math.min(from + count, end)) - from;
      } else size = Math.min(from === 0 ? paragraphs.length : from + count, end) - from;
      out.push(expandIfSlashCommand(slice(from, size)));
    }
    return out.join("\n\n");
  }

  // ── "/" command autocomplete ───────────────────────────────────────────
  // Triggers ONLY while the text up to the caret is "/<partial-name>" — the
  // slash must be the very first character and no whitespace typed yet, so a
  // "/" mid-sentence stays plain text.
  const SLASH_RE = /^\/([a-z0-9_-]*)$/i;
  const SLASH_SAFE_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
  const [slashQuery, setSlashQuery] = createSignal<string | null>(null);
  const [slashIndex, setSlashIndex] = createSignal(0);

  const slashMatches = createMemo(() => {
    const q = slashQuery();
    if (q === null) return [];
    const ql = q.toLowerCase();
    const commands = props.slashCommands ?? [];
    const commandNames = new Set(commands.map((c) => c.name));
    const commandMatches: SlashMatch[] = commands
      .filter((c) => c.name.startsWith(ql))
      .map((command) => ({
        command,
        description: command.description,
        kind: "command",
        name: command.name,
      }));
    const skillMatches: SlashMatch[] = (props.skills ?? [])
      .flatMap((skill) => (skill.slashCommands ?? []).map((name) => ({ name, skill })))
      .filter(({ name }) => SLASH_SAFE_NAME_RE.test(name) && !commandNames.has(name) && name.startsWith(ql))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, skill }) => ({
        kind: "skill",
        name,
        skill,
      }));
    return [...commandMatches, ...skillMatches].slice(0, 8);
  });

  function syncSlash(ta: HTMLTextAreaElement): void {
    // No autocomplete while editing a past turn: the edit submit path never
    // expands commands (the turn was expanded at its original send), so the
    // list would offer an expansion that cannot happen. Mentions stay active —
    // they attach context chips, orthogonal to the send path.
    if (editing() || (!props.slashCommands?.length && !props.skills?.length)) {
      setSlashQuery(null);
      return;
    }
    const upToCaret = ta.value.slice(0, ta.selectionStart ?? ta.value.length);
    const match = SLASH_RE.exec(upToCaret);
    if (match) {
      setSlashQuery(match[1]!);
      setSlashIndex(0);
      setMentionQuery(null);
      setSkillQuery(null);
    } else {
      setSlashQuery(null);
    }
  }

  // Closed→open transition of the slash autocomplete → let the host refresh
  // the command list (freshness without a file watcher). `slashMatches` reads
  // `props.slashCommands` inside its memo, so a late-arriving fresh list
  // updates the already-open popover in place.
  createEffect(
      () => slashQuery() !== null,
      (open, wasOpen) => {
        if (open && !wasOpen) {
          props.onSlashMenuOpen?.();
          props.onSkillsMenuOpen?.();
        }
      },
    );

  // Selecting a command replaces the typed "/<partial>" prefix with "/name "
  // (the trailing space closes the list) and keeps the caret right after it,
  // focus staying in the composer for the arguments.
  function selectSlashCommand(command: SlashCommandDef): void {
    const ta = textarea;
    if (!ta) return;
    const caret = ta.selectionStart ?? input().length;
    const inserted = `/${command.name} `;
    setInput(inserted + input().slice(caret));
    setSlashQuery(null);
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(inserted.length, inserted.length);
    });
  }

  function selectSlashSkill(match: Extract<SlashMatch, { kind: "skill" }>): void {
    const ta = textarea;
    if (!ta) return;
    const caret = ta.selectionStart ?? input().length;
    const inserted = `/${match.name} `;
    setInput(inserted + input().slice(caret));
    setSlashQuery(null);
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(inserted.length, inserted.length);
    });
  }

  function selectSlashMatch(match: SlashMatch): void {
    if (match.kind === "command") selectSlashCommand(match.command);
    else selectSlashSkill(match);
  }

  // ── "$" skill autocomplete ─────────────────────────────────────────────
  const SKILL_RE = /(^|\s)\$([^\s$]*)$/;
  const [skillQuery, setSkillQuery] = createSignal<string | null>(null);
  const [skillIndex, setSkillIndex] = createSignal(0);

  function skillInvocationName(skill: AiSkillEntry): string {
    return skill.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9:_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  const skillMatches = createMemo(() => {
    const q = skillQuery();
    if (q === null || !props.skills?.length) return [];
    const ql = q.toLowerCase();
    return props.skills
      .filter((skill) => skillInvocationName(skill).includes(ql))
      .sort((a, b) => {
        const an = skillInvocationName(a);
        const bn = skillInvocationName(b);
        const ap = an.startsWith(ql) ? 0 : 1;
        const bp = bn.startsWith(ql) ? 0 : 1;
        return ap - bp || an.localeCompare(bn);
      })
      .slice(0, 8);
  });

  function syncSkill(ta: HTMLTextAreaElement): void {
    // Tracked with no skill loaded too: opening asks the host for them, and
    // the list shows by itself when they arrive (MRK-154).
    const upToCaret = ta.value.slice(0, ta.selectionStart ?? ta.value.length);
    const match = SKILL_RE.exec(upToCaret);
    if (match) {
      setSkillQuery(match[2]!);
      setSkillIndex(0);
      setMentionQuery(null);
      setSlashQuery(null);
    } else {
      setSkillQuery(null);
    }
  }

  /** The field lost the focus with no list on the screen: a list that arrives
   *  now must not open over what the person is doing. */
  function forgetWaitingSkill(): void {
    if (skillQuery() !== null && skillMatches().length === 0) setSkillQuery(null);
  }

  // The skills arrive with no key pressed: moving the caret sends no input
  // event, so what is before it is read again. Off the "$" word, the list stays
  // closed and Enter sends the message.
  createEffect(
      () => props.skills,
      () =>
        untrack(() => {
          if (skillQuery() === null || !textarea) return;
          const upToCaret = textarea.value.slice(0, textarea.selectionStart ?? textarea.value.length);
          const match = SKILL_RE.exec(upToCaret);
          if ((match?.[2] ?? null) !== skillQuery()) setSkillQuery(match?.[2] ?? null);
        }),
    );

  createEffect(
      () => skillQuery() !== null,
      (open, wasOpen) => {
        if (open && !wasOpen) props.onSkillsMenuOpen?.();
      },
    );

  function selectSkill(skill: AiSkillEntry): void {
    const ta = textarea;
    if (!ta) return;
    const caret = ta.selectionStart ?? input().length;
    const token = `$${skillInvocationName(skill)}`;
    const before = input()
      .slice(0, caret)
      .replace(SKILL_RE, (_full, pre: string) => `${pre}${token} `);
    const next = before + input().slice(caret);
    setInput(next);
    setSkillQuery(null);
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(before.length, before.length);
    });
  }

  // ── @-mention autocomplete ─────────────────────────────────────────────
  const MENTION_RE = /(^|\s)@([^\s@]*)$/;
  const [mentionQuery, setMentionQuery] = createSignal<string | null>(null);
  const [mentionIndex, setMentionIndex] = createSignal(0);

  // ── Inline reference tokens (Cursor-style) ─────────────────────────────
  // A selected mention — or a host-requested selection reference — stays in
  // the message TEXT as a literal "@label" token; this map (token string →
  // tracked ref) is the panel's record of which substrings are live
  // references. A sent message takes its tokens and their items with it.
  const [inlineRefs, setInlineRefs] = createSignal<Map<string, TrackedRef>>(new Map());
  const mentionItemKind = (entry: AiMentionEntry): "file" | "folder" =>
    entry.kind === "dir" ? "folder" : "file";

  const isSameMentionEntry = (a: AiMentionEntry, b: AiMentionEntry): boolean =>
    a.path === b.path && a.rootId === b.rootId && mentionItemKind(a) === mentionItemKind(b);

  /** The resolved context item behind a mention entry — matched by identity
   *  (label+kind only for items the host attached without path/rootId) — or
   *  undefined while the host's async resolution has not landed it. */
  const findMentionItem = (
    entry: AiMentionEntry,
    items: readonly AiContextItem[] = props.contextItems ?? [],
  ): AiContextItem | undefined =>
    items.find((i) =>
      itemKey(i) === null
        ? i.kind === mentionItemKind(entry) && i.label === entry.label
        : itemKey(i) === mentionKey(entry),
    );

  /** The item behind a token, among `items`. */
  const findItem = (ref: TrackedRef, items: readonly AiContextItem[]): AiContextItem | undefined =>
    ref.kind === "item" ? items.find((i) => i.id === ref.itemId) : findMentionItem(ref.entry, items);

  /** Ask the host to attach a mention. */
  function readMention(entry: AiMentionEntry): void {
    draftRegistry.mentionRead(props.store.sessionId, entry, (asked) => props.onMention?.(asked));
  }

  /** Remove the context item behind a tracked ref. What is still being read for
   *  a mention is refused, so that it is not attached on arrival. */
  function removeTrackedRef(ref: TrackedRef): void {
    if (ref.kind === "item") {
      props.onRemoveContext?.(ref.itemId);
      return;
    }
    const item = findMentionItem(ref.entry);
    if (item) props.onRemoveContext?.(item.id);
    draftRegistry.refuseMention(props.store.sessionId, ref.entry);
  }

  // ── Draft parking (MRK-104 + review F1/F3) ───────────────────────────────
  /** The attached items of the conversation of `store`. The host's list is the
   *  one of the store on the screen; a chat that is being left has another. */
  const itemsOf = (store: AiChatStore): readonly AiContextItem[] =>
    store === props.store ? (props.contextItems ?? []) : draftRegistry.items(store.sessionId);

  /** The items of `attached` that came with the message being edited. */
  const broughtIn = (attached: readonly AiContextItem[]): AiContextItem[] =>
    attached.filter((item) => editing()?.brought.includes(item));

  /** What the field holds now: text, tokens, the items behind them — the exact
   *  objects, so a parked draft gets them back verbatim — and the caret. */
  function currentDraft(store: AiChatStore = props.store): AiParkedDraft {
    const refs = [...inlineRefs()];
    const attached = itemsOf(store);
    return {
      text: input(),
      tokens: refs.map(([token, ref]): { token: string; ref: TrackedRef } => ({ token, ref })),
      items: refs.flatMap(([, ref]) => findItem(ref, attached) ?? []),
      ...(joinedParts.length && !isRewritten ? { parts: joinedParts } : {}),
      ...(textarea ? { caret: [textarea.selectionStart, textarea.selectionEnd] as const } : {}),
    };
  }

  /** Park the composer's current state under `store`'s session id: text +
   *  tracked tokens + the items behind those tokens, which LEAVE the list of
   *  the conversation with the draft and come back verbatim on restore. A
   *  mention still being read is refused, and read again on restore. An edit in
   *  progress is parked as an edit, next to the draft behind it, which is there
   *  since the edit began. An empty composer with no tokens drops the entry (a
   *  cleared draft must not ride back). */
  function parkDraft(store: AiChatStore): void {
    const sessionId = store.sessionId;
    const edit = editing();
    const draft = currentDraft(store);
    if (!edit && !draft.text && draft.tokens.length === 0) {
      draftRegistry.dropDraft(sessionId);
      return;
    }
    for (const { ref } of draft.tokens) {
      const item = findItem(ref, draft.items);
      if (item && store === props.store) props.onRemoveContext?.(item.id);
      else if (item) draftRegistry.removeItem(sessionId, item.id);
      if (ref.kind === "mention") draftRegistry.refuseMention(sessionId, ref.entry);
    }
    if (edit) {
      const brought = broughtIn(itemsOf(store));
      for (const { id } of brought) draftRegistry.removeItem(sessionId, id);
      draftRegistry.setEdit(sessionId, { ...draft, ...edit, items: [...brought, ...draft.items] });
    }
    else draftRegistry.set(sessionId, draft);
  }

  /** Restore what is parked under `store`'s session id, the edit in progress
   *  first, else the draft: the text and tokens take the composer, and the
   *  registry has attached the items parked WITH them again — the same item
   *  objects, with their tokens (F1). A mention whose item was NOT captured at
   *  park time (it was still being read, and was refused) is read again
   *  through the host's onMention, so the token has its content. Returns the
   *  caret of the draft. */
  function restoreDraft(store: AiChatStore): AiParkedDraft["caret"] {
    const edit = draftRegistry.takeEdit(store.sessionId, (parked) => isStillThere(store, parked));
    setEditing(
      edit
        ? { index: edit.index, original: edit.original, brought: edit.brought, document: edit.document }
        : null,
    );
    const draft = edit ?? draftRegistry.take(store.sessionId);
    rememberParts(draft?.parts);
    if (!draft) {
      setInput("");
      setInlineRefs(new Map());
      return undefined;
    }
    setInput(draft.text);
    setInlineRefs(
      new Map(draft.tokens.map(({ token, ref }): [string, TrackedRef] => [token, ref])),
    );
    for (const { ref } of draft.tokens) {
      if (ref.kind !== "mention") continue;
      // Wanted again: a refusal still waiting must not take it.
      draftRegistry.wantMention(store.sessionId, ref.entry);
      if (!findItem(ref, draft.items)) readMention(ref.entry);
    }
    return draft.caret;
  }

  /** What was written and not sent (Stop with messages in the queue, a send
   *  that failed) goes before what the field has now. With an edit in the
   *  field it is for the draft behind it: false, and the registry keeps it. An
   *  edit that did not leave takes the field, and what it has goes behind. */
  function receiveDraft(draft: AiParkedDraft, edit?: AiParkedEdit): boolean {
    if (!textarea?.isConnected || untrack(editing)) return false;
    if (edit) {
      untrack(() => {
        // What came back just before it is in the field only then.
        flush();
        parkDraft(outgoingStore);
        draftRegistry.setEdit(outgoingStore.sessionId, edit);
        placeCaret(restoreDraft(outgoingStore));
      });
      closeLists();
      filledAt = performance.now();
      return true;
    }
    const joined = joinDrafts(draft, untrack(currentDraft));
    setInput(joined.text);
    setInlineRefs(
      new Map(joined.tokens.map(({ token, ref }): [string, TrackedRef] => [token, ref])),
    );
    rememberParts(joined.parts);
    closeLists();
    filledAt = performance.now();
    queueMicrotask(() => {
      if (joined.caret) textarea?.setSelectionRange(joined.caret[0], joined.caret[1]);
    });
    return true;
  }

  /** A file or a folder was renamed or moved: the mentions in the field are of
   *  it still. The words stay as they were written. */
  function followMove(follow: AiFollow, attached: readonly AiContextItem[]): void {
    setInlineRefs((refs) => {
      const tokens = [...refs].map(([token, ref]) => ({ token, ref }));
      return new Map(followTokens(tokens, attached, follow).map(({ token, ref }) => [token, ref]));
    });
    setEditing((edit) => edit && { ...edit, brought: edit.brought.map(follow) });
  }

  // (The mount restore lives in the switch effect's deferred first run above:
  // a write during the component body is rejected by Solid 2 strict mode —
  // REACTIVE_WRITE_IN_OWNED_SCOPE — and the effect callback is where the
  // composer state is allowed to move.)

  /** Untrack every token whose literal string no longer occurs in `text` and
   *  remove its resolved item. Called ONLY from the textarea's input event —
   *  programmatic setInput paths (submit/cancel/edit/chat-switch) handle
   *  their own cleanup. */
  function reconcileTokens(text: string): void {
    const tracked = inlineRefs();
    if (tracked.size === 0) return;
    let changed = false;
    const next = new Map(tracked);
    for (const [token, ref] of tracked) {
      if (hasTokenWithBoundary(text, token)) continue;
      next.delete(token);
      changed = true;
      removeTrackedRef(ref);
    }
    if (changed) setInlineRefs(next);
  }

  /** True when `token` occurs in `text` followed by whitespace or the end of
   *  the text. A bare `includes` would keep a token alive while it merely
   *  prefixes a longer one ("@wksp/" inside "@wksp/a/notes.md") or after the
   *  user glued characters onto it ("@a.md" edited into "@a.mdx"). */
  function hasTokenWithBoundary(text: string, token: string): boolean {
    let from = 0;
    while (true) {
      const at = text.indexOf(token, from);
      if (at < 0) return false;
      const after = text[at + token.length];
      if (after === undefined || /\s/.test(after)) return true;
      from = at + 1;
    }
  }

  /** Draft death: the tracked tokens die with the draft — remove their items
   *  and clear the map. */
  function clearTrackedTokens(): void {
    for (const ref of inlineRefs().values()) removeTrackedRef(ref);
    setInlineRefs(new Map());
  }

  /** Tracked tokens in TEXTUAL order, matched like the highlight backdrop
   *  (earliest occurrence wins, longer token first on ties) — a naive
   *  indexOf rank would let a token that prefixes another ("@x:sel" inside
   *  "@x:sel-2") steal the longer one's position. Tokens not found in the
   *  text keep their map order at the end. */
  function tokensInTextualOrder(text: string, tracked: Map<string, TrackedRef>): string[] {
    const byLength = [...tracked.keys()].sort((a, b) => b.length - a.length);
    const seen: string[] = [];
    let pos = 0;
    while (pos < text.length && seen.length < byLength.length) {
      let nextIdx = -1;
      let nextToken = "";
      for (const token of byLength) {
        const idx = text.indexOf(token, pos);
        if (idx !== -1 && (nextIdx === -1 || idx < nextIdx)) {
          nextIdx = idx;
          nextToken = token;
        }
      }
      if (nextIdx === -1) break;
      if (!seen.includes(nextToken)) seen.push(nextToken);
      pos = nextIdx + nextToken.length;
    }
    for (const token of tracked.keys()) if (!seen.includes(token)) seen.push(token);
    return seen;
  }

  /** BEFORE a send: the host puts the items of the tokens in their textual
   *  order, and the tokens leave the field with the text. */
  function takeTokens(text: string): Map<string, TrackedRef> {
    const tracked = inlineRefs();
    if (tracked.size === 0) return tracked;
    const attached = props.contextItems ?? [];
    // A mention still being read has no item to rank: it goes last, when it
    // arrives.
    const ids = tokensInTextualOrder(text, tracked).flatMap(
      (token) => findItem(tracked.get(token)!, attached)?.id ?? [],
    );
    props.onReorderContext?.(ids);
    // Solid 2 commits signal writes on flush: commit the order of the host
    // before sendMessage/editAndResend reads the items.
    flush();
    setInlineRefs(new Map());
    return tracked;
  }

  /** BEFORE a send: a mention whose file could not be read is read again, and
   *  the message waits for it. It would go without the file, else. */
  function readFailedMentions({ items, tokens }: AiParkedDraft): void {
    for (const { ref } of tokens) {
      if (ref.kind !== "mention" || findItem(ref, items)) continue;
      const { sessionId } = props.store;
      if (!draftRegistry.mentionFailed(sessionId, ref.entry)) continue;
      // What comes of the late one is not for this message, nor for the next.
      draftRegistry.refuseMention(sessionId, ref.entry);
      readMention(ref.entry);
    }
  }

  /** AFTER a send: the message has its own copy of the items, so the ones of
   *  its mentions leave the conversation, and the next message goes without
   *  them. A message that could not be sent is in the field again, with them. */
  function releaseSentItems(tracked: Map<string, TrackedRef>): void {
    if (tracked.size === 0) return;
    flush();
    const live = new Set([...inlineRefs().values()].map(refKey));
    const attached = props.contextItems ?? [];
    for (const ref of tracked.values()) {
      const item = live.has(refKey(ref)) ? undefined : findItem(ref, attached);
      if (item) props.onRemoveContext?.(item.id);
    }
  }

  /** True when `file` is the document of the active-file chip. */
  function isActiveFile(file: { kind?: string; path?: string; rootId?: string }): boolean {
    const active = fieldDocument();
    return (
      !!active &&
      file.kind !== "folder" &&
      file.kind !== "dir" &&
      file.kind !== "selection" &&
      isSameFile(file, active)
    );
  }

  /** "Remove from context" on the chip of the active file. The chip stands for
   *  the file however it got into the context, so its mention goes too: after
   *  this the file is not sent (MRK-65). A mention token stays in the text as
   *  plain words. In an edit it leaves the edit only. */
  function removeActiveFile(): void {
    const kept = new Map(inlineRefs());
    for (const [token, ref] of inlineRefs()) {
      if (ref.kind !== "mention" || !isActiveFile(ref.entry)) continue;
      kept.delete(token);
      // Not landed yet: sweep it on arrival.
      if (!findMentionItem(ref.entry)) removeTrackedRef(ref);
    }
    if (kept.size !== inlineRefs().size) setInlineRefs(kept);
    for (const item of props.contextItems ?? []) {
      if (isActiveFile(item)) props.onRemoveContext?.(item.id);
    }
    const edit = editing();
    if (edit && edit.document !== undefined) setEditing({ ...edit, document: null });
    else props.onDismissActiveFile?.();
  }

  /** Identities hidden from the chips bar: items represented by a live inline
   *  token. Items with the same label but a different identity (a twin in
   *  another root) — and any item the host attached without path/rootId — keep
   *  showing. */
  const hiddenChipIdentities = createMemo<Set<string>>(
    () => new Set([...inlineRefs().values()].map(refKey)),
  );

  const visibleContextItems = createMemo<AiContextItem[]>(() =>
    (props.contextItems ?? []).filter((item) => {
      const hidden = hiddenChipIdentities();
      // An item ref hides its item by id directly — this is how tokened
      // selection chips disappear. Tokenless selections (rehydrated/legacy)
      // keep showing.
      if (hidden.has(`item\n${item.id}`)) return false;
      if (item.kind === "selection") return true;
      // MRK-65: the active file already has its chip.
      if (isActiveFile(item)) return false;
      const identity = itemKey(item);
      return identity === null || !hidden.has(identity);
    }),
  );

  // MRK-56/MRK-105: count the documents in the exact sent set. The host
  // supplies the same projection used by getContext; the fallback covers a
  // standalone panel with explicit items but no active-send metadata.
  const documentCount = createMemo(() => {
    if (editing()?.document !== undefined) {
      const others = (props.contextItems ?? []).filter((item) => item.kind === "file" && !isActiveFile(item));
      return others.length + (fieldDocument() ? 1 : 0);
    }
    const sent = props.sentContextItems?.() ?? getSentContextItems(null, props.contextItems ?? []);
    return sent.filter((item) => item.kind === "file").length;
  });

  /** The composer placeholder follows the context (MRK-56): no document →
   *  wording that promises none; exactly one → "this document"; several →
   *  the plural. */
  function composerPlaceholder(): string {
    useLocale();
    const count = documentCount();
    if (count === 0) return m.ai_composer_placeholder_no_docs();
    if (count === 1) return m.ai_composer_placeholder();
    return m.ai_composer_placeholder_many_docs();
  }

  /** Insert "@token " for a host-requested item reference at the caret (or
   *  appended when the textarea isn't focused — an unfocused textarea's caret
   *  is stale), track it as an item ref, and focus with the caret after the
   *  token. The exact token already tracked for the SAME item just refocuses;
   *  a token-text collision with a DIFFERENT ref dedupes with "-2"/"-3". */
  function insertItemToken(itemId: string, rawToken: string): void {
    const ta = textarea;
    if (!ta) return;
    let token = `@${rawToken}`;
    for (let n = 2; ; n += 1) {
      // A one-time snapshot at insertion: re-running the token-request effect
      // because the draft changed would insert the same token twice.
      const tracked = untrack(() => inlineRefs().get(token));
      if (!tracked) break;
      if (tracked.kind === "item" && tracked.itemId === itemId) {
        ta.focus();
        return;
      }
      token = `@${rawToken}-${n}`;
    }
    const text = untrack(input);
    const focused = document.activeElement === ta;
    const at = focused ? (ta.selectionStart ?? text.length) : text.length;
    // A separating space when the insertion point follows non-whitespace —
    // covers both a mid-text caret and appending to a non-empty draft.
    const charBefore = at > 0 ? text[at - 1] : undefined;
    const needsLeadingSpace = charBefore !== undefined && !/\s/.test(charBefore);
    const inserted = `${needsLeadingSpace ? " " : ""}${token} `;
    setInput(text.slice(0, at) + inserted + text.slice(at));
    // The rewrite bypasses the textarea's input event — an @-mention or slash
    // popover open over the pre-insertion text would keep capturing Enter
    // (same contract as submit()/startEditing()).
    setMentionQuery(null);
    setSlashQuery(null);
    setSkillQuery(null);
    setInlineRefs((prev) => new Map(prev).set(token, { itemId, kind: "item" }));
    const caret = at + inserted.length;
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(caret, caret);
    });
  }

  // Host-requested inline reference (a selection chip → composer token).
  // Consumed EXPLICITLY: the host hands each request to the consumer this
  // panel registers, and a request made before it mounted (the chat tab was
  // closed when the user hit ⌘I and focusAiComposer just created it) waits in
  // the host's pending slot, drained here. There is no effect watching a
  // request signal: clearing it from the effect that reads it re-ran that
  // effect through its own write (Solid's EFFECT_WRITES_OWN_SOURCE), settling
  // in two passes and rendering the pre-write value in between.
  function consumeInlineReference(request: AiInlineReference): boolean {
    // A transient detached AiPanel instance (mounted, DOM removed, but its
    // lifecycle not yet disposed) must not take the reference — inserting the
    // token into its orphaned textarea would leave the visible panel without
    // it (the chip stays, the token never appears). Answering false leaves the
    // request pending for the instance actually in the document.
    if (!textarea || !textarea.isConnected) return false;
    insertItemToken(request.itemId, request.token);
    return true;
  }

  onSettled(() => {
    const host = props.inlineReferenceHost;
    if (!host) return;
    const unregister = host.register(consumeInlineReference);
    // Drain only when this instance can take it: a detached one would answer
    // false after the slot was cleared, and the request would be lost.
    const pending = textarea?.isConnected ? host.takePending() : null;
    if (pending) consumeInlineReference(pending);
    return unregister;
  });

  /** The input split on tracked tokens (longest-first on ties) for the
   *  highlight backdrop — plain text nodes + pill spans, never innerHTML. */
  const highlightSegments = createMemo<{ text: string; token: boolean }[]>(() => {
    const text = input();
    const tokens = [...inlineRefs().keys()].sort((a, b) => b.length - a.length);
    if (tokens.length === 0) return [{ text, token: false }];
    const segments: { text: string; token: boolean }[] = [];
    let pos = 0;
    while (pos < text.length) {
      let nextIdx = -1;
      let nextToken = "";
      for (const token of tokens) {
        const idx = text.indexOf(token, pos);
        if (idx !== -1 && (nextIdx === -1 || idx < nextIdx)) {
          nextIdx = idx;
          nextToken = token;
        }
      }
      if (nextIdx === -1) {
        segments.push({ text: text.slice(pos), token: false });
        break;
      }
      if (nextIdx > pos) segments.push({ text: text.slice(pos, nextIdx), token: false });
      segments.push({ text: nextToken, token: true });
      pos = nextIdx + nextToken.length;
    }
    return segments;
  });

  // Made once for a mention, and not for each of its keys.
  const mentionOpen = createMemo(() => mentionQuery() !== null);
  const mentionList = createMemo(() => (mentionOpen() ? props.mentionFiles?.() ?? [] : []));

  // Workspace roots (path === "") are pinned: matched separately and NEVER
  // subject to the limit, or files would fill it and make the
  // roots unreachable in any real workspace. An empty query matches all roots.
  const rootMatches = createMemo(() => {
    const q = mentionQuery();
    if (q === null) return [];
    const ql = q.toLowerCase();
    return mentionList().filter((f) => f.path === "" && f.label.toLowerCase().includes(ql));
  });

  const allFileMatches = createMemo(() => {
    const q = mentionQuery();
    if (q === null) return [];
    const ql = q.toLowerCase();
    return mentionList()
      // MRK-67: match the label AND the relative path shown on the row —
      // a path-shaped query ("media/") must list the files under that path,
      // not only the folder entry whose label carries the slash.
      .filter(
        (f) =>
          f.path !== "" &&
          (f.label.toLowerCase().includes(ql) || f.path.toLowerCase().includes(ql)),
      );
  });

  const MENTION_LIMIT = 50;
  const fileMatches = createMemo(() => allFileMatches().slice(0, MENTION_LIMIT));
  const hiddenMentionCount = () => allFileMatches().length - fileMatches().length;

  // Roots first (pinned), then files — the keyboard index spans this combined
  // list in visual order.
  const mentionMatches = createMemo(() => [...rootMatches(), ...fileMatches()]);

  // The list scrolls inside of itself, and the row of the keyboard stays in view.
  createEffect(
    () => [mentionIndex(), mentionMatches()],
    () => mentionListEl?.querySelector(".ai-mention-item-active")?.scrollIntoView?.({ block: "nearest" }),
  );

  function syncMention(ta: HTMLTextAreaElement): void {
    if (!props.mentionFiles) {
      setMentionQuery(null);
      return;
    }
    const upToCaret = ta.value.slice(0, ta.selectionStart ?? ta.value.length);
    const match = MENTION_RE.exec(upToCaret);
    if (match) {
      setMentionQuery(match[2]!);
      setMentionIndex(0);
      setSlashQuery(null);
      setSkillQuery(null);
    } else {
      setMentionQuery(null);
    }
  }

  // Selecting a mention replaces the typed "@query" with a literal inline
  // token ("@label ") that STAYS in the message text; the entry is tracked by
  // its exact token string and the host still resolves + attaches the context
  // item. A label collision (same file name elsewhere already tracked) falls
  // back to a path-qualified token so the two references stay distinguishable.
  function selectMention(file: AiMentionEntry): void {
    const ta = textarea;
    if (!ta) return;
    const caret = ta.selectionStart ?? input().length;
    let token = `@${file.label}`;
    const tracked = inlineRefs().get(token);
    if (tracked && !(tracked.kind === "mention" && isSameMentionEntry(tracked.entry, file))) {
      const longer = `@${file.rootLabel ? `${file.rootLabel}/` : ""}${file.path}`;
      token = longer;
      // The words of a file that was renamed since stay, and can be these.
      const isTaken = (): boolean => {
        const other = inlineRefs().get(token);
        return !!other && !(other.kind === "mention" && isSameMentionEntry(other.entry, file));
      };
      for (let n = 2; isTaken(); n += 1) token = `${longer}-${n}`;
    }
    const before = input()
      .slice(0, caret)
      .replace(MENTION_RE, (_full, pre: string) => `${pre}${token} `);
    const next = before + input().slice(caret);
    setInput(next);
    setInlineRefs((prev) => new Map(prev).set(token, { entry: file, kind: "mention" }));
    setMentionQuery(null);
    draftRegistry.wantMention(props.store.sessionId, file);
    readMention(file);
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(before.length, before.length);
    });
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (isInputMethodKey(e)) return;
    // Enter kept down is one Enter: it neither chooses twice nor sends.
    if (e.key === "Enter" && !e.shiftKey && e.repeat) {
      e.preventDefault();
      return;
    }
    // While the slash-command list is open, the arrows/Enter/Escape drive it
    // (same contract as the @-mention list below — the two never coexist:
    // mentions need an "@" token, slash needs a leading "/").
    if (slashQuery() !== null && slashMatches().length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => Math.min(i + 1, slashMatches().length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => Math.max(i - 1, 0));
        return;
      }
      // Shift+Enter keeps meaning "newline" even with the list open — only a
      // plain Enter (or Tab, shift or not) selects the highlighted command.
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const match = slashMatches()[slashIndex()];
        if (match) selectSlashMatch(match);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashQuery(null);
        return;
      }
    }
    // While the "$" skill list is open, the arrows/Enter/Escape drive it.
    if (skillQuery() !== null && skillMatches().length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSkillIndex((i) => Math.min(i + 1, skillMatches().length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSkillIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const skill = skillMatches()[skillIndex()];
        if (skill) selectSkill(skill);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSkillQuery(null);
        return;
      }
    }
    // While the @-mention list is open, the arrows/Enter/Escape drive it.
    if (mentionQuery() !== null && mentionMatches().length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => Math.min(i + 1, mentionMatches().length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(i - 1, 0));
        return;
      }
      // Shift+Enter falls through to newline insertion, same as the slash list.
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const m = mentionMatches()[mentionIndex()];
        if (m) selectMention(m);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (performance.now() - filledAt < DOUBLE_PRESS_MS) return;
      submit();
    } else if (e.key === "Escape") {
      // A search without a result has no list to close, but it is still what
      // Escape leaves first (MRK-61). Only an in-progress edit is abandoned
      // with its text; a draft is never erased by Escape.
      if (slashQuery() !== null || skillQuery() !== null || mentionQuery() !== null) {
        e.preventDefault();
        setSlashQuery(null);
        setSkillQuery(null);
        setMentionQuery(null);
      } else if (editing()) {
        e.preventDefault();
        cancelEditing();
      }
    }
  }

  const [dragOver, setDragOver] = createSignal(false);

  /** A text selected in a file shows its name with the lines, like its chip: a
   *  row shows the path when there is one, and that is the whole file. */
  const rowContext = (context: ChatTurn["context"]): ChatTurn["context"] =>
    context?.map(({ path, ...item }) =>
      path === undefined || item.kind === "selection" ? item : { ...item, path },
    );

  const hasConversation = (): boolean =>
    props.store.messages().length > 0 || props.store.streaming();

  /** Display-only transform of a message's text — the store text is never
   *  touched (edit-and-resend keeps loading the original). */
  const displayed = (text: string): string => props.displayText?.(text) ?? text;

  const hasContext = (): boolean =>
    !!fieldDocument() || visibleContextItems().length > 0;

  const allModels = (): { value: string; label: string }[] =>
    (props.modelGroups ?? []).flatMap((g) => g.models);
  const hasModels = (): boolean => allModels().length > 0;
  const currentModelLabel = (): string => {
    const cur = allModels().find((mdl) => mdl.value === props.currentModel);
    // No real model resolved → a neutral "select…" placeholder (never the dev
    // provider name like "Mock (dev)").
    return cur?.label ?? (useLocale(), m.ai_model_select());
  };

  // Chat replies must never navigate the webview: a reply link is untrusted
  // model output, and an uncaught click would replace the whole app with the
  // link target. Delegated on the scroll viewport so it covers completed and
  // streaming messages alike; http(s) goes to the OS browser, document links
  // go through workspace navigation, and odd schemes stay inert.
  function onMessagesClick(e: MouseEvent): void {
    if (e.button === 2) return;
    const link = (e.target as Element | null)?.closest?.("a[href]");
    if (!link) return;
    e.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (isExternalLink(href)) {
      props.onOpenExternal?.(href);
      return;
    }
    if (/^file:\/\//i.test(href)) {
      const fileHref = href.replace(/^file:\/\/(?:localhost)?/i, "");
      if (!isSupportedChatDocumentHref(fileHref)) return;
      const target = normalizeChatDocumentHref(fileHref);
      if (target.path) props.onNavigateDocument?.(target.path, target.fragment);
      return;
    }
    // `guide.adoc:18` is a line of a file, and not an address of the kind "guide.adoc".
    if (/^[a-z][a-z0-9+.-]*:/i.test(stripDocumentLocationSuffix(href.split("#")[0] ?? ""))) return;
    if (!isSupportedChatDocumentHref(href)) return;

    const target = normalizeChatDocumentHref(href);
    if (!target.path) return;
    props.onNavigateDocument?.(target.path, target.fragment);
  }

  return (
    <div class="ai-panel style-mira">
      <div class="ai-messages-wrap">
        <MessageScroller controller={scrollerController} class="h-full min-h-0">
          <MessageScrollerViewport onClick={onMessagesClick} onAuxClick={onMessagesClick}>
            <MessageScrollerContent class="gap-2.5 p-3">
          <Show when={hasConversation()} fallback={<AiEmptyState documentCount={documentCount} mentionFiles={props.mentionFiles} store={props.store} onOpenSettings={props.onOpenSettings} onSuggestion={fillComposer} />}>
            <For each={props.store.messages()}>
              {(msg, i) => (
                <AiMessage
                  content={displayed(msg.content)}
                  context={rowContext(msg.context)}
                  displayText={props.displayText}
                  role={msg.role}
                  tools={msg.tools}
                  usage={msg.usage}
                  reasoning={msg.reasoning}
                  reasoningMs={msg.reasoningMs}
                  sources={msg.sources}
                  incomplete={msg.incomplete}
                  interrupted={msg.interrupted}
                  error={msg.error}
                  errorIsNew={msg.error !== undefined && msg.error === props.store.error()}
                  onOpenFile={props.store.openFile}
                  // Any user turn can be edited-and-resent: the click loads its
                  // content into the composer (the store guards re-runs while a
                  // turn streams).
                  onEdit={
                    // Gated on idle like onRetry — editAndResend no-ops while a
                    // turn streams, so offering the pencil then would mislead.
                    msg.role === "user" && !props.store.streaming()
                      ? () => startEditing(i(), msg.content)
                      : undefined
                  }
                  // Retry only makes sense on the LAST assistant reply, and never
                  // while a fresh turn is already streaming.
                  onRetry={
                    msg.role === "assistant" &&
                    i() === props.store.messages().length - 1 &&
                    !props.store.streaming()
                      ? () => {
                          scrollerController.scrollToEnd();
                          void props.store.retryLast();
                        }
                      : undefined
                  }
                />
              )}
            </For>
            <Show when={props.store.streaming()}>
              <AiMessage
                content={displayed(props.store.streamingText())}
                displayText={props.displayText}
                role="assistant"
                streaming
                reasoning={props.store.streamingReasoning()}
                reasoningStartedAt={props.store.reasoningStartedAt()}
                sources={props.store.streamingSources()}
                tools={props.store.toolActivity()}
              />
            </Show>
          </Show>
          <Show when={props.approval}>{(approval) => approval()}</Show>
          {/* The failure of a reply is shown with the reply. */}
          <Show when={props.store.error() !== props.store.messages().at(-1)?.error && props.store.error()}>
            {(err) => (
              <div class="ai-error" role="alert">
                {(useLocale(), err().code === "no_provider" ? m.ai_error_no_provider() : err().message || m.ai_error_generic())}
              </div>
            )}
          </Show>
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton ariaLabel={(useLocale(), m.ai_panel_scroll_to_end())} />
        </MessageScroller>
      </div>

      <Show when={(props.planItems?.length ?? 0) > 0}>
        <AiPlan
          items={props.planItems!}
          streaming={props.store.streaming()}
          onClear={() => props.onClearPlan?.()}
          onToggleItem={(index) => props.onTogglePlanItem?.(index)}
        />
      </Show>

      <div
        class="relative mt-2 mb-3 flex min-w-[200px] flex-col mx-3"
        onDragOver={(e) => {
          if (!props.onContextDrop) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          setDragOver(false);
          props.onContextDrop?.(e);
        }}
      >
        <Show when={editing()}>
          <div class="ai-editing-bar">
            <span class="ai-editing-label">{(useLocale(), m.ai_message_edit())}</span>
            <Show when={replacedCount() > 0}>
              <span>
                {(
                  useLocale(),
                  replacedCount() === 1
                    ? m.ai_message_edit_replaces_one()
                    : m.ai_message_edit_replaces({ count: replacedCount() })
                )}
              </span>
            </Show>
            <button
              aria-label={(useLocale(), m.ai_message_edit_cancel())}
              class="ai-context-chip-x"
              type="button"
              onClick={cancelEditing}
            >
              <IconX width={11} height={11} />
            </button>
          </div>
        </Show>
        <Show when={props.store.queued().length > 0}>
          <div class="ai-queued-list">
            <For each={props.store.queued()} keyed={(message) => message.id}>
              {(message) => (
                <QueuedRow
                  message={message()}
                  store={props.store}
                  onLeft={() => textarea?.focus()}
                />
              )}
            </For>
          </div>
        </Show>
        <Show when={hasContext()}>
          <div class="ai-context-bar">
            <Show when={fieldDocument()}>
              {(ctx) => (
                <span class="ai-context-chip ai-context-chip-active" title={ctx().label}>
                  <IconFileText width={12} height={12} />
                  <span class="ai-context-chip-label">{ctx().label}</span>
                  <button
                    type="button"
                    class="ai-context-chip-x"
                    aria-label={(useLocale(), m.ai_context_remove())}
                    onClick={removeActiveFile}
                  >
                    <IconX width={11} height={11} />
                  </button>
                </span>
              )}
            </Show>
            <For each={visibleContextItems()}>
              {(item) => (
                <span class="ai-context-chip" title={item.label}>
                  <ContextIcon kind={item.kind} />
                  <span class="ai-context-chip-label">{item.label}</span>
                  <button
                    type="button"
                    class="ai-context-chip-x"
                    aria-label={(useLocale(), m.ai_context_remove())}
                    onClick={() => props.onRemoveContext?.(item.id)}
                  >
                    <IconX width={11} height={11} />
                  </button>
                </span>
              )}
            </For>
          </div>
        </Show>
        <Show when={mentionQuery() !== null && mentionMatches().length > 0}>
          <div class="ai-mention-list" ref={mentionListEl}>
            <For each={mentionMatches()}>
              {(file, i) => (
                <button
                  class={["ai-mention-item", {
                    "ai-mention-item-active": i() === mentionIndex(),
                    "ai-mention-root": file.path === "",
                  }]}
                  
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectMention(file);
                  }}
                  // Not for a row that the arrow keys bring under a mouse that is still.
                  onMouseMove={(event) => (event.movementX || event.movementY) && setMentionIndex(i())}
                >
                  <Show when={file.kind === "dir"} fallback={<IconFileText width={12} height={12} />}>
                    <IconFolder width={12} height={12} />
                  </Show>
                  <span class="ai-mention-name">
                    {file.kind === "dir" && !file.label.endsWith("/") ? `${file.label}/` : file.label}
                  </span>
                  <Show
                    when={file.path === ""}
                    fallback={<span class="ai-mention-path">{file.path}</span>}
                  >
                    <span class="ai-mention-root-badge">
                      {(useLocale(), m.ai_mention_workspace())}
                    </span>
                  </Show>
                  <Show when={file.rootLabel}>
                    <span class="ai-mention-root-hint">{file.rootLabel}</span>
                  </Show>
                </button>
              )}
            </For>
            <Show when={hiddenMentionCount() > 0}>
              <div class="ai-mention-more" role="status" aria-live="polite">
                {(useLocale(), m.ai_mention_more({ count: hiddenMentionCount() }))}
              </div>
            </Show>
          </div>
        </Show>
        <Show when={slashQuery() !== null && slashMatches().length > 0}>
          <div class="ai-mention-list ai-slash-list">
            <For each={slashMatches()}>
              {(match, i) => (
                <button
                  class={["ai-mention-item ai-slash-item", {
                    "ai-mention-item-active": i() === slashIndex(),
                    "ai-slash-skill-item": match.kind === "skill",
                  }]}
                  
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSlashMatch(match);
                  }}
                  onMouseEnter={() => setSlashIndex(i())}
                >
                  <span class="ai-mention-name ai-slash-name">/{match.name}</span>
                  <Show when={match.description}>
                    <span class="ai-mention-path">{match.description}</span>
                  </Show>
                  <Show when={match.kind === "skill"}>
                    <span class="ai-mention-root-badge">skill</span>
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={skillQuery() !== null && skillMatches().length > 0}>
          <div class="ai-mention-list ai-skill-list">
            <For each={skillMatches()}>
              {(skill, i) => (
                <button
                  class={["ai-mention-item ai-skill-item", { "ai-mention-item-active": i() === skillIndex() }]}
                  
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSkill(skill);
                  }}
                  onMouseEnter={() => setSkillIndex(i())}
                >
                  <span class="ai-mention-name ai-skill-name">${skillInvocationName(skill)}</span>
                  <Show when={skill.description}>
                    <span class="ai-mention-path">{skill.description}</span>
                  </Show>
                  <span class="ai-mention-root-badge">{skill.scope}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        {/* Highlight backdrop UNDER the textarea: same box + identical text
            metrics, so each tracked token's pill sits exactly behind the
            textarea's own glyphs (the textarea text renders above the pill —
            the backdrop's token text stays hidden behind it). */}
        {/* OpenCode-style: the bordered box holds ONLY the input + send; the
            mode/model/reasoning selects live on a dedicated bar below it. */}
        <InputGroup
          class={
            dragOver()
              ? "ai-composer-box border-primary shadow-[0_0_0_2px_hsl(var(--primary)/0.3)]"
              : "ai-composer-box"
          }
        >
          <div class="relative w-full flex-1">
            <div
              aria-hidden="true"
              class="pointer-events-none absolute inset-0 overflow-hidden px-3 pt-2.5 pb-0.5 text-[13px] leading-[1.45] whitespace-pre-wrap break-normal [overflow-wrap:break-word] text-transparent"
              ref={(el) => (highlightEl = el)}
            >
              <For each={highlightSegments()}>
                {(seg) =>
                  seg.token ? <span class="ai-inline-mention">{seg.text}</span> : seg.text
                }
              </For>
            </div>
            <InputGroupTextarea
              ref={(el) => (textarea = el)}
              class="ai-composer-input min-h-0 relative w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-0.5 text-[13px] leading-[1.45] whitespace-pre-wrap break-normal [overflow-wrap:break-word] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              rows={2}
              placeholder={composerPlaceholder()}
              value={input()}
              onInput={(e) => {
                filledAt = -Infinity;
                followParts(e.currentTarget.value);
                setInput(e.currentTarget.value);
                reconcileTokens(e.currentTarget.value);
                syncMention(e.currentTarget);
                syncSlash(e.currentTarget);
                syncSkill(e.currentTarget);
              }}
              onKeyDown={onKeyDown}
              onBlur={forgetWaitingSkill}
              onScroll={(e) => {
                if (highlightEl) highlightEl.scrollTop = e.currentTarget.scrollTop;
              }}
            />
          </div>
          <InputGroupAddon align="block-end" class="justify-end">
            <ContextUsage
              store={props.store}
              contextLimit={props.contextLimit}
              document={editing()?.document}
              text={input()}
            />
            <Show
              when={props.store.streaming()}
              fallback={
                <InputGroupButton
                  type="button"
                  size="icon-sm"
                  variant="default"
                  class="rounded-full"
                  onClick={submit}
                  disabled={!input().trim()}
                  aria-label={(useLocale(), m.ai_composer_send())}
                  title={(useLocale(), m.ai_composer_send())}
                >
                  <IconArrowUp width={16} height={16} />
                </InputGroupButton>
              }
            >
              <InputGroupButton
                type="button"
                size="icon-sm"
                variant="default"
                class="rounded-full"
                onClick={() => props.store.cancel()}
                aria-label={(useLocale(), m.ai_composer_stop())}
                title={(useLocale(), m.ai_composer_stop())}
              >
                <IconSquare width={12} height={12} />
              </InputGroupButton>
            </Show>
          </InputGroupAddon>
        </InputGroup>
        <div class="ai-composer-bar">
          <Show when={props.onModeChange}>
            <PillPicker
              options={[
                { value: "ask", label: (useLocale(), m.ai_mode_ask()) },
                { value: "build", label: (useLocale(), m.ai_mode_build()) },
                { value: "plan", label: (useLocale(), m.ai_mode_plan()) },
              ]}
              current={props.mode ?? "build"}
              currentLabel={
                props.mode === "plan"
                  ? (useLocale(), m.ai_mode_plan())
                  : props.mode === "ask"
                    ? (useLocale(), m.ai_mode_ask())
                    : (useLocale(), m.ai_mode_build())
              }
              onSelect={(v) => props.onModeChange?.(v as AIChatMode)}
              ariaLabel={(useLocale(), m.ai_mode_label())}
              placement="top-start"
              title={(
                useLocale(),
                props.mode === "plan"
                  ? m.ai_mode_plan_hint()
                  : props.mode === "ask"
                    ? m.ai_mode_ask_hint()
                    : m.ai_mode_build_hint()
              )}
            />
          </Show>
          {/* Always the model-picker pill (even with no models yet) so the bar
              stays visually consistent — clicking it opens the popover whose ⚙
              leads to Settings → AI to connect a provider. With no model chosen
              it shows a "select…" placeholder (never the dev provider name). */}
          <ModelPicker
            groups={props.modelGroups ?? []}
            current={props.currentModel}
            currentLabel={currentModelLabel()}
            onSelect={(v) => props.onSelectModel?.(v)}
            onManage={props.onManageModels}
            onRefreshModels={props.onRefreshModels}
            refreshableProviders={props.refreshableProviders}
            modelCacheInfo={props.modelCacheInfo}
          />
          {/* Reasoning effort — per-model: shown only once a specific model is
              selected AND that model actually exposes effort levels. The level
              set comes from the model (e.g. Antigravity bakes the level into the
              name, so it offers none and the picker stays hidden). */}
          <Show
            when={
              props.onReasoningEffortChange &&
              !!props.currentModel &&
              (props.reasoningLevels?.length ?? 0) > 0
            }
          >
            <PillPicker
              options={(props.reasoningLevels ?? []).map((level) => ({ value: level, label: level }))}
              current={props.reasoningEffort ?? "default"}
              currentLabel={props.reasoningEffort ?? (useLocale(), m.settings_ai_reasoning_default())}
              onSelect={(v) => props.onReasoningEffortChange?.(v)}
              ariaLabel={(useLocale(), m.settings_ai_reasoning_label())}
              title={(useLocale(), m.settings_ai_reasoning_label())}
              placement="top-start"
              capitalize
            />
          </Show>
        </div>
      </div>
    </div>
  );
}

function ContextIcon(props: { kind: AiContextItem["kind"] }): JSX.Element {
  return (
    <Switch fallback={<IconFileText width={12} height={12} />}>
      <Match when={props.kind === "folder"}>
        <IconFolder width={12} height={12} />
      </Match>
      <Match when={props.kind === "selection"}>
        <IconTextSelect width={12} height={12} />
      </Match>
    </Switch>
  );
}

// ── A message that waits ──────────────────────────────────────────────────
/** Its text, the files that go with it, and what it waits for. `onLeft`: the
 *  focus was on something of the row that is gone. */
function QueuedRow(props: { message: QueuedMessage; store: AiChatStore; onLeft: () => void }): JSX.Element {
  let row: HTMLDivElement | undefined;
  const namesOf = (state: "failed" | "reading"): string =>
    props.message.files.flatMap((file) => (file.state === state ? [file.label] : [])).join(", ");
  const failed = createMemo(() => namesOf("failed"));
  const reading = createMemo(() => namesOf("reading"));

  /** Runs `change`, and gives the focus of the keyboard a place that does no
   *  harm: the file that took the place of the pressed one, else "Send anyway",
   *  or "Send", else the field. Never the button that throws the message away. */
  function keepingFocus(change: () => void): void {
    const all = (selector: string): HTMLElement[] =>
      row?.isConnected ? [...row.querySelectorAll<HTMLElement>(selector)] : [];
    const isHere = row?.contains(document.activeElement) ?? false;
    const at = Math.max(0, all(".ai-queued-file button").findIndex((one) => one === document.activeElement));
    change();
    flush();
    if (!isHere) return;
    const files = all(".ai-queued-file button");
    const next = files[Math.min(at, files.length - 1)] ?? all(".ai-queued-send")[0];
    if (next) next.focus();
    else props.onLeft();
  }

  /** The field is next, also when the row stays: a second Enter there does
   *  nothing, and on a control of the row it would take a file out. */
  function send(): void {
    props.store.sendQueued(props.message.id);
    flush();
    props.onLeft();
  }

  return (
    <div class="ai-queued-bar" ref={(el) => (row = el)}>
      <span class="ai-queued-label">{(useLocale(), m.ai_queued())}</span>
      <span class="ai-queued-text" title={props.message.text}>
        {props.message.text}
      </span>
      <button
        type="button"
        class="ai-context-chip-x"
        aria-label={(useLocale(), m.ai_queued_cancel())}
        onClick={() => keepingFocus(() => props.store.cancelQueued(props.message.id))}
      >
        <IconX width={11} height={11} />
      </button>
      <Show when={props.message.files.length > 0}>
        <div class="ai-queued-files">
          <For each={props.message.files} keyed={(file) => file.key}>
            {(file) => (
              <span class={["ai-queued-file", `ai-queued-file-${file().state}`]} title={file().path || file().label}>
                <ContextIcon kind={file().kind} />
                <span class="ai-queued-file-label">{file().label}</span>
                <button
                  type="button"
                  class="ai-context-chip-x"
                  aria-label={(useLocale(), m.ai_queued_file_remove({ name: file().label }))}
                  onClick={() =>
                    keepingFocus(() => props.store.removeQueuedFile(props.message.id, file().key))
                  }
                >
                  <IconX width={11} height={11} />
                </button>
              </span>
            )}
          </For>
        </div>
      </Show>
      <Show when={failed()}>
        <span class="ai-queued-state ai-queued-state-failed" role="alert">
          {(useLocale(), m.ai_queued_read_failed({ names: failed() }))}
        </span>
      </Show>
      <Show when={failed() || (props.message.held && !reading())}>
        <button type="button" class="ai-queued-send" onClick={send}>
          {(useLocale(), failed() ? m.ai_queued_send_anyway() : m.ai_composer_send())}
        </button>
      </Show>
      <Show when={!failed() && reading()}>
        <span class="ai-queued-state" role="status">
          {(useLocale(), m.ai_queued_reading({ names: reading() }))}
        </span>
      </Show>
    </div>
  );
}

// ── Context usage (estimated) ─────────────────────────────────────────────
/** Length of a JSON-serializable value's serialization, robust to cycles/BigInt. */
function safeLen(value: unknown): number {
  if (value == null) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}
const estTokens = (chars: number): number => Math.ceil(chars / 4);
/** Fallback context window when the model config declares no `limit`. */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Characters of a tool that go to the model with every request. */
const toolChars = (tool: AITool): number =>
  safeLen({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });

/** The size of the next request, by what it carries. `text` is what the field
 *  has: a skill named there adds its instructions. */
function ContextUsage(props: {
  store: AiChatStore;
  contextLimit?: number;
  /** The one of an edit in progress. */
  document: AiParkedEdit["document"];
  text: string;
}): JSX.Element {
  const [system, setSystem] = createSignal(0);
  const [tools, setTools] = createSignal({ tokens: 0, count: 0 });
  const [opened, setOpened] = createSignal(0);

  // The prompt and the tools follow the conversation, its mode and what the
  // host reads to build them (the connected servers): the store reads those
  // signals in this compute. The list of tools arrives later, so a late answer
  // of an earlier state is not used. An opening of the card asks again.
  let latest = 0;
  createEffect(
    () => {
      opened();
      return { list: props.store.listTools(), prompt: props.store.systemPrompt() ?? "" };
    },
    ({ list, prompt }) => {
      const run = ++latest;
      setSystem(estTokens(prompt.length));
      void list.then((found) => {
        if (run !== latest) return;
        setTools({
          tokens: estTokens(found.reduce((n, tool) => n + toolChars(tool), 0)),
          count: found.length,
        });
      });
    },
  );
  onCleanup(() => {
    latest += 1;
  });

  const size = createMemo(() => props.store.requestSize(props.text, props.document));
  const attached = (): number => estTokens(size().context);
  // The reply in course goes back to the model at each step, with what its
  // calls answered.
  const conversation = createMemo(() =>
    estTokens(
      size().conversation +
        props.store.streamingText().length +
        props.store
          .toolActivity()
          .reduce((n, call) => n + safeLen(call.args) + safeLen(call.result), 0),
    ),
  );

  const total = (): number => system() + tools().tokens + attached() + conversation();
  const windowSize = (): number =>
    props.contextLimit && props.contextLimit > 0 ? props.contextLimit : DEFAULT_CONTEXT_WINDOW;

  const rows = createMemo(() => {
    useLocale();
    return [
      { label: m.ai_context_system(), tokens: system() },
      { label: `${m.ai_context_tools()} (${tools().count})`, tokens: tools().tokens },
      { label: m.ai_context_attached(), tokens: attached() },
      { label: m.ai_context_conversation(), tokens: conversation() },
      { label: m.ai_context_total(), tokens: total() },
    ];
  });

  return (
    <Context
      usedTokens={total()}
      maxTokens={windowSize()}
      rows={rows()}
      onOpenChange={(open) => {
        if (open) setOpened((n) => n + 1);
      }}
      labels={{
        title: (useLocale(), m.ai_context_usage()),
        contextUsed: (useLocale(), m.ai_context_usage()),
        triggerAriaLabel: (useLocale(), m.ai_context_usage()),
        trigger: (percent) => (useLocale(), m.ai_panel_context_percent({ percent })),
      }}
    />
  );
}

function AiEmptyState(
  props: Pick<AiPanelProps, "store" | "onOpenSettings" | "mentionFiles"> & {
    documentCount: () => number;
    onSuggestion: (text: string) => void;
  },
): JSX.Element {
  // MRK-56: the empty-state copy follows the document context like the
  // placeholder — no document promises none, exactly one is singular,
  // several is plural.
  function emptyCopy(): { body: string; title: string } {
    useLocale();
    const count = props.documentCount();
    if (count === 0) {
      return { title: m.ai_empty_title_no_docs(), body: m.ai_empty_body_no_docs() };
    }
    if (count === 1) {
      return { title: m.ai_empty_title(), body: m.ai_empty_body() };
    }
    return { title: m.ai_empty_title_many_docs(), body: m.ai_empty_body_many_docs() };
  }

  // MRK-105: the suggestions follow the document context like the copy —
  // the document ones (summarize, outline) need a document (singular for
  // one, plural for several) and the TODO one needs a workspace.
  // mentionFiles is there only with a folder open (app-shell.tsx): with none, nothing
  // renders.
  const suggestions = (): string[] => {
    useLocale();
    const count = props.documentCount();
    if (count === 0) {
      return props.mentionFiles !== undefined
        ? [m.ai_panel_suggestion_todos()]
        : [];
    }
    const many = count > 1;
    return [
      many
        ? m.ai_panel_suggestion_summarize_many_docs()
        : m.ai_panel_suggestion_summarize(),
      many
        ? m.ai_panel_suggestion_outline_many_docs()
        : m.ai_panel_suggestion_outline(),
      m.ai_panel_suggestion_todos(),
    ];
  };
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <IconSparkles width={28} height={28} />
        </EmptyMedia>
        <Show
          when={props.store.providerReady()}
          fallback={
            <>
              <EmptyTitle>{(useLocale(), m.ai_empty_no_provider_title())}</EmptyTitle>
              <EmptyDescription>{(useLocale(), m.ai_empty_no_provider_body())}</EmptyDescription>
            </>
          }
        >
          <EmptyTitle>{emptyCopy().title}</EmptyTitle>
          <EmptyDescription>{emptyCopy().body}</EmptyDescription>
        </Show>
      </EmptyHeader>
      <Show
        when={props.store.providerReady()}
        fallback={
          <EmptyContent>
            <Show when={props.onOpenSettings}>
              <Button size="sm" variant="outline" onClick={() => props.onOpenSettings?.()}>
                {(useLocale(), m.ai_empty_no_provider_cta())}
              </Button>
            </Show>
          </EmptyContent>
        }
      >
        <EmptyContent>
          {/* Wrap and centre inside the narrow panel: a single scrolling row
              centred by EmptyContent overflows both edges and clips the first
              and last suggestion. */}
          <Suggestions
            class="w-full flex-wrap justify-center"
            suggestions={suggestions()}
            aria-label={(useLocale(), m.ai_panel_suggestions())}
            onSelect={(text) => props.onSuggestion(text)}
          />
        </EmptyContent>
      </Show>
    </Empty>
  );
}
