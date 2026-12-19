#!/usr/bin/env bash
# Fast local gate for the tear tests (see README.md).
# 1. ai-panel-scroll: replay the pinned failure token (PASS or "stale" are
#    both accepted — stale = the recorded path no longer exists on this
#    code/model; the negative control in README proves the token still bites
#    when the defect is planted back). Any other outcome fails the gate.
# 2. Both tests: a short search round (25 runs each).
#    editor-swap-undo (MRK-75) asserts its invariants directly since the
#    fix landed (Transaction.addToHistory.of(false) on the swap dispatch) —
#    the knownBug masks and the masked-identity assertion (removed here,
#    README: "Known-bug flip (MRK-75) — done"). The bite proof is
#    a copy run: plant the defect back and the test must fail.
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
  if printf '%s' "$replay_out" | grep -qF "stale token: the test's choices changed, so it can't replay;"; then
    echo "replay: stale token accepted (path gone on current code/model)"
  else
    echo "replay: FAILED (exit $replay_code)"
    exit "$replay_code"
  fi
fi

out="$(bunx tear test "$FILE" "$EDITOR_FILE" --runs 25 2>&1)"
search_code=$?
printf '%s\n' "$out"
if [ "$search_code" -ne 0 ]; then
  exit "$search_code"
fi