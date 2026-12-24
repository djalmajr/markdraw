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
  - `packages/ui/src/components/pane-notice.vtest.tsx:279`
  - `tests/e2e/tauri/save-failure-notice.e2e.ts:76`
files:
  - packages/ui/src/components/editor.tsx
  - packages/ui/src/components/editor-toolbar.tsx
  - packages/ui/src/components/toolbar.tsx
  - packages/ui/src/components/pane-notice.tsx
  - packages/ui/src/composables/create-editor-history-store.ts
  - apps/desktop/src/lib/file-autosave.ts
  - apps/desktop/src/lib/external-reload.ts
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/lib/save-failure.ts
---

## Objetivo do usuário
Corrigir um trecho de uma nota e manter a correção.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Clicar no editor e digitar uma alteração** → o documento fica com alterações não salvas.
2. **Pressionar `Ctrl+S`** (na paleta de comandos: "Save") → o arquivo é salvo.
3. **Alternar a barra de ferramentas para "Preview"** → o texto salvo aparece renderizado.
4. Na barra do editor, **clicar em "Undo" e "Redo"** → a edição volta e é reaplicada.
5. Variação: alternar de modo com edição não salva mantém o conteúdo no editor.
6. Variação: o arquivo não pode ser gravado (arquivo e pasta sem permissão de escrita, disco cheio, unidade que sumiu). **Digitar e esperar o salvamento automático** → uma faixa acima do texto diz o nome do arquivo, o motivo e que o texto continua ali, com "Try again" e "Save a copy…". Ela fica enquanto o documento não for salvo, não pisca nem tira o foco a cada tentativa. Com o documento nos dois painéis, cada aba fala só do próprio texto: aquela cujo texto já está no disco não mostra a faixa, e os botões salvam sempre o texto da aba em que foram clicados, também com duas abas do mesmo documento em um painel.
   - **Devolver a permissão e clicar em "Try again"** → o texto vai para o disco, a faixa some e o foco volta ao texto.
   - **Clicar em "Save a copy…" e escolher outro lugar** → a cópia é gravada; o documento aberto continua sem salvar e a faixa continua.
   - **Renomear, mover, excluir ou fechar o documento com o diálogo de "Save a copy…" aberto e então escolher o lugar** → o texto vai para o lugar escolhido, ou uma mensagem diz por que não foi.
   - Conhecido: ao sair, se um arquivo não puder ser gravado, a pergunta de saída o nomeia. Depois de "Cancelar", a faixa só aparece na próxima edição ou no próximo `Ctrl+S`; até lá, só o ponto de não salvo na aba indica isso.

## Resultado esperado
A alteração persiste em disco e aparece na prévia. Se não puder persistir, o app diz isso e o texto não se perde.
