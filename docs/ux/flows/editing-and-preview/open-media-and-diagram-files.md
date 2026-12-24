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
files:
  - packages/ui/src/components/media-viewer.tsx
  - packages/ui/src/components/html-preview.tsx
  - packages/ui/src/components/zoom-controls.tsx
  - packages/ui/src/composables/create-pan-zoom.ts
  - apps/desktop/src/components/excalidraw-frame.tsx
  - apps/desktop/src/lib/media-asset.ts
---

## Objetivo do usuário
Conferir os recursos que moram ao lado das notas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Abrir `media/sample.png`** → o visualizador de mídia mostra a imagem.
2. **Abrir `media/sample.pdf`** → o visualizador de PDF embutido mostra o documento.
3. **Abrir `diagramas/arquitetura/sketch.excalidraw`** → o editor Excalidraw embutido abre o diagrama.
4. **Abrir um arquivo `.html`** → o código-fonte editável aparece ao lado da prévia isolada ao vivo.
5. Variação: arquivo binário corrompido ou não suportado mostra o aviso de formato não suportado.

## Resultado esperado
Cada tipo abre no seu visualizador; as abas Edit e Preview ficam desativadas onde o formato não suporta edição.
