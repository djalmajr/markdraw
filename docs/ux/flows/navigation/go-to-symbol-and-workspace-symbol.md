---
id: go-to-symbol-and-workspace-symbol
name: Ir para um título
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `notes.md` aberto
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:237`
  - `packages/ui/src/components/symbol-palette.vtest.tsx`
files:
  - packages/ui/src/components/symbol-palette.tsx
  - packages/ui/src/components/workspace-symbol-palette.tsx
  - packages/ui/src/components/palette.tsx
  - packages/core/src/headings.ts
  - packages/core/src/workspace-symbols.ts
start: workspace
steps:
  - 1 packages/ui/src/components/symbol-palette.tsx#Row
  - 2 packages/ui/src/components/app-shell.tsx#pane.setScrollToLine?.(heading.line);
  - 3 packages/ui/src/components/workspace-symbol-palette.tsx#Row
  - 4 packages/ui/src/components/app-shell.tsx#s.setPendingHeadingText(symbol.heading.text);
---

## Objetivo do usuário
Chegar rápido a uma seção num documento ou workspace longo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+Shift+O`** ("Type a heading…") → os títulos do arquivo ativo aparecem.
2. **Digitar parte de um título e pressionar Enter** → editor e prévia rolam até esse título.
3. **Pressionar `Ctrl+Alt+O`** ("Type a heading or file…") → a lista passa a cobrir todo o workspace.
4. **Escolher um símbolo de outro arquivo** → o arquivo abre já rolado até o título.
5. Variação: arquivo sem títulos mostra "No headings in this document".

## Resultado esperado
A vista salta para o título escolhido, no arquivo atual ou em outro arquivo do workspace.

Um documento de pasta que a árvore não lê (por exemplo, uma ignorada pelo git) entra na lista do workspace enquanto uma aba o tiver aberto.
