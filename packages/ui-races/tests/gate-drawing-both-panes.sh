#!/usr/bin/env bash
# Fast local gate for the drawing-both-panes tear test (see README.md).
#
# Its first steps are fixed, and meet each order of the two boards;
# the search is free after them.
#
# THE GATE MUST RUN THE BROWSER BUILD (--conditions browser): see
# gate-duplicate-tab-ids.sh.
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/drawing-both-panes.tear.ts --runs 200 --conditions browser
