/**
 * chat-steering-queue: the queue of the REAL AI chat, over two conversations
 * of the REAL sessions manager (create-ai-chat-sessions.ts), their REAL stores
 * (create-ai-chat-store.ts) and the REAL draft registry
 * (create-ai-drafts.ts). The tools, the chunks, the end and the failure of a
 * reply are actions of the search.
 *
 * The rule under test: a message sent while a reply is in course waits, and
 * every message that waits ends in exactly ONE of three ways: it is sent once,
 * in order; or its text is given back to the person (Stop, the conversation
 * closed or archived, the provider gone, its context unreadable); or the
 * person removes it with its ×.
 * Never two of these, never none. Its sender settles once, when that happens.
 *
 * Doubles, named as such: ControlledProvider (the project's mock provider is
 * timer-driven, so its chunks and its end cannot be actions), the list of
 * tools (it answers when the search says), and the composer on the screen, a
 * receiver attached to the registry as AiPanel attaches its own
 * (ai-panel.tsx, the effect on `props.store`). What goes to a conversation
 * that is not on the screen is parked by the registry, and the model takes it
 * after each step, as the panel does when the person goes there. The page
 * itself, an open edit and the mentions are not here: they are in
 * packages/ui/src/components/ai-panel-writing.vtest.tsx.
 *
 * Invariants, asserted in check after every step (all named):
 *   - one-fate: sent + given back + removed is at most 1;
 *   - never-lost: a message with none of the three waits, or it is the one
 *     whose reply waits for its tools;
 *   - in-order: a conversation sends its messages in the order they were
 *     written, and the ones that wait and the ones given back keep it;
 *   - own-conversation: a message is sent by, and given back to, the
 *     conversation it was written in;
 *   - stop-gives-back: Stop, clear, close and archive empty the queue, and give
 *     back exactly what waited, in order;
 *   - others-unmoved: an act on one conversation changes no queue of the other;
 *   - waits-behind-a-reply (liveness): messages wait only behind a reply in
 *     course; without it a store that forgets to send leaves them for good;
 *   - settled-once / settled-early / settled-late: a sender settles exactly
 *     once, not before its message has its end and not after;
 *   - returned-is-on-screen: the sender hears "returned" when, and only when,
 *     the composer on the screen took the text (the panel keeps the files of
 *     its mentions then, and removes them otherwise);
 *   - sender-promise-found: see the resolver counter below;
 *   - reach-*: the cases under test happened, so no run passes vacuously. Each
 *     run begins with a fixed list of acts (GUIDE) that goes through them; the
 *     rest of the run is free.
 *
 * Task boundaries: ONE action per step. The app runtime delivers each user
 * action as its own DOM event handler — one task — and the browser never runs
 * two event handlers in one task: the microtask queue drains between tasks,
 * and that drain is where Solid 2's browser build commits its staged signal
 * writes and where the store's promise chains advance. settle() below drains
 * those microtasks after every act, so every act and the checks after it see
 * the state the app's next handler would see. So the end of a reply and the
 * start of the next one are one task, and a Stop, an × or a new send lands
 * before or after it, never inside. It can land between the start of a turn
 * and its request: `runTurn` awaits the list of tools there
 * (create-ai-chat-store.ts, `await config.getTools(mode)`), which the desktop
 * asks the backend for. That is the `tools` action.
 */
import { assert, choice, host, test, type Choice, type World } from "@anomaly/tear/mbt";
import { createRoot, flush } from "solid-js";
import {
  createAiChatSessions,
  type AiChatSessions,
} from "@markdraw/ui/composables/create-ai-chat-sessions.ts";
import {
  installAiDraftRegistry,
  type AiDraftRegistry,
  type AiParkedDraft,
} from "@markdraw/ui/composables/create-ai-drafts.ts";
import {
  NotSupportedError,
  type AIMessage,
  type AIProvider,
  type AIStreamPart,
  type AITool,
  type ChatOptions,
  type CompleteOptions,
} from "@markdraw/ai/types.ts";

// A closed conversation is read back from localStorage when it opens again.
const kept = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    clear: () => kept.clear(),
    getItem: (key: string) => kept.get(key) ?? null,
    key: (index: number) => [...kept.keys()][index] ?? null,
    get length() {
      return kept.size;
    },
    removeItem: (key: string) => void kept.delete(key),
    setItem: (key: string, value: string) => void kept.set(key, value),
  } satisfies Storage,
});

