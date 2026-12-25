#!/usr/bin/env bash
# Fast local gate for the external-reload tear test (see README.md).
# A short search round (25 runs) with the default mask; the reachability
# assertions inside the test keep every completed run from passing vacuously.
# The test's negative control is the planted-defect proof in README.md (the
# search must find the failure when the defect is planted back).
set -u
cd "$(dirname "$0")/.." || exit 1

FILE="tests/external-reload.tear.ts"

exec bunx tear test "$FILE" --runs 25