# find-in-files — percurso de 2026-12-15

- **Fluxo:** [`find-in-files`](../../../docs/ux/flows/navigation/find-in-files.md)
- **Persona:** `skeptical`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Ctrl+Shift+F “Search in files…”, “harness”: “3 matches in 3 files”, agrupado por arquivo com número de linha, opção Case sensitive.
2. Clicar no resultado de `notes.md` abre o arquivo, mas no modo Preview a linha encontrada não é rolada nem destacada.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 2 | Sem destaque da ocorrência ao abrir em Preview. | Rolar até o bloco e destacá-lo na pré-visualização. |

## Telas-chave

- Sem captura relevante.
