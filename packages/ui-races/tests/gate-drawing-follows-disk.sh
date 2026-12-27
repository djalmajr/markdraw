#!/usr/bin/env bash
# Fast local gate for the drawing-follows-disk tear test (see README.md).
#
# Its first steps are fixed, and meet each order of a stroke and a change of the file;
# the search is free after them.
#
# THE GATE MUST RUN THE BROWSER BUILD (--conditions browser): see
# gate-duplicate-tab-ids.sh.
set -u
cd "$(dirname "$0")/.." || exit 1

exec bunx tear test tests/drawing-follows-disk.tear.ts --runs 200 --conditions browser
