---
id: quick-open-file
name: Ir para um arquivo pelo nome
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/quick-open.vtest.tsx:31`
  - `packages/ui/src/components/quick-open.vtest.tsx:106`
  - `packages/ui/src/components/quick-open.vtest.tsx:148`
  - `packages/ui/src/components/quick-open.vtest.tsx:155`
  - `packages/ui/src/components/quick-open.vtest.tsx:165`
  - `packages/ui/src/components/quick-open.vtest.tsx:191`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:141`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:265`
  - `packages/ui/src/components/palette-notice.vtest.tsx`
  - `tests/e2e/tauri/recent-files-follow-the-person.e2e.ts`
files:
  - packages/ui/src/components/quick-open.tsx
  - packages/ui/src/components/palette.tsx
  - packages/core/src/file-index.ts
  - packages/core/src/fuzzy.ts
  - packages/core/src/recent-files.ts
---

## Objetivo do usuário
Abrir um arquivo sem caçar na árvore.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+P`** → o Quick Open abre ("Type a file name…").
2. **Digitar `guide`** → a lista filtra para os arquivos correspondentes. Um espaço antes ou depois não muda nada.
3. **Pressionar Enter** → o arquivo abre e a paleta fecha.
4. Ao reabrir, **conferir que a consulta e a linha anteriores persistem**; **clicar no ×** → a consulta limpa e a lista completa volta.
5. Variação: termo sem correspondência mostra "No matches"; **Esc fecha sem abrir nada** e o foco volta para onde estava (o filtro da árvore, por exemplo, de onde `Ctrl+P` também abre). Clicar fora faz o mesmo; se o clique cai num campo de texto, o foco vai para ele.
6. Variação: ao abrir com a busca vazia, **os arquivos recentes vêm primeiro**, do último aberto ao mais antigo. **A regra dos recentes:** um arquivo está na lista quando a pessoa pediu para ficar com ele e a última tentativa de mostrá-lo não falhou; o lugar dele é o do último pedido. Pedir é fixar a aba (duplo clique, clique do meio, "Open in New Tab", clicar com uma aba "+" na tela, fixar pela barra de abas, reabrir com `Ctrl+Shift+T`), escolher no Quick Open ou na lista de recentes, soltar o arquivo na janela, ou editar o texto ou o desenho. Clique simples na árvore não pede, e o que o assistente abre ou edita também não. Um arquivo que não abre, ou que foi para a Lixeira, sai da lista; se voltar a abrir, volta ao lugar do pedido.
7. Variação: **sem pasta aberta**, `Ctrl+P` abre o painel com "Open a folder to search its files." e o botão **"Open Folder"**. Escolhida a pasta, o painel continua aberto e mostra os arquivos dela. Esc fecha.

## Resultado esperado
O arquivo correspondente abre a partir do nome digitado.