/**
 * Resolver-call counter. The store hands a queued sender a promise whose
 * resolver it keeps with the waiting message (`settle`); a native promise
 * swallows a second `resolve` call, so a double settle is invisible through
 * the promise itself. Wrapping the global
 * Promise constructor counts every call of every resolver per promise
 * instance; the test looks the sender's promise up in `resolverCallCount`.
 * The wrapper is transparent: instances keep the native prototype (species,
 * `instanceof`, `await` and the microtask machinery are untouched) and only
 * `construct` is intercepted. Process-scoped: this file runs in its own
 * runner process.
 *
 * Attribution: sendMessage is an async function, so the promise the test
 * holds is the async machinery's own (untracked) promise — the tracked
 * `new Promise` instance the store keeps the resolver for is only reachable
 * by construction order: a send that waits constructs exactly one tracked
 * promise during its call. The send act counts them, and the check
 * `sender-promise-found` asserts that there was one and that its resolver ran
 * once when the sender settled, so a store that builds another promise there
 * fails by that name instead of being judged by the wrong promise.
 */
const NativePromiseCtor = globalThis.Promise;
const resolverCallCounts = new WeakMap<Promise<unknown>, { calls: number }>();
/** Every promise the wrapped constructor built, in order (cleared per run). */
const trackedPromises: Promise<unknown>[] = [];
globalThis.Promise = new Proxy(NativePromiseCtor, {
  construct(target, args, newTarget) {
    const executor = args[0] as
      | ((resolve: (value: unknown) => void, reject: (reason: unknown) => void) => void)
      | undefined;
    if (typeof executor !== "function") {
      return Reflect.construct(target, args, newTarget);
    }
    const counter = { calls: 0 };
    const instance = Reflect.construct(
      target,
      [
        (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
          executor(
            (value: unknown) => {
              counter.calls += 1;
              resolve(value);
            },
            reject,
          );
        },
      ],
      newTarget,
    ) as Promise<unknown>;
    resolverCallCounts.set(instance, counter);
    trackedPromises.push(instance);
    return instance;
  },
}) as PromiseConstructor;

/** How many times the resolver of `promise` has been called (0 for a promise
 *  created before the wrapper or not tracked — an idle send has no settle
 *  resolver at all). */
function resolverCallCount(promise: Promise<unknown> | undefined): number {
  if (promise === undefined) return 0;
  return resolverCallCounts.get(promise)?.calls ?? 0;
}

/**
 * Test double (NOT the project's mock provider): an AIProvider whose turns
 * wait for the search. `chat` opens a turn that yields nothing until the
 * test pushes parts; `push` feeds them, `end` closes the turn (finish/fail),
 * and the chat AbortSignal closes it too (Stop/clear).
 */
class ControlledProvider implements AIProvider {
  readonly turns: {
    /** The wire id of the conversation that asked. */
    session: string | undefined;
    userText: string;
    parts: AIStreamPart[];
    waiters: (() => void)[];
    ended: boolean;
  }[] = [];

  chat(messages: AIMessage[], opts?: ChatOptions): AsyncIterable<AIStreamPart> {
    const userText = messages[messages.length - 1]?.content ?? "";
    const turn = {
      session: opts?.sessionId,
      userText,
      parts: [] as AIStreamPart[],
      waiters: [] as (() => void)[],
      ended: false,
    };
    this.turns.push(turn);
    const signal = opts?.signal;
    if (signal) {
      if (signal.aborted) {
        turn.ended = true;
      } else {
        signal.addEventListener(
          "abort",
          () => {
            turn.ended = true;
            this.wake(turn);
          },
          { once: true },
        );
      }
    }
    return (async function* () {
      for (;;) {
        while (turn.parts.length > 0) yield turn.parts.shift()!;
        if (turn.ended) return;
        await new Promise<void>((resolve) => {
          turn.waiters.push(resolve);
        });
      }
    })();
  }

  /** Not part of what the steering queue exercises; the double rejects with
   *  the same error the real M1 adapters use for unimplemented capabilities
   *  (see NotSupportedError in packages/ai/src/types.ts), so the class
   *  satisfies AIProvider in full. */
  complete(_prompt: string, _opts?: CompleteOptions): Promise<string> {
    return Promise.reject(new NotSupportedError("complete"));
  }
  embed(_text: string | string[]): Promise<number[][]> {
    return Promise.reject(new NotSupportedError("embed"));
  }

