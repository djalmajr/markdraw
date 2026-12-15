# open-media-and-diagram-files — percurso de 2026-12-15

- **Fluxo:** [`open-media-and-diagram-files`](../../../docs/ux/flows/editing-and-preview/open-media-and-diagram-files.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. `sample.png`, `.avif`, `.bmp`, `.gif`, `.jpg`, `.svg`, `.webp` e `.ico` abrem no visualizador com zoom −/Fit/+. OK.
2. `sample.pdf` mostra “Unable to display sample.pdf”; console: `[MediaViewer] failed to load PDF: Unexpected server response (0) while retrieving PDF "blob:…"` (2/2).
3. `sketch.excalidraw` abre o Excalidraw embutido; a tela fica clara dentro do app escuro e o desenho começa cortado à direita.
4. Não há arquivo .html na fixture: passo não percorrido.

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | high | 2 | PDF não abre no WebKitGTK: `pdfjs.getDocument({ url: blob })` recebe status 0. | Carregar os bytes no thread principal e passar `{ data }`. Corrigido neste PR, com teste de regressão. |
| 2 | low | 3 | Excalidraw claro no tema escuro e sem ajuste ao conteúdo. | Seguir o tema do app e aplicar “zoom to fit” ao abrir. |
| 3 | low | 4 | Fixture sem .html. | Adicionar um .html à fixture de e2e. |

## Telas-chave

- “Unable to display sample.pdf” (captura local, não versionada)
- Excalidraw claro no tema escuro (captura local, não versionada)
