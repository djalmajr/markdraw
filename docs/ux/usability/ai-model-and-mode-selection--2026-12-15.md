# ai-model-and-mode-selection — percurso de 2026-12-15

- **Fluxo:** [`ai-model-and-mode-selection`](../../../docs/ux/flows/ai-panel/ai-model-and-mode-selection.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. O seletor de modelo “Select…” abre “Search models…” e “No models — connect a provider”, sem atalho para Settings.
2. O menu de modo troca entre Ask, Build e Plan.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 1 | Beco sem saída para quem ainda não configurou provedor. | Link “Connect a provider” que abre Settings › AI assistant. |

## Telas-chave

- Sem captura relevante.
