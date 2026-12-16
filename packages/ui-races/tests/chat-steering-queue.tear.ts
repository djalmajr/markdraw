/**
 * chat-steering-queue: the one-slot steering queue of the REAL AI chat store
 * (create-ai-chat-store.ts) over a controllable test double whose stream
 * chunks, completion and failure are actions of the search.
 *
 * The rules under test (from the store's own comments): a send that lands
 * while a turn streams QUEUES into a single slot and auto-sends when the
 * turn settles; the sender's promise settles when its turn runs or the slot
 * dies (Stop, the queued bar's ×, replacement, clear), never at queue time;
 * "Stop means stop" — a queued steering message must not fire right after a
 * cancel; one slot, so a newer steering send displaces (and settles) the
 * pending one.
 *
 * The project's mock provider (createMockProvider) is timer-driven (chunk
 * delays), so chunk/completion cannot be actions here; this test uses a
 * test double instead — ControlledProvider, named as such: its turns wait
 * for the search to push parts, finish them, fail them or abort them.
 *
 * Invariants, asserted in check after every settled step (all named):
 *   - delivered-once: a message reaches the provider at most once (queued-once;
 *     drainQueue running twice delivers the slot's message twice);
 *   - stop-means-stop: a message killed by Stop/clear/× never reaches the
 *     provider;
 *   - displaced-never-delivered: a message displaced by a newer steering send
 *     never runs (one-slot);
 *   - settled-unique / slot-alive-unsettled / slot-dies-settles /
 *     settle-needs-a-reason: every sender's promise settles exactly once —
 *     when its turn ran and ended, or when its slot died; never at queue time,
 *     never while its slot is alive, never without a reason. settled-unique
 *     counts settlements per sender through the settlement wrapper, and
 *     resolver double-calls through the Promise wrapper below: a native
 *     promise swallows a second resolve, so the promise itself can never
 *     reveal one;
 *   - pending-send-alive (liveness): a queued record that is not killed, not
 *     displaced and not settled must be backed by a live turn — once no turn
 *     streams, no such record may remain: its message was delivered (the
 *     auto-send ran) or its sender settled. Without it, a store that drops
 *     the drain or the settle leaves a sender pending forever, invisible to
 *     checks that only constrain records already in a terminal state;
 *   - reach-*: the search reached the cases under test (a send landing while
 *     streaming, a Stop with a full slot, a replacement, a queued message
 *     delivered after its turn completed) at least once, so no run passes
 *     vacuously. The first steps are guided (offer only the action that closes
 *     the next reachability gap) until each counter is hit; the rest of the
 *     run explores all actions freely.
 *
 * Task boundaries: ONE action per step. The app runtime delivers each user
 * action as its own DOM event handler — one task (Enter / send-button click
 * → submit() → sendMessage, ai-panel.tsx:1020-1023 and :310; Stop button →
 * cancel(), :1415; the queued bar's × → cancelQueued(), :1205) — and the
 * browser never runs two event handlers in one task: the microtask queue
 * drains between tasks, and that drain is where Solid 2's browser build
 * commits its staged signal writes (a write is not visible to a read until
 * the flush microtask runs) and where the store's promise chains advance.
 * The host's settle() below drains those microtasks after every act, so
 * every act and the checks after it see the state the app's next handler
 * would see. A same-tick round (tear's concurrency >= 2) delivers two acts
 * with no microtask between them — an interleaving the app cannot produce —
 * and under the browser build the second act reads the first act's not-yet
 * flushed writes as absent, so the model would judge the store by reads the
 * app's store never makes.
 */
import { assert, choice, host, test, type Choice, type World } from "@anomaly/tear/mbt";
import {
  createAiChatStore,
  type AiChatStore,
} from "@markdraw/ui/composables/create-ai-chat-store.ts";
import {
  NotSupportedError,
  type AIMessage,
  type AIProvider,
  type AIStreamPart,
  type ChatOptions,
  type CompleteOptions,
} from "@markdraw/ai/types.ts";

