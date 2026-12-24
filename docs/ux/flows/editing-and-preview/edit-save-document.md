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
files:
  - packages/ui/src/components/editor.tsx
  - packages/ui/src/components/editor-toolbar.tsx
  - packages/ui/src/components/toolbar.tsx
  - packages/ui/src/composables/create-editor-history-store.ts
  - apps/desktop/src/lib/file-autosave.ts
  - apps/desktop/src/lib/external-reload.ts
  - apps/desktop/src/lib/fs.ts
---

## Objetivo do usuário
Corrigir um trecho de uma nota e manter a correção.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar no editor e digitar uma alteração** → o documento fica com alterações não salvas.
2. **Pressionar `Ctrl+S`** (na paleta de comandos: "Save") → o arquivo é salvo.
3. **Alternar a barra de ferramentas para "Preview"** → o texto salvo aparece renderizado.
4. Na barra do editor, **clicar em "Undo" e "Redo"** → a edição volta e é reaplicada.
5. Variação: alternar de modo com edição não salva mantém o conteúdo no editor.

## Resultado esperado
A alteração persiste em disco e aparece na prévia.
