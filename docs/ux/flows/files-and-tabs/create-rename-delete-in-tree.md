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

## Resultado esperado
Criação, renomeação e lixeira refletem na árvore e em disco. A cobertura existente prova os menus, mas nenhuma spec e2e cria arquivos pela interface.
