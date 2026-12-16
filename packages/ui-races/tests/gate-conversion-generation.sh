#!/usr/bin/env bash
# Fast local gate for the conversion-generation tear test (see README.md).
# Runs on Solid's BROWSER build (--conditions browser): the build the
# desktop app ships. With no export condition Bun resolves solid-js to the
# SSR build (dist/server.js), where signal writes are synchronous; under
# the browser build they are staged until Solid's scheduling point, which
# is the runtime the model must exercise (a no-condition run tests a
# different runtime — the same class as the duplicate-tab-ids gate's
# SSR-build finding). A short search round of 25 runs. The first 32 steps
# of every run walk a deterministic prefix that exercises every mechanism
# (out-of-order completions, superseded completions, carry rename/move
# while a job runs, cross-pane routing, switch-away-and-back), then 32
# free-search steps explore the remaining interleavings; the invariants
# are asserted at every step.
# No pinned token: after the per-tab oracle fix (review F1/F2 — the rename
# action mirrors folder.ts repointTabs, and staleness is judged per tab)
# and the browser-build model fix (task boundaries: focus flush before the
# input dispatch, repointTabs as one staged dispatch, split flush before
# the next open), the test passed this gate, the review's 500-run seed-1
# reproducer and longer searches on 2026-12-16 — no real defect was found
# (see the slice reports).
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/conversion-generation.tear.ts"

exec bunx tear test "$FILE" --runs 25 --conditions browser