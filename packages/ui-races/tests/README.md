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

# Tear: conversion-generation

Deterministic race test for the edit-conversion generation contract of
`packages/ui/src/composables/create-app-state.ts` — "Every edit takes a
generation; only a result of the newest generation, for the document the
pane still shows, is published" — driven through the REAL machinery:
`createAppState` (real `scheduleEdit`, `runEditConverts`, `carryEdit`,
`debouncedConvert`), the real pane/tab stores, and the real rename/move/
activate flows from `apps/desktop/src/lib/tab-actions.ts`. The converter is
a test double whose completions are actions, so a conversion can finish in
any order. Model test (`*.tear.ts`, local host, `clock: "virtual"` — the
300 ms debounce fires through `ctx.clock.advanceMs`); DOM globals come from
`conversion-generation-dom.ts` (happy-dom resolved by relative path into
`packages/ui/node_modules` — this package adds no dependency; timers are
deliberately not copied so tear's virtual clock owns the app's time).

The model runs on Solid's **browser build**: the gate passes
`--conditions browser`, so `bunx tear test` resolves `solid-js` to
`dist/solid.js` — the build the desktop app ships (`vite.config.ts` and
`packages/ui/vitest.config.ts` use the same `["development", "browser"]`
conditions). With no export condition Bun resolves the **server (SSR)**
build (`dist/server.js`), where signal writes are synchronous; in the
browser build writes are **staged** and a read in the same task sees the
pre-write value until Solid's scheduling point publishes them
(`schedule()` queues `queueMicrotask(flush)`,
`@solidjs/signals` prod `scheduler.js:618`). A no-condition run therefore
tests a different runtime than the app — the same class of error as the
duplicate-tab-ids gate's SSR-build finding. The model mirrors the app's
task delivery: one action is one event dispatch — its production calls run
in one staged task with no flush inside — and each action ends at Solid's
post-dispatch flush. Where the app delivers two calls in separate
dispatches (a pane mousedown activating before a LATER typing dispatch;
`repointTabs` before the tree refresh — `folder.ts:591-592`), the model keeps
the dispatch boundary; where the app runs them in one dispatch (the
`repointTabs` loop; the editor onChange's activate + convert), the model
runs them in one staged task exactly as production does.

Keyboard focus is modelled as its own concern because of **MRK-102**. The
app has two ways to make a pane active and they differ in DOM focus: a pane
mousedown (`pane-view.tsx:472` -> `onActivate`) activates AND focuses that
pane's editor, while the Ctrl+1/Ctrl+2 "Focus first/second pane" command
(`apps/desktop/src/app.tsx:3493-3501`, menu `:3043-3060`) calls only
`setActivePane` — it never moves DOM focus (`create-pane-manager.ts:89-94`
writes the signal only). So the ACTIVE pane and the DOM-FOCUSED editor can be
different panes. The model tracks the split — `pointerFocus(pane)` is the
mousedown dispatch (sets active pane AND DOM focus), `shortcutFocus(pane)` is
the Ctrl+1/2 command (sets the active pane, leaves DOM focus behind) — and
`edit` types into the editor that HOLDS DOM focus, running in ONE staged task
with no inner flush what the editor onChange runs (`pane-view.tsx:580-596`):
`props.onActivate?.()` -> `setActivePane`, the preview-tab pin, then
`s.debouncedConvert`. Because the activate write is staged,
`debouncedConvert`'s `activePane()` read (`create-app-state.ts:1935-1942`)
sees the PREVIOUS active pane, so when the DOM-focused pane is not the active
pane the edit lands in the wrong pane's buffer and its conversion is dropped.
The earlier model pre-activated every edit with a flush, inventing a dispatch
boundary the keyboard path does not have and hiding this (review F1). The
search now finds it and the test masks it with
`knownBug("mrk102-edit-routed-to-previous-active-pane", { issue: "MRK-102" })`,
scoped to an edit whose DOM-focused pane is not the active pane before the
edit; any OTHER cross-pane landing still fails hard (`no-cross-pane-edit`).
A tab move does NOT desynchronise the two: its gestures are pointer
interactions on the tab — the pointerdown focuses the focusable tab element
(`tab-bar.tsx:121-126`, a `div role="button" tabIndex={0}` carrying the drag
handlers) and `moveTab`'s `closeTab` (`tab-actions.ts:379`) removes that
focused element, so DOM focus drops to the page, never into an editor (the
Move-to-Other-Pane menu gesture returns focus to the removed trigger,
likewise not an editor). The model therefore clears `domFocus` on `move`
(no editor holds focus) and offers `edit` again only after a `pointerFocus`.
The real MRK-102 trigger is the Ctrl/Cmd+1/2 `shortcutFocus` command alone,
and the pinned reproducer reaches MRK-102 through `shortcutFocus` → `edit`.

It settles the explore-round open question for Split-5/Split-13
(`docs/ux/usability/explore-2026-12-16-batch-e.md`, probe
`tests/e2e/tauri/bugbash/split-guide-preview-and-count.e2e.ts`): the
generation/carry machinery does NOT contradict itself — the guide preview
and word count in a split pane cannot be explained by a conversion landing
in the wrong pane or a stale generation publishing. The first verdict on
2026-12-16 (25/25 gate + 200-run search) was REVIEWED AND REVISED: the
oracle was unsound (F1 — the `rename` action renamed only the active
pane's tab while moving the oracle path globally, so a correct product
code failed a deterministic `--runs 500 --seed 1` reproducer at step 38;
F2 — the oracle keyed buffers per path while production keys them per tab,
misflagging a legitimate background-tab publication). Fixed the same day:
the `rename` action now mirrors production `handleRename` -> `repointTabs`
(`apps/desktop/src/lib/folder.ts:540-556`) — every tab in every pane whose
path matches takes the new identity, active tab first — and the oracle
tracks text per tab identity (pane + `editKey(tabId, rootId, filePath)`,
`create-app-state.ts:1806-1809`): every scheduleEdit records the job's
identity + text, every conversion is tagged with its record, and staleness
is judged against the job's OWN tab. Post-fix evidence (same day,
throwaway copy): the 500-run seed-1 reproducer PASSES (500/500, 32000
steps), the free phase is 32 steps (was 8 — too narrow to explore), and a
200-run search PASSES: no real defect found, so still no pinned token and
no `knownBug`. The Split-5/Split-13 verdict therefore stands — the
machinery is not the cause — but now on a sound per-tab oracle and a wider
search instead of a short one. The verdict was then re-checked on the
production runtime: under `--conditions browser` the model first failed at
step 0 (`no-cross-pane`) — a MODEL artifact, not a defect: the seeding read
`activePane()` while `splitFromActive`'s write was still staged, so doc B
was seeded into pane 0. With the task boundaries above the model passes on
the browser build: the 25-run gate, 200-run searches on seeds 1/42/7 and
the 500-run seed-1 reproducer (1325 runs, 84500 steps, zero failures) —
still no real defect, so still no pinned token and no `knownBug`. The
Split-5/Split-13 verdict stands on the build the app actually runs, not
only on the SSR build.

