#!/usr/bin/env bash
# Fast local gate for the external-reload tear test (see README.md).
# Same policy as gate.sh — a short search round (25 runs) — minus the
# pinned-token replay: this test guards the external-reload rule on the
# current code and has no historical failure path to pin. Its negative
# control is the planted-defect proof in README.md (the search must find
# the failure when the defect is planted back); the reachability assertions
# inside the test keep every run from passing vacuously.
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/external-reload.tear.ts --runs 25