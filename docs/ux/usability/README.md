# Percursos de usabilidade — 2026-12-15

Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.

| Fluxo | Veredito | blocker | high | medium | low |
|---|---|---|---|---|---|
| [open-folder-first-run](open-folder-first-run--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 1 |
| [open-file-from-tree](open-file-from-tree--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 2 |
| [open-media-and-diagram-files](open-media-and-diagram-files--2026-12-15.md) | ⚠️ completável com atrito | 0 | 1 | 0 | 2 |
| [close-and-reopen-tab](close-and-reopen-tab--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 0 |
| [edit-save-document](edit-save-document--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |
| [preview-modes-and-find](preview-modes-and-find--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 1 |
| [quick-open-file](quick-open-file--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [command-palette-run](command-palette-run--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [find-in-files](find-in-files--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 1 |
| [go-to-symbol-and-workspace-symbol](go-to-symbol-and-workspace-symbol--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [split-panes](split-panes--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 1 |
| [outline-and-references-panel](outline-and-references-panel--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 1 |
| [create-rename-delete-in-tree](create-rename-delete-in-tree--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |
| [open-settings-and-switch-theme](open-settings-and-switch-theme--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [settings-sections-tour](settings-sections-tour--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [mcp-add-stdio-server](mcp-add-stdio-server--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |
| [reopen-recent-folder](reopen-recent-folder--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [toolbar-menu-and-native-menu](toolbar-menu-and-native-menu--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 0 |
| [export-pdf](export-pdf--2026-12-15.md) | ❌ bloqueado em “Export PDF” | 0 | 0 | 0 | 0 |
| [ai-send-and-reply](ai-send-and-reply--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |
| [ai-tool-activity-and-approval](ai-tool-activity-and-approval--2026-12-15.md) | ⚠️ completável com atrito | 0 | 1 | 1 | 1 |
| [ai-error-and-retry](ai-error-and-retry--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 0 |
| [ai-stop-stream](ai-stop-stream--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 1 |
| [ai-edit-resend-and-regenerate](ai-edit-resend-and-regenerate--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 1 | 0 |
| [ai-plan-mode](ai-plan-mode--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |
| [ai-history-threads](ai-history-threads--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [ai-attachments-and-context](ai-attachments-and-context--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 1 |
| [ai-inline-selection-actions](ai-inline-selection-actions--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 0 |
| [ai-model-and-mode-selection](ai-model-and-mode-selection--2026-12-15.md) | ⚠️ completável com atrito | 0 | 0 | 0 | 1 |
| [ai-empty-states](ai-empty-states--2026-12-15.md) | ✅ completável | 0 | 0 | 0 | 1 |

Não percorridos: `settings-connect-provider` e `about-and-updates` (exigem provedor real e o atualizador), `mcp-external-client-approval` (exige um cliente MCP externo). `export-pdf` e o seletor nativo de pastas abrem diálogos do sistema que a bridge não dirige.
