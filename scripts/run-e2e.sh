#!/usr/bin/env bash
# Spawn an ISOLATED `tauri dev` e2e instance, wait for its bridge + frontend,
# move its window to eDP-2 workspace 2 (never the HDMI-A-1 workspace where
# Markdraw is normally driven by hand), run the E2E specs against it, then
# tear down only the process tree this script started.
#
# Isolation from a hand-run dev app (different bridge/Vite ports, different
# Tauri identifier `app.markdraw-e2e`, different window):
#   - bridge port: TAURI_MCP_BRIDGE_PORT, default 9323 (not 9223). The Rust
#     side reads the same variable in debug builds (lib.rs); unset it keeps
#     `bun run dev:app` on 9223.
#   - Vite port: MARKDRAW_VITE_PORT, default 2446 (not 2444; vite.config.ts
#     reads it, and the generated override config below keeps Tauri's devUrl
#     in sync when the port is overridden).
#   - identifier/data: tauri.e2e.conf.json (`app.markdraw-e2e`) gives the
#     instance its own app-data/config dirs — its own localStorage and an
#     empty AI config, so DEV falls back to the mock provider. The
#     single-instance plugin is release-only, so a debug instance never
#     locks onto (or steals focus from) an already-running app anyway.
#   - keyring: in debug builds only, `MARKDRAW_KEYRING_SERVICE` overrides
#     the OS-keychain service name (ai_keychain.rs). This script exports
#     `app.markdraw-e2e` for its instance, so API keys and MCP OAuth tokens
#     never touch the hand-run dev app's `app.markdraw-dev` items.
#     `MARKDRAW_KEYRING_STORE=memory` goes further: the instance keeps its
#     keys in its own memory and never calls the OS password service. They
#     survive a page reload and are gone when the instance closes.
#     Release builds ignore both variables.
# This script NEVER reuses a bridge it did not spawn: if either port is
# already bound before launch it refuses to run, instead of driving (and
# tearing down) someone else's app.
#
# Hold mode (manual persona walkthroughs, see docs/ux/README.md):
#   E2E_HOLD=1               skip the specs and keep the isolated instance
#                            up until the app exits or this script gets
#                            INT/TERM (Ctrl-C); teardown is the same EXIT
#                            trap as a normal run, so only this tree dies.
#   MARKDRAW_BACKGROUND=0    macOS only: open the window in front. Without
#                            it the window stays in a corner of the screen,
#                            never takes the focus and ignores the mouse.
#
# Test hooks (harness only, never set in normal runs):
#   E2E_TEST_NO_PROC=1       pretend /proc does not exist (teardown falls
#                            back to a `ps`/`pgrep` tree walk)
#   E2E_TEST_NO_TREE_WALK=1  pretend no tree walk exists (teardown fails loud)
#   E2E_TEST_SKIP_MOVE=1     skip the Hyprland window move; the move stays
#                            unverified, so the run takes the fail-closed
#                            path whenever an eDP-2 monitor is present
set -euo pipefail

cd "$(dirname "$0")/.."

BRIDGE_HOST="${TAURI_MCP_BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${TAURI_MCP_BRIDGE_PORT:-9323}"
VITE_PORT="${MARKDRAW_VITE_PORT:-2446}"
BRIDGE_TIMEOUT_S="${E2E_BRIDGE_TIMEOUT_S:-600}"
export TAURI_MCP_BRIDGE_HOST="$BRIDGE_HOST"
export TAURI_MCP_BRIDGE_PORT="$BRIDGE_PORT"
export MARKDRAW_VITE_PORT="$VITE_PORT"
# Debug-only keyring isolation (see header): this instance's API keys and
# MCP OAuth tokens live under `app.markdraw-e2e[.mcp-oauth]`, never under
# the hand-run dev app's `app.markdraw-dev`.
export MARKDRAW_KEYRING_SERVICE=app.markdraw-e2e
# Debug-only too: keep them in the memory of the app, out of the user's own
# password service (gnome-keyring crashes under the suite's page reloads).
export MARKDRAW_KEYRING_STORE=memory

