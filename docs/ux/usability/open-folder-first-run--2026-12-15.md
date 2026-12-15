# open-folder-first-run — percurso de 2026-12-15

- **Fluxo:** [`open-folder-first-run`](../../../docs/ux/flows/workspace/open-folder-first-run.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Tela inicial: área “Drop a folder/file here or click to open” e “Supports .adoc, .md, .html and .excalidraw files”. OK.
2. O seletor nativo de pastas não é dirigível pela bridge: a pasta foi aberta por `window.__DEV__.openFolder` (limitação do ambiente).
3. A árvore lista `diagramas/`, `media/`, `partials/`, `guide.adoc`, `notes.md`, `README.md`; o painel diz “Select a file / Choose an .adoc file from the sidebar to preview it.”
4. O painel de IA abre um “New chat” com modo **Build** e o seletor de modelo em “Select…”.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 4 | O modo padrão é Build, que executa ferramentas sem pedir aprovação; uma pessoa cética não percebe isso ao abrir a pasta. | Avaliar Ask como padrão ou mostrar a dica do modo no seletor. |
| 2 | low | 3 | A dica diz só “.adoc”, mas .md, .html, .excalidraw e mídia também abrem. | Texto genérico: “Choose a file from the sidebar to preview it.” |

## Telas-chave

- Tela inicial com a área de soltar (captura local, não versionada)
- Árvore após abrir a pasta (captura local, não versionada)
