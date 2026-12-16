#!/usr/bin/env bash
# Fast local gate for the external-reload tear test (see README.md).
# A short search round (25 runs) with the default mask; the reachability
# assertions inside the test keep every completed run from passing vacuously.
# The test's negative control is the planted-defect proof in README.md (the
# search must find the failure when the defect is planted back). There is no
# pinned token: the own-save echo race an earlier revision pinned here was
# removed as unreachable in production (the write and the commit are one
# step, folder.ts:499-503), and the dirty guard (file-loader.ts:261) is
# asserted by the test itself.
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/external-reload.tear.ts"

exec bunx tear test "$FILE" --runs 25