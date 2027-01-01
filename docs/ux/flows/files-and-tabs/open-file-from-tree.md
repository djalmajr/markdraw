---
id: open-file-from-tree
name: Abrir e alternar entre arquivos
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/file-tree.vtest.tsx:88`
  - `packages/ui/src/components/file-tree.vtest.tsx:103`
  - `packages/ui/src/components/file-tree.vtest.tsx:123`
  - `packages/ui/src/components/file-tree.vtest.tsx:183`
  - `packages/ui/src/components/file-tree.vtest.tsx:3707`
  - `tests/e2e/tauri/open-file-from-tree.e2e.ts`
  - `packages/ui/src/composables/create-tab-store.test.ts`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:52`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:69`
  - `tests/e2e/tauri/open-files-in-a-row.e2e.ts:91`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:103`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:147`
  - `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:190`
  - `tests/e2e/tauri/close-workspace-unsaved-tabs.e2e.ts:445`
  - `packages/ui/src/composables/document-root.vtest.ts`
  - `packages/ui/src/components/app-shell-open-document.vtest.tsx`
  - `packages/ui/src/components/desktop-open-document.vtest.tsx`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:186`
  - `packages/ui/src/components/file-tree-commands.vtest.tsx:321`
  - `tests/e2e/tauri/bugbash/expand-all.e2e.ts:55`
  - `tests/e2e/tauri/bugbash/tree-options-switches.e2e.ts:58`
  - `tests/e2e/tauri/tree-empty-keeps-headers.e2e.ts`
  - `tests/e2e/tauri/bugbash/folder-row-click-expand.e2e.ts`
  - `tests/e2e/tauri/sidebar-gives-back-what-it-had.e2e.ts`
  - `packages/ui/src/components/file-tree.vtest.tsx:3845`
  - `packages/ui/src/components/file-tree.vtest.tsx:4037`
  - `packages/ui/src/components/desktop-folder-link.vtest.tsx`
  - `tests/e2e/tauri/folder-link.e2e.ts`
  - `tests/e2e/tauri/tree-keyboard.e2e.ts`
  - `tests/e2e/tauri/open-from-outside.e2e.ts`
  - `apps/desktop/src/lib/pending-open-files.test.ts`
  - `apps/desktop/src/lib/external-open-toast.test.ts`
  - `apps/desktop/src/lib/open-default.test.ts`
  - `packages/ui/src/components/preview-open-default.vtest.tsx`
  - `tests/e2e/tauri/open-in-default-app.e2e.ts`
  - `packages/ui/src/components/desktop-folders-apart.vtest.tsx`
  - `tests/e2e/tauri/go-back-over-a-gap.e2e.ts`