**Update — MRK-102 (this slice).** The focus model above revised that
verdict. Once `edit` typed into the DOM-focused editor in one staged
dispatch instead of pre-activating with a flush (review F1), the search
found a real defect: **MRK-102** — an edit whose text lands in the other
pane's buffer, or whose preview never converts, because
`debouncedConvert` reads the staged `activePane()` in the same dispatch.
That IS a conversion landing in the wrong pane — the class of cause
Split-5/Split-13 hypothesised. So Split-5/Split-13 (the guide preview and
word count in split pane 2 contradicting its editor) is **probably
MRK-102**: when the user focuses a pane with Ctrl/Cmd+1/2 and types, the
edit routes to the previous active pane, overwriting that pane's buffer
while the focused pane's preview is never converted. A tab move is NOT a
trigger: its gesture's focused tab element is removed by `closeTab`, so
DOM focus never stays in the source editor (see the focus model above). The
defect is filed and the test masks it with
`knownBug("mrk102-edit-routed-to-previous-active-pane", { issue:
"MRK-102" })` and pins its shrunk reproducer in the gate. The
generation/carry machinery itself (generations, staleness, carry) still
does not contradict itself — that part of the earlier verdict stands — but
the cross-pane landing the explore round suspected is real, and its cause
is focus routing, not the generation arithmetic.

Invariants (asserted in `check` after every settled step):

