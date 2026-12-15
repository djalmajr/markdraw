# ai-empty-states — percurso de 2026-12-15

- **Fluxo:** [`ai-empty-states`](../../../docs/ux/flows/ai-panel/ai-empty-states.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. Chat novo: “Ask anything about this document”, “Configure a provider to go live.” e três sugestões.
2. “Configure a provider” é texto, não link.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 2 | Sem link para configurar o provedor. | Transformar em link para Settings. |

## Telas-chave

- Sem captura relevante.
