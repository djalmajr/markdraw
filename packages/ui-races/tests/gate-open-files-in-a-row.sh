#!/usr/bin/env bash
# Fast local gate for the open-files-in-a-row tear test (see README.md).
#
# The replay pins the order that used to leave a file empty (MRK-153: another
# folder is opened while the file loads). It is fixed, so the replay must pass.
# A stale token is accepted only on tear's exact message.
#
# THE GATE MUST RUN THE BROWSER BUILD (--conditions browser): see
# gate-duplicate-tab-ids.sh.
set -u
cd "$(dirname "$0")/.." || exit 1

TOKEN="tpbt1_VFBCVAEBLmGn-0QPpxsEABYfAAAAAAAAIwAAAAAADygAAAAAACYnAAAAAJgDcM4"
ID="open-file-from-tree: files opened in a row all show their own content [MRK-153]"
FILE="tests/open-files-in-a-row.tear.ts"

replay_out="$(bunx tear test "$FILE" --test "$ID" --conditions browser --replay "$TOKEN" 2>&1)"
replay_code=$?
printf '%s\n' "$replay_out"
if [ "$replay_code" -ne 0 ]; then
  if printf '%s' "$replay_out" | grep -qF "stale token: the test's choices changed, so it can't replay;"; then
    echo "replay: stale token accepted (path gone on current code/model)"
  else
    echo "replay: FAILED (exit $replay_code)"
    exit "$replay_code"
  fi
fi

exec bunx tear test "$FILE" --runs 200 --conditions browser
