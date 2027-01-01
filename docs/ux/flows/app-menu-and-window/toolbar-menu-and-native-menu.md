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
  - `apps/desktop/src/lib/system-quit.test.ts`
  - `tests/e2e/mac/system-quit.ts`
  - `tests/e2e/session-end/linux.ts`
  - `tests/e2e/session-end/windows.ts`
  - `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`
  - `apps/desktop/src-tauri/src/mcp_programs/tests.rs`
  - `tests/e2e/tauri/bugbash/go-back-duplicate-entry.e2e.ts`
  - `packages/ui/src/components/window-controls-above-modals.vtest.tsx`
  - `tests/e2e/tauri/window-buttons-over-a-dialog.e2e.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/components/window-controls.tsx
  - packages/ui/src/lib/above-modals.ts
  - packages/ui/src/styles/index.css
  - apps/desktop/src/lib/menu.ts
  - apps/desktop/src/lib/tray.ts
  - apps/desktop/src/lib/tray-icon.ts
  - apps/desktop/src/lib/tray-native.ts
  - apps/desktop/src/lib/window-close.ts
  - apps/desktop/src/lib/quit.ts
  - apps/desktop/src/lib/system-quit.ts
  - apps/desktop/src-tauri/src/system_quit.rs
  - apps/desktop/src-tauri/src/win_quit.rs
  - apps/desktop/src-tauri/src/linux_quit.rs
  - apps/desktop/src-tauri/src/mcp_programs.rs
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
  - 10 it ends the session of Windows
  - 11 it closes the app from outside of it
  - 12 it closes the app
  - 13 it needs a terminal
---

## Objetivo do usuário
Alcançar as ações de nível de aplicativo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar no ⋯** ("Menu") → "Open Folder", o submenu "Open Recent", o submenu "Window" ("Minimize to tray", "Quit app", "Keep the app running"), "Settings", "Export PDF" ("Save a copy…" com um PDF no painel em uso) e "Check for Updates" aparecem.
2. **Usar o menu nativo do sistema** → ele espelha o menu da barra, com os mesmos atalhos aceleradores. O item da exportação tem as mesmas palavras nos dois, no idioma do aplicativo.
3. **Clicar nas setas de voltar e avançar** ("Go back" / "Go forward") → navegam pelo histórico do documento. Entram no histórico o que a pessoa faz mudar o documento na tela: abrir um arquivo, clicar numa aba, `Ctrl+Tab`, a aba que fecha e a que pega o lugar dela, o foco que passa para o outro painel e o rascunho do "+" enquanto a aba dele está aberta; cada entrada guarda o painel onde o documento foi visto, e o mesmo arquivo nos dois painéis são duas entradas. O que o aplicativo faz sozinho não entra: a releitura por mudança no disco, a renomeação e o próprio passo de "Go back" ou "Go forward". Um documento que o aplicativo mostrou sozinho, como o que a sessão traz de volta, entra quando a pessoa sai dele: "Go back" leva a ele. Entrar em outro lugar, inclusive trocar de aba, desfaz o que havia adiante, e duas entradas iguais seguidas nunca se repetem; o histórico guarda os últimos 200 lugares. Um "Go back" leva ao documento de antes no painel dele: o painel entra em uso, e um documento cujo painel fechou aparece no painel que ficou com ele, ou é aberto, ali, como um clique na árvore faz hoje. Clicar na árvore no arquivo que já está aberto não põe nada no histórico: um só "Go back" leva ao arquivo anterior. Um arquivo que não existe mais é pulado, sem pergunta nem aviso: um só clique leva ao anterior que ainda existe, e "Go forward" volta para onde a pessoa estava. Um rascunho cuja aba já fechou é pulado, como um arquivo que se foi. Um arquivo renomeado ou movido no aplicativo abre pelo novo nome. Um arquivo que a árvore não lista (oculto, por exemplo), mas está no disco, abre e continua na tela. Com um disco que não responde, abrir outro arquivo e clicar de novo na seta não espera por ele. Os arquivos de uma pasta fechada são pulados até ela ser aberta de novo. A seta fica desativada quando nada mais pode abrir naquela direção.
4. Os controles da janela minimizam, maximizam e fecham o aplicativo. Com qualquer diálogo, menu ou paleta do aplicativo aberto eles continuam funcionando: ficam por cima do fundo escuro do modal, o toque neles não fecha o diálogo aberto nem tira dele o teclado (depois de minimizar e voltar, o teclado está onde estava), e eles não entram na ordem do `Tab` — o `Tab` continua dando a volta só dentro do diálogo. São a camada persistente da biblioteca (`packages/ui/src/lib/above-modals.ts`), e o que o topo real faz com um toque de verdade é provado no aplicativo por `tests/e2e/tauri/window-buttons-over-a-dialog.e2e.ts`.
5. Variação: o comportamento de fechar depende da preferência de janela (minimizar para a bandeja ou sair). O menu do ícone da bandeja fica no idioma do aplicativo e muda junto com ele.
6. Variação: com um rascunho com texto, **sair pelo botão de fechar (preferência "Quit app"), pelo "Quit" da bandeja ou pelo "Quit" do menu nativo** (`Cmd+Q` no macOS) → o aplicativo faz a mesma pergunta; se a janela estava escondida ou minimizada, ela aparece antes. **Clicar em "Cancel"** → ele continua aberto, com a janela à vista. Pedir para sair outra vez com a pergunta aberta não abre uma segunda pergunta nem fecha o aplicativo.
7. Variação: sem rascunho com texto e com tudo escrito no disco, sair não pergunta nada nem mostra a janela; o texto e o desenho mudados logo antes são escritos primeiro, por no máximo 2 segundos.
8. Variação: com um texto não salvo de um arquivo que mudou no disco, sumiu, não aceitou a escrita ou está aberto com outro texto no outro painel, **sair** → a pergunta "Unsaved changes" diz o nome do arquivo, e o disco não é tocado. **Clicar em "Cancel"** → o texto continua na aba, sem salvar. **Clicar em "Quit"** → o aplicativo termina sem escrever esse arquivo.
   - Um desenho entra na mesma pergunta, pelo nome do arquivo, quando outro programa mudou o arquivo, o disco não aceitou a escrita ou ela não terminou em 2 segundos. **Clicar em "Cancel"** → o desenho continua no aplicativo; se o disco ainda recusa, um aviso diz o motivo, uma vez por arquivo, e o desenho é salvo sem outro traço quando o disco voltar a aceitar (uma nova tentativa a cada 5 segundos, também depois de outro traço, de `Ctrl+S` ou com outra aba na tela). Se outro programa apagou o arquivo, ele só é criado de novo com um gesto da pessoa: um traço, `Ctrl+S` ou "Save and close". Com o arquivo mudado por outro programa, a faixa sobre o desenho continua esperando a escolha.
   - Traços feitos em um rascunho de desenho com a pergunta aberta não estavam nela: depois de **"Quit"**, o aplicativo pergunta outra vez.
9. Variação (macOS): **"Quit" no menu do ícone do Dock**, encerrar a sessão, reiniciar ou desligar → o mesmo que o "Quit" do menu nativo. O sistema espera no máximo 2 segundos. Se algo seria perdido, o aplicativo fica aberto e faz a pergunta, e o macOS cancela o fim da sessão: depois de responder, a pessoa pede de novo. Se a página não responde, o aplicativo termina.
10. Variação (Windows): **sair da conta, reiniciar ou desligar** → com tudo no disco, o aplicativo não atrasa nada. Se há texto ou desenho ainda não salvo, ele segura o fim da sessão, com o motivo na tela do Windows ("There is text or a drawing that is not saved.", no idioma do aplicativo), e escreve o que é seguro. Se nada mais seria perdido, ele termina sozinho. Se sobra um rascunho ou um arquivo que não pôde ser salvo, a janela aparece com a pergunta de sempre, também quando estava na bandeja; depois da resposta, o motivo sai da tela. **Escolher "desligar mesmo assim" no Windows** → o aplicativo escreve o que pode, por no máximo 2 segundos, e termina; o rascunho é perdido. O Windows pergunta ao aplicativo antes de terminar os processos da página. Se mesmo assim a página já terminou, ou travou, e tinha avisado que algo não estava salvo, o aplicativo não termina sozinho: o motivo continua na tela do Windows, e a pessoa escolhe. Nesse caso, **escolher "Cancelar" no Windows** → o aplicativo continua aberto, mas a página que terminou não volta: a janela não responde, e o texto que só ela tinha está perdido. Se ela não tinha avisado nada, o fim da sessão não espera. Um desligamento crítico e um instalador que troca os arquivos do aplicativo nunca são segurados.
11. Variação (Linux): **o sistema, um terminal que fecha ou `Ctrl+C` nele termina o aplicativo** (SIGTERM, SIGHUP, SIGINT) → o texto e o desenho mudados logo antes são escritos, por no máximo 2 segundos, e o aplicativo termina, também com a página travada. Isso vale também quando o sinal chega a todos os processos do aplicativo, como nesses três casos: o processo da página, que tem o texto, só termina depois de escrito o que podia ser salvo. Aqui nada pode ser cancelado: não há pergunta, e **um rascunho é perdido**, porque o texto não salvo vive só na memória e nunca vai para o disco sozinho. Um segundo SIGTERM ou SIGINT termina na hora. Quando a área de trabalho fecha as janelas antes (o Plasma 6 faz isso), vale o passo 5 ou 6: com a preferência "Quit app", a pergunta aparece antes.
12. Variação: com servidores MCP locais conectados, ou ainda conectando, **sair** → eles terminam com o aplicativo, junto com o que iniciaram. Isso só começa depois da resposta da pessoa e do texto escrito. A janela some logo, e os servidores terminam depois, sem ela na tela. Os que terminam logo não atrasam a saída; um que ignora o pedido atrasa até 2,5 segundos, ou 1 segundo no fim da sessão no Linux e no Windows, e é encerrado.
13. Variação (macOS e Linux): **abrir o aplicativo por um terminal e fechar o terminal depois** (`markdraw & disown`) → o aplicativo continua; os avisos que iriam para o terminal se perdem.

## Resultado esperado
Os itens de menu disparam os mesmos comandos da paleta. O menu da barra é caminhável; a barra de menu nativa, a bandeja e os controles da janela são superfícies do sistema operacional, não dirigíveis pela ponte e2e — por isso o fluxo é parcial.
