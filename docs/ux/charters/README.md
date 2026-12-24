# Explore charters

One charter per flow in the catalog under `docs/ux/flows/`, in the format of
the two existing charters in this directory (frontmatter `id`, `flow`,
`persona`, `entry`, then the charter text after the second `---`).
A charter is the goal text for `e2e explore`: the run starts from the
starting state fixed by `e2e.explore.config.ts` — the real desktop app, a
throwaway copy of `apps/desktop/e2e/fixtures/sample-workspace` already open,
empty app data, no document open — and the operator policy in that config is
binding. A flow whose goal can only be reached through a forbidden action
(sending an AI-panel message, changing Settings providers/keys/MCP, opening
another folder or the native folder dialog, exporting outside the workspace,
quitting), or entirely through a surface the webview driver cannot reach
(native menus, native dialogs, window chrome, an external client), has no
charter and is marked `skipped` below with the clause. A flow where only a
variation is forbidden keeps a charter that stops at that variation and
reports it blocked.

These texts are for a free charter, without a journey: the policy above always
applies to them. `tools/explore/explore.mjs` does not use them. It builds the
charter from the flow, whose header can choose another start state and allow
more (see "Explorar uma jornada" in `docs/ux/README.md`), so a flow marked
`skipped` here can still be explored that way.

## Index

| Flow id | Status |
| --- | --- |
| `about-and-updates` | charter |
| `ai-attachments-and-context` | charter |
| `ai-edit-resend-and-regenerate` | skipped: needs a completed exchange first — creating, editing or regenerating it requires sending an AI-panel message (operator policy forbids sends) |
| `ai-empty-states` | charter |
| `ai-error-and-retry` | skipped: triggering and retrying the scripted error requires sending an AI-panel message (operator policy forbids sends) |
| `ai-history-threads` | charter |
| `ai-inline-selection-actions` | charter |
| `ai-model-and-mode-selection` | charter |
| `ai-plan-mode` | skipped: producing the plan requires sending a task in Plan mode (operator policy forbids sends) |
| `ai-send-and-reply` | skipped: the goal is sending a question and receiving the reply (operator policy forbids sends) |
| `ai-stop-stream` | skipped: a streaming reply presupposes sending a message first (operator policy forbids sends) |
| `ai-tool-activity-and-approval` | skipped: the core steps ask a question that requires tool reads and approval, i.e. sending an AI-panel message (operator policy forbids sends) |
| `close-and-reopen-tab` | charter |
| `command-palette-run` | charter |
| `create-rename-delete-in-tree` | charter |
| `edit-save-document` | charter |
| `export-pdf` | skipped: the native Save As dialog is unreachable from the webview and choosing a destination outside the workspace is forbidden (operator policy) |
| `find-in-files` | charter |
| `go-to-symbol-and-workspace-symbol` | charter |
| `mcp-add-stdio-server` | skipped: adding, editing or removing MCP servers in Settings is forbidden (operator policy) |
| `mcp-external-client-approval` | skipped: needs an authenticated external MCP client connected to the runtime endpoint — an actor outside the webview driver, so no approval card can be triggered in-run |
| `open-file-from-tree` | charter |
| `open-folder-first-run` | skipped: needs the native folder picker to open another folder (operator policy forbids other folders and the native dialog; the run starts with the workspace already open) |
| `open-media-and-diagram-files` | charter |
| `open-settings-and-switch-theme` | charter |
| `outline-and-references-panel` | charter |
| `preview-modes-and-find` | charter |
| `quick-open-file` | charter |
| `reopen-recent-folder` | charter |
| `settings-connect-provider` | skipped: connecting a real provider, API key or CLI in Settings is forbidden (operator policy; it also needs real keys and network) |
| `settings-sections-tour` | charter |
| `split-panes` | charter |
| `toolbar-menu-and-native-menu` | charter |

## Run

Replace `<flow-id>` with an id whose status above is `charter`
(the `bun run e2e:explore` line from `MIGRATION.md`, generalized to the
chosen charter file):

```bash
bun run e2e:explore "$(awk 'BEGIN{n=0} /^---$/{n++;next} n>=2' docs/ux/charters/<flow-id>.md)"
```

The script runs `bunx e2e explore --config e2e.explore.config.ts --target
tauri --max-steps 20 --timeout 3600000` with the charter text after the
frontmatter as its argument.
