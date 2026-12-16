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
guards) is what runs; the pane behind it is a signal-only harness stub
(the slice the autosave reads: buffers, file identity, tab), and the
save target mirrors `folder.ts handleEditorSave` (read buffer
synchronously, write, update `savedContent` under the post-await
identity guards). Competing actions, one per step: **type** (real
keystrokes at the document end), **swap** (the tab-switch content
change), **undo** (the toolbar `undoTrigger` path — offered only while
the UI offers it, i.e. `canUndo`), **clock advance** (50 ms races the
autosave timer, 1100 ms crosses the delay).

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

### Known-bug flip (MRK-75)

The test fails today on the defect — masked as a known bug so the gate
stays green until the fix lands (Tear 0.3.1 `knownBug`, verified against
the installed `.d.ts`):

- `knownBug("mrk-75-cross-write", { issue: "MRK-75" })` fires where the
  cross-write is caught (mid-trial, after the consequence chain ran);
- `knownBug("mrk-75-swap-in-history", { issue: "MRK-75" })` is deferred
  to the final settle, so the trial first exercises the chain
  (swap → undo → autosave).

The gate (`test:tear`) runs the default `--masks skip`: today the search
prints `PASS (masked) … masked: mrk-75-… xN` — the masked counts are the
evidence the test still bites. To see the failures unmasked:

```sh
bunx tear test tests/editor-swap-undo.tear.tsx --runs 10 --masks run --keep-going
```

**When the MRK-75 fix lands** (`Transaction.addToHistory.of(false)` on
the swap dispatch), the flip is: `--masks run` stops failing (exit 0,
no `known-bug:` lines) and the gate's masked counts drop to 0. That fix
slice removes the `knownBug` calls and the guidance/mask scaffolding
with them — including the gate's masked-identity assertion. Until then
the gate must stay green **with** the masked line: a plain `PASS`
without masks before the fix means the test lost its bite, so `gate.sh`
asserts both masked identities (`mrk-75-cross-write`,
`mrk-75-swap-in-history`) appear in the default run's output and fails
the gate when either is missing. The fix slice removes that assertion
together with the `knownBug` markers.

No pinned token for this test: today's failure is a masked known bug,
and the flip proof below is a copy run, not a replay.

### Proving the test against the defect (planted fix)

In a throwaway copy — never in the working tree:

```sh
soho mutation-copy --print-path --source <worktree>
soho mutation-guard <copy> --source <worktree>
cd <copy> && PUPPETEER_SKIP_DOWNLOAD=1 bun install   # lefthook prepare may fail (no git in copy)
```

Plant the fix in the copy's `packages/ui/src/components/editor.tsx`
(swap dispatch: `annotations: [externalContentSwap.of(true),
Transaction.addToHistory.of(false)]`, importing `Transaction` from
`@codemirror/state`), then from the copy's `packages/ui-races`:

```sh
bunx tear test tests/editor-swap-undo.tear.tsx --runs 10 --masks run
# today (unfixed):  exit 1, known-bug:mrk-75-* failures
# fixed copy:       exit 0, no masked bugs — the gate reports the fix
```

Release the copy with `soho copies release <copy>`.

## Files

- `ai-panel-scroll.tear.tsx` — the test + `mount()` (real panel, mock provider).
- `editor-swap-undo.tear.tsx` — the MRK-75 test + `mount()` (real Editor,
  real `createFileAutosave`, in-memory file API).
- `vite.config.ts` — tear Vite build (solid + tailwind + icons).
- `gate.sh` — fast gate: pinned replay (PASS|stale) + 25 runs of both tests.
- `tear.pins.json` — pinned token record (`tear pin`).
