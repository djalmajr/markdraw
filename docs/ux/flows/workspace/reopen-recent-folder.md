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
files:
  - packages/ui/src/components/empty-state.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/safe-opening.ts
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
8. Variação (Linux): quando o processo que desenha a página termina sozinho, a janela carrega de novo, com as pastas e as abas salvas. Na terceira vez em um minuto, as pastas abrem sem as abas, e o aviso "The window stopped several times" fica na tela com os arquivos que estavam abertos; as abas voltam na próxima vez que o app abrir. Um arquivo pedido de fora do app (duplo clique no gerenciador de arquivos) enquanto a janela estava parada abre quando ela volta, e um que já abriu não abre de novo. O texto que não foi salvo se perde.

## Resultado esperado
A pasta reabre a partir dos recentes; pin, remoção e limpeza refletem na lista.
