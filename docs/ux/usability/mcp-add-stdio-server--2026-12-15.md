# mcp-add-stdio-server — percurso de 2026-12-15

- **Fluxo:** [`mcp-add-stdio-server`](../../../docs/ux/flows/mcp-and-settings-ai/mcp-add-stdio-server.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ✅ completável

## Percurso

1. MCP servers › New MCP Server: ID, Name (optional), Transport stdio, Command, Arguments (space-separated), Add server.
2. Com `node` e `apps/desktop/e2e/fixtures/mcp-echo-server.mjs`, o cartão “Echo test” aparece em CONNECTED, ponto verde, ferramentas `echo` e `add`, liga/desliga, editar e excluir.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 1 | Argumentos separados por espaço não aceitam caminho com espaço. | Aceitar aspas ou um argumento por linha. |

## Telas-chave

- Sem captura relevante.
