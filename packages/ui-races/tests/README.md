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

`test:tear` runs every gate in turn: `tests/gate.sh` (the two browser
component tests below), then `gate-external-reload.sh`,
`gate-chat-steering-queue.sh`, `gate-duplicate-tab-ids.sh`,
`gate-conversion-generation.sh`, `gate-dropped-path-opener.sh` and
`gate-open-files-in-a-row.sh` (the model tests, each described in its own
section). It stops at the first gate that
fails. A replay stage
accepts a stale token only on tear's exact message (`stale token: the
test's choices changed, so it can't replay;`), never on the bare word
"stale", which can also appear in a test's own id.

**Runtime build.** A `*.tear.ts` model test that imports Solid must run
with `--conditions browser`. Without it Bun resolves `solid-js` to its
server build (`dist/server.js`), where signal writes apply at once. The
app runs the browser build (`dist/solid.js`), where writes are staged
until Solid flushes, so a model on the server build tests a different
runtime. Its "unreachable" or "no defect" verdicts are then worthless.
The `*.tear.tsx` component tests get the browser build from
`vite.config.ts` (`resolve.conditions`). Inside an action, insert a
`flush()` only where the app has a dispatch boundary, and cite the
`file:line` that proves it.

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

## editor-swap-undo (MRK-75): swap vs undo history vs autosave

Race test for Cinzel **MRK-75** (e2e pin: bugbash PV-15
`tests/e2e/tauri/bugbash/undo-enabled-after-switch.e2e.ts`): the
document swap in the editor (`packages/ui/src/components/editor.tsx`,
the `props.content` effect) replaces the whole document tagged only
with the custom `externalContentSwap` annotation — no
`Transaction.addToHistory.of(false)` — so every file/tab swap is
recorded as an undoable edit. Undo lights up on a pristine tab
(`canUndo` = `undoDepth > 0`), pressing it puts the previous file's
text into the live buffer, and the 1 s autosave
(`apps/desktop/src/lib/file-autosave.ts`) writes that cross-file text
to disk.

Mounts the **real** `Editor` and reuses the **real** `createFileAutosave`
over an in-memory file API — the module loads without a Tauri runtime,
so the production guard logic (1 s timer, fire-time identity/dirty
guards) is what runs; the panes behind it are the **real** pane manager,
tab store, merge and history store, and the save target mirrors
`folder.ts handleEditorSave` (read buffer synchronously, write, update `savedContent` under the post-await
identity guards). Competing actions, one per step: **type** (real
keystrokes at the document end), **swap** (the tab-switch content
change), **undo** (the toolbar `undoTrigger` path — offered only while
the UI offers it, i.e. `canUndo`), **clock advance** (50 ms races the
autosave timer, 1100 ms crosses the delay), **collapse** (the split is
collapsed and the closing pane's version moves into this one).

Invariants asserted in `check` after every settled step:

- `swap-buffer-matches` — right after a swap the buffer equals the
  swapped-in file (hard assert: holds today and after the fix).
- `swap-not-undoable` — right after a swap with no edits since, Undo is
  not available. Scoped to a **clean session** (no user edit before the
  swap): that is the pristine-tab defect class (PV-15), and the only
  scope the MRK-75 fix can satisfy — an edit made before the swap leaves
  real history behind it even once fixed, so `canUndo` there is not a
  violation of this defect.
- `no-cross-write` — the in-memory disk content of a file never holds text
  that did not legitimately belong to it. Counted only on runs where the
  save really ran (`writeLog` non-empty). Provenance is tracked: an undo
  that leaves a buffer outside the active file's own legitimate texts (the
  defect: it restored the other file's text) marks the file contaminated,
  and typing on a contaminated buffer never adds its content to the
  legitimate set — so typing after an undo cannot launder the cross-write
  into it. Any write whose content is not in the written file's own
  legitimate set, or that contains the other file's text, fires the mask.
- `doc-tracking-sound` — the harness's document mirror equals what
  CodeMirror really renders (`.cm-line` join), or the buffer-based
  invariants would prove the wrong thing.
- `swap-reached` / `save-reached` — at the final settle, the run really
  swapped and really saved (reachability: a run where the guards
  cancelled everything cannot pass vacuously). `choices` stops offering
  no-progress actions near `maxSteps` to make that structural.

### Known-bug flip (MRK-75) — done

The test used to fail on the defect masked as a known bug so the gate
stayed green until the fix landed (Tear 0.3.1 `knownBug`):
`knownBug("mrk-75-cross-write", …)` fired where the cross-write was
caught, and `knownBug("mrk-75-swap-in-history", …)` was deferred to the
final settle so the trial first exercised the consequence chain
(swap → undo → autosave); `gate.sh` asserted both masked identities
appeared in the default run's output, so a lost bite turned it red.

The MRK-75 fix (`Transaction.addToHistory.of(false)` on the swap
dispatch in `packages/ui/src/components/editor.tsx`) landed, and the
scaffolding came out with it: the `knownBug` calls, the defect-chain
guidance in `choices`, and the gate's masked-identity assertion —
`gate.sh` now runs the search and fails on any non-zero outcome. Both
invariants (`swap-not-undoable`, `no-cross-write`) are hard asserts
again, checked after every settled step.

No pinned token for this test: the bite proof below is a copy run, not
a replay.

### Proving the test against the defect (planted defect)

In a throwaway copy — never in the working tree:

```sh
soho mutation-copy --print-path --source <worktree>
soho mutation-guard <copy> --source <worktree>
cd <copy> && PUPPETEER_SKIP_DOWNLOAD=1 bun install   # lefthook prepare may fail (no git in copy)
```

Plant the defect back in the copy's `packages/ui/src/components/editor.tsx`:
in the tab-change branch of the document effect, replace the
`installState(restored ?? EditorState.create(...))` call with a dispatch
that replaces the whole document and is tagged only
`externalContentSwap.of(true)`, so that the undo history records it. Then
from the copy's `packages/ui-races`:

```sh
bunx tear test tests/editor-swap-undo.tear.tsx --runs 10
# as shipped (fixed):  exit 0 — the search finds no violation
# defect planted back: exit 1 — swap-not-undoable / no-cross-write fire
```

Since MRK-161 a tab change installs a whole state, and only a disk reload
goes through `swapDocument`. Dropping `Transaction.addToHistory.of(false)`
there does not fail this model, which has no reload action:
`packages/ui/src/components/editor.vtest.tsx` covers it (three tests fail).

Release the copy with `soho copies release <copy>`.

## Files

- `ai-panel-scroll.tear.tsx` — the test + `mount()` (real panel, mock provider).
- `editor-swap-undo.tear.tsx` — the MRK-75 test + `mount()` (real Editor,
  real `createFileAutosave`, in-memory file API).
- `vite.config.ts` — tear Vite build (solid + tailwind + icons).
- `gate.sh` — fast gate: pinned replay (PASS|stale) + 25 runs of both tests.
- `tear.pins.json` — pinned token record (`tear pin`).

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
with no inner flush what the editor onChange runs (`pane-view.tsx:584-604`):
`props.onActivate?.()` -> `setActivePane`, the preview-tab pin, then
`s.debouncedConvert(content, path, readFile, pane)` — the editor passes its
OWN pane. Before the MRK-102 fix the call carried no pane and
`debouncedConvert` read `activePane()` (`create-app-state.ts:1965-1981`) in
the same dispatch; because the activate write is staged, that read saw the
PREVIOUS active pane, so when the DOM-focused pane was not the active pane
the edit landed in the wrong pane's buffer and its conversion was dropped.
The earlier model pre-activated every edit with a flush, inventing a dispatch
boundary the keyboard path does not have and hiding this (review F1). The
search keeps the window open (`shortcutFocus` → `edit`) and the landing
check fails hard on ANY cross-pane landing (`no-cross-pane-edit`) — the
`knownBug` mask was removed with the fix.
A tab move does NOT desynchronise the two: its gestures are pointer
interactions on the tab — the pointerdown focuses the focusable tab element
(`tab-bar.tsx:121-126`, a `div role="button" tabIndex={0}` carrying the drag
handlers) and `moveTab`'s `closeTab` (`tab-actions.ts:379`) removes that
focused element, so DOM focus drops to the page, never into an editor (the
Move-to-Other-Pane menu gesture returns focus to the removed trigger,
likewise not an editor). The model therefore clears `domFocus` on `move`
(no editor holds focus) and offers `edit` again only after a `pointerFocus`.
The real MRK-102 trigger was the Ctrl/Cmd+1/2 `shortcutFocus` command alone,
reached through `shortcutFocus` → `edit`; the pinned reproducer token was
removed together with the fix.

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
defect was filed, masked with
`knownBug("mrk102-edit-routed-to-previous-active-pane", { issue:
"MRK-102" })` and pinned through its shrunk reproducer in the gate — and
then FIXED (MRK-102): `debouncedConvert` takes the editing pane
(`editingPane ?? paneManager.activePane()`,
`create-app-state.ts:1965-1981`) and the editor passes its own
(`pane-view.tsx:603`); the mask and the pinned token were removed with it.
The generation/carry machinery itself (generations, staleness, carry) still
does not contradict itself — that part of the earlier verdict stands — but
the cross-pane landing the explore round suspected was real, and its cause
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
  user typed must land in the buffer of the editor that held DOM focus. Any
  cross-pane landing fails hard — the MRK-102 class included (an edit typed
  while another pane was active); the `knownBug` mask was removed with the
  fix, so the search explores the window with the check live.

Reachability is structural: the first 38 steps of every run walk a
deterministic prefix (focus-aware: each pane-switching edit is preceded by
its `pointerFocus` mousedown, so the prefix never opens the
focus-desynchronisation window;
then out-of-order completions, superseded completions, carry rename and
carry move while a job runs, a completion routed while another pane is
active, switch-away-and-back across a running job), then 32 free-search
steps (the free phase was 8 until the review F1/F2 found it too narrow to
explore) that also offer `shortcutFocus`, the Ctrl+1/2 desynchronisation
that keeps the fixed MRK-102 routing exercised. The final step asserts every mechanism was
exercised (`reach-*` assertions) and that every completion was tagged with
its schedule record (`reach-schedule-tagging` — the per-tab staleness
check had no blind spot).

## Run the fast gate

```sh
bash tests/gate-conversion-generation.sh   # 25 runs on the browser build
```

The gate runs a 25-run search on the browser build. MRK-102 is fixed and
unmasked: any cross-pane landing — the MRK-102 class included — fails the
gate. (The stage that used to replay the pinned MRK-102 reproducer was
removed together with the `knownBug` mask; the token's path no longer
exists on this code.) The gate passes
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

- `conversion-generation.tear.ts` — the generation/carry race test + host.
- `conversion-generation-dom.ts` — DOM globals for the test (happy-dom).
- `gate-conversion-generation.sh` — fast gate: 25 runs, `--conditions browser`.

# Tear: external-reload

Model test for the external-reload rule under watcher-event delay
(`external-reload.tear.ts`, test id `external-reload: echo never reconverts,
overlap keeps local, early refresh waits`). It drives the **real**
`OwnWrites` and `decideExternalReload` from
`apps/desktop/src/lib/external-reload.ts` through a simulated file: an
autosave that marks its own writes before the write (the echo wiring of
`file-autosave.ts`), a watcher that delivers events after a delay (the
`flush` action ends the delay), and external writers. The refresh mirrors
production's order exactly (`file-loader.ts`): the dirty guard first
(`:261` — an event that names the document itself is discarded while the
buffer differs from saved, before `refreshFromDisk` at `:263`), then
`decideExternalReload` (`:480`), `keep-local` returns immediately, and the
own-write check (`eventIsOnly` + `OwnWrites.matches`) is consulted only
inside the `rerender` branch. A save is modelled as its two production
steps — mark (`file-autosave.ts:43`, the captured text) and an **atomic**
write+commit (`folder.ts:499-503`: `writeFile` awaited, then
`setSavedContent` in the same synchronous continuation) — so no watcher
event can be delivered between the write and the commit; the watcher emits
only after a 500 ms debounce (`lib.rs:963`). An event that names only an
include path is not a file hit and skips the dirty guard
(`file-loader.ts:259-261`), so the rule still decides the document through
it. It models the decision, the own-write mark and the dirty guard, not the
loader's whole refresh pipeline (the re-read loop of `file-loader.ts`). The
property-test sibling — the branch table for every `(disk, saved, current)`
triple — runs under `bun test` beside the code at
`apps/desktop/src/lib/external-reload.property.test.ts`.

Competing actions, one per step: **type**, **save** (mark, write and commit
with no interleaving; event delivered later), **saveAndRefreshNow** (the same
save with the event arriving in the same tick — while the mark's digest is
still pending), **saveMark** (the autosave's mark; the write uses the
captured text even if the buffer changes before it lands) /
**saveWriteCommit** (the write and the commit as one atomic step — production
cannot pause between them), **include write** (an include file of the
document changed; the event names only the include path, so the dirty guard
skips it and the rule still decides the document), **external write** (the
alphabet includes texts equal to a prior mark and to the current buffer),
**flush** (deliver the queued events). Actions production could not run (a
save on a clean buffer, a write-commit with no save in flight) are not
offered. Invariants asserted in `reply`/`check`:

- `save-echo-stays-echo` / `echo-no-reconvert` / `echo-no-buffer-change` —
  the echo of the app's own save never reloads and never reconverts (the
  guard covers the disk still holding the marked text: after a reload
  adoption `saved` changes without a mark, and an app verifies the disk,
  never the event's origin).
- `dirty-guard-discards-event` / `guard-keeps-buffer` / `guard-no-reconvert`
  — an event that names the document itself (a file hit) is discarded before
  the decision while the buffer differs from saved
  (`file-loader.ts:261`): the buffer is untouched, no reconversion.
- `external-dirty-keeps-local` / `keep-local-holds-buffer` /
  `keep-local-no-reconvert` — an external change while the buffer holds
  unsaved edits (and the disk holds neither the saved nor the buffer text)
  resolves `keep-local`: the buffer is untouched. The document's own event
  would be discarded by the dirty guard, so the scenario runs through an
  event that names only an include path — it skips the guard
  (`file-loader.ts:259-261`) and the rule still decides the document.
- `next-autosave-writes-local` — after such a keep-local, the next autosave
  captures the local text (the write lands exactly what the mark captured),
  so it writes the local text over the external change. An in-flight save —
  marked before the keep-local — legitimately writes its older captured
  text; the capture is where the invariant bites.
- `racing-refresh-waits-for-digest` — a refresh that arrives before the
  mark's digest settles waits for it (`OwnWrites.mark` stores the hash as a
  promise) and still confirms the echo.
- `external-clean-adopts-disk` / `external-clean-buffer-equals-disk` — an
  external change on a clean buffer (`current === saved`, `disk !== saved`)
  resolves `reload` and the buffer adopts the disk.
- `external-matches-buffer-adopts` / `external-matches-buffer-equals-disk` —
  a disk that already equals the dirty buffer (`disk === current`, external
  write of the buffer's own text) resolves `reload` and adopts it, clearing
  the dirty mark. Only an event that skips the dirty guard can reach this
  decision: the document's own event on a dirty buffer is discarded.
- `reach-echo` / `reach-overlap` / `reach-early-refresh` / `reach-reload` /
  `reach-guard-discard` — at the last step the search must have produced
  each scenario at least once, so a run cannot pass vacuously.

Steps 1-18 are a scripted chain (one canonical pass through every scenario —
a free-only search of the same length misses the echo scenario often enough
to make the gate flaky; it ends with a dirty buffer so the free phase can
start straight into a save); from step 19 the search is free, so the
interleavings after the chain are what it explores — a type landing between
mark and write, an external event discarded by the dirty guard, an include
event deciding a dirty document.

## Run the fast gate

```sh
bash tests/gate-external-reload.sh    # from packages/ui-races
```

One stage: a short search round (25 runs, default mask); the test's
reachability assertions keep every completed run from passing vacuously, and
the negative control below is its proof. `test:tear` runs this gate after
`gate.sh` and stops on its failure.

## Negative control (the planted-defect proof)

Four mutations, each in a throwaway copy — never in the working tree
(`soho mutation-copy --print-path --source <worktree>`, then
`soho mutation-guard <copy> --source <worktree>`, then
`cd <copy> && PUPPETEER_SKIP_DOWNLOAD=1 bun install --ignore-scripts`;
release the copy with `soho copies release <copy>`). The first two guard the
keep-local and echo paths; the last two (plants D and E from the
review of this test) guard the reload-branch assertions:

1. **The rule** — in `apps/desktop/src/lib/external-reload.ts`, make
   `decideExternalReload` return `reload` whenever `disk !== saved` (drop the
   `keep-local` tail and the `disk === current` nuance):

   ```ts
   if (state.disk === state.saved) return "rerender";
   return "reload"; // PLANTED
   ```

   Then, from the copy root:
   - `bun test apps/desktop/src/lib/external-reload.property.test.ts` — the
     property fails on the `keep-local` triples (shrunk counterexample).
   - from `packages/ui-races`, `bunx tear test tests/external-reload.tear.ts
     --runs 20` — the model test fails at the scripted chain:
     `external-dirty-keeps-local` (step 7's flush: the include event that
     skips the dirty guard must resolve `keep-local`) and, before that,
     `keep-local-holds-buffer` never holds; `reach-overlap` also stays 0.
2. **The wait** — in the same file, make `OwnWrites.matches` skip the wait:

   ```ts
   async matches(path, contentHash) {
     const mark = marks.get(path);
     if (!mark) return false;
     void mark;
     return false; // PLANTED: the wait is skipped; the mark counts as missing.
   }
   ```

   The property test is unaffected (it covers the decision only); the model
   test fails at the scripted chain: `racing-refresh-waits-for-digest` (step
   2's immediate refresh becomes `rerender`) and `save-echo-stays-echo` (a
   flushed save event stops confirming); `reach-echo` also stays 0.
3. **Plant D — the `disk === current` branch** — in the rule, drop
   `state.disk === current` from the `reload` condition, so a dirty buffer
   equal to the disk resolves `keep-local`:

   ```ts
   if (state.current === state.saved) return "reload";
   return "keep-local"; // PLANTED: disk === current no longer adopts
   ```

   The property test fails on the `reload-disk-already-holds-buffer`
   triples; the model test turns red on `external-matches-buffer-adopts`
   (the scripted chain's step 15 flush: after the dirty guard discards the
   document's own event, the include event adopts the external write of the
   dirty buffer's own text; the free phase can reach the same case with the
   dynamic external write of the current buffer followed by an include
   event).
4. **Plant E — the clean-buffer branch** — in the rule, make
   `current === saved` resolve `rerender` instead of `reload`:

   ```ts
   if (state.current === state.saved) return "rerender"; // PLANTED
   ```

   The property test fails on the `reload-no-unsaved-edits` triples; the
   model test turns red on `external-clean-adopts-disk`: with the plant, the
   chain's step 10 flush — the save event no longer adopts the external text,
   so the flush's second (external) event meets the clean buffer unadopted and
   resolves `rerender` instead of `reload`.

Restore the file after each run (compare the sha256 you saved before
editing) and confirm the test passes again before leaving the copy.

## Long search (outside the fast gate)

```sh
bunx tear test tests/external-reload.tear.ts --runs 200
bunx tear test tests/external-reload.tear.ts --runs 200 --seed 42
```

Measured on this machine (2026-12-16): the search is pure logic — 30 runs
≈ 0.4 s, so `--runs 200` is a few seconds; no browser, no CI job (local-only
by decision, like the panel race test).

## Files

- `external-reload.tear.ts` — the model test (real `OwnWrites` +
  `decideExternalReload`, production-order refresh with the dirty guard,
  simulated disk, delayed watcher, mark + atomic write-commit saves, include
  and external writers).
- `gate-external-reload.sh` — fast gate: a 25-run search round (see above).

# Tear: chat-steering-queue

Model test for the queue of the **real** AI chat (MRK-238): two conversations
of the real sessions manager (`create-ai-chat-sessions.ts`), their real stores
(`create-ai-chat-store.ts`) and the real draft registry
(`create-ai-drafts.ts`), all in `packages/ui/src/composables/`. A message sent
while a reply is in course waits, and every message that waits has exactly one
end: it is sent once, in order; or its text is given back to the person (Stop,
the conversation closed or archived, the provider gone, its context
unreadable); or the person removes it with its ×. Its sender settles once, when that happens.

Local host (`host({...})`, no browser). Doubles, named as such in the test:

- `ControlledProvider`: the chunks, the end (`done`), the failure (`error`) and
  the abort of a reply are actions of the search. The project's
  `createMockProvider` is timer-driven, so it cannot do that.
- The list of tools, which answers when the search says. `runTurn` awaits it
  before the request, so a Stop, an × or a new send can land there.
- The composer on the screen: a receiver attached to the registry, as `AiPanel`
  attaches its own. The text given back to a conversation that is not on the
  screen is parked by the registry, and the model takes it after each step.

Not in the model: the page, an open edit, the files of the mentions, and a
deleted conversation. The first three are in
`packages/ui/src/components/ai-panel-writing.vtest.tsx`.

The gate runs the test under `--conditions browser` — the Solid build the
app ships (the app's Vite/Vitest configs resolve Solid with
`development` + `browser`). Under it Solid 2 stages signal writes until a
flush; without the condition Bun resolves `solid-js` to its server (SSR)
build, whose synchronous writes model a different runtime than the one the
store ships in.

The test id is
`chat-steering-queue: a message that waits is sent once in order, or given back, or removed`.

Actions per step — **one action per step, one task each**. The app runtime
delivers every user action as its own DOM event handler — one task (Enter /
send-button click → `submit()` → `sendMessage`, Stop button → `cancel()`,
the × of a waiting message → `cancelQueued(id)`) — and the browser drains
microtasks between event-handler tasks; that drain is where Solid's browser
build commits staged signal writes. The host's `settle` drains those microtasks
after every act, so each act and the checks after it see the state the app's
next handler would see. A same-tick round (tear's `concurrency` ≥ 2) would
deliver two acts with no microtask between them, which the app cannot do.
Actions, each for one conversation: **send**, **Stop** (`cancel`), **clear**,
**remove** (one waiting message, by its id), **tools** (the list arrives),
**chunk**, **finish**, **fail**, **show**, **close**, **archive**, **open**; and
**provider** (gone, or back) and **context** (unreadable, or readable). The person acts on the conversation on the
screen; a reply goes on in any of them, also after it was closed.

Invariants asserted in `check` after every step, all named:

- `one-fate` — sent, given back and removed add up to at most one, and a message
  that still waits has none of them.
- `never-lost` — a message with none of them waits, or its reply waits for the
  tools.
- `in-order` — the messages sent, waiting and given back keep the order they
  were written in, in each conversation.
- `own-conversation` — a message is sent by, and given back to, the conversation
  it was written in.
- `stop-gives-back` — Stop, clear, close and archive leave nothing waiting and
  give back exactly what waited.
- `others-unmoved` — an act on one conversation changes no queue of the other.
- `waits-behind-a-reply` (liveness) — messages wait only behind a reply in
  course.
- `settled-once`, `settled-early`, `settled-late` — a sender settles exactly
  once: not before its message has its end, and not after. A Promise wrapper
  counts the calls of the resolver, because a native promise swallows a second
  one.
- `returned-is-on-screen` — the sender hears "returned" when, and only when, the
  composer on the screen took the text.
- `sender-promise-found` — a send that waits builds exactly one promise during
  its call, and the resolver of that promise runs once when the sender settles.
  It is how the wrapper finds the promise, so a store that builds another one
  fails here and is not judged by the wrong promise.
- `reach-*` — every run begins with a fixed list of acts (`GUIDE`) that goes
  through each case: sent after another, after a failure and off the screen,
  removed from the middle; Stop, the provider gone and the context unreadable
  with two waiting; closed
  and archived with one waiting, given back off the screen. The other 40 steps
  are free.

## Run the gate

```sh
bash packages/ui-races/tests/gate-chat-steering-queue.sh
```

25 runs under `--conditions browser`, same policy as `gate.sh`; no pinned
token — the search found no failure on the real code (2026-12-25: 300/300
runs, 24900 steps; the gate takes about 4 s on this machine).
Long search, when wanted:

```sh
bunx tear test tests/chat-steering-queue.tear.ts --runs 200 --conditions browser
```

## Negative controls (proving the gate bites)

One plant per invariant, each in a throwaway copy (`soho mutation-copy`, never
in the working tree), then this gate from the copy: each must go red with the
named assertion, and with no other (verified 2026-12-25, all killed). The file
is `create-ai-chat-store.ts` when none is named.

| Plant (in the copy) | Assertion that fires |
|---|---|
| `drainQueue`: a second turn of the same message after its sender settled | `one-fate` |
| `giveBackWaiting`: drop `setWaiting([])` (given back and also sent) | `one-fate` |
| `drainQueue`: empty the queue when the reply failed | `never-lost` |
| `sendMessage`: drop `...waiting` (the last one wins, the old queue) | `never-lost` |
| `drainQueue`: empty the queue, and give nothing back, when the provider is gone | `never-lost` |
| `drainQueue`: take the last one first | `in-order` |
| `drainQueue`: give each message that cannot be made back by itself | `in-order` |
| `giveBack` of `create-ai-drafts.ts`: use the first composer, whatever its conversation | `own-conversation` |
| `cancel()`: drop `giveBackWaiting()` | `stop-gives-back` |
| `closeSession` of `create-ai-chat-sessions.ts`: cancel every store | `others-unmoved` |
| `sendMessage`: drop `await drainQueue()` | `waits-behind-a-reply` |
| `drainQueue`: settle twice | `settled-once` |
| `sendMessage`: settle when the message begins to wait | `settled-early` |
| `drainQueue`: drop the settle | `settled-late` |
| `giveBack`: never answer "returned" | `returned-is-on-screen` |
| `sendMessage`: build another promise before the sender's | `sender-promise-found` |
| In the model, `GUIDE` without its × | `reach-removedBetweenOthers` |

Release the copy with `soho copies release <copy>` when done.

## Files

- `chat-steering-queue.tear.ts` — the model test of the chat queue (real
  sessions, stores and drafts; local host).
- `gate-chat-steering-queue.sh` — its fast gate: 25 runs.

## Tear: duplicate-tab-ids (MRK-68)

Model test for tab close and bulk operations under duplicate tab ids
(MRK-68, explore finding Close-3/4/5 + PV-13 in
`docs/ux/usability/explore-2026-12-16-batch-{c,e}.md`). `*.tear.ts` model
test (local host, no browser): it drives the REAL tab store — the real
`createTabActions` (`apps/desktop/src/lib/tab-actions.ts`: openFile,
activateTab, closeTabs, moveTab) over the real `createPaneManager`/pane
stores — through the user actions of the finding: open (tree click),
"Open in New Tab" (pinned, and the PV-10 bubbled compound as today's app
delivers it), load into active, activate, close one, Close Others, Close to
the Right, close by root, Move to Other Pane, reopen closed.

Invariants (named asserts, asserted in every regime): `close-exact`,
`close-active-resolves` (the PV-13 orphaned-pane half), `bulk-by-identity`,
`ids-unique`, `reopen-restores`, `move-delivers`. The distinct-id regime is
additionally pinned by the fast-check stateful suite
(`packages/ui/src/composables/__property__/create-tab-store.stateful.test.ts`);
this test complements it with tear's search, shrinking and replay tokens.

### The reachability finding (MRK-68 is reachable — the gate must run the browser build)

**The same-id twin regime is reachable through the store's public actions,
and the producer is inside the store — provided the test runs the build the
app actually runs.** `bunx tear test` with no export condition makes Bun
resolve `solid-js` to its SERVER (SSR) build (`dist/server.js`), where
every signal write is synchronous and the stale-read window never opens —
under that build the test is vacuously green and the regime looks
unreachable. That earlier conclusion was an artifact of the wrong build
(review F1, 2026-12-16). The desktop app runs Solid's BROWSER build (the
`["development","browser"]` conditions of `packages/ui-races/vite.config.ts:21`
and `packages/ui/vitest.config.ts:17`); there, signal writes are staged
until Solid's flush and a read in the same task can miss a write queued
earlier in that task.

Under `--conditions browser` the producer is the stale-read compound in
`loadInActiveTab` (`create-tab-store.ts:247-296`): it judges with reads
that miss tabs queued earlier in the SAME task (the `setTabList` updaters
chain on the staged values, but direct reads stay stale until the flush),
then replaces a tab in place by id, colliding with the queued tab's id.
The real app opens that window with the PV-10 compound (the "Open in New
Tab" menu item does not stop propagation — `file-tree-item.tsx:509`
onSelect + the row's `onClick` handleClick at `:696` — so one click runs
`openFile(pinned)` (`app.tsx:2680`) and then the bubbled row click runs
`openFile(unpinned)`; both sync parts run in one task, which is exactly
what the model's `openPinnedBubbled` does — one DOM event dispatch is one
task, no flush is inserted or removed inside a gesture). Shrunk
reproduction — 2 steps: `open file1` (b.adoc), then `openPinnedBubbled
file0` (a.adoc) → the pane ends with `["r1::a.adoc","r1::a.adoc"]`. The
token is pinned (`tear.pins.json`, id
`duplicate-tab-ids-mrk-68-ids-unique`, conditions recorded) and replayed
by `gate-duplicate-tab-ids.sh`.

Masking policy: the `ids-unique` tripwire fires in every regime; a twin
created by `openPinnedBubbled` is MRK-68 itself and ends the trial through
`knownBug("MRK-68-duplicate-tab-ids:ids-unique", { issue: "MRK-68" })` so
the gate stays green until the fix slice lands. A twin from ANY OTHER
producer is not MRK-68 and fails the gate hard — that narrowing is what
keeps other duplicate-id regressions killable (the suffix-loop regression's
move-onto-a-pinned-same-file twins are not masked; the search reaches them
via the identity-op bias the test applies when a `#` id or a cross-pane
same-file state exists). `--masks run` turns a hit back into a failure;
with the store-side hardening planted (re-check under the updater's `prev`
in `loadInActiveTab`'s recycle paths — the fix's own direction) the gate is
green with ZERO mask hits (the flip proof, 2026-12-16 fix report).

