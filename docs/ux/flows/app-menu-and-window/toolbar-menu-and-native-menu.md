---
id: toolbar-menu-and-native-menu
name: Ações do menu do aplicativo
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução
walkable: partial
coverage:
  - `apps/desktop/src/lib/tray.test.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/components/window-controls.tsx
  - apps/desktop/src/lib/menu.ts
  - apps/desktop/src/lib/tray.ts
  - apps/desktop/src/lib/tray-icon.ts
  - apps/desktop/src/lib/tray-native.ts
  - apps/desktop/src/lib/window-close.ts
  - apps/desktop/src/lib/window-frame.ts
  - apps/desktop/src/lib/hyprland-maximize.ts
  - apps/desktop/src/lib/navigation.ts
  - apps/desktop/src/lib/navigation-target.ts
  - packages/core/src/window-prefs.ts
---

## Objetivo do usuário
Alcançar as ações de nível de aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar no ⋯** ("Menu") → "Open Folder", o submenu "Open Recent", o submenu "Window" ("Minimize to tray", "Quit app", "Keep the app running"), "Settings", "Export PDF" e "Check for updates" aparecem.
2. **Usar o menu nativo do sistema** → ele espelha o menu da barra, com os mesmos atalhos aceleradores.
3. **Clicar nas setas de voltar e avançar** ("Go back" / "Go forward") → navegam pelo histórico do documento.
4. Os controles da janela minimizam, maximizam e fecham o aplicativo.
5. Variação: o comportamento de fechar depende da preferência de janela (minimizar para a bandeja ou sair).

## Resultado esperado
Os itens de menu disparam os mesmos comandos da paleta. O menu da barra é caminhável; a barra de menu nativa, a bandeja e os controles da janela são superfícies do sistema operacional, não dirigíveis pela ponte e2e — por isso o fluxo é parcial.
