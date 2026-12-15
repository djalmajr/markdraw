#!/usr/bin/env bash
# Fast local gate for the ai-panel-scroll tear test (see README.md).
# 1. Replay the pinned failure token: PASS or "stale" are both accepted
#    (stale = the recorded path no longer exists on this code/model; the
#    negative control in README proves the token still bites when the
#    defect is planted back). Any other outcome fails the gate.
# 2. A short search round (25 runs).
set -u
cd "$(dirname "$0")/.." || exit 1

TOKEN="tpbt1_VFBCVAEBuZ_BvOBXct0CAAECAAAAAAAAAQAAAAArM2c6"
ID="ai-panel-scroll: send sticks to end, growth follows, scroll-up holds"
FILE="tests/ai-panel-scroll.tear.tsx"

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

exec bunx tear test "$FILE" --runs 25