mkdir -p .tmp
LOG_DIR="$(mktemp -d "$PWD/.tmp/e2e-run-XXXXXX")"
DEV_LOG="$LOG_DIR/dev.log"
DEV_PID=""
DEV_STARTTIME=""
COUNTERS_READ=0
# Git Bash: its processes have ids of their own, and there is no SIGTERM.
case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*) ON_WINDOWS=1 ;;
  *) ON_WINDOWS=0 ;;
esac

# TCP-reachability probe (the bridge is a WebSocket socket, not HTTP).
# Git Bash on Windows ships no netcat, so fall back to bash's built-in
# /dev/tcp (the subshell closes the fd on exit).
probe_port() {
  if command -v nc >/dev/null 2>&1; then
    nc -z -w 1 "$1" "$2" >/dev/null 2>&1
  else
    (exec 3<>"/dev/tcp/$1/$2") >/dev/null 2>&1
  fi
}

# --- process-tree teardown (BEGIN harness-extractable block) ---------------
# Walk methods, in order: /proc (Linux, with per-PID starttime for the
# PID-reuse guard), then `ps -A -o pid= -o ppid=`, then recursive
# `pgrep -P`. With none of them the teardown fails loud (exit 1) instead
# of pretending the spliced subshell was the whole tree.
proc_present() {
  [ -z "${E2E_TEST_NO_PROC:-}" ] && [ -d /proc ]
}

# /proc/<pid>/stat after stripping "pid (comm) ": $1 is the state
# (field 3), $20 is the starttime (field 22). The strip anchors on the
# LAST ')' so a comm containing spaces/parens cannot shift the fields.
proc_stat_rest() {
  sed 's/.*) //' "/proc/$1/stat" 2>/dev/null
}

proc_starttime() {
  if proc_present; then
    proc_stat_rest "$1" | awk '{print $20}'
  fi
}

# True when $1 is alive, not a zombie, and — when a starttime was recorded
# for it — still the same process invocation. A reused PID (different
# starttime) is a stranger's process and must never be signalled.
pid_still_ours() {
  local pid="$1" expected="${2:-}" rest state current
  if [ "$ON_WINDOWS" = 1 ]; then
    [ -n "$(windows_root_id "$pid")" ]
    return
  fi
  kill -0 "$pid" 2>/dev/null || return 1
  if proc_present; then
    rest="$(proc_stat_rest "$pid")"
    [ -n "$rest" ] || return 1
    state="$(printf '%s' "$rest" | awk '{print $1}')"
    [ "$state" != "Z" ] || return 1
    if [ -n "$expected" ] && [ "$expected" != "-" ]; then
      current="$(printf '%s' "$rest" | awk '{print $20}')"
      [ "$current" = "$expected" ] || return 1
    fi
  fi
  return 0
}

# Windows: prints the Windows id of the root this script started, from its Git
# Bash id ($1), or nothing when the root is gone. `$!` is not a Windows id, and
# the Windows id changes when the root becomes `tauri`, so it is read when it is
# needed. The parent in the same row must be this script: a reused id belongs to
# a process that somebody else started.
# Columns of that `ps`: [status letter] PID PPID PGID WINPID TTY UID STIME COMMAND.
windows_root_id() {
  { ps -p "$1" 2>/dev/null || true; } | awk -v pid="$1" -v parent="$$" '
    $1 !~ /^[0-9]+$/ { $1 = ""; $0 = $0 }
    $1 == pid && $2 == parent && $4 ~ /^[1-9][0-9]*$/ && !/<defunct>/ { print $4 }'
}

