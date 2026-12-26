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
  - `packages/ui/src/composables/desktop-leaving.vtest.ts`
  - `apps/desktop/src/lib/system-quit.test.ts`
  - `tests/e2e/mac/system-quit.ts`
  - `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/components/window-controls.tsx
  - apps/desktop/src/lib/menu.ts
  - apps/desktop/src/lib/tray.ts
  - apps/desktop/src/lib/tray-icon.ts
  - apps/desktop/src/lib/tray-native.ts
  - apps/desktop/src/lib/window-close.ts
  - apps/desktop/src/lib/quit.ts
  - apps/desktop/src/lib/system-quit.ts
  - apps/desktop/src/lib/window-frame.ts
  - apps/desktop/src/lib/hyprland-maximize.ts
  - apps/desktop/src/lib/navigation.ts
  - apps/desktop/src/lib/navigation-target.ts
  - packages/core/src/window-prefs.ts
start: workspace
steps:
  - 1 packages/ui/src/components/toolbar.tsx#settingsShortcutHint
  - 3 apps/desktop/src/lib/navigation.ts#handleGoBack
  - 3 apps/desktop/src/lib/navigation.ts#handleGoForward
skip:
  - 2 the native menu is of the system
  - 4 it closes or hides the window
  - 5 it closes or hides the window
  - 6 it closes or hides the window
  - 7 it closes or hides the window
  - 8 it closes or hides the window
  - 9 it closes the app, and only macOS has it
---

## Objetivo do usuário
Alcançar as ações de nível de aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar no ⋯** ("Menu") → "Open Folder", o submenu "Open Recent", o submenu "Window" ("Minimize to tray", "Quit app", "Keep the app running"), "Settings", "Export PDF" ("Save a copy…" com um PDF no painel em uso) e "Check for updates" aparecem.
2. **Usar o menu nativo do sistema** → ele espelha o menu da barra, com os mesmos atalhos aceleradores. O item da exportação tem as mesmas palavras nos dois, no idioma do aplicativo.
3. **Clicar nas setas de voltar e avançar** ("Go back" / "Go forward") → navegam pelo histórico do documento.
4. Os controles da janela minimizam, maximizam e fecham o aplicativo.
5. Variação: o comportamento de fechar depende da preferência de janela (minimizar para a bandeja ou sair).
6. Variação: com um rascunho com texto, **sair pelo botão de fechar (preferência "Quit app"), pelo "Quit" da bandeja ou pelo "Quit" do menu nativo** (`Cmd+Q` no macOS) → o aplicativo faz a mesma pergunta; se a janela estava escondida ou minimizada, ela aparece antes. **Clicar em "Cancel"** → ele continua aberto, com a janela à vista. Pedir para sair outra vez com a pergunta aberta não abre uma segunda pergunta nem fecha o aplicativo.
7. Variação: sem rascunho com texto e com tudo escrito no disco, sair não pergunta nada nem mostra a janela; o texto e o desenho mudados logo antes são escritos primeiro, por no máximo 2 segundos.
8. Variação: com um texto não salvo de um arquivo que mudou no disco, sumiu, não aceitou a escrita ou está aberto com outro texto no outro painel, **sair** → a pergunta "Unsaved changes" diz o nome do arquivo, e o disco não é tocado. **Clicar em "Cancel"** → o texto continua na aba, sem salvar. **Clicar em "Quit"** → o aplicativo termina sem escrever esse arquivo.
   - Um desenho entra na mesma pergunta, pelo nome do arquivo, quando outro programa mudou o arquivo, o disco não aceitou a escrita ou ela não terminou em 2 segundos. **Clicar em "Cancel"** → o desenho continua no aplicativo; se o disco ainda recusa, um aviso diz o motivo, uma vez por arquivo, e o desenho é salvo sem outro traço quando o disco voltar a aceitar (uma nova tentativa a cada 5 segundos, também depois de outro traço, de `Ctrl+S` ou com outra aba na tela). Se outro programa apagou o arquivo, ele só é criado de novo com um gesto da pessoa: um traço, `Ctrl+S` ou "Save and close". Com o arquivo mudado por outro programa, a faixa sobre o desenho continua esperando a escolha.
   - Traços feitos em um rascunho de desenho com a pergunta aberta não estavam nela: depois de **"Quit"**, o aplicativo pergunta outra vez.
9. Variação (macOS): **"Quit" no menu do ícone do Dock**, encerrar a sessão, reiniciar ou desligar → o mesmo que o "Quit" do menu nativo. O sistema espera no máximo 2 segundos. Se algo seria perdido, o aplicativo fica aberto e faz a pergunta, e o macOS cancela o fim da sessão: depois de responder, a pessoa pede de novo. Se a página não responde, o aplicativo termina.

## Resultado esperado
Os itens de menu disparam os mesmos comandos da paleta. O menu da barra é caminhável; a barra de menu nativa, a bandeja e os controles da janela são superfícies do sistema operacional, não dirigíveis pela ponte e2e — por isso o fluxo é parcial.
