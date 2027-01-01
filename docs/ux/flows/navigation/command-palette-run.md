---
id: command-palette-run
name: Executar qualquer comando pelo nome
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/command-palette.vtest.tsx:21`
  - `packages/ui/src/components/command-palette.vtest.tsx:63`
  - `packages/ui/src/components/command-palette.vtest.tsx:129`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:160`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:181`
files:
  - packages/ui/src/components/command-palette.tsx
  - packages/ui/src/components/palette.tsx
  - packages/core/src/command-palette.ts
  - packages/core/src/keyboard-shortcuts.ts
start: workspace
steps:
  - 1 packages/ui/src/components/command-palette.tsx#Row
  - 3 apps/desktop/src/app.tsx#state.handleThemeChange("dark");
---

## Objetivo do usuário
Fazer qualquer coisa sem achar o menu correspondente.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+Shift+P`** → a paleta lista os comandos disponíveis.
2. **Digitar `Theme: Dark`** → a lista filtra para esse comando.
3. **Pressionar Enter** → o tema escuro é aplicado e a paleta fecha.
4. Variação: a paleta também expõe abrir pasta, novo arquivo ou pasta, salvar, exportar PDF (salvar uma cópia, com um PDF aberto), dividir editor, alternar a barra lateral, configurações e idioma; consulta desconhecida mostra o estado vazio e **Esc cancela**; comandos recentes aparecem primeiro ao reabrir.
5. Variação: com o app em português, **digitar o nome do grupo que a linha mostra** ("arquivo", "visualização" ou "visualizacao") → a lista mostra os comandos do grupo; o nome em inglês ("file", "view") também os encontra.
6. Variação: com duas pastas abertas, **digitar `close`** → a lista mostra "Close Workspace: nome" para cada pasta e "Close All Workspaces", que pergunta antes; "Close All Workspaces" está também no menu "Workspace actions" de cada pasta.

## Resultado esperado
O comando escolhido é executado e a paleta fecha.
