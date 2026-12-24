---
id: open-file-from-tree
name: Abrir e alternar entre arquivos
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/file-tree.vtest.tsx:87`
  - `packages/ui/src/components/file-tree.vtest.tsx:102`
  - `packages/ui/src/components/file-tree.vtest.tsx:122`
  - `packages/ui/src/components/file-tree.vtest.tsx:182`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:52`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:69`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:91`
---

## Objetivo do usuário
Ler vários documentos num mesmo workspace.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar em `guide.adoc`** → prévia AsciiDoc com o conteúdo incluído de `partials/intro.adoc`.
2. **Clicar em `notes.md`** → nova aba ativa com a prévia em Markdown.
3. **Clicar no chevron de uma pasta** (e não na linha) → a pasta expande; clicar só na linha não expande.
4. **Digitar em "Filter files…"** → a árvore filtra os arquivos; **clicar em "Clear filter"** → a árvore inteira volta.
5. Variação: **alternar com `Ctrl+Tab` / `Ctrl+Shift+Tab`** → a aba ativa avança ou volta.
6. Variação: **dar um duplo clique em um arquivo e, logo em seguida, clicar em outros, sem esperar** → o último arquivo clicado mostra o próprio conteúdo, com os botões "Edit", "Edit & Preview" e "Preview" habilitados.
7. Variação: **abrir outra pasta enquanto um arquivo ainda carrega** → o arquivo termina de carregar na própria aba, e a pasta aberta fica selecionada.

## Resultado esperado
Cada arquivo renderiza na sua aba, mesmo quando vários são abertos em sequência rápida; o filtro estreita e restaura a árvore.
