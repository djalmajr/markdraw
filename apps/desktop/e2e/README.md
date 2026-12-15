# Desktop E2E suite

Two complementary harnesses live here:

1. **`specs/*.tauri.test.ts`** — IPC-driven tests that spawn `tauri dev`
   and exercise Rust commands directly via the `tauri-plugin-mcp-bridge`
   (already enabled in `apps/desktop/src-tauri/src/lib.rs` under
   `#[cfg(debug_assertions)]`). Validates the *backend contract* without
   needing to drive the webview.
2. **`specs/*.webview.test.ts`** — full UX smoke tests that drive the
   webview through `mcp__hypothesi_tauri-mcp-server__webview_*` tools.
   Useful for golden-path flows (open folder → click file → preview shows
   up → edit → save → close tab).

`fixtures/sample-workspace/` is a deterministic workspace shared by both
harnesses. Always read fixtures by absolute path resolved at runtime.

## Running locally

Always run the suite through the orchestrator, which spawns its own
**isolated** instance and never touches a hand-run dev app:

```bash
bash scripts/run-e2e.sh
```

The isolated instance differs from `bun run dev:app` in these shared
resources:

- bridge port `9323` (`TAURI_MCP_BRIDGE_PORT`) and Vite port `2446`
  (`MARKDRAW_VITE_PORT`),
- Tauri identifier `app.markdraw-e2e` (`src-tauri/tauri.e2e.conf.json`) —
  its own app-data/config dirs, localStorage and (empty) AI config, so DEV
  falls back to the mock provider,
- OS-keychain services: in debug builds the script exports
  `MARKDRAW_KEYRING_SERVICE=app.markdraw-e2e`, so this instance's API keys
  live under `app.markdraw-e2e` and its MCP OAuth tokens under
  `app.markdraw-e2e.mcp-oauth`, never under the hand-run dev app's
  `app.markdraw-dev[.mcp-oauth]` items.

The script refuses to run if either port is already bound (it never
reuses a bridge it did not spawn), moves only its own window (by
descendant PID) to eDP-2 workspace 2 on Hyprland — aborting if that move
cannot be verified while an eDP-2 monitor is present — runs all specs,
and tears down only its own process tree. Each spec clears web storage
in `beforeAll` (`clearWebviewStorage` in `bridge.ts`) so localStorage
cannot leak between specs.

Known limit, not isolated: the runtime MCP endpoint directory
(`$XDG_RUNTIME_DIR/markdraw/<build identity>`, `app.markdraw-dev` in
debug) is keyed by build, not by Tauri identifier, so the e2e instance
and a hand-run dev app contend for it; the loser logs `AddrInUse` and
continues without an endpoint (the specs do not depend on it).

A bare `bun test e2e/specs` (no orchestration) defaults the bridge client
to the unbound port 9233, so every spec skips itself instead of driving
whatever happens to be running.

## CI

Not wired into CI yet — these specs need a display server and a built
Tauri runtime. The plan is to add a `desktop-e2e` job to `test.yml` that
runs only on `main` and on PRs that touch `apps/desktop/**` or
`packages/ui/**`.
