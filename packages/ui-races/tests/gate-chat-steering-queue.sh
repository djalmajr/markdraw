#!/usr/bin/env bash
# Fast local gate for the chat-steering-queue tear test (see README.md).
# Same policy as gate.sh: a short search round (25 runs); any failure fails
# the gate. No pinned replay token: the search found no failure on the real
# store, so there is no failure to pin. The test's bite is proved by the
# negative-control plants in README.md (run in a throwaway copy, never here):
# each invariant has a plant that must turn the gate red.
#
# `--conditions browser`: the app runs Solid's browser build, where signal
# writes are staged until a flush; without the condition Bun resolves
# solid-js to its server (SSR) build, whose synchronous writes model a
# different runtime than the one the store ships in (see the test's
# task-boundary note and README.md).
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/chat-steering-queue.tear.ts --runs 25 --conditions browser