# Windows: ends the root ($1) and what it started. Returns 1 when taskkill
# reports a failure or the root is still there afterwards. What a process that
# already exited left behind is out of its reach.
end_windows_tree() {
  local root="$1" winpid output round
  winpid="$(windows_root_id "$root")"
  if [ -z "$winpid" ]; then
    echo "⚠ e2e root pid $root is already gone; any descendants it left cannot be identified safely and were NOT ended." >&2
    return 0
  fi
  # Without the variable, Git Bash rewrites `/PID` as a path.
  if ! output="$(MSYS2_ARG_CONV_EXCL='*' taskkill /PID "$winpid" /T /F 2>&1)"; then
    echo "✖ taskkill could not end the e2e tree of Windows pid $winpid: $output" >&2
    return 1
  fi
  for round in 1 2 3 4 5; do
    [ -n "$(windows_root_id "$root")" ] || break
    sleep 1
  done
  if [ -n "$(windows_root_id "$root")" ]; then
    echo "✖ the e2e root (Windows pid $winpid) survived taskkill." >&2
    return 1
  fi
  wait "$root" 2>/dev/null || true
  # The trap can run twice: nothing is left for the second time.
  DEV_PID=""
}

# Every process in the tree rooted at $1 (root included), deepest first,
# one "pid starttime" per line ('-' when the platform gives no starttime).
# Returns 1 when no walk method exists on this platform.
tree_pids() {
  local root="$1"
  # On Windows only `taskkill` knows the tree.
  if [ "${E2E_TEST_NO_TREE_WALK:-}" = "1" ] || [ "$ON_WINDOWS" = 1 ]; then
    return 1
  fi
  if proc_present && command -v python3 >/dev/null 2>&1; then
    python3 - "$root" <<'PY'
import os, sys
root = int(sys.argv[1])
children, starttime = {}, {}
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    try:
        with open(f"/proc/{name}/stat", "rb") as fh:
            rest = fh.read().rsplit(b")", 1)[1].split()
        ppid, start = int(rest[1]), rest[19].decode()
    except Exception:
        continue
    children.setdefault(ppid, []).append(int(name))
    starttime[int(name)] = start
depth, queue = {root: 0}, [root]
for pid in queue:
    for child in children.get(pid, []):
        if child not in depth:
            depth[child] = depth[pid] + 1
            queue.append(child)
for pid in sorted(depth, key=lambda p: -depth[p]):
    print(pid, starttime.get(pid, "-"))
PY
  elif command -v ps >/dev/null 2>&1; then
    ps -A -o pid= -o ppid= 2>/dev/null | awk -v root="$root" '
      { ppid[$1] = $2 }
      END {
        depth[root] = 0; queue[0] = root; n = 0
        for (i = 0; i <= n; i++) {
          p = queue[i]
          for (c in ppid) if (ppid[c] == p && !(c in depth)) {
            depth[c] = depth[p] + 1; queue[++n] = c
          }
        }
        maxd = 0
        for (c in depth) if (depth[c] > maxd) maxd = depth[c]
        for (d = maxd; d >= 0; d--)
          for (c in depth) if (depth[c] == d) print c, "-"
      }'
  elif command -v pgrep >/dev/null 2>&1; then
    local frontier="$root" next="" all="$root" pid kid rev=""
    while [ -n "$frontier" ]; do
      next=""
      for pid in $frontier; do
        for kid in $(pgrep -P "$pid" 2>/dev/null || true); do
          next="$next $kid"
          all="$all $kid"
        done
      done
      frontier="${next# }"
    done
    for pid in $all; do
      case " $rev " in *" $pid "*) ;; *) rev="$pid${rev:+ $rev}" ;; esac
    done
    for pid in $rev; do echo "$pid -"; done
  else
    return 1
  fi
}