  openTurn(session: string): (typeof this.turns)[number] | undefined {
    return this.turns.find((turn) => turn.session === session && !turn.ended);
  }

  push(session: string, part: AIStreamPart, end: boolean): void {
    const turn = this.openTurn(session);
    if (turn === undefined) return;
    turn.parts.push(part);
    if (end) turn.ended = true;
    this.wake(turn);
  }

  closeAll(): void {
    for (const turn of this.turns) turn.ended = true;
  }

  private wake(turn: { waiters: (() => void)[] }): void {
    const waiters = turn.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

/** The two conversations. */
type Chat = 0 | 1;
const CHATS: readonly Chat[] = [0, 1];

type Act =
  | { kind: "send" | "stop" | "clear"; chat: Chat }
  | { kind: "remove"; chat: Chat; index: number }
  | { kind: "tools" | "chunk" | "finish" | "fail"; chat: Chat }
  | { kind: "show" | "close" | "archive" | "open"; chat: Chat }
  | { kind: "provider" | "context"; on: boolean };

/** How the sender of a message settled. */
type Outcome = "returned" | "ended" | "rejected";

interface MessageSnap {
  id: number;
  chat: Chat;
  /** It was sent while a reply was in course, so it waited. */
  waited: boolean;
  waiting: boolean;
  removed: boolean;
  /** The conversations whose request carried it (-1: an unknown one). */
  sentBy: number[];
  replyEnded: boolean;
  /** Each time its text came back: where, and by which way. */
  given: { chat: Chat; onScreen: boolean }[];
  outcomes: Outcome[];
  /** For one that waited: promises built during its send, and calls of the
   *  resolver of the first. */
  promises: number;
  resolverCalls: number;
}
interface ChatSnap {
  open: boolean;
  waiting: number[];
  /** Turns that wait for the list of tools. */
  starting: number;
  replying: boolean;
  streaming: boolean;
}
interface Reached {
  sentAfterAnother: number;
  sentAfterFailure: number;
  removedBetweenOthers: number;
  stoppedWithTwo: number;
  providerGoneWithTwo: number;
  unreadableWithTwo: number;
  closedWithOne: number;
  archivedWithOne: number;
  sentOffScreen: number;
  givenOffScreen: number;
}
interface Snap {
  acts: number;
  connected: boolean;
  readable: boolean;
  shown: Chat | null;
  chats: ChatSnap[];
  messages: MessageSnap[];
  /** The ids of the requests, in the order the provider got them. */
  requests: number[];
  /** The ids that the last act gave back, by conversation, as they read. */
  back: number[][];
  /** What waited in the conversation that the last act stopped. */
  stopped: { chat: Chat; ids: number[] } | null;
  /** What waited in the conversations that the last act was not for. */
  unmoved: { chat: Chat; ids: number[] }[];
  reached: Reached;
}

interface MessageRecord {
  id: number;
  chat: Chat;
  waited: boolean;
  removed: boolean;
  given: { chat: Chat; onScreen: boolean }[];
  outcomes: Outcome[];
  promises: number;
  promise: Promise<unknown> | undefined;
}

interface ChatApp {
  sessions: AiChatSessions;
  drafts: AiDraftRegistry;
  dispose: () => void;
  provider: ControlledProvider;
  /** Local ids and wire ids of the two conversations. */
  ids: string[];
  wires: string[];
  connected: boolean;
  /** Whether the context of a message can be read. */
  readable: boolean;
  /** The conversation of the act that runs: a turn that starts is its. */
  acting: Chat;
  starting: { chat: Chat; answer: (tools: AITool[]) => void }[];
  detach: () => void;
  shown: Chat | null;
  acts: number;
  chunks: number;
  messages: MessageRecord[];
  back: number[][];
  stopped: Snap["stopped"];
  unmoved: Snap["unmoved"];
  reached: Reached;
}

const textOf = (id: number): string => `message ${id}`;
/** The messages of a text that came back: a blank line parts them. */
const idsIn = (text: string): number[] =>
  text.split("\n\n").map((part) => Number(/^message (\d+)$/.exec(part)?.[1] ?? NaN));

function waitingIn(app: ChatApp, chat: Chat): number[] {
  const store = app.sessions.storeFor(app.ids[chat]!);
  return (store?.queued() ?? []).flatMap((message) => idsIn(message.text));
}

function giveBack(app: ChatApp, chat: Chat, draft: AiParkedDraft, onScreen: boolean): void {
  const ids = idsIn(draft.text);
  // What comes back goes before what the field has, so a second one of the
  // same act reads first.
  app.back[chat]!.unshift(...ids);
  for (const id of ids) {
    app.messages.find((message) => message.id === id)?.given.push({ chat, onScreen });
    if (!onScreen) app.reached.givenOffScreen += 1;
  }
}

/** The panel follows the active conversation. */
function followActive(app: ChatApp): void {
  const index = app.ids.indexOf(app.sessions.activeId() ?? "");
  const shown = index < 0 ? null : (index as Chat);
  if (shown === app.shown) return;
  app.detach();
  app.shown = shown;
  app.detach =
    shown === null
      ? () => {}
      : app.drafts.attach(app.wires[shown]!, (draft) => {
          giveBack(app, shown, draft, true);
          return true;
        });
}

async function drain(): Promise<void> {
  for (let i = 0; i < 96; i++) await Promise.resolve();
}

const chat = host<ChatApp, Act, null, Snap>({
  open: () => {
    localStorage.clear();
    const provider = new ControlledProvider();
    const drafts = installAiDraftRegistry();
    let app: ChatApp;
    const { sessions, dispose } = createRoot((dispose) => ({
      dispose,
      sessions: createAiChatSessions({
        getProvider: () => (app.connected ? provider : null),
        getContext: () => {
          if (!app.readable) throw new Error("controlled failure");
          return undefined;
        },
        getTools: () =>
          new Promise<AITool[]>((answer) => {
            app.starting.push({ chat: app.acting, answer });
          }),
      }),
    }));
    const ids = [sessions.createSession(), sessions.createSession({ activate: false })];
    flush();
    app = {
      sessions,
      drafts,
      dispose,
      provider,
      ids,
      wires: ids.map((id) => sessions.storeFor(id)!.sessionId),
      connected: true,
      readable: true,
      acting: 0,
      starting: [],
      detach: () => {},
      shown: null,
      acts: 0,
      chunks: 0,
      messages: [],
      back: [[], []],
      stopped: null,
      unmoved: [],
      reached: {
        sentAfterAnother: 0,
        sentAfterFailure: 0,
        removedBetweenOthers: 0,
        stoppedWithTwo: 0,
        providerGoneWithTwo: 0,
        unreadableWithTwo: 0,
        closedWithOne: 0,
        archivedWithOne: 0,
        sentOffScreen: 0,
        givenOffScreen: 0,
      },
    };
    followActive(app);
    // Per run: the send act finds its promise by the length before its call.
    trackedPromises.length = 0;
    return app;
  },
  act: (app: ChatApp, a: Act): null => {
    app.acts += 1;
    app.back = [[], []];
    app.stopped = null;
    app.unmoved = [];
    if (a.kind === "provider") {
      app.connected = a.on;
      return null;
    }
    if (a.kind === "context") {
      app.readable = a.on;
      return null;
    }
    app.acting = a.chat;
    app.unmoved = CHATS.filter((other) => other !== a.chat).map((other) => ({
      chat: other,
      ids: waitingIn(app, other),
    }));
    const id = app.ids[a.chat]!;
    const store = app.sessions.storeFor(id);
    const waiting = waitingIn(app, a.chat);
    const stop = (): void => {
      app.stopped = { chat: a.chat, ids: waiting };
    };
    switch (a.kind) {
      case "send": {
        if (!store) return null;
        const record: MessageRecord = {
          id: app.messages.length + 1,
          chat: a.chat,
          waited: store.streaming(),
          removed: false,
          given: [],
          outcomes: [],
          promises: 0,
          promise: undefined,
        };
        app.messages.push(record);
        const text = textOf(record.id);
        const before = trackedPromises.length;
        const sent = store.sendMessage(text, { draft: { text, tokens: [], items: [] } });
        record.promises = trackedPromises.length - before;
        if (record.waited) record.promise = trackedPromises[before];
        void sent.then(
          (outcome) => record.outcomes.push(outcome ?? "ended"),
          () => record.outcomes.push("rejected"),
        );
        return null;
      }
      case "stop": {
        if (waiting.length >= 2) app.reached.stoppedWithTwo += 1;
        stop();
        store?.cancel();
        return null;
      }
      case "clear": {
        stop();
        store?.clear();
        return null;
      }
      case "remove": {
        const row = store?.queued()[a.index];
        if (!store || !row) return null;
        if (a.index > 0 && a.index < waiting.length - 1) app.reached.removedBetweenOthers += 1;
        const [removed] = idsIn(row.text);
        app.messages.find((message) => message.id === removed)!.removed = true;
        store.cancelQueued(row.id);
        return null;
      }
      case "tools": {
        const index = app.starting.findIndex((turn) => turn.chat === a.chat);
        if (index >= 0) app.starting.splice(index, 1)[0]!.answer([]);
        return null;
      }
      case "chunk": {
        const text = `chunk-${(app.chunks += 1)}`;
        app.provider.push(app.wires[a.chat]!, { type: "text-delta", text }, false);
        return null;
      }
      case "finish":
      case "fail": {
        if (!app.connected && waiting.length >= 2) app.reached.providerGoneWithTwo += 1;
        if (app.connected && !app.readable && waiting.length >= 2) app.reached.unreadableWithTwo += 1;
        if (app.connected && app.readable && waiting.length > 0) {
          app.reached.sentAfterAnother += 1;
          if (a.kind === "fail") app.reached.sentAfterFailure += 1;
          if (app.shown !== a.chat) app.reached.sentOffScreen += 1;
        }
        const part: AIStreamPart =
          a.kind === "finish"
            ? { type: "done" }
            : { type: "error", code: "network", message: "controlled failure" };
        app.provider.push(app.wires[a.chat]!, part, true);
        return null;
      }
      case "show": {
        app.sessions.activateSession(id);
        return null;
      }
      case "close": {
        if (waiting.length > 0) app.reached.closedWithOne += 1;
        stop();
        app.sessions.closeSession(id);
        return null;
      }
      case "archive": {
        if (waiting.length > 0) app.reached.archivedWithOne += 1;
        stop();
        app.sessions.archiveSession(id);
        return null;
      }
      case "open": {
        app.sessions.openFromHistory(id);
        return null;
      }
    }
  },
  observe: (app: ChatApp): Snap => {
    const waiting = CHATS.map((c) => waitingIn(app, c));
    return {
      acts: app.acts,
      connected: app.connected,
      readable: app.readable,
      shown: app.shown,
      chats: CHATS.map((c) => {
        const store = app.sessions.storeFor(app.ids[c]!);
        return {
          open: store !== undefined,
          waiting: waiting[c]!,
          starting: app.starting.filter((turn) => turn.chat === c).length,
          replying: app.provider.openTurn(app.wires[c]!) !== undefined,
          streaming: store?.streaming() ?? false,
        };
      }),
      messages: app.messages.map((message) => {
        const turns = app.provider.turns.filter((turn) => turn.userText === textOf(message.id));
        return {
          id: message.id,
          chat: message.chat,
          waited: message.waited,
          waiting: waiting.some((ids) => ids.includes(message.id)),
          removed: message.removed,
          sentBy: turns.map((turn) => app.wires.indexOf(turn.session ?? "")),
          replyEnded: turns.length > 0 && turns.every((turn) => turn.ended),
          given: message.given.map((given) => ({ ...given })),
          outcomes: [...message.outcomes],
          promises: message.promises,
          resolverCalls: resolverCallCount(message.promise),
        };
      }),
      requests: app.provider.turns.flatMap((turn) => idsIn(turn.userText)),
      back: app.back.map((ids) => [...ids]),
      stopped: app.stopped,
      unmoved: app.unmoved,
      reached: { ...app.reached },
    };
  },
  /** What follows an act is only microtasks: Solid's flush and the promise
   *  chains of the store. The browser drains them before its next task. */
  settle: async (app: ChatApp): Promise<void> => {
    await drain();
    followActive(app);
    for (const c of CHATS) {
      const parked = app.drafts.take(app.wires[c]!);
      if (parked) giveBack(app, c, parked, false);
    }
  },
  close: async (app: ChatApp): Promise<void> => {
    // A run may end in the middle of a turn: end what is open, so that no
    // generator is left waiting and no timer of the manager stays.
    for (const id of app.ids) app.sessions.storeFor(id)?.cancel();
    for (const turn of app.starting.splice(0)) turn.answer([]);
    await drain();
    app.provider.closeAll();
    await drain();
    app.detach();
    app.dispose();
  },
});

/** The first acts of every run: they go through each case under test. */
const GUIDE: readonly Act[] = [
  // Three wait; one leaves from the middle; a failure does not stop the rest.
  { kind: "send", chat: 0 },
  { kind: "tools", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "remove", chat: 0, index: 1 },
  { kind: "fail", chat: 0 },
  { kind: "tools", chat: 0 },
  { kind: "finish", chat: 0 },
  { kind: "tools", chat: 0 },
  // Stop with two that wait.
  { kind: "send", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "stop", chat: 0 },
  // The provider goes away with two that wait.
  { kind: "send", chat: 0 },
  { kind: "tools", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "provider", on: false },
  { kind: "finish", chat: 0 },
  { kind: "provider", on: true },
  // The context cannot be read, with two that wait.
  { kind: "send", chat: 0 },
  { kind: "tools", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "context", on: false },
  { kind: "finish", chat: 0 },
  { kind: "context", on: true },
  // One is sent while the other conversation is on the screen.
  { kind: "send", chat: 0 },
  { kind: "tools", chat: 0 },
  { kind: "send", chat: 0 },
  { kind: "show", chat: 1 },
  { kind: "finish", chat: 0 },
  { kind: "tools", chat: 0 },
  // Closed off the screen, then archived on it, each with one that waits.
  { kind: "send", chat: 1 },
  { kind: "tools", chat: 1 },
  { kind: "send", chat: 1 },
  { kind: "show", chat: 0 },
  { kind: "close", chat: 1 },
  { kind: "open", chat: 1 },
  { kind: "send", chat: 1 },
  { kind: "send", chat: 1 },
  { kind: "archive", chat: 1 },
  { kind: "tools", chat: 1 },
];
const MAX_STEPS = GUIDE.length + 40;

const inOrder = (ids: readonly number[]): boolean =>
  ids.every((id, i) => i === 0 || ids[i - 1]! < id);

export default test<Act>({
  id: "chat-steering-queue: a message that waits is sent once in order, or given back, or removed",
  description:
    "two conversations of the real chat: sends, tools, chunks, ends and failures of the replies, Stop, clear, ×, the provider gone, close, archive, open and a change of conversation; every message has exactly one end and its sender settles once",
  maxSteps: MAX_STEPS,
  hosts: { chat },
  choices(w: World<undefined, { chat: typeof chat }>): Choice<Act>[] {
    const s = w.snapshots.chat;
    if (s.acts < GUIDE.length) return [choice<Act>(GUIDE[s.acts]!, 1)];

    const out: Choice<Act>[] = [
      choice<Act>({ kind: "provider", on: !s.connected }, s.connected ? 1 : 4),
      choice<Act>({ kind: "context", on: !s.readable }, s.readable ? 1 : 4),
    ];
    for (const c of CHATS) {
      const { open, waiting, starting, replying } = s.chats[c]!;
      // A reply goes on in any conversation, also after it was closed.
      if (starting > 0) out.push(choice<Act>({ kind: "tools", chat: c }, 5));
      if (replying) {
        out.push(choice<Act>({ kind: "chunk", chat: c }, 1));
        out.push(choice<Act>({ kind: "finish", chat: c }, 4));
        out.push(choice<Act>({ kind: "fail", chat: c }, 2));
      }
      if (!open) {
        out.push(choice<Act>({ kind: "open", chat: c }, 4));
        continue;
      }
      out.push(choice<Act>({ kind: "close", chat: c }, 1));
      out.push(choice<Act>({ kind: "archive", chat: c }, 1));
      // The person acts on the conversation that is on the screen.
      if (s.shown !== c) {
        out.push(choice<Act>({ kind: "show", chat: c }, 3));
        continue;
      }
      out.push(choice<Act>({ kind: "send", chat: c }, 10));
      out.push(choice<Act>({ kind: "stop", chat: c }, 2));
      out.push(choice<Act>({ kind: "clear", chat: c }, 1));
      waiting.forEach((_, index) => out.push(choice<Act>({ kind: "remove", chat: c, index }, 1)));
    }
    return out;
  },
  act(w: World<undefined, { chat: typeof chat }>, a: Act): void {
    w.hosts.chat.send(a);
  },
  check(w: World<undefined, { chat: typeof chat }>): void {
    const s = w.snapshots.chat;

    for (const message of s.messages) {
      const name = textOf(message.id);
      const fates = message.sentBy.length + message.given.length + (message.removed ? 1 : 0);
      assert(
        fates <= 1,
        "one-fate",
        `${name}: sent ${message.sentBy.length} times, given back ${message.given.length} times, removed: ${message.removed}`,
      );
      assert(
        !(message.waiting && fates > 0),
        "one-fate",
        `${name} still waits, and it was already sent, given back or removed`,
      );
      assert(
        [...message.sentBy, ...message.given.map((given) => given.chat)].every((c) => c === message.chat),
        "own-conversation",
        `${name} was written in ${message.chat}, sent by [${message.sentBy}] and given back to [${message.given.map((given) => given.chat)}]`,
      );

    }

    for (const c of CHATS) {
      const { waiting, starting, replying, streaming } = s.chats[c]!;
      const mine = s.messages.filter((message) => message.chat === c);
      const nowhere = mine.filter(
        (message) =>
          !message.waiting &&
          !message.removed &&
          message.given.length === 0 &&
          message.sentBy.length === 0,
      );
      assert(
        nowhere.length <= starting,
        "never-lost",
        `${nowhere.map((message) => textOf(message.id))}: not sent, not given back, not removed, and only ${starting} wait for the tools`,
      );
      assert(
        waiting.length === 0 || (streaming && (replying || starting > 0)),
        "waits-behind-a-reply",
        `${waiting.map(textOf)} wait in ${c}, and no reply is in course`,
      );
      assert(
        inOrder(waiting) && inOrder(s.back[c]!),
        "in-order",
        `conversation ${c}: waiting [${waiting}], given back [${s.back[c]}]`,
      );
    }
    for (const c of CHATS) {
      const requests = s.messages.filter((message) => message.sentBy.includes(c));
      const order = s.requests.filter((id) => requests.some((message) => message.id === id));
      assert(inOrder(order), "in-order", `conversation ${c} sent [${order}]`);
    }
    if (s.stopped) {
      const { chat: c, ids } = s.stopped;
      assert(
        s.chats[c]!.waiting.length === 0 && `${s.back[c]}` === `${ids}`,
        "stop-gives-back",
        `[${ids}] waited in ${c}; given back [${s.back[c]}], still waiting [${s.chats[c]!.waiting}]`,
      );
    }
    for (const { chat: c, ids } of s.unmoved) {
      assert(
        `${s.chats[c]!.waiting}` === `${ids}` && s.back[c]!.length === 0,
        "others-unmoved",
        `the act was for the other conversation; ${c} had [${ids}], has [${s.chats[c]!.waiting}], got back [${s.back[c]}]`,
      );
    }

    // The senders, once the messages themselves are right.
    for (const message of s.messages) {
      const name = textOf(message.id);
      const chatOf = s.chats[message.chat]!;
      const ended = message.removed || message.given.length > 0 || message.replyEnded;
      assert(
        message.outcomes.length <= 1 && message.resolverCalls <= 1,
        "settled-once",
        `the sender of ${name} settled ${message.outcomes.length} times, its resolver ran ${message.resolverCalls} times`,
      );
      assert(
        ended || message.outcomes.length === 0,
        "settled-early",
        `the sender of ${name} settled, and the message has no end yet`,
      );
      // A message that did not wait settles after the ones that wait behind it.
      const quiet = !chatOf.replying && chatOf.starting === 0;
      assert(
        !ended || message.outcomes.length === 1 || (!message.waited && !quiet),
        "settled-late",
        `${name} has its end, and its sender still waits`,
      );
      if (message.outcomes.length === 1) {
        const tookIt = message.given.some((given) => given.onScreen);
        assert(
          (message.outcomes[0] === "returned") === tookIt && message.outcomes[0] !== "rejected",
          "returned-is-on-screen",
          `the sender of ${name} heard "${message.outcomes[0]}"; the composer on the screen took it: ${tookIt}`,
        );
      }
      if (message.waited) {
        assert(
          message.promises === 1 && message.resolverCalls === message.outcomes.length,
          "sender-promise-found",
          `the send of ${name} built ${message.promises} promises; settled ${message.outcomes.length}, resolver calls ${message.resolverCalls}`,
        );
      }
    }

    // Reachability: no run passes vacuously.
    if (s.acts >= GUIDE.length) {
      for (const [what, times] of Object.entries(s.reached)) {
        assert(times > 0, `reach-${what}`, `the first acts never reached: ${what}`);
      }
    }
  },
});
