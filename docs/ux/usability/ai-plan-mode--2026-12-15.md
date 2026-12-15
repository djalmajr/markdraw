# ai-plan-mode — percurso de 2026-12-15

- **Fluxo:** [`ai-plan-mode`](../../../docs/ux/flows/ai-panel/ai-plan-mode.md)
- **Persona:** `skeptical`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. Modo Plan: a resposta é um plano (Goal, Steps, Files to touch, Risks) e o arquivo `.markdraw/plans/plan-20261215-195812.md` é gravado.
2. Sem linha de ferramenta e sem cartão de aprovação, como o catálogo espera.
3. A pasta `.markdraw` passa a aparecer na árvore.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 3 | Pasta interna visível na árvore. | Ocultar `.markdraw` por padrão ou agrupar em “artefatos”. |

## Telas-chave

- Sem captura relevante.
