# close-and-reopen-tab — percurso de 2026-12-15

- **Fluxo:** [`close-and-reopen-tab`](../../../docs/ux/flows/files-and-tabs/close-and-reopen-tab.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Menu da aba: Open in Split Pane, Close, Close Others, Close to the Right, Close All. Close All volta para “Select a file”. OK.
2. Ctrl+W fecha a aba; Ctrl+Shift+T reabre a última fechada (fixa, no fim). OK.
3. Após o defeito de aba duplicada, chegaram a existir duas abas de pré-visualização ao mesmo tempo.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 3 | Duas abas de pré-visualização ao mesmo tempo (mesma família do defeito de duplo clique). | Corrigido neste PR junto com o duplo clique (no máximo uma aba de pré-visualização). |

## Telas-chave

- Menu de contexto da aba (captura local, não versionada)