- `stale-dropped` — inside the `complete` step: a superseded completion
  (newer text for the same tab, or a new identity since the job started)
  changes no pane html and no background-tab snapshot (byte-identical
  before/after). Judged per TAB (pane + tabId + rootId + path — the shape
  of production's `editKey`), not per path: two tabs of one path hold
  independent generations, so a completion that publishes to its own tab's
  background snapshot is current, never stale.
- `preview-matches-editor` / `newest-published` — at quiet (no pending
  conversion, no pending debounce timer): each pane's preview renders its
  own editor buffer for the shown document (the Split-5 contract: the
  preview never contradicts the editor), under a name that document holds;
  when the text was typed in that pane and not disturbed since, the preview
  carries exactly that text (a carry rename republishes under the new name).
- `no-cross-pane` — every step: the identity embedded in each pane's html
  is a name one of that pane's shown documents holds — never another
  pane's document.
- `no-cross-pane-edit` / **MRK-102** — inside the `edit` step: the text the
  user typed must land in the buffer of the editor that held DOM focus. When
  it lands in another pane because the DOM-focused pane was not the active
  pane before the edit, that is the filed MRK-102 defect and the step ends
  as `knownBug("mrk102-edit-routed-to-previous-active-pane", { issue:
  "MRK-102" })` (masked, so the search keeps exploring); any other
cross-pane landing — the DOM-focused pane WAS the active pane — fails hard.

Reachability is structural: the first 38 steps of every run walk a
deterministic prefix (focus-aware: each pane-switching edit is preceded by
its `pointerFocus` mousedown, so the prefix never walks into MRK-102;
then out-of-order completions, superseded completions, carry rename and
carry move while a job runs, a completion routed while another pane is
active, switch-away-and-back across a running job), then 32 free-search
steps (the free phase was 8 until the review F1/F2 found it too narrow to
explore) that also offer `shortcutFocus`, the Ctrl+1/2 desynchronisation
that finds MRK-102. The final step asserts every mechanism was
exercised (`reach-*` assertions) and that every completion was tagged with
its schedule record (`reach-schedule-tagging` — the per-tab staleness
check had no blind spot).

## Run the fast gate

```sh
bash tests/gate-conversion-generation.sh   # replay + 25 runs on the browser build
```

The gate has two stages, mirroring `gate.sh`. (1) It replays the pinned
MRK-102 reproducer (`--replay`, `--conditions browser`), accepting PASS or
"stale" — stale once production routes the edit to the editing pane and the
`knownBug` branch is unreachable. (2) It runs a 25-run search on the browser
build. MRK-102 is a real, filed defect, so runs that hit it are masked (the
default `--masks skip`) and the gate stays ok while the bug stays pinned;
any OTHER cross-pane landing still fails the gate. The gate passes
`--conditions browser` — keep it: without the condition the test silently
exercises the SSR build instead of the app's runtime, and MRK-102 (a staged-
write defect) does not reproduce there.
The Vite build cache does not apply (model test, no browser); a run is
~70 ms, so the long search is cheap too:

```sh
bunx tear test tests/conversion-generation.tear.ts --runs 200 --seed 42 --conditions browser   # ~7 s
bunx tear test tests/conversion-generation.tear.ts --runs 500 --seed 1 --conditions browser    # ~18 s, the review's reproducer
```

## Negative controls (proving the test bites)

Run in a throwaway copy (`soho mutation-copy --print-path`, then
`bun install --ignore-scripts` inside the copy — puppeteer's postinstall
fails there but node_modules lands — and `bun run compile` in
`packages/i18n`: the generated `src/paraglide` output is git-ignored, so
the copy lacks it and the test's import graph needs `@markdraw/i18n`).
One plant per invariant, in
`packages/ui/src/composables/create-app-state.ts`. All three killed
plants were re-verified against the fixed per-tab oracle (2026-12-16,
post-F1/F2) AND under the browser build (`--conditions browser`,
2026-12-16, browser-build model fix — kill signatures unchanged):
run the plant with
`bunx tear test tests/conversion-generation.tear.ts --runs 3 --conditions browser`.

1. **stale-dropped** — `stillShown` returns `true` (identity check skipped):
   KILLED — `preview-matches-editor` fails at the switch-away-and-back
   segment (the background publication is skipped, so the restored preview
   no longer renders the restored buffer).
2. **no-cross-pane** — `pane.setHtml(result.html)` routed to
   `paneManager.activePane().setHtml(...)`: KILLED — `no-cross-pane` fails
   at the cross-pane-routing prefix step ("pane 0 shows a conversion of
   guide-r1.adoc (doc B), which pane 0 never showed").
3. **newest-published** — `carryEdit` does not re-convert under the new
   identity (drop the trailing `scheduleEdit` call): KILLED —
   `preview-matches-editor` fails (the moved document's preview keeps its
   pre-move text while the buffer holds a newer edit).
4. **`carryEdit` does not bump `gen`** (the brief's first example): SURVIVED
   25/25 — an EQUIVALENT mutant in the reachable space: every identity
   change goes through `carryEdit`, which changes the identity the old
   job's completion is checked against (`stillShown`/`backgroundTab` drop
   it regardless of gen), and every content change empties the buffer-match
   gate (`pane.editorContent() === current.content`) — when the content is
   equal, the publish would be byte-identical. The carry chains run in
   every trial (the deterministic prefix), with identical results.

## Files

- `ai-panel-scroll.tear.tsx` — the test + `mount()` (real panel, mock provider).
- `vite.config.ts` — tear Vite build (solid + tailwind + icons).
- `gate.sh` — fast gate: pinned replay (PASS|stale) + 25 runs.
- `tear.pins.json` — pinned token record (`tear pin`).
- `conversion-generation.tear.ts` — the generation/carry race test + host.
- `conversion-generation-dom.ts` — DOM globals for the test (happy-dom).
- `gate-conversion-generation.sh` — fast gate: pinned MRK-102 replay (PASS|stale) + 25 runs, `--conditions browser`.

