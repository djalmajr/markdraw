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
  - `packages/ui/src/composables/desktop-tab-actions.vtest.ts`
  - `tests/e2e/tauri/bugbash/middle-click-closes-own-pane.e2e.ts`
  - `tests/e2e/tauri/bugbash/split-tab-click-wrong-pane.e2e.ts`
  - `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`
  - `packages/ui/src/composables/collapse-editor.vtest.tsx`
  - `tests/e2e/tauri/collapse-split-keeps-text.e2e.ts`
  - `packages/ui/src/composables/collapse-while-loading.vtest.ts`
  - `packages/ui/src/composables/desktop-draft-without-folder.vtest.ts`
  - `packages/ui/src/composables/desktop-drawing-panes.vtest.ts`
  - `tests/e2e/tauri/draft-without-a-folder.e2e.ts`
  - `packages/ui/src/components/desktop-open-document.vtest.tsx`
  - `packages/ui/src/components/desktop-split-opens-document.vtest.tsx`
  - `packages/ui/src/components/app-shell-split-opens-document.vtest.tsx`
  - `tests/e2e/tauri/bugbash/split-editor-empty-pane.e2e.ts`
  - `tests/e2e/tauri/split-typing-after-focus-shortcut.e2e.ts`
  - `tests/e2e/tauri/bugbash/split-find-bars-open-in-both-panes.e2e.ts`
  - `packages/ui/src/components/pane-view-find-two-panes.vtest.tsx`
files:
  - packages/ui/src/components/app-shell.tsx
  - packages/ui/src/components/pane-splitter.tsx
  - packages/ui/src/components/pane-focus.ts
  - packages/ui/src/components/palette-focus.tsx
  - packages/ui/src/components/image-lightbox.tsx
  - packages/ui/src/components/diagram-viewer.tsx
  - packages/ui/src/components/tab-bar.tsx
  - packages/ui/src/composables/create-pane-manager.ts
  - packages/ui/src/composables/create-tab-store.ts
  - packages/ui/src/composables/create-editor-history-store.ts
  - apps/desktop/src/lib/tab-actions.ts
  - apps/desktop/src/lib/file-loader.ts
  - apps/desktop/src/lib/close-unsaved-tabs.ts
  - apps/desktop/src/lib/window-close.ts
  - apps/desktop/src/lib/quit.ts
---

