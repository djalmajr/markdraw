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
2. **Digitar `guide`** → a lista filtra para os arquivos correspondentes.
3. **Pressionar Enter** → o arquivo abre e a paleta fecha.
4. Ao reabrir, **conferir que a consulta e a linha anteriores persistem**; **clicar no ×** → a consulta limpa e a lista completa volta.
5. Variação: termo sem correspondência mostra "No matches"; **Esc fecha sem abrir nada** e o foco volta para onde estava (o filtro da árvore, por exemplo, de onde `Ctrl+P` também abre). Clicar fora faz o mesmo; se o clique cai num campo de texto, o foco vai para ele.

## Resultado esperado
O arquivo correspondente abre a partir do nome digitado.
