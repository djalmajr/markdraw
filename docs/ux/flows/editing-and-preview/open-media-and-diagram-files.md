---
id: open-media-and-diagram-files
name: Ver imagens, PDF, Excalidraw e HTML
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/preview.vtest.tsx:142`
  - `apps/desktop/src/lib/media-asset.test.ts`
  - `packages/ui/src/components/preview-media-notice.vtest.tsx`
  - `tests/e2e/tauri/document-with-media.e2e.ts`
  - `tests/e2e/tauri/save-leaves-media.e2e.ts`
  - `tests/e2e/tauri/unreadable-drawing.e2e.ts`
  - `packages/ui/src/composables/desktop-drawing-files.vtest.ts`
files:
  - packages/ui/src/components/media-viewer.tsx
  - packages/ui/src/components/html-preview.tsx
  - packages/ui/src/components/zoom-controls.tsx
  - packages/ui/src/composables/create-pan-zoom.ts
  - apps/desktop/src/components/excalidraw-frame.tsx
  - apps/desktop/src/components/drawing-files.ts
  - apps/desktop/src/lib/media-asset.ts
  - packages/ui/src/lib/media-notice.ts
  - packages/ui/src/components/preview.tsx
---

## Objetivo do usuário
Conferir os recursos que moram ao lado das notas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Abrir `media/sample.png`** → o visualizador de mídia mostra a imagem.
2. **Abrir `media/sample.pdf`** → o visualizador de PDF embutido mostra o documento.
3. **Abrir `diagramas/arquitetura/sketch.excalidraw`** → o editor Excalidraw embutido abre o diagrama.
4. **Abrir um arquivo `.html`** → o código-fonte editável aparece ao lado da prévia isolada ao vivo. Uma página com vídeo, ou cujo script toca um som, não derruba o app no Linux sem os plugins de mídia: o som não toca e o resto da página segue.
5. **Abrir um documento AsciiDoc ou Markdown com áudio ou vídeo** → o documento inteiro aparece e o app continua respondendo. No Linux sem os plugins de mídia do GStreamer, um aviso ocupa o lugar do áudio ou do vídeo e diz qual pacote instalar (no AppImage, que não usa os plugins do sistema, o aviso diz só que essa versão não reproduz mídia); nos outros casos, o player aparece sem aviso. Ao recarregar a janela com essa aba aberta, a aba volta e o app continua respondendo.
6. Variação: arquivo binário corrompido ou não suportado mostra o aviso de formato não suportado.
7. Variação: **com uma imagem, um PDF ou um desenho aberto, pressionar `Ctrl+S`** (na paleta de comandos: "Save") → nada muda na tela, e o arquivo continua no disco como estava. O desenho se salva sozinho logo depois de cada alteração, e `Ctrl+S` logo após desenhar mantém o que foi desenhado.
8. Variação: **abrir um `.excalidraw` que não pode ser lido ou cujo conteúdo não é um desenho** → um aviso ocupa o lugar do editor, com o motivo, e o arquivo continua no disco como estava. Depois de corrigido, o arquivo abre ao ser aberto de novo. Um `.excalidraw` vazio não é erro: abre como desenho em branco.
9. Variação: **desenhar e, logo em seguida, renomear ou mover o arquivo pela árvore, ou fechar a janela com a opção de sair do app ao fechar** → fica um só arquivo, com o último traço. Um desenho apagado pela árvore não volta.

## Resultado esperado
Cada tipo abre no seu visualizador; as abas Edit e Preview ficam desativadas onde o formato não suporta edição.
