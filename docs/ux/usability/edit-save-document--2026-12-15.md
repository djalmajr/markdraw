# edit-save-document — percurso de 2026-12-15

- **Fluxo:** [`edit-save-document`](../../../docs/ux/flows/editing-and-preview/edit-save-document.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. Modo Edit: CodeMirror com sintaxe Markdown; edição na linha 9.
2. A árvore mostra o ponto de alteração “•” em `notes.md`; a aba não mostra marcador.
3. Ctrl+S grava no disco (conferido no arquivo).

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 2 | Sem marcador de alteração na aba, só na árvore. | Mostrar “•” na aba, como na árvore. |

## Telas-chave

- Árvore com o ponto de alteração (captura local, não versionada)
