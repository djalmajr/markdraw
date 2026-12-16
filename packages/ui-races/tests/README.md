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

# Tear: external-reload

Model test for the external-reload rule under watcher-event delay
(`external-reload.tear.ts`, test id `external-reload: echo never reconverts,
overlap keeps local, early refresh waits`). It drives the **real**
`OwnWrites` and `decideExternalReload` from
`apps/desktop/src/lib/external-reload.ts` through a simulated file: an
autosave that marks its own writes before the write (the echo wiring of
`file-autosave.ts`), a watcher that delivers events after a delay (the
`flush` action ends the delay), and external writers. The refresh mirrors
production's order exactly (`file-loader.ts`): `decideExternalReload` runs
first, `keep-local` returns immediately, and the own-write check
(`eventIsOnly` + `OwnWrites.matches`) is consulted only inside the `rerender`
branch. A save is modelled as its three production steps — mark
(`file-autosave.ts`), write (`folder.ts` `writeFile`), commit (`folder.ts`
`setSavedContent`) — and a watcher event can be delivered **between the
write and the commit**, the window production really has. It models the
decision and the own-write mark, not the loader's whole refresh pipeline (the
re-read loop of `file-loader.ts`). The property-test sibling — the branch
table for every `(disk, saved, current)` triple — runs under `bun test`
beside the code at
`apps/desktop/src/lib/external-reload.property.test.ts`.

Competing actions, one per step: **type**, **save** (the three steps with no
interleaving; event delivered later), **saveAndRefreshNow** (the same save
with the event arriving in the same tick — while the mark's digest is still
pending), **saveMark / saveWrite / saveCommit** (the three steps separately,
so the event can be delivered before the commit), **external write** (the
alphabet includes texts equal to a prior mark and to the current buffer),
**flush** (deliver the queued events). Actions production could not run (a
save on a clean buffer, a write/commit with no save in flight, a commit
before the write lands) are not offered. Invariants asserted in `reply`/`check`:

- `save-echo-stays-echo` / `echo-no-reconvert` / `echo-no-buffer-change` —
  the echo of the app's own save never reloads and never reconverts (the
  guard covers the disk still holding the marked text: after a reload
  adoption `saved` changes without a mark, and an app verifies the disk,
  never the event's origin).
- `external-dirty-keeps-local` / `keep-local-holds-buffer` /
  `keep-local-no-reconvert` — an external change while the buffer holds
  unsaved edits (and the disk holds neither the saved nor the buffer text)
  resolves `keep-local`: the buffer is untouched.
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
  the dirty mark.
- `reach-echo` / `reach-overlap` / `reach-early-refresh` / `reach-reload` —
  at the last step the search must have produced each scenario at least once,
  so a run cannot pass vacuously.

Steps 1-14 are a scripted chain (one canonical pass through every scenario —
a free-only search of the same length misses the echo scenario often enough
to make the gate flaky; it ends with a dirty buffer so the free phase can
start straight into a save); from step 15 the search is free, so the
interleavings after the chain are what it explores — including the production
race below.

## Known production race (the pinned known bug, MRK-101)

With production's order, an own-save echo whose watcher event is decided
**before** `setSavedContent` lands sees a stale `saved`: `decideExternalReload`
matches `disk === current` (the write it is echoing) and returns `reload`, so
the app's own write reloads and reconverts — the own-write check, which only
the `rerender` branch consults, never confirms. Production:
`file-loader.ts:480-485` (decision first, `keep-local` returns),
`file-loader.ts:486-509` (own-write check only inside `rerender`),
`folder.ts:499-503` (`await writeFile`, then `setSavedContent`),
`file-autosave.ts:43` (mark before the save). The shrunk sequence (replay
token in `gate-external-reload.sh`): `type t2` → `saveMark` → `saveWrite` →
`flush` — at the flush the disk holds the marked text, `saved` is the older
text, and the outcome is `reload` (a reconversion), not `echo`.

The test marks that outcome with `knownBug("own-save-echo-reloads-before-saved-update")`
(Tear 0.3.1): with the default mask the trial is skipped and the gate stays
green while the search explores past it; `--masks run` fails on it (that is
how the token above was captured). The gate replays the token with
`--masks run` and **flips (fails) when the bug stops reproducing** — i.e.
when the race is fixed. On the fix: update the model's `refresh()` to mirror
the fixed production order, remove the `knownBug` marker and the gate's
replay stage + token, and let the plain assertions prove the fixed behaviour.
The token is kept in `gate-external-reload.sh` (the `gate.sh` precedent), not
in `tear.pins.json`: `tear pin --kind bug` replays with the default mask,
which skips known bugs, so the pins file cannot record this token.

## Run the fast gate

```sh
bash tests/gate-external-reload.sh    # from packages/ui-races
```

Two stages: the pinned known-bug replay (`--masks run`; expected outcome:
the known-bug failure reproduces — see "Known production race" for the flip)
and a short search round (25 runs, default mask). The gate is not wired into
the package scripts; the orchestrator wires it in at integration.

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
     `external-dirty-keeps-local` (step 5's flush) and, before that,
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
   (the scripted chain's step 11 flush: the external write of the dirty
   buffer's own text must adopt, and the free phase can reach the same case
   with the dynamic external write of the current buffer).
4. **Plant E — the clean-buffer branch** — in the rule, make
   `current === saved` resolve `rerender` instead of `reload`:

   ```ts
   if (state.current === state.saved) return "rerender"; // PLANTED
   ```

   The property test fails on the `reload-no-unsaved-edits` triples; the
   model test turns red on `external-clean-adopts-disk`: with the plant, the
   chain's step 8 save event no longer adopts, so the flush's second
   (external) event meets the clean buffer unadopted and resolves `rerender`
   instead of `reload`.

Restore the file after each run (compare the sha256 you saved before
editing) and confirm the test passes again before leaving the copy.

## Long search (outside the fast gate)

```sh
bunx tear test tests/external-reload.tear.ts --runs 200
bunx tear test tests/external-reload.tear.ts --runs 200 --seed 42
```

Measured on this machine (2026-12-16): the search is pure logic — 30 runs
≈ 0.4 s, so `--runs 200` is a few seconds; no browser, no CI job (local-only
by decision, like the panel race test). With the current weights the free
phase stumbles on the production race in a few percent of runs (the gate's
`masked:` line reports it); to capture a fresh token or re-verify the pinned
one, run `--masks run` until the known-bug failure prints its `replay:` line.

## Files

- `external-reload.tear.ts` — the model test (real `OwnWrites` +
  `decideExternalReload`, production-order refresh, simulated disk, delayed
  watcher, three-step saves, external writers, pinned known bug).
- `gate-external-reload.sh` — fast gate: pinned known-bug replay
  (`--masks run`, flips on a fix) + 25 runs (see above).