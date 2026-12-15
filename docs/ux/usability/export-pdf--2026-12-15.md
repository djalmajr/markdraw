# export-pdf — percurso de 2026-12-15

- **Fluxo:** [`export-pdf`](../../../docs/ux/flows/app-menu-and-window/export-pdf.md)
- **Persona:** `rushed`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ❌ bloqueado em “Export PDF”

## Percurso

1. Export PDF abre o diálogo nativo de salvar, que a bridge não dirige. Não percorrido.

## Achados (por prioridade)

Nenhum.

## Telas-chave

- Sem captura relevante.
