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
---

## Objetivo do usuário
Ler vários documentos num mesmo workspace.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar em `guide.adoc`** → prévia AsciiDoc com o conteúdo incluído de `partials/intro.adoc`.
2. **Clicar em `notes.md`** → nova aba ativa com a prévia em Markdown.
3. **Clicar no chevron de uma pasta** (e não na linha) → a pasta expande; clicar só na linha não expande.
4. **Digitar em "Filter files…"** → a árvore filtra os arquivos; **clicar em "Clear filter"** → a árvore inteira volta.
5. Variação: **alternar com `Ctrl+Tab` / `Ctrl+Shift+Tab`** → a aba ativa avança ou volta.

## Resultado esperado
Cada arquivo renderiza na sua aba; o filtro estreita e restaura a árvore.
