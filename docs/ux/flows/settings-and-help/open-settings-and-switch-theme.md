---
id: open-settings-and-switch-theme
name: Alterar a aparência
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução (nenhuma pasta é necessária)
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:181`
  - `packages/ui/src/components/settings-dialog.vtest.tsx:41`
  - `packages/ui/src/components/settings-dialog.vtest.tsx:54`
files:
  - packages/ui/src/components/settings-dialog.tsx
  - packages/core/src/font-prefs.ts
  - packages/core/src/command-palette.ts
start: workspace
allows: [settings]
steps:
  - 1 packages/ui/src/components/settings-dialog.tsx#SettingsDialog
  - 2 packages/ui/src/components/settings-dialog.tsx#`${state.selectedOption()}px`
  - 3 packages/ui/src/components/settings-dialog.tsx#props.onThemeChange?.(value)
  - 4 apps/desktop/src/app.tsx#switchLocale(loc)
---

## Objetivo do usuário
Deixar o aplicativo legível: tema, fonte e idioma.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+,`** (ou "Settings" no menu ⋯) → as configurações abrem na seção "AI assistant".
2. **Clicar em "Appearance"** → o seletor de tema ("Theme": "System", "Light", "Dark") e as linhas de fonte aparecem.
3. **Escolher "Dark"** → a interface muda na hora e a escolha persiste ao reabrir.
4. Na paleta de comandos, **executar "Language: Portuguese (Brazil)"** → os rótulos mudam para português.
5. Variação: "System" segue o tema do sistema operacional.

## Resultado esperado
Tema, fonte e idioma são aplicados sem reiniciar o aplicativo.
