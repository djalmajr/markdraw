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
  - `tests/e2e/tauri/reopened-tab-keeps-its-place.e2e.ts`
  - `tests/e2e/tauri/save-draft-of-the-other-pane.e2e.ts`
  - `tests/e2e/tauri/hidden-file-tab-comes-back.e2e.ts`
  - `packages/ui/src/composables/create-pane-store.test.ts`
  - `packages/ui/src/composables/create-tab-store.test.ts`
  - `packages/ui/src/composables/create-tab-store.vtest.ts`
  - `tests/e2e/tauri/bugbash/close-duplicate-tab-orphans-pane.e2e.ts`
  - `tests/e2e/tauri/bugbash/duplicate-tab-bulk-close.e2e.ts`
  - `packages/ui/src/composables/desktop-tab-actions.vtest.ts`
  - `packages/ui/src/composables/desktop-draft-without-folder.vtest.ts`
  - `apps/desktop/src/lib/close-unsaved-tabs.test.ts`
files:
  - packages/ui/src/components/tab-bar.tsx
  - packages/ui/src/components/confirm-dialog.tsx
  - packages/ui/src/composables/create-pane-store.ts
  - packages/ui/src/composables/create-tab-store.ts
  - apps/desktop/src/lib/tab-actions.ts
  - apps/desktop/src/lib/close-unsaved-tabs.ts
  - apps/desktop/src/lib/scratch.ts
  - packages/core/src/tabs.ts
---

## Objetivo do usuário
Desafogar as abas sem perder o lugar.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar no × da aba** ("Close Tab"), **clicar com o botão do meio na aba** ou pressionar `Ctrl+W` → a aba fecha; com alterações não salvas, o aplicativo pergunta antes. Um desenho que o disco não aceitou também entra na pergunta: veja `editing-and-preview/open-media-and-diagram-files.md`, variação 9.
2. **Pressionar `Ctrl+Shift+T`** → a aba fechada é restaurada, como aba fixa e no mesmo lugar do texto em que estava, em "Edit" e em "Preview". Se o arquivo ficou mais curto no disco, ela abre no lugar mais próximo que ainda existe.
3. No menu de contexto da aba, **clicar em "Close Others"**, **"Close to the Right"** ou **"Close All"** → as abas correspondentes fecham, todas entram na lista do `Ctrl+Shift+T` (MRK-208), e **pressionar `Ctrl+Shift+T` uma vez por aba fechada** → elas voltam uma a uma, da mais recente para a mais antiga. Um rascunho volta com o texto, também o que foi descartado; a aba vazia do "+" não entra na lista. A lista guarda os últimos 50 fechamentos.
4. **Clicar no +** ("New Tab") → abre uma aba rascunho (scratch).
5. Variação: **com a tela dividida e o outro painel ativo, levar o foco ao × de um rascunho, pressionar Enter, escolher "Save" e dar um nome** → o arquivo salvo abre no painel onde o rascunho estava, que passa a ser o ativo. O rascunho salvo, por aqui ou com `Ctrl+S`, vira uma aba fixa: o próximo clique na árvore não toma o lugar dela. Salvo em uma subpasta de uma pasta já aberta, ele abre dentro dela. Se a pessoa for para outra aba antes de o arquivo salvo aparecer, o rascunho fecha do mesmo jeito e ela continua onde está. Com "Show All Files" ligado nas opções da árvore, como vem de fábrica, um arquivo de outro tipo (por exemplo, um `.txt`) abre no lugar do rascunho, como um clique na árvore. Se essa opção estiver desligada e o tipo não aparecer na árvore, ou se o arquivo estiver oculto nela, o rascunho continua na tela, um aviso diz onde o texto foi salvo e por que ele não aparece, e fechar o rascunho ou sair só pergunta de novo depois da próxima tecla. Se o arquivo salvo ou a pasta dele não puderem ser lidos, o rascunho continua na tela, sem aviso, e ainda conta como não salvo. O × de uma aba com texto não salvo aparece com o ponteiro na aba ou com o foco do teclado nele.
6. Variação: fechar a última aba devolve o painel para "Select a file".
7. Variação: **sair do app e abrir de novo** → as abas voltam no lugar, também a de um arquivo que a árvore não mostra (oculto ou ignorado). Cada uma volta no modo em que estava (Edit, Edit & Preview ou Preview), e fixa ou temporária como era. A de um arquivo que foi apagado nesse meio-tempo não fica, nem volta com `Ctrl+Shift+T`.

## Resultado esperado
A faixa de abas corresponde a cada ação; reabrir restaura a aba fechada no lugar em que ela estava.
