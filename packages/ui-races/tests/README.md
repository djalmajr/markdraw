# Tear: ai-panel-scroll

Deterministic race test for the AI panel's "stick to the end" behaviour,
written with [Tear](https://github.com/anomalyco/tear)
(`@anomaly/tear` + `@anomaly/tear-browser`, single-file component test
`ai-panel-scroll.tear.tsx`, `build: "vite"` with the local
`vite.config.ts` — solid, tailwind, icons, mirroring the desktop app).

Mounts the **real** `AiPanel` (real `MessageScroller` from ui-sdk, real
chat store) over the mock provider — no Tauri, the host bridge never
enters. The test id is `ai-panel-scroll: send sticks to end, growth
follows, scroll-up holds`.

Competing actions, one per step: **send** (composer Enter), **scroll
up**, **clock advance** (streaming chunks land every 40 ms; the reply
grows content). Invariants asserted in `check` after every settled step:

- `send-sticks` / `send-at-end` — right after a user send the view is
  stuck to the end. Sticking is asserted immediately (it is set
  synchronously by `scrollToEnd()`); the at-end distance is asserted
  after 2 clock advances, because the smooth ease runs on animation
  frames and tear flushes a bounded number per step (observed 5–6 px
  mid-ease residue at the settled step — ui-sdk's own at-end tolerance
  is 1 px, so that residue is ease-in-progress, not settled state).
- `sticking-follows-growth` — while stuck, new streamed content keeps
  the view at the end.
- `scroll-up-releases` / `scroll-up-not-pulled` — after scrolling up
  with no send since, the view stays where the user left it.

Scroll-up is composited from a `wheel` intent event plus `scrollTop = 0`
(the two things a wheel-up produces in this scroller): a real Playwright
`mouse.wheel` timed out the tear host (10 s) once streaming and the ease
were running. Scroll-up is not offered mid-ease (right after a send,
while still far from the end) — user-interrupting the ease is a
separate behaviour this model does not claim.

## Install

```sh
bun install                                  # from the repo root
bun run --cwd packages/ui-races test:tear:install  # pinned Chromium (see below)
```

`test:tear:install` runs
`bunx playwright-core@1.62.1 install chromium-headless-shell`.
The version is the one `@anomaly/tear-browser@0.3.1` pins in its own
`package.json` (`playwright-core: 1.62.1`) — installing any other
Playwright's Chromium makes the browser host fail to launch. Bump both
together when tear-browser upgrades.

Note: this machine's puppeteer cache is incomplete, so `bun add` /
`bun install` for these packages needs `PUPPETEER_SKIP_DOWNLOAD=1`
(a transitive puppeteer postinstall otherwise aborts the install; tear
itself uses playwright-core, not puppeteer).

Also note: THIS package (`@markdraw/ui-races`) pins `typescript@^6.0.3`.
`@anomaly/tear@0.3.1`'s AST loader crashes on TypeScript 7
(`ts.ScriptTarget` no longer exists there) even though its peer range
admits it. The pin is scoped to this package on purpose: bun's isolated
store links tear's typescript peer to this package's TS 6 (check the
`typescript` symlink inside the store dir that
`packages/ui-races/node_modules/@anomaly/tear` points into), while
`@markdraw/ui` and the desktop app keep resolving typescript 7.0.2
through their own `node_modules/typescript` links. `@iconify/json` is
also a devDependency here: the icons plugin resolves
`~icons/lucide/*` from this package root.

## Run the fast gate

```sh
bun run --cwd packages/ui-races test:tear
```

`tests/gate.sh`: replays the pinned token (PASS or `stale`
accepted — see below), then a short search of 25 runs. Measured
2026-12-15 on this machine: ~5.7 s/run, so the gate is roughly
25 runs ≈ 2.5 min plus the replay. The Vite component build is cached
under `node_modules/.cache/tear` (test-only edits do not rebuild).

## Replay the pinned failure

```sh
bunx tear test tests/ai-panel-scroll.tear.tsx \
  --test 'ai-panel-scroll: send sticks to end, growth follows, scroll-up holds' \
  --replay tpbt1_VFBCVAEBuZ_BvOBXct0CAAECAAAAAAAAAQAAAAArM2c6
```

(run from `packages/ui-races`). Shrunk sequence (2 steps):

1. `scrollUp` — user scrolls to the top; sticking releases.
2. `send "tear question 0"` — view stays 2217 px from the end,
   `send-sticks` fails.

On the fixed code this replay passes (the path still exists; the send
re-sticks). If the model changes so the recorded path no longer
exists, tear reports it as a stale token instead — the gate accepts
that, but a stale token proves nothing by itself. Regenerate it with
the negative control below whenever the model changes.

## Negative control (regenerating the token)

One mutation, in a throwaway copy — never in the working tree:

```sh
soho mutation-copy --print-path --source <worktree>   # note the path
soho mutation-guard <copy> --source <worktree>
cd <copy> && PUPPETEER_SKIP_DOWNLOAD=1 bun install    # lefthook prepare may fail (no git in copy) — node_modules still lands
```

In the copy's `packages/ui/src/components/ai-panel.tsx`, remove the
send-path call (normal submit only — edit-and-resend and retry keep
theirs):

```ts
const tracked = beginTokenConsumption(text);
// DELETE: scrollerController.scrollToEnd();
settleTokenConsumption(tracked, props.store.sendMessage(...));
```

Then, from the copy's `packages/ui-races`:

```sh
bunx tear test tests/ai-panel-scroll.tear.tsx --runs 20
# FAIL assert:send-sticks — copy the printed replay token:
bunx tear pin tests/ai-panel-scroll.tear.tsx <TOKEN> --pins tests/tear.pins.json
```

Update the token in `gate.sh`, this README and `tear.pins.json`
together. Release the copy with `soho copies release <copy>`.

The planted defect is the pre-`265260a` behaviour for the normal send
path: relying on `stickToEnd` alone after the user scrolled up. The
edit-and-resend and retry `scrollToEnd()` calls are separate mechanisms
with their own unit coverage (`ai-panel.vtest.tsx`); planting those
back would need one token each, same procedure.

## Long search (outside the fast gate)

```sh
bunx tear test tests/ai-panel-scroll.tear.tsx --runs 200
bunx tear test tests/ai-panel-scroll.tear.tsx --runs 200 --seed 42
bunx tear test tests/ai-panel-scroll.tear.tsx --runs 1 --record recordings/run1
bunx tear view recordings/run1   # from packages/ui-races; add --video out.mp4 to export
```

Where the long search runs (CI schedule vs local before release) is an
open decision for Djalma — this slice is local-only by decision, no CI
job. At ~5.7 s/run, 200 runs ≈ 19 min.

Recorded baseline (2026-12-15, this machine): 100 runs / 1160 steps
PASS — the search did not isolate a new cause beyond the planted one
in that round; the original 2-of-5 manual flake remains explained only
by the send-path class above.

## Files

- `ai-panel-scroll.tear.tsx` — the test + `mount()` (real panel, mock provider).
- `vite.config.ts` — tear Vite build (solid + tailwind + icons).
- `gate.sh` — fast gate: pinned replay (PASS|stale) + 25 runs.
- `tear.pins.json` — pinned token record (`tear pin`).
- `chat-steering-queue.tear.ts` — the chat steering-queue model test (real store, local host).
- `gate-chat-steering-queue.sh` — fast gate for the steering queue: 25 runs.

# Tear: chat-steering-queue

Model test for the **real** chat store's one-slot steering queue
(`packages/ui/src/composables/create-ai-chat-store.ts`): a send that lands
while a turn streams queues into the slot and auto-sends when the turn
settles; the sender's promise settles when its turn runs or the slot dies
(Stop, the queued bar's ×, replacement, clear), never at queue time; a newer
steering send displaces (and settles) the pending one. Local host
(`host({...})`, no browser): the store over `ControlledProvider`, a test
double whose stream chunks, completion (`done`), failure (`error`) and abort
are actions of the search. The project's `createMockProvider` is timer-driven
(chunk delays), so it cannot make chunks/completions actions; the double is
named as such in the test.

The gate runs the test under `--conditions browser` — the Solid build the
app ships (the app's Vite/Vitest configs resolve Solid with
`development` + `browser`). Under it Solid 2 stages signal writes until a
flush; without the condition Bun resolves `solid-js` to its server (SSR)
build, whose synchronous writes model a different runtime than the one the
store ships in.

The test id is
`chat-steering-queue: queued sends run at most once, die with Stop/clear, settle exactly once`.

Actions per step — **one action per step, one task each**. The app runtime
delivers every user action as its own DOM event handler — one task (Enter /
send-button click → `submit()` → `sendMessage`, Stop button → `cancel()`,
the queued bar's × → `cancelQueued()`) — and the browser drains microtasks
between event-handler tasks; that drain is where Solid's browser build
commits staged signal writes. The host's `settle` drains those microtasks
after every act, so each act and the checks after it see the state the app's
next handler would see. A same-tick round (tear's `concurrency` ≥ 2) would
deliver two acts with no microtask between them — an interleaving the app
cannot produce, and under the browser build it made the model read the first
act's not-yet-flushed writes as absent (the step-2 `settle-needs-a-reason`
failure that produced was a model artifact, not a store defect — fixed
2026-12-16). Actions: **send** (idle or streaming), **stream a chunk**,
**finish the turn**, **fail the turn**, **Stop** (`cancel`), **clear**,
**remove the queued message** (`cancelQueued`, the queued bar's ×).

Invariants asserted in `check` after every settled step, all named:

- `delivered-once` — a message reaches the provider at most once (queued-once;
  `drainQueue` running twice delivers the slot's message twice).
- `stop-means-stop` — a message killed by Stop/clear/× never reaches the
  provider.
- `displaced-never-delivered` — a message displaced by a newer steering send
  never runs (one-slot).
- `settled-unique`, `slot-alive-unsettled`, `slot-dies-settles`,
  `settle-needs-a-reason` — every sender settles exactly once: when its turn
  ran and ended, or when its slot died; never at queue time, never while the
  slot is alive, never without a reason. `settled-unique` counts settlement
  events per sender and — through a Promise wrapper that counts resolver
  calls per sender promise — a settle resolver called twice: a native promise
  swallows the second call, so the promise itself can never reveal one (the
  test tracks the deferred sender promise by construction order: a queued
  send constructs exactly one tracked promise, an idle send none).
- `pending-send-alive` (liveness) — a queued record that is not killed, not
  displaced and not settled must be backed by a live turn: once no turn
  streams, no such record may remain — its message was delivered (the
  auto-send ran) or its sender settled. Without it, a store that drops the
  drain or the settle leaves a sender pending forever, invisible to checks
  that only constrain records already in a terminal state.
- `reach-send-while-streaming`, `reach-stop-with-full-slot`,
  `reach-replacement`, `reach-queued-delivered` — reachability: no run passes
  vacuously. The first steps are **guided** (offer only the action that closes
  the next gap: a send while streaming, a replacement, a Stop with a full
  slot, a queued message delivered after its turn completed); once the
  counters are hit — within 7 single-act rounds (two sends close
  sendsWhileStreaming, one closes replacements, one closes stopsWithFullSlot,
  three close queuedDelivered) — the rest of the run explores all actions
  freely.

## Run the gate

```sh
bash packages/ui-races/tests/gate-chat-steering-queue.sh
```

25 runs under `--conditions browser`, same policy as `gate.sh`; no pinned
token — the search found no failure on the real store on either Solid build
(2026-12-16: 25/25 under `--conditions browser` and 25/25 on the server
build, with the liveness and reachability assertions in place, ~11 ms/run;
the local host needs no browser and no Vite build).
Long search, when wanted:

```sh
bunx tear test tests/chat-steering-queue.tear.ts --runs 200 --conditions browser
```

## Negative controls (proving the gate bites)

One plant per invariant, each in a throwaway copy (`soho mutation-copy`,
never in the working tree) against
`packages/ui/src/composables/create-ai-chat-store.ts`, then
`bunx tear test tests/chat-steering-queue.tear.ts --runs 25 --conditions browser`
from the copy's `packages/ui-races` — each must go red with the named
assertion (re-verified under the browser build 2026-12-16: all seven plants
killed):

| Plant (in the copy) | Invariant | Assertion that fires |
|---|---|---|
| `drainQueue`: drop `setQueued(null)` (slot runs twice) | queued-once | `delivered-once` (also `displaced-never-delivered`) |
| `cancel()`: drop `setQueued(null)` (Stop keeps the slot) | stop-means-stop | `stop-means-stop` |
| `sendMessage` streaming branch: drop `settleQueuedSlot()` (displaced sender never settles) | settle-exactly-once | `slot-dies-settles` |
| `sendMessage` streaming branch: `if (queued() === null) setQueued(trimmed)` (first-wins, no displacement) | one-slot | `slot-alive-unsettled` (also `displaced-never-delivered`) |
| `drainQueue`: drop `settle?.()` in `finally` (queued sender never settles) | liveness | `pending-send-alive` |
| `sendMessage`: drop `await drainQueue()` after the first `runTurn` (queued messages never auto-send) | liveness / auto-send | `pending-send-alive` (also `reach-queued-delivered`) |
| `drainQueue`: call `settle?.()` twice in `finally` (settle resolver called twice) | settle-exactly-once | `settled-unique` (resolver-call count) |

Release the copy with `soho copies release <copy>` when done.
