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
# This script NEVER reuses a bridge it did not spawn: if either port is
# already bound before launch it refuses to run, instead of driving (and
# tearing down) someone else's app.
set -euo pipefail

cd "$(dirname "$0")/.."

BRIDGE_HOST="${TAURI_MCP_BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${TAURI_MCP_BRIDGE_PORT:-9323}"
VITE_PORT="${MARKDRAW_VITE_PORT:-2446}"
BRIDGE_TIMEOUT_S="${E2E_BRIDGE_TIMEOUT_S:-600}"
export TAURI_MCP_BRIDGE_HOST="$BRIDGE_HOST"
export TAURI_MCP_BRIDGE_PORT="$BRIDGE_PORT"
export MARKDRAW_VITE_PORT="$VITE_PORT"

mkdir -p .tmp
LOG_DIR="$(mktemp -d "$PWD/.tmp/e2e-run-XXXXXX")"
DEV_LOG="$LOG_DIR/dev.log"
DEV_PID=""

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

# PIDs of every descendant of $1 (walk /proc ppid links; only our own tree).
descendants_of() {
  python3 - "$1" <<'PY'
import os, sys
root = int(sys.argv[1])
children = {}
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    try:
        with open(f"/proc/{name}/stat", "rb") as fh:
            # comm may contain spaces/parens; ppid is the field after ')'
            ppid = int(fh.read().rsplit(b")", 1)[1].split()[1])
    except Exception:
        continue
    children.setdefault(ppid, []).append(int(name))
seen, stack = [], list(children.get(root, []))
while stack:
    pid = stack.pop()
    seen.append(pid)
    stack.extend(children.get(pid, []))
print(" ".join(str(p) for p in seen))
PY
}

cleanup() {
  if [ -n "$DEV_PID" ] && kill -0 "$DEV_PID" 2>/dev/null; then
    # Signal only descendants of the process we spawned, deepest first.
    local desc
    desc="$(descendants_of "$DEV_PID" 2>/dev/null || true)"
    local pid
    for pid in $desc; do kill -TERM "$pid" 2>/dev/null || true; done
    kill -TERM "$DEV_PID" 2>/dev/null || true
    # Bounded reap: anything still alive after the grace gets TERM again,
    # then KILL — still only PIDs from the walk above plus our own child.
    for _ in 1 2 3 4 5; do
      kill -0 "$DEV_PID" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$DEV_PID" 2>/dev/null; then
      for pid in $desc; do kill -KILL "$pid" 2>/dev/null || true; done
      kill -KILL "$DEV_PID" 2>/dev/null || true
    fi
    wait "$DEV_PID" 2>/dev/null || true
  fi
  if [ "${E2E_KEEP_LOGS:-0}" != "1" ]; then
    rm -rf "$LOG_DIR"
  else
    echo "Logs preserved at $LOG_DIR" >&2
  fi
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
(cd apps/desktop && PATH="$PWD/node_modules/.bin:$PATH" bash scripts/dev.sh --config src-tauri/tauri.e2e.conf.json "${EXTRA_CONFIG[@]}" >"$DEV_LOG" 2>&1) &
DEV_PID=$!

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
if command -v hyprctl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  python3 - "$DEV_PID" <<'PY' || echo "⚠ Could not move the e2e window to eDP-2 workspace 2 (continuing)" >&2
import json, os, subprocess, sys
root = int(sys.argv[1])
children = {}
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    try:
        with open(f"/proc/{name}/stat", "rb") as fh:
            ppid = int(fh.read().rsplit(b")", 1)[1].split()[1])
    except Exception:
        continue
    children.setdefault(ppid, []).append(int(name))
mine, stack = {root}, list(children.get(root, []))
while stack:
    pid = stack.pop()
    mine.add(pid)
    stack.extend(children.get(pid, []))
monitors = subprocess.run(["hyprctl", "monitors", "-j"], capture_output=True, text=True)
if not any(m.get("name") == "eDP-2" for m in json.loads(monitors.stdout or "[]")):
    print("▶ No eDP-2 monitor; leaving the e2e window where it opened")
    sys.exit(0)
def clients_now():
    out = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True)
    return {c.get("address"): c for c in json.loads(out.stdout or "[]")}

for c in list(clients_now().values()):
    if c.get("pid") not in mine:
        continue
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
PY
else
  echo "⚠ hyprctl/python3 unavailable; leaving the e2e window where it opened" >&2
fi

echo "▶ Running E2E specs"
(cd apps/desktop && bun test e2e/specs)
