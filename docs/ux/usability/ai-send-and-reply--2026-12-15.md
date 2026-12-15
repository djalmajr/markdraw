# ai-send-and-reply — percurso de 2026-12-15

- **Fluxo:** [`ai-send-and-reply`](../../../docs/ux/flows/ai-panel/ai-send-and-reply.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. A sugestão “Summarize this document” preenche o compositor sem enviar; Enter envia.
2. A aba do chat vira “Summarize this docu…”; contexto `notes.md`; a resposta termina sozinha.
3. O menu de modo lista Ask, Build e Plan sem descrição.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 3 | Os modos não têm descrição no menu (as mensagens `ai_mode_*_hint` existem). | Mostrar a dica de cada modo no menu. |

## Telas-chave

- Sem captura relevante.
