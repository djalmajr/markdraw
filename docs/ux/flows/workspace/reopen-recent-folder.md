---
id: reopen-recent-folder
name: Reabrir uma pasta dos recentes
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Fixture aberta uma vez (para popular os recentes) e depois fechada como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/empty-state.vtest.tsx:41`
  - `packages/ui/src/components/empty-state.vtest.tsx:62`
  - `packages/ui/src/components/empty-state.vtest.tsx:94`
  - `packages/ui/src/components/empty-state.vtest.tsx:122`
  - `packages/ui/src/components/empty-state.vtest.tsx:145`
  - `packages/ui/src/components/empty-state.vtest.tsx:164`
  - `tests/e2e/tauri/recent-files-follow-the-person.e2e.ts`
  - `tests/e2e/tauri/page-process-ends.e2e.ts`
  - `packages/ui/src/composables/desktop-tab-actions.vtest.ts`
  - `packages/ui/src/composables/desktop-unsaved-back.vtest.ts`
files:
  - packages/ui/src/components/empty-state.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/safe-opening.ts
  - apps/desktop/src/lib/unsaved-back.ts
  - apps/desktop/src/lib/unsaved-keeper.ts
  - packages/core/src/recent-folders.ts
  - packages/core/src/favorites.ts
start: recents
steps:
  - 1 apps/desktop/src/app.tsx#handleOpenRecentFolder
  - 2 apps/desktop/src/app.tsx#handleQuickOpenSelect
  - 3 packages/core/src/favorites.ts#addFavorite
  - 4 packages/core/src/recent-folders.ts#removeRecentFolder
  - 5 packages/core/src/recent-folders.ts#clearRecentFolders
---

## Objetivo do usuário
Voltar a uma pasta usada antes, sem passar pelo seletor de pastas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na entrada, sob "Recent", **clicar na linha da pasta** → o workspace reabre.
2. **Abrir um arquivo pelo Quick Open** (`Ctrl+P`) e, no menu ⋮ da pasta na árvore, **clicar em "Close Workspace"** → a entrada volta, com a pasta e o arquivo em "Recent".
3. **Clicar no botão de pin da pasta** ("Pin <name>") → a entrada é fixada no topo e o botão vira "Unpin <name>".
4. **Clicar no × da pasta** ("Remove <name>") → a entrada sai da lista, e o arquivo continua nela.
5. **Clicar em "Clear"** → a lista de recentes esvazia.
6. Variação: com os recentes vazios, o bloco não é exibido.
7. Variação: um arquivo aberto na árvore com **duplo clique** também aparece em "Recent"; um que só foi visto com um clique, não. Renomeado ou movido no app, ele continua no mesmo lugar da lista com o nome novo; movido para a lixeira, sai dela.
8. Variação: quando o processo que desenha a página termina sozinho, a janela carrega de novo, com as pastas e as abas salvas. Na terceira vez em um minuto, as pastas abrem sem as abas, e o aviso "The window stopped several times" fica na tela com os arquivos que estavam abertos; as abas voltam na próxima vez que o app abrir. Se a página continua terminando, o app espera alguns segundos antes de cada nova carga; fechar a janela nessa espera, com texto não salvo, traz a página na hora, também sem as abas, e com o botão que devolve o texto. Um arquivo pedido de fora do app (duplo clique no gerenciador de arquivos) enquanto a janela estava parada abre quando ela volta, e um que já abriu não abre de novo. O texto que não estava salvo volta também: veja a variação 9.
9. Variação: o app guarda uma cópia do que não está no disco (rascunhos com seus desenhos, texto de arquivo não salvo, desenho cujo salvamento foi recusado), 0,5 s depois da última mudança de cada um. Quem digita ou desenha sem parar tem a cópia no máximo 2 s depois da primeira mudança que ainda não foi copiada; acima de 1 milhão de caracteres (contados como no limite abaixo), a cópia espera a pausa de 0,5 s. A cópia fica só na memória do app: nunca vai para o disco, para um log nem para o MCP, e termina com ele. Ela some quando o texto é salvo, descartado ou sua aba é fechada.
   - Quando a janela volta, os rascunhos abrem no lugar em que estavam, e cada arquivo recebe seu texto como não salvo. Nada é gravado até a pessoa mudar ou salvar o texto ou o desenho: trocar de aba, mover a aba para o outro painel, fechar a divisão, renomear ou mover o arquivo não grava. Fechar a aba ou o app trata o que voltou como qualquer texto ou desenho não salvo. O aviso "The window came back" fica 8 s na tela.
   - Se o arquivo tem agora um texto diferente daquele sobre o qual o texto foi digitado, seja quem for que o gravou, o aviso "changed on disk" pergunta qual texto fica. Se o arquivo sumiu ou mudou de nome, o texto continua na aba com o nome antigo, e "Try again" cria o arquivo de novo. Se a pasta não está mais aberta, o texto abre mesmo assim; um desenho espera a pasta abrir e a janela voltar outra vez.
   - Na terceira vez em um minuto nada abre sozinho: o botão "Open the unsaved text" do aviso abre o que foi guardado. Sem o clique, a cópia continua guardada, e fechar o app pergunta antes de perdê-la; quem cancela vê o aviso de novo, se o tinha fechado. O que a pessoa digitou ou desenhou antes do clique fica: o texto guardado abre em outra aba se o arquivo já tem texto não salvo, e o desenho guardado abre como rascunho "(recovered 1)" se a pessoa já desenhou no arquivo.
   - **Fechar a janela, ou sair do app no macOS, enquanto a página não volta** → sem texto guardado, o app fecha. Com texto guardado, ele traz a página de volta e continua aberto; a página então pergunta como sempre. Se em 10 s ela não voltou, o próximo clique mostra uma pergunta do sistema, "Text that is not saved": "Quit" fecha o app e perde o texto; "Keep waiting" tenta trazer a página mais uma vez. Há uma pergunta por vez, e ela não faz nada se a página voltou enquanto isso.
   - Limite: 10 milhões de caracteres por aba, somando o texto e a versão sobre a qual ele foi digitado (um documento de 5 MB). Acima disso a aba não é guardada, nem numa versão anterior: um rascunho desse tamanho se perde, e de um arquivo se perde o que o salvamento automático ainda não gravou.
   - Quando a página carrega de novo sem ter terminado sozinha, os textos também voltam, a não ser que os dados salvos da página (`localStorage`) tenham sido apagados: aí ela começa sem nada, e a cópia é descartada.
   - O que se perde: o último 0,5 s, ou os últimos 2 s de quem não para de digitar ou desenhar (acima de 1 milhão de caracteres, tudo desde a última pausa), e tudo se o app inteiro terminar. No Windows e no macOS a cópia também é guardada, e volta quando a página volta; no Windows, se o processo do navegador terminar, o app recomeça e a cópia se perde.

## Resultado esperado
A pasta reabre a partir dos recentes; pin, remoção e limpeza refletem na lista.
