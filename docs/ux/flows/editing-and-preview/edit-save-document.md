---
id: edit-save-document
name: Editar e salvar um documento
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `notes.md` aberto no modo Edit
walkable: yes
coverage:
  - `packages/ui/src/components/editor.vtest.tsx:59`
  - `packages/ui/src/components/editor.vtest.tsx:66`
  - `packages/ui/src/components/editor.vtest.tsx:101`
  - `packages/ui/src/components/pane-notice.vtest.tsx:314`
  - `packages/ui/src/components/pane-notice.vtest.tsx:2544`
  - `packages/ui/src/components/pane-notice.vtest.tsx:3452`
  - `packages/ui/src/components/pane-notice.vtest.tsx:4138`
  - `packages/ui/src/components/pane-notice.vtest.tsx:4719`
  - `tests/e2e/tauri/save-failure-notice.e2e.ts:76`
  - `tests/e2e/tauri/changed-on-disk.e2e.ts:82`
  - `tests/e2e/tauri/autosave-wherever-the-person-goes.e2e.ts`
  - `tests/e2e/tauri/typing-after-the-trash.e2e.ts`
  - `tests/e2e/tauri/keyboard-stays-out-of-the-editor.e2e.ts`
  - `tests/e2e/tauri/newest-text-of-two-panes.e2e.ts`
  - `packages/ui/src/composables/desktop-draft-without-folder.vtest.ts`
  - `tests/e2e/tauri/unsaved-after-folder-close.e2e.ts`
  - `tests/e2e/tauri/windows-keys-load-nothing-again.e2e.ts`
  - `packages/ui/src/components/app-shell-status-bar.vtest.tsx`
  - `tests/e2e/tauri/bugbash/empty-document-empties-preview.e2e.ts`
  - `tests/e2e/tauri/bugbash/html-word-counter-after-undo.e2e.ts`
  - `tests/e2e/tauri/bugbash/word-counter-includes-toc.e2e.ts`
files:
  - packages/ui/src/components/editor.tsx
  - packages/ui/src/components/editor-toolbar.tsx
  - packages/ui/src/components/toolbar.tsx
  - packages/ui/src/components/pane-notice.tsx
  - packages/ui/src/composables/create-editor-history-store.ts
  - apps/desktop/src/lib/file-autosave.ts
  - apps/desktop/src/lib/external-reload.ts
  - apps/desktop/src/lib/file-line-ends.ts
  - apps/desktop/src/lib/file-on-disk.ts
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/lib/last-writes.ts
  - apps/desktop/src/lib/open-questions.ts
  - apps/desktop/src/lib/save-failure.ts
---

## Objetivo do usuário
Corrigir um trecho de uma nota e manter a correção.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar no editor e digitar uma alteração** → o documento fica com alterações não salvas.
2. **Pressionar `Ctrl+S`** (na paleta de comandos: "Save") → o arquivo é salvo.
3. **Alternar a barra de ferramentas para "Preview"** → o texto salvo aparece renderizado.
4. Na barra do editor, **clicar em "Undo" e "Redo"** → a edição volta e é reaplicada. Com o arquivo nos dois painéis, cada painel desfaz o que foi escrito nele. Com o cursor no fim de uma linha quebrada, **clicar no campo do chat ou ir para o outro painel** → o teclado fica lá, e o documento não recebe o que é digitado.
5. Variação: alternar de modo com edição não salva mantém o conteúdo no editor.
6. Variação: o arquivo não pode ser gravado (arquivo e pasta sem permissão de escrita, disco cheio, unidade que sumiu). **Digitar e esperar o salvamento automático** → uma faixa acima do texto diz o nome do arquivo, o motivo e que o texto continua ali, com "Try again" e "Save a copy…". Ela fica enquanto o documento não for salvo, não pisca nem tira o foco a cada tentativa. Com o documento nos dois painéis, cada aba fala só do próprio texto: aquela cujo texto já está no disco não mostra a faixa, e os botões salvam sempre o texto da aba em que foram clicados, também com duas abas do mesmo documento em um painel.
   - **Devolver a permissão e clicar em "Try again"** → o texto vai para o disco, a faixa some e o foco volta ao texto.
   - **Clicar em "Save a copy…" e escolher outro lugar** → a cópia é gravada; o documento aberto continua sem salvar e a faixa continua.
   - **Renomear, mover, excluir ou fechar o documento com o diálogo de "Save a copy…" aberto e então escolher o lugar** → o texto vai para o lugar escolhido, ou uma mensagem diz por que não foi.
   - Conhecido: ao sair, se um arquivo não puder ser gravado, a pergunta de saída o nomeia. Depois de "Cancel", a faixa só aparece na próxima edição ou no próximo `Ctrl+S`; até lá, só o ponto de não salvo na aba indica isso. Quando a causa é um arquivo mudado por outro programa, a faixa já está lá depois de "Cancel".
7. Variação: outro programa muda o arquivo enquanto a aba tem texto não salvo. **Digitar e mudar o arquivo por fora** → nada é gravado, e a faixa aparece logo, sem precisar digitar de novo, com "Keep my text", "Use the one on disk" e "Save a copy…". O mesmo vale para o salvamento automático, `Ctrl+S`, "Save and close", o fechamento da pasta e a saída.
   - **Clicar em "Keep my text"** → o texto da aba vai para o disco, também se o arquivo mudou outra vez, e a aba volta a salvar sozinha.
   - **Clicar em "Use the one on disk"** → o editor mostra o texto do disco, sem o ponto de não salvo. `Ctrl+Z` traz de volta o texto que estava ali, como não salvo.
   - Com o arquivo nos dois painéis, uma escolha resolve os dois. Se ela descartar o texto de uma aba que não está à vista, o app pergunta antes.
   - **Por fora, devolver o último texto salvo, ou gravar o mesmo texto da aba** → a faixa some sozinha.
   - Os desenhos (`.excalidraw`) seguem a mesma regra: veja `open-media-and-diagram-files`. Um arquivo excluído por fora é criado de novo pelo próximo salvamento, se a aba ainda o mostra.
