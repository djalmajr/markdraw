#!/usr/bin/env bash
# Fast local gate for the external-reload tear test (see README.md).
# 1. Replay the pinned known-bug token with --masks run: the production race
#    (the app's own save's echo decided before setSavedContent lands) must
#    still reproduce — that known-bug failure is the expected outcome of this
#    stage, and the gate stays green. If it no longer reproduces, the race is
#    fixed (or the model changed): the gate FLIPS (fails) so the fix removes
#    the knownBug marker, this replay stage and the token, and lets the test
#    assert the fixed behaviour — the model mirrors production's order.
# 2. A short search round (25 runs) with the default mask (skip): known bugs
#    are skipped and reported, so the gate stays green whether or not the
#    search stumbles on the race; the reachability assertions inside the test
#    keep every completed run from passing vacuously. The test's negative
#    control is the planted-defect proof in README.md (the search must find
#    the failure when the defect is planted back).
set -u
cd "$(dirname "$0")/.." || exit 1

TOKEN="tpbt1_VFBCVAEBlPcXRC6UARcRAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAAAAEAAAAAAAABAAAAAAAAAQAAAAAABQsAAAAAAAYMAAAAAAACDQAAAADRBN6v"
ID="external-reload: echo never reconverts, overlap keeps local, early refresh waits"
FILE="tests/external-reload.tear.ts"
BUG="own-save-echo-reloads-before-saved-update"

replay_out="$(bunx tear test "$FILE" --test "$ID" --masks run --replay "$TOKEN" 2>&1)"
replay_code=$?
printf '%s\n' "$replay_out"
if [ "$replay_code" -eq 0 ]; then
  echo "replay: FLIP — the pinned known bug ($BUG) no longer reproduces."
  echo "If the production race is fixed: remove the knownBug marker in $FILE,"
  echo "this replay stage and the token, and let the test assert the fixed"
  echo "behaviour (the model mirrors production's order)."
  exit 1
fi
if printf '%s' "$replay_out" | grep -q "known-bug:$BUG"; then
  echo "replay: known bug $BUG still reproduces (as pinned)"
elif printf '%s' "$replay_out" | grep -qi "stale"; then
  echo "replay: stale token accepted (recorded path gone on current code/model)"
else
  echo "replay: FAILED with an unexpected outcome (exit $replay_code)"
  exit "$replay_code"
fi

exec bunx tear test "$FILE" --runs 25