---
id: toolbar-menu-and-native-menu
name: Ações do menu do aplicativo
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução
walkable: partial
coverage:
  - `packages/ui/src/components/desktop-folders-apart.vtest.tsx`
  - `packages/ui/src/composables/desktop-history.vtest.ts`
  - `tests/e2e/tauri/go-back-over-a-gap.e2e.ts`
  - `apps/desktop/src/lib/tray.test.ts`
  - `packages/ui/src/composables/desktop-leaving.vtest.ts`
  - `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`
  - `tests/e2e/tauri/bugbash/go-back-duplicate-entry.e2e.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/components/window-controls.tsx
  - apps/desktop/src/lib/menu.ts
  - apps/desktop/src/lib/tray.ts
  - apps/desktop/src/lib/tray-icon.ts
  - apps/desktop/src/lib/tray-native.ts
  - apps/desktop/src/lib/window-close.ts
  - apps/desktop/src/lib/quit.ts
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
---

## Objetivo do usuário
Alcançar as ações de nível de aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar no ⋯** ("Menu") → "Open Folder", o submenu "Open Recent", o submenu "Window" ("Minimize to tray", "Quit app", "Keep the app running"), "Settings", "Export PDF" ("Save a copy…" com um PDF no painel em uso) e "Check for updates" aparecem.
2. **Usar o menu nativo do sistema** → ele espelha o menu da barra, com os mesmos atalhos aceleradores. O item da exportação tem as mesmas palavras nos dois, no idioma do aplicativo.
3. **Clicar nas setas de voltar e avançar** ("Go back" / "Go forward") → navegam pelo histórico do documento. Clicar na árvore no arquivo que já está aberto não põe nada no histórico: um só "Go back" leva ao arquivo anterior. Um arquivo que não existe mais é pulado, sem pergunta nem aviso: um só clique leva ao anterior que ainda existe, e "Go forward" volta para onde a pessoa estava. Um arquivo renomeado ou movido no aplicativo abre pelo novo nome. Um arquivo que a árvore não lista (oculto, por exemplo), mas está no disco, abre e continua na tela. Com um disco que não responde, abrir outro arquivo e clicar de novo na seta não espera por ele. Os arquivos de uma pasta fechada são pulados até ela ser aberta de novo. A seta fica desativada quando nada mais pode abrir naquela direção.
4. Os controles da janela minimizam, maximizam e fecham o aplicativo.
5. Variação: o comportamento de fechar depende da preferência de janela (minimizar para a bandeja ou sair).
6. Variação: com um rascunho com texto, **sair pelo botão de fechar (preferência "Quit app"), pelo "Quit" da bandeja ou pelo "Quit" do menu nativo** (`Cmd+Q` no macOS) → o aplicativo faz a mesma pergunta; se a janela estava escondida ou minimizada, ela aparece antes. **Clicar em "Cancel"** → ele continua aberto, com a janela à vista. Pedir para sair outra vez com a pergunta aberta não abre uma segunda pergunta nem fecha o aplicativo.
7. Variação: sem rascunho com texto e com tudo escrito no disco, sair não pergunta nada nem mostra a janela; o texto e o desenho mudados logo antes são escritos primeiro, por no máximo 2 segundos.
8. Variação: com um texto não salvo de um arquivo que mudou no disco, sumiu, não aceitou a escrita ou está aberto com outro texto no outro painel, **sair** → a pergunta "Unsaved changes" diz o nome do arquivo, e o disco não é tocado. **Clicar em "Cancel"** → o texto continua na aba, sem salvar. **Clicar em "Quit"** → o aplicativo termina sem escrever esse arquivo.
   - Um desenho entra na mesma pergunta, pelo nome do arquivo, quando outro programa mudou o arquivo, o disco não aceitou a escrita ou ela não terminou em 2 segundos. **Clicar em "Cancel"** → o desenho continua no aplicativo; se o disco ainda recusa, um aviso diz o motivo, uma vez por arquivo, e o desenho é salvo sem outro traço quando o disco voltar a aceitar (uma nova tentativa a cada 5 segundos, também depois de outro traço, de `Ctrl+S` ou com outra aba na tela). Se outro programa apagou o arquivo, ele só é criado de novo com um gesto da pessoa: um traço, `Ctrl+S` ou "Save and close". Com o arquivo mudado por outro programa, a faixa sobre o desenho continua esperando a escolha.
   - Traços feitos em um rascunho de desenho com a pergunta aberta não estavam nela: depois de **"Quit"**, o aplicativo pergunta outra vez.

## Resultado esperado
Os itens de menu disparam os mesmos comandos da paleta. O menu da barra é caminhável; a barra de menu nativa, a bandeja e os controles da janela são superfícies do sistema operacional, não dirigíveis pela ponte e2e — por isso o fluxo é parcial.
