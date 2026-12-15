# ai-error-and-retry — percurso de 2026-12-15

- **Fluxo:** [`ai-error-and-retry`](../../../docs/ux/flows/ai-panel/ai-error-and-retry.md)
- **Persona:** `skeptical`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. `#mock-error`: a resposta parcial “This is” fica, seguida do alerta vermelho “Mock provider error (#mock-error)”.
2. O alerta não tem ação; tentar de novo é o ícone Regenerate da resposta, que falha de novo (esperado com o marcador).

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 2 | Erro sem ação de tentar de novo, e a resposta parcial parece completa. | Botão Retry no alerta e marcar a resposta parcial como interrompida. |

## Telas-chave

- Sem captura relevante.
