#!/usr/bin/env bash
# Fast local gate for the dropped-path-opener tear test (see README.md).
# A short search round (25 runs) with the default mask; the test's scripted
# prefix (steps 1-19) plus its reachability assertions keep every completed
# run from passing vacuously. The test's bite is proved by the planted-defect
# proof in README.md: removing the queue (`return open(droppedPath)` directly)
# turns the gate red on every run at step 2 (one-open-at-a-time), and removing
# open()'s catch turns it red at step 16 (exactly-one-outcome) — both run in a
# throwaway copy, never here. No pinned token: the search found no failure on
# the real code (200/200 on 2026-12-18), so there is no failure to pin.
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/dropped-path-opener.tear.ts --runs 25