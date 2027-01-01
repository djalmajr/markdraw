---
id: about-and-updates
name: Diálogo About e verificação de atualizações
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução
walkable: no
coverage:
  - `apps/desktop/src/lib/updater-drain.test.ts`
  - `apps/desktop/src/lib/updater-install.test.ts`
  - `apps/desktop/src/lib/updater-progress.test.ts`
  - `apps/desktop/src/lib/updater-window.test.ts`
  - `apps/desktop/src/lib/window-close.test.ts`
  - `packages/ui/src/composables/desktop-leaving.vtest.ts`
  - `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`
files:
  - packages/ui/src/components/about-dialog.tsx
  - packages/ui/src/components/update-available-dialog.tsx
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/lib/updater.ts
  - apps/desktop/src/lib/updater-progress.ts
  - apps/desktop/src/lib/quit.ts
  - packages/core/src/format-bytes.ts
start: workspace
steps:
  - 1 apps/desktop/src/app.tsx#setAboutOpen(true);
skip:
  - 2 the answer is a dialog of the system
  - 3 it installs an update
  - 4 it installs an update
  - 5 it installs an update
  - 6 it installs an update
---

## Objetivo do usuário
Identificar a versão em uso e saber se há atualização.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na paleta de comandos (`Ctrl+Shift+P`), **executar "Help: About Markdraw"** → o diálogo About mostra "Version" e "Commit" e o texto "AsciiDoc and Markdown viewer with diagrams, math, and live preview.".
2. **Clicar em "Check for Updates"** → o fluxo de atualização responde "Update available" ou "You are on the latest version of Markdraw.".
3. Variação: com um rascunho com texto e uma atualização disponível, **clicar em "Install and restart"** → o aplicativo pergunta sobre os rascunhos antes de baixar; **clicar em "Cancel"** → nada é baixado e a oferta continua na tela; **clicar em "Update and restart"** → a atualização é baixada, instalada e o aplicativo reinicia sem outra pergunta.
4. Variação: a última mudança de um arquivo ou desenho aberto é escrita no disco antes do download e outra vez antes da instalação, por no máximo 2 segundos cada vez. Um texto que não pode ser escrito (o arquivo mudou no disco, sumiu ou não aceitou a escrita) entra na pergunta de antes do download, com o nome do arquivo. Um desenho também, quando o arquivo mudou no disco, não aceitou a escrita ou ela não terminou a tempo. O que a pessoa aceitou perder não é escrito sozinho durante o download; se a atualização não acontece, é salvo.
5. Variação: um rascunho criado durante o download, ou um texto digitado ou um traço feito nesse tempo que não pode ser escrito, não se perde: nada é instalado, o aplicativo diz que há um rascunho ou um arquivo não salvo, e a oferta volta com os botões "Later" e "Install and restart".
6. Variação: durante o download, o **botão de fechar da janela** faz o mesmo que "Quit": pergunta pelos rascunhos e termina o aplicativo; **clicar em "Cancel"** → o download continua. Durante a instalação, a janela fica até o aplicativo reiniciar. Depois de uma falha, o botão volta ao que a pessoa escolheu.
7. Variação: em "Settings", **abrir "About"** → a seção mostra a versão, o "Commit", a frase sobre privacidade e dois botões: **clicar em "Privacy Policy"** → a página da política abre no navegador do sistema; **clicar em "Release Notes"** → as notas da versão aparecem no aplicativo.

## Resultado esperado
O diálogo identifica a versão e a verificação informa sobre atualizações. O fluxo não é caminhável na instância e2e: o app de desenvolvimento ou de teste não procura atualização ao abrir, e a verificação exige rede.
