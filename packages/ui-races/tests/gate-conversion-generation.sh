#!/usr/bin/env bash
# Fast local gate for the conversion-generation tear test (see README.md).
# A short search round of 25 runs. The first 32 steps of every run walk a
# deterministic prefix that exercises every mechanism (out-of-order
# completions, superseded completions, carry rename/move while a job runs,
# cross-pane routing, switch-away-and-back), then 32 free-search steps
# explore the remaining interleavings; the invariants are asserted at every
# step.
# No pinned token: after the per-tab oracle fix (review F1/F2 — the rename
# action mirrors folder.ts repointTabs, and staleness is judged per tab),
# the test passed this gate, the review's 500-run seed-1 reproducer and a
# 200-run search on 2026-12-16 — no real defect was found (see the slice
# report).
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/conversion-generation.tear.ts"

exec bunx tear test "$FILE" --runs 25