files:
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - packages/ui/src/components/preview.tsx
  - packages/ui/src/composables/create-file-tree-expansion.ts
  - packages/ui/src/composables/create-tab-store.ts
  - apps/desktop/src/lib/file-loader.ts
  - apps/desktop/src/lib/files-to-open.ts
  - apps/desktop/src/lib/pending-open-files.ts
  - apps/desktop/src/lib/external-open.ts
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/navigation.ts
  - apps/desktop/src/lib/tab-actions.ts
  - apps/desktop/src-tauri/src/reply_link.rs
  - apps/desktop/src-tauri/src/open_default.rs
  - apps/desktop/src/lib/open-default.ts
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
4. **Digitar em "Filter files…"** → a árvore filtra os arquivos; **clicar em "Clear filter"** → a árvore inteira volta; se nada aparece com o filtro, a árvore diz o motivo: "No file matches the filter", ou "The files that match are hidden by the tree options" quando o que corresponde está escondido por "Show All Files" / "Show All Folders"; a frase vem abaixo do cabeçalho do workspace, que fica na tela com o próprio menu. **Seta para baixo no campo** → o teclado vai ao primeiro arquivo encontrado, e **Enter** abre-o; **seta para cima** na primeira linha devolve o cursor ao fim do texto do campo. Ocultar e mostrar a barra lateral devolve o filtro, a linha marcada e o lugar do scroll, sem tirar o foco de onde a pessoa está.
5. Variação: **alternar com `Ctrl+Tab` / `Ctrl+Shift+Tab`** → a aba ativa avança ou volta.
6. Variação: **dar um duplo clique em um arquivo e, logo em seguida, clicar em outros, sem esperar** → o último arquivo clicado mostra o próprio conteúdo, com os botões "Edit", "Edit & Preview" e "Preview" habilitados.
7. Variação: **abrir outra pasta enquanto um arquivo ainda carrega** → o arquivo termina de carregar na própria aba, e a pasta aberta fica selecionada.
8. Variação: **com um documento ou desenho aberto, abrir outra pasta que tem um arquivo de mesmo nome e continuar editando** → a edição é salva na pasta do documento, o arquivo da outra pasta não muda, e a barra de status mostra a pasta do documento. Na árvore, a linha marcada continua a do documento, na pasta dele, e a lista não rola até o arquivo de mesmo nome; um novo arquivo (`Ctrl+N`) vai para a pasta que acabou de abrir.
9. Variação: **fechar essa outra pasta pelo menu "Workspace actions" → "Close Workspace"** → o documento aberto continua na tela com o próprio texto, e a árvore volta a selecionar a pasta dele.
10. Variação: **com um arquivo aberto de cada pasta, clicar com o botão direito na área livre da árvore, escolher "Close All Workspaces", confirmar em "Close All" e pressionar `Ctrl+S` logo em seguida** → as pastas e as abas fecham, o painel fica vazio, e os dois arquivos continuam com o próprio texto no disco.
11. Variação: **escolher "Expand All" em "Workspace actions"** → todas as pastas desse workspace abrem, em todos os níveis, e só então o item vira "Collapse All"; as pastas dos outros workspaces não mudam. **Fechar uma pasta** → o item volta a "Expand All". **Escolher "Collapse All"** → todas fecham.
12. Variação: em **"Tree options", clicar no switch de uma opção** ("Show Hidden", "Show All Folders", "Show All Files", "Respect .gitignore") → a opção muda uma vez, igual ao clique no texto e às teclas Espaço e Enter, e o menu continua aberto. O leitor de tela diz o nome da opção e se ela está ligada.
13. Variação: **clicar no + ("New Tab") e abrir um arquivo da árvore, três vezes, e depois clicar em um quarto arquivo** → os três primeiros continuam nas próprias abas, que são fixas; o quarto abre na aba temporária (nome em itálico; a dica da aba diz que dois cliques a mantêm aberta), e só ela é trocada pelo próximo clique. Uma aba com texto não salvo nunca é trocada.
14. Variação: **clicar, num documento, em um link para uma pasta que está dentro das pastas abertas** → a pasta fica selecionada na árvore, aberta, e a lista rola até ela; a barra lateral aparece se estava fechada. As pastas abertas, as abas e o documento não mudam. Se a árvore não lista a pasta (uma pasta oculta, por exemplo), um aviso diz "The folder “.private” is hidden in the list.", e nada mais muda. Se a pasta não existe, aparece "File not found". Um link para uma pasta de fora pergunta antes, com o caminho real ("Open a folder outside your folders?"): "Cancel" não muda nada, e só "Open" põe a pasta nas pastas abertas.
15. Variação: **clicar, num documento, em um link para um arquivo cujo caminho sai das pastas abertas** (`../`, `file:` ou um caminho absoluto) → uma pergunta mostra o caminho real ("Open a file outside your folders?") e diz que o arquivo pode ir ao provedor de IA; "Cancel" não muda nada, e só "Open" abre. Se não há nada no caminho, "File not found" aparece depois de "Open". Um `../` que termina em outra pasta aberta abre na hora, e também um arquivo cujo caminho escrito fica na pasta aberta, mesmo que seja um link do disco para fora dela.
16. Variação: **com um arquivo que a árvore não lista** (oculto, ignorado ou de fora da pasta) aberto numa aba, **escrever nele, mudar outro arquivo da pasta ou clicar na aba dele** → ele continua na tela, com o texto da pessoa, e o salvamento automático grava nele. Se outro programa mudou o arquivo com a aba em segundo plano, ela mostra o texto novo; com texto não salvo, a faixa de sempre pergunta. Só quando o disco diz que o arquivo não existe mais ele sai da tela. A aba dele também vai para o outro painel, e a lista de arquivos recentes também o abre.
17. Variação: **abrir um arquivo por fora do aplicativo** (`markdraw notas.md` num terminal, "Abrir com" do sistema ou o Finder), com ele fechado ou já aberto → o arquivo abre numa aba, no workspace em que já está ou na própria pasta. Vale para os mesmos tipos que a árvore abre, também `.html` e `.excalidraw`. Um nome sem pasta é procurado na pasta do terminal. Vários abrem um por vez, na ordem, cada um em uma aba fixa; com uma pergunta na tela, esperam a resposta. Uma pasta (`markdraw ~/notas`) abre como workspace.
18. Variação: **abrir por fora um arquivo que o aplicativo não mostra** → um aviso diz o nome e o motivo: o tipo não abre, ele não existe, não pode ser lido ou está oculto na árvore. Vários recusados são um aviso só, com quantos foram e o motivo de cada um, até cinco.
19. Variação: **clicar, num documento, em um link para um arquivo que o aplicativo não mostra** (uma planilha, por exemplo) → o arquivo abre no programa padrão do sistema, e o documento fica na tela, sem aba nova. Vale também para um arquivo que a árvore não lista (pasta oculta ou ignorada). Um link para um tipo que o aplicativo mostra continua abrindo no aplicativo. Um link para um programa, um script, um atalho ou um tipo desconhecido não abre: um aviso diz o nome e o motivo, com o botão "Show in folder". Um link para fora das pastas abertas pergunta antes, com o caminho real (também quando um link do disco leva para outro lugar); um tipo recusado fora das pastas é recusado na hora, sem pergunta. Um endereço de rede que não está aberto é recusado sem contato com ele.
20. Variação: **abrir na árvore um arquivo que o aplicativo não mostra** → a tela de "Unsupported file format" ganha os botões "Open in default app" e o do gerenciador de arquivos; **clicar com o botão direito na linha** → o menu tem "Open in default app", para qualquer arquivo, e a mesma regra decide.

## Resultado esperado
Cada arquivo renderiza na sua aba, mesmo quando vários são abertos em sequência rápida, e pertence sempre à própria pasta, qualquer que seja a pasta selecionada na árvore; o filtro estreita e restaura a árvore.

## Pastas grandes: lidas quando abertas

Uma pasta pesada (`.git`, uma pasta ignorada pelo git, uma pasta de dependências ou uma pasta oculta com mais de 2.000 entradas) aparece fechada na árvore, sem o conteúdo lido. Abrir a pasta pelo chevron lê só o primeiro nível; fechar a pasta devolve o conteúdo à memória e ela volta a aparecer fechada. Uma aba aberta dentro de uma pasta não lida continua aberta: a árvore não lida não é prova de que o arquivo sumiu. "Expand All" e o filtro não entram em pastas não lidas; o filtro mostra a pasta não lida só pelo próprio nome.