## Objetivo do usuário
Comparar ou editar dois arquivos lado a lado.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar em "Split editor"** (ou pressionar `Ctrl+\`, ou escolher "Split Editor" na paleta) → o segundo painel aparece e abre nele o documento que o painel em uso mostrava, como um clique na árvore o abriria ali (MRK-207): com o mesmo texto, no mesmo modo de visualização e no mesmo lugar de leitura. O que estava digitado e ainda não tinha ido para o disco é salvo antes da cópia abrir; um arquivo que o disco não aceita abre com o texto do disco, e o painel de origem continua avisando disso. Um arquivo com imagem, PDF ou desenho também se copia: o desenho mostra nos dois painéis a mesma tela, e um traço dado em um deles aparece nos dois. O painel novo fica ativo e recebe o próximo clique da árvore. A cópia é o lugar de pré-visualização daquele painel: um clique simples em outro arquivo toma o lugar dela, e o que for fixado ou editado fica. Com um rascunho (ainda sem arquivo), uma aba vazia ou um documento ainda não lido no painel em uso, o painel novo aparece vazio, com "Select a file".
2. **Abrir outro arquivo no segundo painel** → cada painel tem abas e modos próprios.
3. **Pressionar `Ctrl+1` e `Ctrl+2`** (ou escolher "Focus First Pane" e "Focus Second Pane" na paleta) → o painel fica ativo e o teclado vai para o documento dele: em "Edit" e "Edit & Preview", o que se digita em seguida entra nesse documento; em "Preview", o foco fica na prévia, e nunca no editor escondido. Vale também com o foco na árvore, no chat ou em um campo de busca. Um painel vazio, ou com imagem, PDF, desenho ou página HTML, recebe o foco no próprio painel. Se o documento ainda carrega, o editor recebe o teclado quando o texto chega, a não ser que a pessoa já tenha ido para outro lugar. Com uma paleta, "Settings" ou o visualizador de imagem ou de diagrama aberto, o teclado continua ali e vai para o painel escolhido quando ele fecha, também quando a pessoa escolhe um comando na paleta, a não ser que o próprio comando leve o foco para outro lugar. Um menu aberto fecha, e o painel recebe o teclado.
4. No menu da aba, **clicar em "Move to Other Pane"** → a aba se move para o outro painel, com o texto, o modo e as edições que dá para desfazer. Um rascunho, ainda sem arquivo, também se move, com os traços, no caso de um desenho: ele nunca está nos dois painéis. Se o outro painel já tem o arquivo, não aparece uma segunda aba dele: a que está lá vai para a tela. Se só uma das duas tinha edição não salva, o texto dela fica; se as duas tinham edições diferentes, ficam as duas abas.
5. **Pressionar `Ctrl+\` de novo** → o layout recolhe para um painel só; as abas do painel que fechou passam para o que ficou. Se o primeiro painel não mostrava documento, ele passa a mostrar o que estava no segundo. O botão "Split editor" e o comando "Split Editor" da paleta fazem o mesmo que a tecla. **Clicar em uma delas** → o editor mostra o texto que ela tinha, inclusive o de um rascunho ou de uma edição ainda não salva; digitar só acrescenta a esse texto, e desfazer volta apenas pelas edições daquele documento.
6. Variação: com o foco em um painel, **clicar com o botão do meio na aba do outro painel** → a aba fecha no painel dela, mesmo quando o mesmo arquivo está aberto nos dois; o painel clicado passa a ser o ativo.
7. Variação: com o foco em um painel, **clicar uma vez em uma aba do outro painel** (ou focar a aba e pressionar `Enter` ou `Espaço`) → o primeiro clique basta: o documento dela aparece no painel dela, que passa a ser o ativo; o painel que perdeu o foco fica como estava, com o documento, o texto ainda não salvo, o cursor e a rolagem, mesmo quando o mesmo arquivo está aberto nos dois. Se a aba já estava na tela, o painel dela só passa a ser o ativo.
8. Variação: com o foco em um painel, **clicar em "+" (New Tab) no outro painel**, mesmo vazio → a aba nova abre no painel do "+" clicado, que passa a ser o ativo.
9. Variação: arrastar a aba para o outro painel funciona; o layout persiste ao reabrir o aplicativo.
10. Variação: com um rascunho com texto em um painel e o foco no outro, **fechar a janela** com a preferência "Quit app" → o aplicativo pergunta antes de sair; **clicar em "Cancel"** → ele continua aberto, com os dois painéis e o texto do rascunho. Sem rascunho, o texto digitado logo antes em qualquer um dos painéis é escrito no disco antes de sair. Se o mesmo arquivo tem edições diferentes não salvas nos dois painéis, o último texto digitado é escrito, e o aplicativo pergunta antes de descartar o do outro painel, com o nome do arquivo.
11. Variação: com uma edição não salva de um arquivo em um painel, **abrir o mesmo arquivo no outro painel e recolher o layout antes de a leitura terminar** → fica uma aba só, com o texto editado e ainda marcada como não salva; o fim da leitura, ou uma falha dela, não muda esse texto, e o próximo salvamento o grava. Sem edição em nenhum dos painéis, a aba mostra o texto do disco.
12. Variação: com um rascunho em um dos painéis, **fechar a única pasta aberta** ("Close Workspace" ou "Close All Workspaces") → o rascunho continua na tela, no painel dele, com a aba e o texto; digitar, salvar (`Ctrl+S`), fechar a aba e sair funcionam como antes. O outro painel mostra a tela inicial quando fica sem documento; se o painel sem documento é o segundo, ele some até uma pasta abrir de novo. **Pressionar `Ctrl+\` ou clicar em "Split editor"**, que aparece enquanto há dois painéis na tela, com o rascunho no segundo painel e nenhuma pasta aberta → o layout recolhe e o rascunho passa para o painel que ficou.
13. Variação: com dois painéis na tela, **pressionar `Ctrl+F` em um deles** (ou clicar em "Find in editor" / "Find in preview" do painel) → a barra de busca abre só no painel que a pediu, e o termo, os resultados, `Enter` e `Esc` são só daquela barra: o outro painel nem abre, nem fecha, nem avança resultado com o que se faz neste (MRK-73).

## Resultado esperado
Dois painéis independentes lado a lado, com foco alternável e layout persistido. Recolher o layout não perde abas nem texto.
