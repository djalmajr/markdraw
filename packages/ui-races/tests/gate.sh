#!/usr/bin/env bash
# Fast local gate for the tear tests (see README.md).
# 1. ai-panel-scroll: replay the pinned failure token (PASS or "stale" are
#    both accepted — stale = the recorded path no longer exists on this
#    code/model; the negative control in README proves the token still bites
#    when the defect is planted back). Any other outcome fails the gate.
# 2. Both tests: a short search round (25 runs each).
#    editor-swap-undo (MRK-75) PASSES MASKED today — the knownBug identities
#    (mrk-75-swap-in-history / mrk-75-cross-write) are the evidence the test
#    still bites the defect. When the MRK-75 fix lands, the masked counts drop
#    to 0 and the knownBug scaffolding comes out with it (README:
#    "Known-bug flip (MRK-75)").
set -u
cd "$(dirname "$0")/.." || exit 1

TOKEN="tpbt1_VFBCVAEBuZ_BvOBXct0CAAECAAAAAAAAAQAAAAArM2c6"
ID="ai-panel-scroll: send sticks to end, growth follows, scroll-up holds"
FILE="tests/ai-panel-scroll.tear.tsx"
EDITOR_FILE="tests/editor-swap-undo.tear.tsx"

replay_out="$(bunx tear test "$FILE" --test "$ID" --replay "$TOKEN" 2>&1)"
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

exec bunx tear test "$FILE" "$EDITOR_FILE" --runs 25