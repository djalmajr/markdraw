#!/usr/bin/env bash
# Fast local gate for the conversion-generation tear test (see README.md).
# Runs on Solid's BROWSER build (--conditions browser): the build the
# desktop app ships. With no export condition Bun resolves solid-js to the
# SSR build (dist/server.js), where signal writes are synchronous; under
# the browser build they are staged until Solid's scheduling point, which
# is the runtime the model must exercise (a no-condition run tests a
# different runtime — the same class as the duplicate-tab-ids gate's
# SSR-build finding).
#
# 1. Replay the pinned MRK-102 failure token (same policy as gate.sh):
#    PASS or "stale" are both accepted (stale = the recorded path no longer
#    exists on this code/model; e.g. once production routes the edit to the
#    editing pane the knownBug branch is unreachable). Any other outcome
#    fails the gate. MRK-102 is a real defect — typing into a pane whose
#    editor holds DOM focus while a different pane is active (Ctrl+1/2 or a
#    tab move activate a pane without moving DOM focus) routes the edit to
#    the PREVIOUS active pane, because debouncedConvert reads the staged
#    activePane() in the same dispatch. The model reproduces it and masks it
#    with knownBug(..., { issue: "MRK-102" }).
# 2. A short search round of 25 runs on the browser build. The first 38
#    steps of every run walk a deterministic prefix (focus-aware: each
#    pane-switching edit is preceded by its pointerFocus mousedown) that
#    exercises every mechanism (out-of-order completions, superseded
#    completions, carry rename/move while a job runs, cross-pane routing,
#    switch-away-and-back), then 32 free-search steps explore the rest —
#    including shortcutFocus, which desynchronises the active pane from DOM
#    focus and finds MRK-102. Runs that hit MRK-102 are masked (the default
#    --masks skip), so the gate stays ok while the defect stays filed; the
#    invariants are asserted at every step and any OTHER cross-pane landing
#    still fails hard.
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/conversion-generation.tear.ts"
ID="conversion-generation: stale results dropped, newest published per pane, no cross-pane landing"
# Shrunk MRK-102 reproducer (browser build, --masks run): a tab move
# activates the target pane without moving DOM focus, the next edit types
# into the DOM-focused pane and debouncedConvert routes it to the previous
# active pane. Shrunk from 42 to 40 steps (38-step prefix + move + edit).
TOKEN="tpbt1_VFBCVAEByf-69XcRWbAoAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAACAoAAAAAAAQKAAAAAJ7UXf8"

replay_out="$(bunx tear test "$FILE" --test "$ID" --conditions browser --replay "$TOKEN" 2>&1)"
replay_code=$?
printf '%s\n' "$replay_out"
if [ "$replay_code" -ne 0 ]; then
  if printf '%s' "$replay_out" | grep -qi "stale"; then
    echo "replay: stale token accepted (path gone on current code/model)"
  else
    echo "replay: FAILED (exit $replay_code)"
    exit "$replay_code"
  fi
fi

exec bunx tear test "$FILE" --runs 25 --conditions browser