# split-panes — percurso de 2026-12-15

- **Fluxo:** [`split-panes`](../../../docs/ux/flows/navigation/split-panes.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Ctrl+\ abre um segundo painel vazio com “Select a file / Choose an .adoc file from the sidebar…”; Ctrl+\ de novo fecha.
2. No painel estreito, Properties de novo sem valores.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 2 | Mesmo defeito de Properties em painel estreito. | Corrigido neste PR (ver preview-modes-and-find). |
| 2 | low | 1 | Texto “.adoc” no painel vazio. | Ver open-folder-first-run. |

## Telas-chave

- Sem captura relevante.