/**
 * Resolver-call counter. The store hands a queued sender a promise whose
 * resolver it keeps (`settleQueued`); a native promise swallows a second
 * `resolve` call, so a double settle is invisible through the promise itself
 * (the old settled-unique — a Set compared against the settlement array —
 * could never fire: a native promise fires one reaction). Wrapping the global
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
 * by construction order: a send that queues constructs exactly one tracked
 * promise (the deferred sender promise), a send that runs idle constructs
 * none. The send act records the instance by index.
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

type Act =
  | { kind: "send" }
  | { kind: "chunk" }
  | { kind: "finish" }
  | { kind: "fail" }
  | { kind: "stop" }
  | { kind: "clear" }
  | { kind: "removeQueued" };

interface TurnSnap {
  text: string;
  ended: boolean;
}
interface SendSnap {
  id: number;
  text: string;
  /** The send landed while a turn was streaming (it queued). */
  queued: boolean;
  /** The slot holding this message died by Stop, clear or the × (killed). */
  killed: boolean;
  /** This send displaced the message that held the slot. */
  displaced: boolean;
  /** The message reached the provider (a turn opened for it). */
  delivered: boolean;
}
interface Counters {
  sendsWhileStreaming: number;
  stopsWithFullSlot: number;
  replacements: number;
  removals: number;
  clearsWithFullSlot: number;
  /** Queued messages delivered after their turn completed (the auto-send
   *  ran). Derived in observe — a queued record's message only reaches the
   *  provider through drainQueue, which delivers when the in-flight turn has
   *  settled. */
  queuedDelivered: number;
}
interface Snap {
  streaming: boolean;
  queued: string | null;
  messageCount: number;
  turns: TurnSnap[];
  sends: SendSnap[];
  /** Resolver-call count per send (parallel to `sends`), through the Promise
   *  wrapper — a settle resolver called more than once is a double settle. */
  resolverCalls: number[];
  settledIds: number[];
  counters: Counters;
}

interface SendRecord {
  id: number;
  text: string;
  queued: boolean;
  killed: boolean;
  displaced: boolean;
}

interface SteeringApp {
  store: AiChatStore;
  provider: ControlledProvider;
  nextId: number;
  chunkSeq: number;
  records: SendRecord[];
  /** The deferred sender promise per send (parallel to `records`): the
   *  tracked `new Promise` instance a queued send constructs, so the
   *  resolver wrapper can count settle calls per sender; undefined for an
   *  idle send (no settle resolver). */
  sendPromises: (Promise<unknown> | undefined)[];
  settled: number[];
  counters: Counters;
}

/**
 * Test double (NOT the project's mock provider): an AIProvider whose turns
 * wait for the search. `chat` opens a turn that yields nothing until the
 * test pushes parts; `push` feeds them, `end` closes the turn (finish/fail),
 * and the chat AbortSignal closes it too (Stop/clear).
 */
class ControlledProvider implements AIProvider {
  readonly turns: {
    userText: string;
    parts: AIStreamPart[];
    waiters: (() => void)[];
    ended: boolean;
  }[] = [];

