---
id: create-rename-delete-in-tree
name: Gerenciar arquivos na árvore
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Cópia descartável de `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/file-tree.vtest.tsx:230`
  - `packages/ui/src/components/file-tree.vtest.tsx:258`
  - `tests/e2e/tauri/golden-path.e2e.ts:103`
  - `tests/e2e/tauri/rename-same-name-in-two-folders.e2e.ts:106`
  - `tests/e2e/tauri/create-with-hidden-sidebar.e2e.ts:95`
  - `packages/ui/src/components/create-entry-place.vtest.tsx:132`
files:
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - packages/ui/src/components/create-row.tsx
  - packages/ui/src/components/confirm-dialog.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/lib/fs-paths.ts
---

## Objetivo do usuário
Criar e organizar arquivos sem sair do aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No menu de ações do workspace ("Workspace actions"), **clicar em "New File"** → campo inline com o placeholder "name.md"; **digitar `idea.md` e pressionar Enter** → o arquivo é criado e aberto.
2. No menu ⋯ da linha, **clicar em "Rename"** → renomeação inline do arquivo.
3. No menu da linha, **clicar em "Move to Trash"** → após confirmar, a entrada sai da árvore.
4. **Clicar em "New Folder"** → cria uma pasta pelo mesmo campo inline.
5. Variação: **`Ctrl+N` cria arquivo e `Ctrl+Shift+N` cria pasta**; nome vazio ou com `../` é recusado; **Esc cancela** a criação inline.
6. Variação: com **duas pastas abertas que têm um arquivo de mesmo nome**, selecionar o da segunda pasta e **pressionar `F2`** → só essa linha entra em edição; **digitar o novo nome e pressionar Enter** → só o arquivo da segunda pasta muda na árvore e em disco.
7. Variação: com **um documento aberto**, uma **pasta** ou um **arquivo que não está aberto** também pode ser renomeado, por `F2` ou pelo menu → a linha continua em edição até o Enter e o documento aberto continua aberto. Durante a edição, `Ctrl+Tab` não troca de aba; um clique fora da linha confirma o nome digitado, e Esc cancela.
8. Variação: com a **barra lateral oculta**, `Ctrl+N`, `Ctrl+Shift+N` ou os comandos "New File" e "New Folder" da paleta → a barra lateral aparece e o campo de nome abre com o foco, com as pastas acima dele abertas. A barra continua visível depois do Enter ou do Esc. Um filtro digitado na árvore continua valendo, e a pasta do campo aparece enquanto ele está aberto.

## Resultado esperado
Criação, renomeação e lixeira refletem na árvore e em disco.
