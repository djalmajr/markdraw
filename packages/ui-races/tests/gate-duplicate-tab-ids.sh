#!/usr/bin/env bash
# Fast local gate for the duplicate-tab-ids tear test (see README.md).
#
# Same policy as gate.sh: a pinned-token replay (PASS or "stale" accepted)
# plus a search round. The token pins MRK-68's shrunk reproduction
# (open b.adoc, then the PV-10 bubbled compound on a.adoc -> pane holds
# ["r1::a.adoc","r1::a.adoc"]), captured under --conditions browser.
#
# THE GATE MUST RUN THE BROWSER BUILD (--conditions browser). The desktop
# app runs Solid's browser build (the ["development","browser"] conditions
# of vite.config.ts / packages/ui vitest.config.ts), where signal writes are
# staged until Solid's flush and a same-task read can miss a queued write.
# Without the condition Bun resolves solid-js to its SSR build, writes are
# synchronous, the stale-read window never opens, and the test is
# vacuously green — that was review finding F1 (2026-12-16).
#
# The replay passes on today's code because the ids-unique tripwire masks
# the PV-10 producer through knownBug(..., { issue: "MRK-68" }) until the
# fix slice lands (store-side hardening: re-check under the updater's prev
# in loadInActiveTab's recycle paths). `--masks run` turns a hit back into
# a failure — with the fix planted the gate is green with zero mask hits
# (the flip proof in the fix report).
set -u
cd "$(dirname "$0")/.." || exit 1

TOKEN="tpbt1_VFBCVAEBsxiADk5zZUMCAAMPAAAAAAACFAAAAACRe9sz"
ID="close-and-reopen-tab: duplicate tab ids keep close and bulk operations exact [MRK-68]"
FILE="tests/duplicate-tab-ids.tear.ts"

replay_out="$(bunx tear test "$FILE" --test "$ID" --conditions browser --replay "$TOKEN" 2>&1)"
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

# 100 runs, not 25: the search budget has to reach the states the identity
# oracles discriminate — a `base#N` suffixed id (prefix-removal mutant M5)
# and a same-file cross-pane move (suffix-loop mutant M3). The test up-
# weights those states' identity ops; under --conditions browser both
# mutants die within this budget (~1-2 s; kill evidence in the 2026-12-16
# fix report). The MRK-68 masking ends most trials at the producer, so the
# 25-run budget no longer reaches the suffixed/suffixed-twin states.
exec bunx tear test "$FILE" --runs 100 --conditions browser
