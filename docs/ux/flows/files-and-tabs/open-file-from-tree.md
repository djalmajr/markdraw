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
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:103`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:147`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:190`
  - `tests/e2e/tauri/close-workspace-unsaved-tabs.e2e.ts:445`
  - `packages/ui/src/composables/document-root.vtest.ts`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:186`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:315`
  - `tests/e2e/tauri/bugbash/expand-all.e2e.ts:55`
  - `tests/e2e/tauri/bugbash/tree-options-switches.e2e.ts:54`
files:
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - packages/ui/src/components/preview.tsx
  - packages/ui/src/composables/create-file-tree-expansion.ts
  - apps/desktop/src/lib/file-loader.ts
  - apps/desktop/src/lib/folder.ts
  - packages/core/src/markdown.ts
  - packages/core/src/asciidoc.ts
  - packages/core/src/converter.ts
  - packages/core/src/convert-worker.ts
  - packages/core/src/file-tree-prefs.ts
  - packages/core/src/file-type-visibility.ts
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
8. Variação: **com um documento ou desenho aberto, abrir outra pasta que tem um arquivo de mesmo nome e continuar editando** → a edição é salva na pasta do documento, o arquivo da outra pasta não muda, e a barra de status mostra a pasta do documento.
9. Variação: **fechar essa outra pasta pelo menu "Workspace actions" → "Close Workspace"** → o documento aberto continua na tela com o próprio texto, e a árvore volta a selecionar a pasta dele.
10. Variação: **com um arquivo aberto de cada pasta, clicar com o botão direito na área livre da árvore, escolher "Close All Workspaces", confirmar em "Close All" e pressionar `Ctrl+S` logo em seguida** → as pastas e as abas fecham, o painel fica vazio, e os dois arquivos continuam com o próprio texto no disco.
11. Variação: **escolher "Expand All" em "Workspace actions"** → todas as pastas desse workspace abrem, em todos os níveis, e só então o item vira "Collapse All"; as pastas dos outros workspaces não mudam. **Fechar uma pasta** → o item volta a "Expand All". **Escolher "Collapse All"** → todas fecham.
12. Variação: em **"Tree options", clicar no switch de uma opção** ("Show Hidden", "Show All Folders", "Show All Files", "Respect .gitignore") → a opção muda uma vez, igual ao clique no texto, e o menu continua aberto.

## Resultado esperado
Cada arquivo renderiza na sua aba, mesmo quando vários são abertos em sequência rápida, e pertence sempre à própria pasta, qualquer que seja a pasta selecionada na árvore; o filtro estreita e restaura a árvore.