  chat(messages: AIMessage[], opts?: ChatOptions): AsyncIterable<AIStreamPart> {
    const userText = messages[messages.length - 1]?.content ?? "";
    const turn = {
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

  openTurn():
    | { userText: string; parts: AIStreamPart[]; waiters: (() => void)[]; ended: boolean }
    | undefined {
    for (let i = this.turns.length - 1; i >= 0; i--) {
      if (!this.turns[i].ended) return this.turns[i];
    }
    return undefined;
  }

  push(part: AIStreamPart, end: boolean): boolean {
    const turn = this.openTurn();
    if (turn === undefined) return false;
    turn.parts.push(part);
    if (end) turn.ended = true;
    this.wake(turn);
    return true;
  }

  closeAll(): void {
    for (const turn of this.turns) turn.ended = true;
  }

  private wake(turn: { waiters: (() => void)[] }): void {
    const waiters = turn.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

function mark(app: SteeringApp, id: number): () => void {
  return () => {
    app.settled.push(id);
  };
}

const chat = host<SteeringApp, Act, null, Snap>({
  open: () => {
    const provider = new ControlledProvider();
    const store = createAiChatStore({ getProvider: () => provider });
    // Fresh construction log per run: the send act indexes tracked promises
    // by the length seen before its sendMessage call.
    trackedPromises.length = 0;
    return {
      store,
      provider,
      nextId: 1,
      chunkSeq: 1,
      records: [],
      sendPromises: [],
      settled: [],
      counters: {
        sendsWhileStreaming: 0,
        stopsWithFullSlot: 0,
        replacements: 0,
        removals: 0,
        clearsWithFullSlot: 0,
        queuedDelivered: 0,
      },
    } satisfies SteeringApp;
  },
  act: (app: SteeringApp, a: Act): null => {
    switch (a.kind) {
      case "send": {
        const id = app.nextId++;
        const text = `steer-${id}`;
        const wasStreaming = app.store.streaming();
        const slotBefore = app.store.queued();
        if (wasStreaming) {
          app.counters.sendsWhileStreaming += 1;
          if (slotBefore !== null) {
            app.counters.replacements += 1;
            const displaced = app.records.find((r) => r.text === slotBefore);
            if (displaced !== undefined) displaced.displaced = true;
          }
        }
        app.records.push({ id, text, queued: wasStreaming, killed: false, displaced: false });
        // A queued send constructs exactly one tracked promise (the store's
        // deferred sender promise, whose resolver is settleQueued); an idle
        // send constructs none. Capture the instance by construction order —
        // the returned async promise is not the tracked one.
        const constructsBefore = trackedPromises.length;
        const promise = app.store.sendMessage(text);
        app.sendPromises.push(wasStreaming ? trackedPromises[constructsBefore] : undefined);
        void promise.then(mark(app, id), mark(app, id));
        return null;
      }
      case "chunk": {
        app.provider.push({ type: "text-delta", text: `chunk-${app.chunkSeq++}` }, false);
        return null;
      }
      case "finish": {
        app.provider.push({ type: "done" }, true);
        return null;
      }
      case "fail": {
        app.provider.push({ type: "error", code: "network", message: "controlled failure" }, true);
        return null;
      }
      case "stop": {
        const slot = app.store.queued();
        if (slot !== null) {
          app.counters.stopsWithFullSlot += 1;
          const killed = app.records.find((r) => r.text === slot);
          if (killed !== undefined) killed.killed = true;
        }
        app.store.cancel();
        return null;
      }
      case "clear": {
        const slot = app.store.queued();
        if (slot !== null) {
          app.counters.clearsWithFullSlot += 1;
          const killed = app.records.find((r) => r.text === slot);
          if (killed !== undefined) killed.killed = true;
        }
        app.store.clear();
        return null;
      }
      case "removeQueued": {
        const slot = app.store.queued();
        if (slot !== null) {
          app.counters.removals += 1;
          const killed = app.records.find((r) => r.text === slot);
          if (killed !== undefined) killed.killed = true;
        }
        app.store.cancelQueued();
        return null;
      }
    }
  },
  observe: (app: SteeringApp): Snap => {
    const delivered = new Set(app.provider.turns.map((t) => t.userText));
    return {
      streaming: app.store.streaming(),
      queued: app.store.queued(),
      messageCount: app.store.messages().length,
      turns: app.provider.turns.map((t) => ({ text: t.userText, ended: t.ended })),
      sends: app.records.map((r) => ({
        id: r.id,
        text: r.text,
        queued: r.queued,
        killed: r.killed,
        displaced: r.displaced,
        delivered: delivered.has(r.text),
      })),
      resolverCalls: app.records.map((_, i) => resolverCallCount(app.sendPromises[i])),
      settledIds: [...app.settled],
      counters: {
        ...app.counters,
        queuedDelivered: app.records.filter((r) => r.queued && delivered.has(r.text)).length,
      },
    };
  },
  /** One act's work after its handler returns is pure microtask land (no
   *  timers in this double): Solid's flush of the staged signal writes under
   *  the browser build, and the store's queue/drain chains. Drain them so
   *  the snapshot and the checks see the settled store — the browser drains
   *  the microtask queue between event-handler tasks, so by the time the
   *  app's next handler runs, every microtask that was pending has run. */
  settle: async (): Promise<void> => {
    for (let i = 0; i < 64; i++) await Promise.resolve();
  },
  close: async (app: SteeringApp): Promise<void> => {
    // A trial may legitimately end mid-turn; end whatever is open so no
    // generator is left waiting, then flush. No assertions here.
    app.store.clear();
    app.provider.closeAll();
    for (let i = 0; i < 64; i++) await Promise.resolve();
  },
});

const MAX_STEPS = 16;
/** The guided phase closes the reachability gaps in 7 single-act rounds:
 *  two sends close sendsWhileStreaming, one closes replacements, one closes
 *  stopsWithFullSlot, and queuedDelivered needs three (open a turn, queue
 *  into it, finish). The engine's step numbering reaches 6 by then; assert
 *  from one past that so an early step does not fail them. */
const REACHABLE_FROM_STEP = 8;

export default test<Act>({
  id: "chat-steering-queue: queued sends run at most once, die with Stop/clear, settle exactly once",
  description:
    "steering sends vs streaming chunks vs finish/fail vs Stop/clear/×; the one-slot queue delivers each message at most once, never after its slot dies, every sender settles exactly once, and a pending sender stays backed by a live turn",
  maxSteps: MAX_STEPS,
  hosts: { chat },
  choices(w: World<undefined, { chat: typeof chat }>): Choice<Act>[] {
    const s = w.snapshots.chat;
    const c = s.counters;
    const openTurn = s.turns.some((t) => !t.ended);

    // Guided phase: until each reachability gap is closed, offer ONLY the
    // action that closes it (sendsWhileStreaming → replacements →
    // stopsWithFullSlot → queuedDelivered). One action per step, so each
    // gap closes in its own round(s) and the counters never decrease, so
    // guidance ends early. The last gap needs three rounds: open a turn (a
    // send while idle), queue into it (a second send), then finish so the
    // queued message is delivered — otherwise a run could pass without ever
    // exercising the auto-send.
    if (c.sendsWhileStreaming === 0) {
      return [choice<Act>({ kind: "send" }, 1)];
    }
    if (c.replacements === 0 && s.streaming && s.queued !== null && openTurn) {
      return [choice<Act>({ kind: "send" }, 1)];
    }
    if (c.stopsWithFullSlot === 0 && s.queued !== null) {
      return [choice<Act>({ kind: "stop" }, 1)];
    }
    if (c.queuedDelivered === 0) {
      if (s.streaming && openTurn) {
        return [choice<Act>({ kind: s.queued === null ? "send" : "finish" }, 1)];
      }
      if (!s.streaming) {
        return [choice<Act>({ kind: "send" }, 1)];
      }
      // streaming && !openTurn: transient between a finish action and the
      // store's flush; free exploration below handles it.
    }

    // Free exploration.
    const out: Choice<Act>[] = [];
    out.push(choice<Act>({ kind: "send" }, 4));
    if (s.streaming && openTurn) {
      out.push(choice<Act>({ kind: "chunk" }, 3));
      out.push(choice<Act>({ kind: "finish" }, 2));
      out.push(choice<Act>({ kind: "fail" }, 1));
    }
    out.push(choice<Act>({ kind: "stop" }, 2));
    out.push(choice<Act>({ kind: "clear" }, 1));
    if (s.queued !== null) out.push(choice<Act>({ kind: "removeQueued" }, 2));
    return out;
  },
  act(w: World<undefined, { chat: typeof chat }>, a: Act): void {
    w.hosts.chat.send(a);
  },
  check(w: World<undefined, { chat: typeof chat }>): void {
    const s = w.snapshots.chat;
    const settled = new Set(s.settledIds);

    // Delivery multiplicity per send text (texts are unique per send).
    const deliveredCount = new Map<string, number>();
    for (const t of s.turns) {
      deliveredCount.set(t.text, (deliveredCount.get(t.text) ?? 0) + 1);
    }

    // queued-once: a message is sent at most once — drainQueue running twice
    // delivers the slot's message a second time.
    for (const rec of s.sends) {
      const n = deliveredCount.get(`steer-${rec.id}`) ?? 0;
      assert(
        n <= 1,
        "delivered-once",
        `steering message steer-${rec.id} reached the provider ${n} times`,
      );
    }

    // stop-means-stop and one-slot: a killed or displaced message never runs.
    for (const rec of s.sends) {
      if (rec.killed) {
        assert(
          !deliveredCount.has(rec.text) && deliveredCount.get(rec.text) === undefined,
          "stop-means-stop",
          `${rec.text} was queued then killed (Stop/clear/×), but it reached the provider`,
        );
      }
      if (rec.displaced) {
        assert(
          !deliveredCount.has(rec.text),
          "displaced-never-delivered",
          `${rec.text} was displaced by a newer steering send, but it reached the provider`,
        );
      }
    }

    // settle-exactly-once. Count settlements per sender through the
    // settlement wrapper: a Set would silently dedup the same id (and a
    // native promise fires one reaction, so the old Set-vs-length comparison
    // could never fire).
    for (const rec of s.sends) {
      let events = 0;
      for (const id of s.settledIds) {
        if (id === rec.id) events += 1;
      }
      assert(
        events <= 1,
        "settled-unique",
        `sender ${rec.text} settled ${events} times`,
      );
    }
    // The resolver double-call itself is invisible through the promise (a
    // second resolve is swallowed), so the Promise wrapper counts calls of
    // the store's settle resolver per sender promise.
    for (const [i, rec] of s.sends.entries()) {
      const calls = s.resolverCalls[i] ?? 0;
      assert(
        calls <= 1,
        "settled-unique",
        `the settle resolver of ${rec.text} was called ${calls} times`,
      );
    }
    if (s.queued !== null) {
      const holder = s.sends.find((r) => `steer-${r.id}` === s.queued);
      assert(
        holder !== undefined && !settled.has(holder.id),
        "slot-alive-unsettled",
        `the slot holds ${s.queued}, whose sender already settled (queue time is not a settle)`,
      );
    }
    for (const rec of s.sends) {
      if (rec.killed || rec.displaced) {
        assert(
          settled.has(rec.id),
          "slot-dies-settles",
          `${rec.text} lost its slot (Stop/clear/×/replacement), but its sender is still pending`,
        );
      }
      if (!settled.has(rec.id)) continue;
      if (rec.killed || rec.displaced) continue;
      const own = s.turns.filter((t) => t.text === rec.text);
      assert(
        own.length > 0 && own.every((t) => t.ended),
        "settle-needs-a-reason",
        `${rec.text} settled without its own completed turn`,
      );
    }

    // Liveness: a queued sender that is not killed, not displaced and not
    // settled must still be backed by a live turn. Once no turn streams, no
    // such record may remain: its message was delivered (the auto-send ran)
    // or its sender settled — a store that drops the drain or the settle
    // leaves it pending forever, and the terminal-state checks above never
    // see it.
    for (const rec of s.sends) {
      if (!rec.queued || rec.killed || rec.displaced || settled.has(rec.id)) continue;
      assert(
        s.streaming && s.turns.some((t) => !t.ended),
        "pending-send-alive",
        `${rec.text} queued and still pending, but no turn is streaming: the auto-send never ran or the sender never settled`,
      );
    }

    // Reachability: no run passes vacuously.
    if (w.step >= REACHABLE_FROM_STEP) {
      assert(
        s.counters.sendsWhileStreaming >= 1,
        "reach-send-while-streaming",
        "no send ever landed while a turn was streaming",
      );
      assert(
        s.counters.stopsWithFullSlot >= 1,
        "reach-stop-with-full-slot",
        "Stop never happened with a full slot",
      );
      assert(
        s.counters.replacements >= 1,
        "reach-replacement",
        "no steering send ever replaced a queued message",
      );
      assert(
        s.counters.queuedDelivered >= 1,
        "reach-queued-delivered",
        "no queued message was ever delivered after its turn completed",
      );
    }
  },
});