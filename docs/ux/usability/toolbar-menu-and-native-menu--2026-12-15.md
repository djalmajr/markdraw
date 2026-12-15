# toolbar-menu-and-native-menu — percurso de 2026-12-15

- **Fluxo:** [`toolbar-menu-and-native-menu`](../../../docs/ux/flows/app-menu-and-window/toolbar-menu-and-native-menu.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Menu: Open Folder, Open Recent ▸, Window ▸, Settings Ctrl+,, Export PDF, Check for updates.
2. Com o submenu aberto por hover, cliques sintéticos fora não fecharam o menu (2/2); Esc fecha. Não confirmado com cliques reais.

## Achados (por prioridade)

Nenhum.

## Telas-chave

- Sem captura relevante.
