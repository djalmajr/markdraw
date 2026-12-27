---
id: outline-and-references-panel
name: Painel de outline e referências
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `notes.md` aberto
walkable: yes
coverage:
  - `packages/ui/src/components/toc-panel.vtest.tsx`
  - `packages/ui/src/components/backlinks-list.vtest.tsx`
  - `packages/ui/src/components/preview.vtest.tsx:281`
  - `apps/desktop/src/lib/workspace-indices.test.ts`
  - `packages/ui/src/components/desktop-references.vtest.tsx`
  - `tests/e2e/tauri/references-follow-the-save.e2e.ts`
  - `packages/ui/src/components/desktop-folders-apart.vtest.tsx`
  - `tests/e2e/tauri/folders-apart.e2e.ts`
files:
  - packages/ui/src/components/toc-panel.tsx
  - packages/ui/src/components/backlinks-list.tsx
  - packages/ui/src/components/right-panel-tabs.tsx
  - packages/ui/src/components/preview.tsx
  - packages/core/src/backlinks.ts
  - apps/desktop/src/lib/workspace-indices.ts
  - packages/core/src/right-panel-tabs.ts
---

## Objetivo do usuário
Navegar pela estrutura do documento e ver quem aponta para ele.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **alternar o painel direito** ("Toggle table of contents") → a aba "Outline" aparece no painel.
2. **Clicar num título do outline** → a prévia salta para esse título.
3. **Clicar na aba "References"** → a lista "Backlinks" mostra os documentos que linkam para o atual; sem referências, aparece "No other documents reference this file.".
4. No menu de níveis ("Show {n} Level"), **escolher outra profundidade** → a árvore de títulos se ajusta.
5. **Escrever num outro documento um link para este e salvar** → ao voltar, a aba "References" já o lista; tirar o link e salvar → ele sai da lista. O mesmo vale para um arquivo mudado por outro programa.
6. **Rodar "Refresh Workspace" na paleta de comandos** → a aba "References" passa a seguir também os arquivos mudados sem que o sistema avisasse (uma pasta de rede, por exemplo); enquanto o app lê, a lista anterior continua na tela.
7. Variação: com **duas pastas abertas que têm o mesmo caminho** (`notes.md`), abrir o de uma delas → a aba "References" mostra só os arquivos que apontam para esse arquivo; **clicar em um deles** → abre o da pasta certa. Um link que não acha o arquivo na própria pasta, mas acha em outra pasta aberta, conta como referência do arquivo dessa outra pasta, como o clique no link; um link com `../` conta na pasta aberta em que ele chega. Um `include::` conta só na própria pasta, a única de onde a prévia o lê.
8. Variação: documento sem títulos mostra "No headings found in this document.".

## Resultado esperado
O outline dirige a rolagem e a lista de referências mostra quem linka para o documento, conforme o último texto salvo.
