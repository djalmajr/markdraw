# create-rename-delete-in-tree — percurso de 2026-12-15

- **Fluxo:** [`create-rename-delete-in-tree`](../../../docs/ux/flows/files-and-tabs/create-rename-delete-in-tree.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. “More options” da linha: New File, New Folder, Open in New Tab, Add to chat, Copy path, Rename F2, Open in File Manager, Cut, Copy, Move to Trash, cada um com atalho.
2. New File: campo “name.md”, `idea.md` + Enter cria `diagramas/idea.md` no disco e abre em aba.
3. Rename: edição na própria linha, `renamed.md` + Enter renomeia no disco, na aba, no chip de contexto e na barra de status.
4. Move to Trash: diálogo “Move "renamed.md" to Trash?”; confirmar remove do disco e da árvore e fecha a aba.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 4 | O menu de contexto continua desenhado atrás do diálogo de confirmação. | Fechar o menu ao abrir o diálogo. |

## Telas-chave

- Diálogo “Delete file” (captura local, não versionada)
