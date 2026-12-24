---
id: close-and-reopen-tab
name: Fechar e reabrir uma aba
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Dois arquivos abertos em abas
walkable: yes
coverage:
  - `packages/ui/src/components/tab-bar.vtest.tsx:33`
  - `packages/ui/src/components/tab-bar.vtest.tsx:128`
  - `packages/ui/src/components/tab-bar.vtest.tsx:244`
  - `packages/core/src/tabs.test.ts`
  - `tests/e2e/tauri/bugbash/middle-click-closes-own-pane.e2e.ts`
files:
  - packages/ui/src/components/tab-bar.tsx
  - packages/ui/src/components/confirm-dialog.tsx
  - packages/ui/src/composables/create-tab-store.ts
  - apps/desktop/src/lib/tab-actions.ts
  - apps/desktop/src/lib/close-unsaved-tabs.ts
  - apps/desktop/src/lib/scratch.ts
  - packages/core/src/tabs.ts
---

## Objetivo do usuário
Desafogar as abas sem perder o lugar.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar no × da aba** ("Close Tab"), **clicar com o botão do meio na aba** ou pressionar `Ctrl+W` → a aba fecha; com alterações não salvas, o aplicativo pergunta antes.
2. **Pressionar `Ctrl+Shift+T`** → a aba fechada é restaurada.
3. No menu de contexto da aba, **clicar em "Close Others"**, **"Close to the Right"** ou **"Close All"** → as abas correspondentes fecham.
4. **Clicar no +** ("New Tab") → abre uma aba rascunho (scratch).
5. Variação: fechar a última aba devolve o painel para "Select a file".

## Resultado esperado
A faixa de abas corresponde a cada ação; reabrir restaura a aba fechada.
