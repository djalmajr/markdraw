---
id: preview-modes-and-find
name: Alternar modos de exibição e buscar texto
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `guide.adoc` aberto
walkable: yes
coverage:
  - `packages/ui/src/components/editor.vtest.tsx:90`
  - `packages/ui/src/components/editor.vtest.tsx:128`
  - `packages/ui/src/components/editor.vtest.tsx:299`
  - `packages/ui/src/components/preview.vtest.tsx:142`
  - `packages/ui/src/components/preview.vtest.tsx:154`
  - `tests/e2e/tauri/document-stays-in-the-preview.e2e.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/ui/src/components/editor.tsx
  - packages/ui/src/components/editor-toolbar.tsx
  - packages/ui/src/components/preview.tsx
  - packages/ui/src/components/search-overlay.tsx
  - packages/ui/src/components/pane-splitter.tsx
  - packages/core/src/editor-prefs.ts
---

## Objetivo do usuário
Ler com conforto e localizar um trecho num documento longo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar em "Edit & Preview"** → vista dividida com editor e prévia.
2. **Arrastar o divisor** → a proporção muda; **dar duplo clique no divisor** → volta à proporção padrão.
3. **Ligar "Sync scroll"** na barra do editor → os dois painéis rolam juntos.
4. **Pressionar `Ctrl+F` no editor** ("Find in editor") e digitar um termo → as ocorrências são destacadas.
5. **Pressionar `Ctrl+F` na prévia** → a busca destaca as ocorrências no documento renderizado.
6. Variação: no modo somente prévia, a barra do editor some.
7. Variação: na barra de busca do editor ou da prévia, **clicar em "Ignore case" ou "Ignore accents"** → a opção muda, as ocorrências são refeitas, e o leitor de tela diz se ela está ligada. As duas começam ligadas.
8. Variação: **clicar num link do documento**, também num mapa de imagem ou num desenho SVG → um endereço da web abre no navegador do sistema, um documento abre no app, e a janela nunca sai do app. Um link sem endereço não faz nada, e um formulário do documento não envia nada.

## Resultado esperado
Os modos alternam sem perder conteúdo nem posição; a busca destaca os termos nos dois painéis.
