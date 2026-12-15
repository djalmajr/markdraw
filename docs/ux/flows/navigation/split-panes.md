---
id: split-panes
name: Trabalhar em dois painéis
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:371`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:418`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:463`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:509`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:570`
  - `packages/ui/src/components/pane-view.vtest.tsx`
  - `packages/ui/src/components/pane-splitter.vtest.tsx`
---

## Objetivo do usuário
Comparar ou editar dois arquivos lado a lado.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar em "Split editor"** (ou pressionar `Ctrl+\`) → o segundo painel aparece.
2. **Abrir outro arquivo no segundo painel** → cada painel tem abas e modos próprios.
3. **Pressionar `Ctrl+1` e `Ctrl+2`** → o foco alterna entre os painéis.
4. No menu da aba, **clicar em "Move to Other Pane"** → a aba se move para o outro painel.
5. **Pressionar `Ctrl+\` de novo** → o layout recolhe para um painel só.
6. Variação: arrastar a aba para o outro painel funciona; o layout persiste ao reabrir o aplicativo.

## Resultado esperado
Dois painéis independentes lado a lado, com foco alternável e layout persistido.