### Run

```sh
bash packages/ui-races/tests/gate-duplicate-tab-ids.sh   # pinned replay + 100 runs, --conditions browser, ~seconds (no browser needed)
bunx tear test tests/duplicate-tab-ids.tear.ts --runs 300 --conditions browser   # long search (from packages/ui-races)
bunx tear test tests/duplicate-tab-ids.tear.ts --runs 1 --seed 7 --conditions browser --keep-going
```

NEVER run this test without `--conditions browser`: the default SSR build
makes it vacuously green (F1).

### Files

- `duplicate-tab-ids.tear.ts` — the model test (header documents the finding, the masking policy and the task-boundary rules).
- `gate-duplicate-tab-ids.sh` — fast gate: pinned replay (PASS|stale) + 100 runs, `--conditions browser`.
- `tear.pins.json` — pinned token record (`tear pin`), with the recorded conditions.

# Tear: dropped-path-opener (MRK-111)

Model test for the dropped-path opener queue of the **real**
`createDroppedPathOpener` (`apps/desktop/src/lib/dnd.ts`): drops are
serialized — a second drop landing while the first is still probing/opening
waits behind it, so two opens never interleave root state; every drop ends in
exactly one outcome (root added, file loaded, or one failure toast); a
rejection or throw in one drop toasts and never breaks the queue. Model test
(`*.tear.ts`, local host, no browser) driving the real function through the
optional `readTree`/`toastOpenFailed` deps (the injection seam in `dnd.ts`;
the production default is the module's own function) whose promises stay
pending until the search settles them — probe/addRoot/openFile
outcomes land in any order. The toast module is stubbed before `dnd.ts`
imports it (a `.tsx` whose JSX plain Bun cannot compile without a Solid JSX
setup — the pattern `apps/desktop/src/lib/dnd.test.ts` already uses); the
stub never fires: the test injects its own `toastOpenFailed` through the seam.

Test id:
`dropped-path-opener: opens run in drop order one at a time, every drop ends
in exactly one outcome, a failure never stalls the queue`.

Actions per step — one action per step: **drop** (a folder path, a supported
file path or an unsupported path — paths are unique per drop, so every fake
call attributes to exactly one drop), and the settles of the pending step:
**settleDir**/**settleAsFile** (the readTree probe resolves/rejects — the
branch is chosen by the probe, not by the path's name), **settleOk** (addRoot
true / load done), **settleDenied** (addRoot false), **settleThrow** (addRoot
/load rejects). Steps 1-19 are a scripted chain (one canonical pass through
every scenario, including both throw paths); from there the search is free:
any drop kind, any pending step settled in any order. Invariants asserted in
`check` after every settled step:

- `one-open-at-a-time` / `starts-in-drop-order` — opens start in drop order
  and never overlap: at most one open in flight, starts ordered by drop id.
- `exactly-one-outcome` / `outcome-matches-kind` / `outcome-call-evidence` /
  `unsupported-never-opens` / `toast-count-matches` — every drop whose open
  settled ended in exactly one outcome (root added, file loaded, or one
  failure toast — never zero, never two), of the kind the branch that ran
  allows, with the calls that outcome implies; an unsupported name never
  reaches addRoot/openFile; the toast log holds exactly the failed
  drops.
- `queue-never-stalls` — a drop that has not started implies an earlier open
  is still in flight: a failed drop never leaves the queue stalled.
- `reach-rooted` / `reach-file-loaded` / `reach-toasted` /
  `reach-queued-behind` / `reach-opened-after-failure` — reachability: no run
  passes vacuously.

## Run the gate

```sh
bash packages/ui-races/tests/gate-dropped-path-opener.sh
```

25 runs, no export conditions (the model touches no Solid signal — unlike the
browser-build gates, there is no staged-write runtime to pick). Same policy as
the other model gates; `test:tear` runs it last. Long search, when wanted:

```sh
bunx tear test tests/dropped-path-opener.tear.ts --runs 200
```

No pinned token: the search found no failure on the real code (200/200, 5200
steps, 2026-12-18) — the queue held under every interleaving the search
produced, so there is no failure to pin (same reasoning as
external-reload/chat-steering-queue). The test's bite is the planted-defect
proof below.

## Negative controls (the planted-defect proof)

Run in a throwaway copy — never in the working tree (`soho mutation-copy
--print-path --source <worktree>`, `soho mutation-guard <copy> --source
<worktree>`, `cd <copy> && PUPPETEER_SKIP_DOWNLOAD=1 bun install
--ignore-scripts`, then `bun run compile` in `packages/i18n` — the generated
paraglide output is git-ignored, so the copy lacks it and `dnd.ts`'s i18n
import needs it; release the copy with `soho copies release <copy>`). Then,
from the copy's `packages/ui-races`:

1. **The queue** — in `apps/desktop/src/lib/dnd.ts`, `createDroppedPathOpener`
   returns `open(droppedPath)` directly (the queue tail removed):

   ```ts
   return (droppedPath: string) => open(droppedPath); // PLANTED: queue removed
   ```

   `bunx tear test tests/dropped-path-opener.tear.ts --runs 10` — KILLED on
   every run at step 2: the second drop's open starts while the first is
   still probing; `one-open-at-a-time` fails ("2 opens are in flight at
   once"), shrunk to 2 steps. Failing token — replays only with the plant
   (the real code serializes the same two drops):

   ```
   tpbt1_VFBCVAEBsxiADk5zZUMCAAABAAAAAAAAAQAAAABlsaxB
   ```

2. **The catch** — replace `open()`'s `catch { toastFailed(droppedPath); }`
   with a `finally` (the error escapes without a toast):

   ```ts
   } finally {
     // PLANTED: no catch — the error escapes open() without a toast
   }
   ```

   Same command — KILLED at step 16: the dropped file's `openFile`
   throw leaves the drop with zero outcomes; `exactly-one-outcome` fails
   (copy-only replay, like above):

   ```
   tpbt1_VFBCVAEBsxiADk5zZUMQAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAACth1a8
   ```

Restore the file after each run (compare the sha256 saved before editing) and
confirm the test passes again before leaving the copy.

## Files

- `dropped-path-opener.tear.ts` — the model test (real
  `createDroppedPathOpener` over the seam fakes: scripted prefix + free
  search, unique per-drop paths for attribution).
- `gate-dropped-path-opener.sh` — fast gate: a 25-run search round.

## open-files-in-a-row (MRK-153): the last file opened never stays empty

`tests/open-files-in-a-row.tear.ts` drives the real pane manager, tab store,
app state, `createTabActions` and `createFileLoader`. The IPC and the converter
are doubles, and their answers are actions, so reads and conversions finish in
any order. The gestures are a row click, both forms of the double click, tab
click, close, reopen, split, pane switch, tab move, history, a disk event, and
opening and closing another folder. That folder holds an `a.md` too, with another
text, so only the root tells the two files apart. The folder store is not in the
model: `closeFolder` repeats the order of `requestCloseRoot` (`folder.ts`), tabs
first, then `removeRoot`.

Invariants: a pane never shows the text of another file; the selected folder is
the one of the last gesture, and never a closed one; once everything settles, the active tab of every pane is loaded and the editor and the preview
hold its own file; one open costs one read at most.

```sh
bash tests/gate-open-files-in-a-row.sh
bunx tear test tests/open-files-in-a-row.tear.ts --runs 500 --conditions browser
```

**What it found (2026-12-23).** One order left a file empty. It is fixed, and
the pinned token is now a regression that must pass. Shrunk:

1. double click `a.md`: its tab opens and the load starts.
2. another folder is opened: `openRootPath` (`folder.ts`) selects its root in
   the active pane.
3. the read answers: the loader saw another selected root, took the load as
   superseded and gave up. The tab stayed active, `needsLoad` and empty.

Now a load started for a tab is judged by that tab, which names its file and
its root. The folder stays selected, as when it is opened after the load.

With the old check back in the loader the search fails with `active-tab-loaded`
within 200 runs, and the token fails on replay:

```sh
bunx tear test tests/open-files-in-a-row.tear.ts --conditions browser \
  --test 'open-file-from-tree: files opened in a row all show their own content [MRK-153]' \
  --replay tpbt1_VFBCVAEBaf_o2MIxvVMDAAofAAAAAAALIwAAAAAAJygAAAAASHUjoQ
```

**MRK-167.** The second pin is a folder closed while the document of another one
is open. The app used to clear the active pane when its *selected* folder was the
closed one, and the model failed with `selection-follows-tab` on:

1. `b.adoc` is opened and closed, `a.md` is opened, then back in the history.
2. another folder is opened, which selects it, and closed again.
3. the pane was cleared, with the tab of its document still active.

The model also fails when the selection stays on the closed folder, when only the
active pane is checked, and when a late answer is not checked against the active
tab (`preview-of-own-file`: the text of one `a.md` in the tab of the other).
