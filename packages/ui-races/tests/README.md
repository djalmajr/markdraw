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
