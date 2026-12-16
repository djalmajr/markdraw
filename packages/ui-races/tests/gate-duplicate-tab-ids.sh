#!/usr/bin/env bash
# Fast local gate for the duplicate-tab-ids tear test (see README.md).
#
# Same policy as gate.sh (a short search round), but WITHOUT a pinned-token
# replay: gate.sh pins a token because its test fails on today's code and the
# replay guards the fixed path. duplicate-tab-ids passes on today's code —
# the same-id twin regime (MRK-68) is UNREACHABLE through the model's actions
# in this test's execution context (the writes are visible to same-turn reads
# here, so the PV-10 producer's stale-read window never opens; evidence and
# the full finding are in the README section and the 2026-12-16 slice
# report). There is no failing sequence to pin. If the test ever starts
# failing with the MRK-68 identities (a context change or the fix slice's
# work reopens the window), capture the shrunk token with `tear pin` and add
# the replay block from gate.sh above the search round.
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/duplicate-tab-ids.tear.ts"

exec bunx tear test "$FILE" --runs 25