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
# 25-run search on the browser build. The first 38 steps of every run walk
# a deterministic prefix (focus-aware: each pane-switching edit is preceded
# by its pointerFocus mousedown) that exercises every mechanism
# (out-of-order completions, superseded completions, carry rename/move
# while a job runs, cross-pane routing, switch-away-and-back), then 32
# free-search steps explore the rest — including shortcutFocus, which
# desynchronises the active pane from DOM focus (the MRK-102 window).
# MRK-102 (edit routed to the previously active pane) is FIXED: the editor
# passes its own pane to debouncedConvert, so the model's edit action does
# the same, and the landing check (`no-cross-pane-edit`) fails hard on ANY
# cross-pane landing — the pinned MRK-102 reproducer token and its replay
# stage were removed together with the `knownBug` mask they replayed (the
# token's path no longer exists on this code).
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/conversion-generation.tear.ts --runs 25 --conditions browser