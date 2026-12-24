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
files:
  - packages/ui/src/components/empty-state.tsx
  - apps/desktop/src/lib/folder.ts
  - packages/core/src/recent-folders.ts
  - packages/core/src/favorites.ts
---

## Objetivo do usuário
Voltar a uma pasta usada antes, sem passar pelo seletor de pastas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na entrada, sob "Recent", **clicar na linha da pasta** → o workspace reabre.
2. **Clicar no botão de pin da entrada** ("Pin <name>") → a entrada é fixada no topo e o botão vira "Unpin <name>".
3. **Clicar no × da entrada** ("Remove <name>") → a entrada sai da lista.
4. **Clicar em "Clear"** → a lista de recentes esvazia.
5. Variação: com os recentes vazios, o bloco não é exibido.

## Resultado esperado
A pasta reabre a partir dos recentes; pin, remoção e limpeza refletem na lista.
