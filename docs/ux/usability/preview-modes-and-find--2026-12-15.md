# preview-modes-and-find — percurso de 2026-12-15

- **Fluxo:** [`preview-modes-and-find`](../../../docs/ux/flows/editing-and-preview/preview-modes-and-find.md)
- **Persona:** `rushed`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Edit & Preview divide editor e pré-visualização; a pré-visualização reflete a edição salva.
2. Nessa largura, o cartão **Properties** mostra os rótulos `title` e `tags` sem os valores (2/2, também no painel dividido).
3. Ctrl+F abre “Find in editor…” e destaca as ocorrências; o popover passa da borda e corta os botões de opção.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 2 | Valores das propriedades somem em painel estreito. | Corrigido neste PR: o valor quebra para baixo do rótulo (teste unitário + spec e2e `frontmatter-narrow-pane`). |
| 2 | low | 3 | Popover de busca cortado em painel estreito. | Limitar a largura do popover ao painel. |

## Telas-chave

- Properties sem valores no painel estreito (captura local, não versionada)
