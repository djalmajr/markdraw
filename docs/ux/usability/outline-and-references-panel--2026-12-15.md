# outline-and-references-panel — percurso de 2026-12-15

- **Fluxo:** [`outline-and-references-panel`](../../../docs/ux/flows/navigation/outline-and-references-panel.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. O botão da barra “Toggle table of contents” mostra e esconde o painel direito, que hospeda o chat de IA; nenhum sumário apareceu.
2. O painel de referências não foi percorrido.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 1 | O rótulo acessível diz “table of contents”, mas o efeito é esconder o painel do chat. | Alinhar o rótulo ao efeito, ou mostrar o sumário nesse painel. |

## Telas-chave

- Sem captura relevante.
