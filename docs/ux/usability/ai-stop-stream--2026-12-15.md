# ai-stop-stream — percurso de 2026-12-15

- **Fluxo:** [`ai-stop-stream`](../../../docs/ux/flows/ai-panel/ai-stop-stream.md)
- **Persona:** `rushed`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Envio seguido de Stop em ~300 ms: a resposta para depois de “Steps”, com copiar e regenerar.
2. Nada indica que a resposta foi interrompida.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 2 | Resposta parada sem marca de interrupção. | Mostrar “Stopped” no fim da resposta parcial. |

## Telas-chave

- Sem captura relevante.
