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
- secrets: in debug builds the script exports `MARKDRAW_KEYRING_STORE=memory`,
  so API keys and MCP OAuth tokens stay in the memory of this instance and
  never reach the OS password service. They survive a page reload and are
  gone when the instance closes. `MARKDRAW_KEYRING_SERVICE=app.markdraw-e2e`
  keeps their names apart too.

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

A bare `bun test --conditions browser e2e/specs` (no orchestration) defaults the bridge client
to the unbound port 9233, so every spec skips itself instead of driving
whatever happens to be running.

## Scripted mock markers

The isolated instance has empty AI config, so DEV falls back to the mock
provider (`packages/ai/src/mock-provider.ts`, wired only in DEV builds when
no provider is configured). Typing a marker in the **last user message**
scripts its behaviour; without a marker the reply is the usual canned text.
Markers count only in the text you type: marker text inside the injected
context preamble (an attached document's `<context>` block or the
`[Agent skills]` block) is ignored, so opening a document that merely
mentions a marker never fires it.

- `#mock-tool <toolName> <json-args>` — issue a real tool call through the
  same execution and approval path as a real model: the named tool runs
  from the chat's tool set, and prompt-tier tools ask first. Several
  markers run in order, followed by a one-line summary naming each tool and
  whether it succeeded. Invalid JSON or an unknown tool name yields a
  failed tool result instead of a crash. Example — in **Ask** mode this
  triggers the inline tool approval card, because `app__create_file` is a
  prompt-tier tool (`apps/desktop/src/lib/ai-tools.ts:735-737`) and Ask
  mode prompts for every tool call:

  ```
  #mock-tool app__create_file {"path": "notes/ideas.md", "content": "# Ideas"}
  ```

- `#mock-error` — stream the first chunk, then fail the turn with a
  non-abort error (the error banner with Retry). Retrying re-sends the same
  message, so it fails again; that is intended. Example:

  ```
  Summarize this #mock-error
  ```

- `#mock-cut` — stream the first chunk, then end the reply as a model that
  hit its size limit: the message shows the "reached the size limit" mark
  with Regenerate, and no second request is made. In Plan mode the cut plan
  is shown but not saved. `#mock-error` wins over it. Example:

  ```
  Summarize this document #mock-cut
  ```

- **Plan mode** needs no marker: switch the chat mode to Plan and send any
  request. The mock streams a structured Markdown plan as the reply text,
  which the host saves as the plan artifact under `.markdraw/plans/`
  (`onPlanComplete` → `savePlanArtifact`). Tool markers are ignored in
  Plan mode (it runs tool-less), and `#mock-error` wins over both.

## CI

Not wired into CI yet — these specs need a display server and a built
Tauri runtime. The plan is to add a `desktop-e2e` job to `test.yml` that
runs only on `main` and on PRs that touch `apps/desktop/**` or
`packages/ui/**`.