# Signal ($2) every process in a FRESH walk of the tree rooted at $1,
# deepest first, starttime-guarded. Descendants spawned after an earlier
# walk are caught because every call re-walks. Returns 1 — signalling
# nothing — when no walk method exists; the caller fails loud.
signal_tree() {
  local root="$1" sig="$2" entries pid starttime
  if ! entries="$(tree_pids "$root")"; then
    echo "✖ Teardown unavailable: no process-tree walk on this platform (need /proc, ps, or pgrep) — refusing to pretend the e2e instance was torn down." >&2
    return 1
  fi
  while read -r pid starttime; do
    [ -n "$pid" ] || continue
    if pid_still_ours "$pid" "$starttime"; then
      kill -"$sig" "$pid" 2>/dev/null || true
    fi
  done <<<"$entries"
}

# Snapshot of every tree member seen during teardown, one "pid starttime"
# per line. The snapshot matters because signalling the root can orphan a
# descendant that ignores TERM (it reparents to init and leaves the walk
# behind); the snapshot still names it, and the starttime guard keeps a
# reused PID from being signalled on Linux. On the ps/pgrep fallback there
# is no starttime to guard with — the snapshot is then only as fresh as
# the last walk.
SNAPSHOT_ENTRIES=""

snapshot_add() {
  local entries="$1" pid starttime epid _est existing
  while read -r pid starttime; do
    [ -n "$pid" ] || continue
    existing=0
    while read -r epid _est; do
      if [ "$epid" = "$pid" ]; then
        existing=1
        break
      fi
    done <<<"$SNAPSHOT_ENTRIES"
    if [ "$existing" != 1 ]; then
      SNAPSHOT_ENTRIES="${SNAPSHOT_ENTRIES}$pid $starttime
"
    fi
  done <<<"$entries"
}

# True (exit 0) when any snapshot member is still ours.
snapshot_alive() {
  local pid starttime
  while read -r pid starttime; do
    [ -n "$pid" ] || continue
    if pid_still_ours "$pid" "$starttime"; then
      return 0
    fi
  done <<<"$SNAPSHOT_ENTRIES"
  return 1
}

signal_snapshot() {
  local sig="$1" pid starttime
  while read -r pid starttime; do
    [ -n "$pid" ] || continue
    if pid_still_ours "$pid" "$starttime"; then
      kill -"$sig" "$pid" 2>/dev/null || true
    fi
  done <<<"$SNAPSHOT_ENTRIES"
}
# --- process-tree teardown (END harness-extractable block) -----------------

