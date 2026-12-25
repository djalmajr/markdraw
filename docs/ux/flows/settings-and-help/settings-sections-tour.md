---
id: settings-sections-tour
name: Seções de configurações: editor, indexação, atalhos e sobre
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução
walkable: yes
coverage:
  - `packages/ui/src/components/settings-dialog.vtest.tsx:41-203`
  - `packages/ui/src/components/shortcuts-help.vtest.tsx:10-77`
files:
  - packages/ui/src/components/settings-dialog.tsx
  - packages/ui/src/components/shortcuts-help.tsx
  - packages/core/src/editor-prefs.ts
  - packages/core/src/keybindings.ts
  - packages/core/src/keyboard-shortcuts.ts
start: workspace
allows: [settings]
steps:
  - 1 packages/ui/src/components/settings-dialog.tsx#label(row.key))}</label>
  - 2 packages/ui/src/components/settings-dialog.tsx#IndexingSection
  - 3 packages/ui/src/components/settings-dialog.tsx#startRecording
  - 6 packages/ui/src/components/settings-dialog.tsx#conflictText
  - 5 packages/ui/src/components/shortcuts-help.tsx#Row
---

## Objetivo do usuário
Ajustar edição e busca e conhecer os atalhos disponíveis.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Em Configurações → "Editor", **conferir as alternâncias** ("Line numbers", "Show invisibles", "Wrap text") e o seletor de indentação ("Spaces" / "Tabs").
2. Em Configurações → "Indexing", **conferir os cartões "Off"**, **"Fast"** e **"Complete"**; sem provedor de embeddings, o nível completo fica desativado com o aviso "Connect an AI provider that supports meaning-based search to turn this on.".
3. Em Configurações → "Keybindings", **ler a dica** "Click a shortcut to record a new key combination. Esc cancels."; **"Change shortcut" grava** uma nova combinação e **"Reset to default" restaura** a padrão; Esc cancela a gravação.
4. Em Configurações → "About", **conferir "Version" e "Commit"**, além de "Release notes on GitHub", "Report an issue" e "Website".
5. **Pressionar `Ctrl+/`** → a ajuda de atalhos abre agrupada por File, Tabs, Navigation, AI e Help.
6. Em "Keybindings", **gravar uma combinação que outro comando usa** → a linha diz "Already used by “…”" e nada muda até a escolha: **"Use here"** passa a combinação para esta linha e a outra mostra "—"; **"Cancel"** deixa as duas como estavam. "Reset to default" que cria um conflito diz o mesmo. Combinações fixas (salvar, abrir pasta, novo arquivo, nova pasta, F11 do modo leitura e as teclas do menu nativo, como `Ctrl+W`, `Ctrl+F` e `Ctrl+C`; no Linux, `Ctrl+H` é livre) só são recusadas; se uma versão antiga gravou uma delas, a linha do comando diz isso. A ajuda (`Ctrl+/`) e a paleta de comandos mostram a combinação gravada; um comando sem combinação não mostra nenhuma.
7. Só com o teclado: **setas, Home e End** trocam a aba de Configurações e a opção de "Indexing"; Tab entra e sai de cada grupo uma vez.

## Resultado esperado
Cada seção mostra seus controles; a alteração de atalho persiste.