8. Variação: um arquivo com fins de linha do Windows (`\r\n`). **Mudar uma letra e salvar** → só aquela linha muda no disco. Desfazer tudo tira o ponto de não salvo.
9. Variação: **digitar e, antes de um segundo, clicar no outro painel, trocar de aba, abrir outro arquivo ou ir para "Preview"** → o texto é salvo no tempo normal, no arquivo dele, e o ponto de não salvo some da aba dele. O painel em segundo plano segue a mesma regra do item 7: não grava por cima de uma mudança feita por fora, e a faixa espera ali.
   - Com o mesmo arquivo nos dois painéis e um texto diferente em cada um, só o último em que a pessoa digitou é salvo sozinho. Clicar no outro painel, trocar de aba ou ir para "Preview" não é digitar: nunca faz o texto mais antigo ser gravado. Quando o mais novo é salvo, a faixa do item 7 aparece no outro, e a pessoa escolhe. Digitar de novo no mais antigo depois disso também não grava por cima: a faixa fica. `Ctrl+S` antes de qualquer um ser salvo grava o texto daquele painel, porque é um pedido; o texto não salvo do outro continua na tela dele, com a faixa. Depois que o mais novo foi salvo, `Ctrl+S` no mais antigo não grava: a faixa aparece na hora. "Save and close" e a saída também não gravam por cima dele. Ao sair com os dois textos ainda não salvos, o app grava o último em que a pessoa digitou, também se ela está no outro painel, e a pergunta fala do que ficou. Um painel que já mostra a faixa não segura o outro: dá para juntar os dois textos à mão, alternando entre eles, e o texto do painel sem a faixa continua a ser salvo. O mesmo vale para duas abas de um painel. Se o texto mais novo é desfeito ou descartado, o outro é salvo sozinho. Uma cópia sem edições, só mais antiga, não segura nada.
   - **Fechar a aba, várias abas ou a pasta, ou sair, com o texto ainda não salvo** → enquanto a pergunta está aberta, nada é gravado. "Discard" nunca grava; depois de "Cancel" o texto volta a ter um segundo; "Save and close" grava uma vez.
10. Variação: **mover o arquivo para a lixeira na árvore antes de o texto ser salvo, e continuar a digitar nele** → a aba com o texto não salvo fica, em qualquer painel, e o arquivo não volta sozinho. Uma aba sem nada a salvar fecha. Uma faixa diz que ele foi para a lixeira e que o que a pessoa digita não está sendo salvo, com "Save it again" e "Save a copy…".
   - **Clicar em "Save it again"** → o arquivo é criado de novo no lugar, com o texto da tela, a faixa some e a aba volta a salvar sozinha.
   - **Devolver o arquivo da lixeira** → a faixa some, e o texto que esperava é salvo. Se o arquivo voltou com outro texto, vale o item 7.
11. Variação: **digitar em um arquivo no momento em que a pasta dele fecha** → a aba fica aberta, com o texto não salvo. **Ir para outra aba e voltar** → o texto continua na tela. Com a pasta fechada, o salvamento automático não grava: só a pessoa salva.
   - **Pressionar `Ctrl+S`** → o texto vai para o mesmo arquivo, sem abrir a pasta. Se o arquivo mudou por fora, vale o item 7; se foi excluído ou renomeado por fora, ele é criado de novo com o nome da aba.
   - **Fechar a aba ou sair** → o app pergunta, com o nome do arquivo.
   - **Abrir a pasta de novo** → a aba volta a ser dela: o salvamento automático continua, e se o arquivo mudou enquanto isso a faixa do item 7 aparece logo.
12. Variação: **no Windows, digitar e pressionar `F5`, `Ctrl+R`, `Alt+←` ou `Alt+→`, com o foco no editor, na árvore, na conversa, em um diálogo ou em um desenho** → o app não é carregado de novo, e o texto não salvo continua na tela.
13. Variação: em "Edit & Preview", **apagar todo o texto** → a prévia, o sumário e o contador de palavras ficam vazios, também em "Preview". **Clicar em "Undo"** → tudo volta.
14. Variação: **olhar o contador de palavras na barra de status e editar** → ele conta o texto do documento, sem o sumário gerado, os blocos de código, as fórmulas do Markdown e os diagramas. O código no meio de uma frase e as fórmulas do AsciiDoc contam. Num arquivo `.html`, conta as palavras que a página mostra. Desfazer a edição traz o mesmo número de volta.
15. Variação: **um desenho, fórmula ou caixa mais larga que o texto da prévia, em texto da esquerda para a direita ou da direita para a esquerda** → o que passa da largura rola dentro da própria caixa (no texto da direita para a esquerda, começando pela ponta direita), sem cortar o documento, e digitar ou mudar a largura do painel não move o texto que a pessoa está lendo.

## Resultado esperado
A alteração persiste em disco e aparece na prévia. Se não puder persistir, o app diz isso e o texto não se perde.
