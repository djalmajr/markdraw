# ai-edit-resend-and-regenerate — percurso de 2026-12-15

- **Fluxo:** [`ai-edit-resend-and-regenerate`](../../../docs/ux/flows/ai-panel/ai-edit-resend-and-regenerate.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Edit and resend numa mensagem antiga: cabeçalho “EDIT AND RESEND” com ✕ e texto preenchido.
2. O envio substitui o turno e apaga todos os turnos seguintes, sem confirmação nem desfazer.
3. Regenerate refaz a resposta. OK.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 2 | Turnos posteriores apagados em silêncio. | Avisar quantos turnos serão descartados ou criar um ramo. |

## Telas-chave

- Sem captura relevante.
