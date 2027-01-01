---
id: create-rename-delete-in-tree
name: Gerenciar arquivos na árvore
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Cópia descartável de `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/file-tree.vtest.tsx:234`
  - `packages/ui/src/components/file-tree.vtest.tsx:3937`
  - `tests/e2e/tauri/bugbash/workspace-menu-shortcut-hints.e2e.ts`
  - `packages/ui/src/components/file-tree.vtest.tsx:262`
  - `tests/e2e/tauri/golden-path.e2e.ts:103`
  - `tests/e2e/tauri/rename-same-name-in-two-folders.e2e.ts:106`
  - `tests/e2e/tauri/create-with-hidden-sidebar.e2e.ts:95`
  - `packages/ui/src/components/create-entry-place.vtest.tsx:143`
  - `packages/ui/src/components/create-entry-place.vtest.tsx:208`
  - `packages/ui/src/components/file-tree-name-field.vtest.tsx:147`
  - `tests/e2e/tauri/refused-name-stays-in-field.e2e.ts:100`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:409`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:461`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:522`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:734`
  - `tests/e2e/tauri/tree-keyboard.e2e.ts:62`
  - `tests/e2e/tauri/bugbash/trash-leaves-tab-in-inactive-pane.e2e.ts`
  - `tests/e2e/tauri/typing-after-the-trash.e2e.ts`
  - `packages/ui/src/composables/desktop-tab-actions.vtest.ts`
  - `packages/ui/src/components/desktop-open-document.vtest.tsx`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts`
  - `packages/ui/src/components/desktop-folders-apart.vtest.tsx`
  - `tests/e2e/tauri/folders-apart.e2e.ts`
files:
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - packages/ui/src/components/create-row.tsx
  - packages/ui/src/components/file-tree-name-field.tsx
  - packages/ui/src/components/file-tree-selection.ts
  - packages/core/src/entry-name.ts
  - apps/desktop/src/lib/create-entry.ts
  - packages/ui/src/components/confirm-dialog.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/lib/fs-paths.ts
---

## Objetivo do usuário
Criar e organizar arquivos sem sair do aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No menu de ações do workspace ("Workspace actions"), **clicar em "New File"** (o menu mostra a tecla `Ctrl+N`, como o menu da linha mostra as suas) → campo inline com o placeholder "name.md"; **digitar `idea.md` e pressionar Enter** → o arquivo é criado e aberto.
2. No menu ⋯ da linha, **clicar em "Rename"** → renomeação inline do arquivo. Depois de outro comando desse menu, ou de Esc nele, o foco vai para a árvore com essa linha como atual: "Copy" e depois `Ctrl+V` cola, e o arquivo da linha não abre. "Close" no menu do workspace mantém marcado o arquivo aberto.
3. No menu da linha, **clicar em "Move to Trash"** → após confirmar, a entrada sai da árvore, e as abas do arquivo (ou dos arquivos da pasta) fecham nos dois painéis. Uma aba com texto não salvo fica aberta, com a faixa que diz que o arquivo foi para a lixeira. Se o sistema recusar a lixeira, nenhuma aba fecha, e uma mensagem diz o nome do arquivo e o motivo; o mesmo vale para mover na árvore. Pelo teclado, com a linha como atual, **pressionar `Delete`** ou `Ctrl+Delete` (no macOS, `⌘⌫`) → a mesma pergunta. `Backspace` sozinho não faz nada. No filtro e no campo de nome, `Delete` edita o texto.
4. **Clicar em "New Folder"** → cria uma pasta pelo mesmo campo inline. Em "New File" e "New Folder", **digitar um caminho como `notes/today.md`** → as pastas que faltam são criadas, e o arquivo novo aparece na árvore e abre.
5. Variação: **`Ctrl+N` cria arquivo e `Ctrl+Shift+N` cria pasta**; nome vazio cancela; **Esc cancela** a criação inline, sem mensagem. O campo abre dentro da pasta selecionada na árvore, ou ao lado do arquivo selecionado, mesmo com outro documento aberto. Sem seleção na árvore, vale o documento aberto. Depois de **abrir uma pasta** (também uma que já estava aberta), o campo abre no topo dela, qualquer que fosse a linha atual, até a pessoa escolher outra linha ou ir para um documento, também o que já está na tela (pela aba dele, pelo Quick Open ou pelo outro painel); aí vale o lugar desse documento. Se a pasta aberta de novo é a do próprio documento da tela, voltar a ele não muda o destino: o campo continua no topo dela até a pessoa escolher uma linha.
6. Variação: com **duas pastas abertas que têm um arquivo de mesmo nome**, selecionar o da segunda pasta e **pressionar `F2`** → só essa linha entra em edição; **digitar o novo nome e pressionar Enter** → só o arquivo da segunda pasta muda na árvore e em disco.
7. Variação: com **um documento aberto**, uma **pasta** ou um **arquivo que não está aberto** também pode ser renomeado, por `F2` ou pelo menu → a linha continua em edição até o Enter e o documento aberto continua aberto. Durante a edição, `Ctrl+Tab` não troca de aba; um clique fora da linha confirma o nome digitado, e Esc cancela.
8. Variação: com a **barra lateral oculta**, `Ctrl+N`, `Ctrl+Shift+N` ou os comandos "New File" e "New Folder" da paleta → a barra lateral aparece e o campo de nome abre com o foco, com as pastas acima dele abertas. A barra continua visível depois do Enter ou do Esc. Um filtro digitado na árvore continua valendo, e a pasta do campo aparece enquanto ele está aberto.
9. Variação: em "New File", "New Folder" ou "Rename", **digitar um nome que já existe, um nome inválido (`../x.md`, `a//b.md`, com `\` ou `:`, ou com `/` no "Rename") ou um nome que o disco recusa e pressionar Enter** → o campo continua aberto com o texto e o foco, e o motivo aparece logo abaixo. **Digitar de novo** → o motivo some. **Clicar fora** → o campo e o motivo ficam, e o foco vai para onde a pessoa clicou. **Esc** → fecha sem mensagem.
10. Variação: com o campo aberto, **fechar o workspace, ocultar a barra lateral ou fechar a pasta do campo** → o pedido termina; se havia um nome digitado, um aviso diz que ele não foi gravado.
11. Variação: em **modo leitura**, `Ctrl+N` ou "New File" da paleta → nenhum campo abre; um aviso diz para sair do modo leitura. Com o documento em uma **pasta que a árvore não lista**, um aviso diz qual é a pasta.
12. Variação: **confirmar com Enter** um "Rename" (também depois de corrigir um nome recusado), um "New File" ou um "New Folder" → a linha com o novo nome fica como atual, com o foco na árvore, e **as setas** continuam dela. **Esc** no "Rename" → o mesmo, na linha que mantém o nome. **Confirmar com um clique em outro lugar** → o foco fica onde a pessoa clicou.
13. Variação: **renomear ou mover uma pasta aberta** na árvore → ela continua aberta, e as pastas dentro dela também ficam como estavam. Uma pasta fechada continua fechada.
14. Variação: com **uma pasta aberta dentro de outra também aberta** (ou com nomes de começo igual, como `notas` e `notas-2`), **outro programa criar um arquivo** → ele aparece na árvore de cada pasta aberta que o tem, e só nelas. **Renomear ou mover o arquivo por uma das pastas** → a aba aberta pela outra pasta segue o arquivo, também quando uma delas é a raiz de um disco (`D:/`) ou foi aberta por um link do disco, conforme o lugar para onde o link leva na hora. **Mover para a lixeira por uma das pastas** → a aba aberta pela outra fecha, e uma com texto não salvo fica, como no passo 3. **Renomear, mover ou apagar o mesmo arquivo pelas duas pastas**, uma ação logo depois da outra e com um disco lento → as duas terminam: a segunda acontece depois da primeira, ou a pessoa é avisada de que não aconteceu (na faixa do campo de nome, ou numa mensagem). Limite: no Windows, duas pastas abertas cujos nomes só diferem em maiúsculas e minúsculas (`D:/x/Notes` e `D:/x/notes`, possíveis numa pasta do WSL) contam como a mesma, e renomear por uma move a aba da outra.

## Resultado esperado
Criação, renomeação e lixeira refletem na árvore e em disco.
