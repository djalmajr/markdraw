# ai-tool-activity-and-approval — percurso de 2026-12-15

- **Fluxo:** [`ai-tool-activity-and-approval`](../../../docs/ux/flows/ai-panel/ai-tool-activity-and-approval.md)
- **Persona:** `skeptical`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Modo Ask + `#mock-tool app__create_file {…}`: cartão “Allow this tool to run?”, ferramenta, origem, argumentos JSON, Reject e Accept.
2. Enquanto espera a pessoa, o passo diz “Running scratch/ideas.md” e a linha de status “Rehearsing a dramatic pause.”
3. Accept: arquivo criado no disco, árvore atualizada, passo “Ran scratch/ideas.md”.
4. Reject: nada é criado no disco, mas o histórico mostra “Ran scratch/denied.md” com uma árvore listando `denied.md`.
5. O nome cru da ferramenta (`app__create_file`) aparece no cartão e no resumo.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | high | 4 | Chamada recusada aparece como executada (a UI não lê o resultado `{ rejected: true }` de `withApproval`). Vale para provedores reais. | Estado “recusada” sem prévia de sucesso. Corrigido neste PR, com teste de regressão. |
| 2 | medium | 2 | Esperar aprovação parece trabalho do modelo. | Rótulo de espera explícito (“Waiting for your approval”). |
| 3 | low | 5 | Nome técnico da ferramenta exposto. | Mostrar um nome legível. |

## Telas-chave

- Passo “Ran scratch/denied.md” após Reject (captura local, não versionada)
