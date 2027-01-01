---
id: move-in-tree
name: Mover arquivos e pastas na árvore
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Pasta descartável aberta como workspace, com arquivos e pastas no topo dela
walkable: yes
coverage:
  - `tests/e2e/tauri/move-in-tree.e2e.ts`
  - `packages/ui/src/components/file-tree.vtest.tsx:1017`
  - `packages/ui/src/components/file-tree.vtest.tsx:3937`
  - `packages/ui/src/components/file-tree.vtest.tsx:1039`
  - `packages/ui/src/components/file-tree.vtest.tsx:2538`
  - `packages/ui/src/components/file-tree.vtest.tsx:3316`
  - `packages/ui/src/components/file-tree.vtest.tsx:3566`
  - `apps/desktop/src/lib/folder.test.ts:404`
  - `apps/desktop/src/lib/folder.test.ts:502`
files:
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/components/drawing-files.ts
start: workspace
steps:
  - 1 packages/ui/src/components/file-tree-item.tsx#doPaste
  - 2 packages/ui/src/components/file-tree.tsx#handleProviderDragEnd
  - 3 packages/ui/src/components/file-tree-item.tsx#doPaste
  - 4 packages/ui/src/components/file-tree-item.tsx#doPaste
  - 5 packages/ui/src/components/file-tree.tsx#handleProviderDragEnd
---

## Objetivo do usuário
Mover um arquivo ou uma pasta para outra pasta do mesmo workspace, sem perder o que estava escrito.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No menu ⋯ de um arquivo, **clicar em "Cut"** → a linha fica marcada, o arquivo continua no lugar. No menu ⋯ da pasta de destino (o menu do cabeçalho mostra `Ctrl+V`) **clicar em "Paste"** → o arquivo aparece só na pasta de destino, com os mesmos bytes. Repetir com uma **pasta** → ela aparece só dentro dela, intacta.
2. Variação: **arrastar um arquivo sobre uma pasta** → ele aparece só dentro dela, com os mesmos bytes. **Arrastar uma pasta sobre outra** → ela aparece só dentro da pasta de destino, intacta.
3. Variação: com um **documento aberto em "Edit" com texto não salvo**, **mover o arquivo com "Cut" e Ctrl+V na pasta** → a aba continua com o mesmo texto, os salvamentos seguintes gravam no lugar novo e o arquivo antigo não volta. O mesmo com a **pasta do documento** movida.
4. Variação: **mover um arquivo para uma pasta com arquivo de mesmo nome**, e **uma pasta para outra com pasta de mesmo nome** → os bytes dos dois continuam e uma mensagem diz que o nome já existe ali; a entrada continua cortada.
5. Variação: com uma **pasta cortada**, o menu da **própria pasta** e o de uma **dentro dela** não oferecem "Paste"; **arrastá-la sobre si mesma ou sobre uma dentro dela** → nada muda, e nenhuma das duas fica marcada como destino.

## Resultado esperado
O lugar novo tem os bytes exatos, o lugar antigo some e a árvore mostra a entrada uma única vez. Um movimento recusado não perde nenhum dos dois lados e avisa a pessoa.
