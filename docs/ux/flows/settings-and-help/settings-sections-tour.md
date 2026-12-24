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
  - packages/ui/src/components/settings/tier-card.tsx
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

## Resultado esperado
Cada seção mostra seus controles; a alteração de atalho persiste.