cleanup() {
  local status=$?
  local teardown_failed=0
  # A measured run (tools/coverage): the page tells its last counters before the
  # app is closed. Once only: this trap can run twice.
  if [ -n "${COVERAGE_DIR:-}" ] && [ -n "$DEV_PID" ] && [ "$COUNTERS_READ" = 0 ]; then
    COUNTERS_READ=1
    curl -fsS -m 6 -o /dev/null -X POST "http://127.0.0.1:$VITE_PORT/__coverage/flush" \
      || echo "⚠ The last counters of the measured page were not read." >&2
  fi
  if [ -n "$DEV_PID" ] && [ "$ON_WINDOWS" = 1 ]; then
    end_windows_tree "$DEV_PID" || teardown_failed=1
  elif [ -n "$DEV_PID" ]; then
    if ! pid_still_ours "$DEV_PID" "$DEV_STARTTIME"; then
      # Root already gone (or its PID reused): descendants reparented to
      # init are no longer identifiable as ours, and signalling a reused
      # PID would hit a stranger. Say so instead of faking a teardown.
      if [ -n "$SNAPSHOT_ENTRIES" ]; then
        # Hold mode keeps a live snapshot of the tree while it waits, so a
        # root that died first (a group signal reached it before this
        # trap) still has identifiable descendants: signal those, guarded
        # by their recorded starttime so a reused PID is never hit.
        echo "⚠ e2e root pid $DEV_PID is already gone; signalling the members of its last snapshot." >&2
        local round
        signal_snapshot TERM
        for round in 1 2 3 4 5; do
          snapshot_alive || break
          sleep 1
        done
        if snapshot_alive; then
          signal_snapshot KILL
          sleep 1
          if snapshot_alive; then
            echo "✖ e2e processes from the last snapshot survived KILL." >&2
            teardown_failed=1
          fi
        fi
      else
        echo "⚠ e2e root pid $DEV_PID is already gone; any descendants it reparented cannot be identified safely and were NOT signalled." >&2
      fi
    else
      # Snapshot the tree, TERM it deepest first, then a bounded grace
      # that re-walks every round (unioning new members into the snapshot)
      # and TERMs whatever is still alive — a child that ignores TERM
      # outlives its root, so the grace watches every snapshot PID, not
      # just $DEV_PID. Survivors get KILL at the end, snapshot members
      # first (starttime-guarded), then one final fresh walk for late
      # spawns.
      local entries="" round
      if entries="$(tree_pids "$DEV_PID")"; then
        snapshot_add "$entries"
      else
        teardown_failed=1
      fi
      signal_snapshot TERM
      for round in 1 2 3 4 5; do
        snapshot_alive || break
        if entries="$(tree_pids "$DEV_PID")"; then
          snapshot_add "$entries"
        else
          teardown_failed=1
        fi
        signal_snapshot TERM
        sleep 1
      done
      if snapshot_alive; then
        signal_snapshot KILL
        signal_tree "$DEV_PID" KILL || teardown_failed=1
        for round in 1 2 3 4 5; do
          snapshot_alive || break
          sleep 1
        done
      fi
      # Reap only if we actually signalled the tree; with no walk method
      # the root was never signalled and `wait` would block on it forever
      # — teardown_failed already forces a loud exit 1 below.
      if [ -n "$SNAPSHOT_ENTRIES" ]; then
        wait "$DEV_PID" 2>/dev/null || true
      fi
    fi
  fi
  if [ "${E2E_KEEP_LOGS:-0}" != "1" ]; then
    rm -rf "$LOG_DIR"
  else
    echo "Logs preserved at $LOG_DIR" >&2
  fi
  if [ "$teardown_failed" = 1 ]; then
    exit 1
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if probe_port "$BRIDGE_HOST" "$BRIDGE_PORT"; then
  echo "✖ Bridge port $BRIDGE_HOST:$BRIDGE_PORT is already bound — refusing to reuse an app this script did not start." >&2
  echo "  Free it, or pick another port: TAURI_MCP_BRIDGE_PORT=<port> bash scripts/run-e2e.sh" >&2
  exit 1
fi
if probe_port "127.0.0.1" "$VITE_PORT"; then
  echo "✖ Vite port 127.0.0.1:$VITE_PORT is already bound — refusing to run against someone else's dev server." >&2
  echo "  Pick another port: MARKDRAW_VITE_PORT=<port> bash scripts/run-e2e.sh" >&2
  exit 1
fi

# Tauri merges --config files in order over tauri.conf.json. The e2e conf
# fixes devUrl to the default e2e Vite port; when MARKDRAW_VITE_PORT is
# overridden, an extra generated config keeps devUrl in sync with the port
# vite.config.ts will actually bind.
EXTRA_CONFIG=()
if [ "$VITE_PORT" != "2446" ]; then
  OVERRIDE_CONF="$LOG_DIR/tauri.e2e.override.conf.json"
  printf '{"build":{"devUrl":"http://127.0.0.1:%s"}}\n' "$VITE_PORT" >"$OVERRIDE_CONF"
  EXTRA_CONFIG=(--config "$OVERRIDE_CONF")
fi

echo "▶ Spawning isolated tauri dev (bridge $BRIDGE_HOST:$BRIDGE_PORT, vite $VITE_PORT, logs: $DEV_LOG)"
# dev.sh execs `tauri` directly; put the desktop app's node_modules/.bin on
# PATH (what `bun run dev:app` would do) so it resolves without the wrapper.
if [ "$ON_WINDOWS" = 1 ]; then
  # The last line of dev.sh, without the shell in between: `taskkill` follows
  # the parents, and a shell that is replaced by another one breaks that chain.
  (cd apps/desktop && PATH="$PWD/node_modules/.bin:$PATH" && exec tauri dev --config src-tauri/tauri.dev.conf.json --config src-tauri/tauri.e2e.conf.json "${EXTRA_CONFIG[@]}" >"$DEV_LOG" 2>&1) &
else
  (cd apps/desktop && PATH="$PWD/node_modules/.bin:$PATH" bash scripts/dev.sh --config src-tauri/tauri.e2e.conf.json "${EXTRA_CONFIG[@]}" >"$DEV_LOG" 2>&1) &
fi
DEV_PID=$!
[ "$ON_WINDOWS" = 1 ] || DEV_STARTTIME="$(proc_starttime "$DEV_PID")"

echo "▶ Waiting for bridge at $BRIDGE_HOST:$BRIDGE_PORT (timeout ${BRIDGE_TIMEOUT_S}s)"
WAITED=0
until probe_port "$BRIDGE_HOST" "$BRIDGE_PORT"; do
  if ! kill -0 "$DEV_PID" 2>/dev/null; then
    echo "✖ tauri dev exited before bridge came up. Last log lines:" >&2
    tail -30 "$DEV_LOG" >&2 || true
    exit 1
  fi
  if [ "$WAITED" -ge "$BRIDGE_TIMEOUT_S" ]; then
    echo "✖ Timed out waiting for bridge. Last log lines:" >&2
    tail -30 "$DEV_LOG" >&2 || true
    exit 1
  fi
  sleep 2
  WAITED=$((WAITED + 2))
done
echo "▶ Bridge healthy after ${WAITED}s"

# TCP-up isn't enough — Solid mounts after the plugin's socket binds, so
# specs that immediately call `window.__DEV__.openFolder(...)` fail with
# "DEV helper not exposed" if the frontend hasn't finished hydrating.
# Poll until __DEV__ is actually an object. wait-app-ready.ts swallows the
# transient "Window 'main' not found" while the window does not exist yet.
echo "▶ Waiting for frontend (window.__DEV__) to be exposed (timeout 30s)"
bun scripts/wait-app-ready.ts

# Move ONLY this instance's window (PID-descendant of $DEV_PID — never the
# title, which a hand-run dev app shares) to eDP-2 workspace 2. Silent move:
# no focus change on HDMI-A-1. Skipped with a warning off Hyprland.
# Hyprland >= 0.56 replaced classic dispatchers with a Lua API (the classic
# `movetoworkspacesilent 2,address:…` form is a parse error there), so try
# the targeted Lua move first and fall back to the classic syntax. Both are
# aimed at the exact window address; success is verified by re-reading the
# client list afterwards.
#
# Fail-closed: when hyprctl exists and an eDP-2 monitor is present, an
# unverified move aborts the run (exit 1; the EXIT trap tears the instance
# down) instead of running specs with the window on the HDMI-A-1 workspace
# in use. Continuing is allowed only when there is no hyprctl or no eDP-2,
# with a warning. The python exits 0 only for "moved+verified" or "no
# eDP-2"; every other outcome exits 1.
has_edp2() {
  hyprctl monitors -j 2>/dev/null | grep -q '"name": "eDP-2"\|"name":"eDP-2"'
}

abort_unverified_move() {
  echo "✖ Could not verify moving the e2e window to eDP-2 workspace 2 — aborting rather than running specs with the window on the active HDMI-A-1 workspace." >&2
  exit 1
}

if command -v hyprctl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  if [ "${E2E_TEST_SKIP_MOVE:-}" = "1" ]; then
    # Test hook: pretend the move was attempted and never verified.
    if has_edp2; then
      abort_unverified_move
    fi
    echo "⚠ E2E_TEST_SKIP_MOVE set and no eDP-2 monitor; leaving the e2e window where it opened" >&2
  else
    move_rc=0
    python3 - "$DEV_PID" <<'PY' || move_rc=$?
import json, os, subprocess, sys
root = int(sys.argv[1])
children = {}
if os.path.isdir("/proc"):
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as fh:
                ppid = int(fh.read().rsplit(b")", 1)[1].split()[1])
        except Exception:
            continue
        children.setdefault(ppid, []).append(int(name))
else:
    out = subprocess.run(["ps", "-A", "-o", "pid=", "-o", "ppid="], capture_output=True, text=True)
    for line in out.stdout.splitlines():
        parts = line.split()
        if len(parts) == 2:
            children.setdefault(int(parts[1]), []).append(int(parts[0]))
mine, stack = {root}, list(children.get(root, []))
while stack:
    pid = stack.pop()
    mine.add(pid)
    stack.extend(children.get(pid, []))

def hyprctl_json(*args):
    out = subprocess.run(["hyprctl", *args], capture_output=True, text=True)
    if out.returncode != 0:
        print(f"⚠ hyprctl {' '.join(args)} failed: {out.stderr.strip()}", file=sys.stderr)
        sys.exit(1)
    try:
        return json.loads(out.stdout or "[]")
    except Exception:
        print("⚠ could not parse hyprctl output", file=sys.stderr)
        sys.exit(1)

if not any(m.get("name") == "eDP-2" for m in hyprctl_json("monitors", "-j")):
    print("▶ No eDP-2 monitor; leaving the e2e window where it opened")
    sys.exit(0)
def clients_now():
    return {c.get("address"): c for c in hyprctl_json("clients", "-j")}

found = False
for c in list(clients_now().values()):
    if c.get("pid") not in mine:
        continue
    found = True
    addr = c["address"]
    lua = (
        'for _,w in ipairs(hl.get_windows()) do '
        f'if w.address=="{addr}" then '
        'return hl.dispatch(hl.dsp.window.move({workspace=2, follow=false, window=w})) '
        'end end return "notfound"'
    )
    r = subprocess.run(["hyprctl", "repl", lua], capture_output=True, text=True)
    if r.returncode != 0 or "notfound" in (r.stdout + r.stderr):
        subprocess.run(
            ["hyprctl", "dispatch", "movetoworkspacesilent", f"2,address:{addr}"],
            capture_output=True, text=True,
        )
    after = clients_now().get(addr, {})
    ws = (after.get("workspace") or {}).get("id")
    if ws == 2:
        print(f"▶ Moved e2e window pid={c['pid']} {addr} to eDP-2 workspace 2")
    else:
        print(f"⚠ e2e window {addr} is on workspace {ws}, not 2", file=sys.stderr)
        sys.exit(1)
if not found:
    print("⚠ no e2e window found among Hyprland clients", file=sys.stderr)
    sys.exit(1)
PY
    if [ "$move_rc" -ne 0 ]; then
      abort_unverified_move
    fi
  fi
else
  echo "⚠ hyprctl/python3 unavailable; leaving the e2e window where it opened" >&2
fi

if [ "${E2E_HOLD:-0}" = "1" ]; then
  echo "▶ E2E_HOLD=1: specs skipped; instance held (bridge $BRIDGE_HOST:$BRIDGE_PORT, vite 127.0.0.1:$VITE_PORT). Ctrl-C or SIGTERM to pid $$ tears it down."
  # Re-walk the tree every 2s into the teardown snapshot: a group signal
  # (terminal Ctrl-C, pty teardown) can kill the root before the trap runs,
  # and cleanup then needs the snapshot to find surviving descendants.
  # `wait` on the short sleep keeps INT/TERM prompt; the EXIT trap tears
  # down only this tree either way.
  while pid_still_ours "$DEV_PID" "$DEV_STARTTIME"; do
    if entries="$(tree_pids "$DEV_PID")"; then
      snapshot_add "$entries"
    fi
    sleep 2 &
    wait "$!" || true
  done
  wait "$DEV_PID" || true
  echo "▶ e2e instance exited"
  exit 0
fi

echo "▶ Running E2E specs"
(cd apps/desktop && bun test e2e/specs)
