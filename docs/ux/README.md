# Fluxos de UX do Markdraw (desktop)

Catálogo de jornadas de uso do aplicativo desktop, no formato da skill `ux-flows`.
Cada jornada é um arquivo em `docs/ux/flows/<feature>/<id>.md`, com metadados no frontmatter (`id`, `name`, `persona`, `entry`, `preconditions`, `walkable`, `coverage`, `files` e os campos de [Explorar uma jornada](#explorar-uma-jornada)) e os passos em português (pt-BR) com os rótulos da interface citados em inglês, exatamente como estão em `packages/i18n/messages/en.json` (o idioma da instância e2e).

## Índice por feature

| Feature | Jornadas |
|---|---|
| workspace | `open-folder-first-run` (partial)<br>`reopen-recent-folder` (yes) |
| files-and-tabs | `open-file-from-tree` (yes)<br>`create-rename-delete-in-tree` (yes)<br>`move-in-tree` (yes)<br>`close-and-reopen-tab` (yes) |
| editing-and-preview | `edit-save-document` (yes)<br>`preview-modes-and-find` (yes)<br>`open-media-and-diagram-files` (yes) |
| navigation | `quick-open-file` (yes)<br>`command-palette-run` (yes)<br>`go-to-symbol-and-workspace-symbol` (yes)<br>`find-in-files` (yes)<br>`outline-and-references-panel` (yes)<br>`split-panes` (yes) |
| settings-and-help | `open-settings-and-switch-theme` (yes)<br>`settings-sections-tour` (yes) |
| ai-panel | `ai-send-and-reply` (yes)<br>`ai-stop-stream` (yes)<br>`ai-edit-resend-and-regenerate` (yes)<br>`ai-error-and-retry` (yes)<br>`ai-tool-activity-and-approval` (yes)<br>`ai-attachments-and-context` (partial)<br>`ai-inline-selection-actions` (partial)<br>`ai-model-and-mode-selection` (partial)<br>`ai-history-threads` (partial)<br>`ai-empty-states` (partial)<br>`ai-plan-mode` (yes) |
| mcp-and-settings-ai | `mcp-add-stdio-server` (yes)<br>`mcp-external-client-approval` (partial)<br>`settings-connect-provider` (no) |
| app-menu-and-window | `toolbar-menu-and-native-menu` (partial)<br>`export-pdf` (partial)<br>`about-and-updates` (no) |

`walkable`: `yes` = concluível na instância e2e isolada só com ações visíveis da interface; `partial` = concluível em parte (diálogo nativo, mock roteirizado ou superfície do sistema limitam um trecho); `no` = não caminhável no ambiente isolado (exige chaves, rede ou updater desligado).

## Como caminhar um fluxo

A instância e2e isolada (`app.markdraw-e2e`, dados vazios) é a superfície de caminhada: a configuração de IA vazia cai no mock de DEV, e a fixture `apps/desktop/e2e/fixtures/sample-workspace` é o workspace de partida da maioria das jornadas.

```bash
E2E_HOLD=1 bash scripts/run-e2e.sh
```

Com `E2E_HOLD=1`, o script sobe a instância (e a ponte e o frontend) e fica parado em vez de rodar as specs e sair; `Ctrl+C` derruba só a árvore daquele processo. No macOS, acrescente `MARKDRAW_BACKGROUND=0`: sem ela, a janela fica no canto da tela e ignora o mouse, para não atrapalhar quem usa o computador. Caminhe a jornada como a `persona` declarada no frontmatter, usando apenas ações visíveis, e registre o último passo concluído e qualquer atrito.

## Explorar uma jornada

`e2e explore` caminha uma jornada com um modelo. O cabeçalho dela diz como começar, o que é permitido e o que prova que os passos aconteceram:

```yaml
start: recents
allows: [ai-mock]
steps:
  - 1 apps/desktop/src/app.tsx#handleOpenRecentFolder
  - 2 packages/ui/src/components/app-shell.tsx#pane.setScrollToLine?.(heading.line);
skip:
  - 3 it installs an update
```

- `start`: `workspace` (a pasta de exemplo aberta; é o padrão), `recents` (nenhuma pasta aberta, a de exemplo na lista de recentes) ou `empty` (nenhuma pasta, nenhum recente).
- `allows`: o que a jornada pode fazer além do padrão. `ai-mock`: enviar mensagens no painel de IA, respondidas pelo mock roteirizado. `settings`: abrir as configurações e mudar preferências. `mcp-local`: conectar só o servidor `apps/desktop/e2e/fixtures/mcp-echo-server.mjs`. Com qualquer um deles, a execução para antes de começar se houver um provedor ou modelo configurado na instância, ou um Ollama ou LM Studio respondendo na máquina.
- `steps`: `<passo> <arquivo>#<código>`, o código que só roda quando o passo acontece: o nome de uma função, ou um trecho que aparece uma vez no arquivo. O que já roda na abertura do aplicativo, no estado inicial ou em outro passo da jornada não prova nada, nem o que ninguém chama. Um passo sem prova aqui não é conferido, e a saída da execução diz quais são.
- `skip`: `<passo> <motivo>`, o que fica fora da exploração. Se o passo também está em `steps`, só a parte dita no motivo fica fora.
- `blocked`: o motivo pelo qual nenhuma exploração caminha a jornada, como `"it needs the key of a real provider"`. Ela é recusada pelo nome, e não leva os outros campos.

Um valor ou campo desconhecido é erro, nunca o padrão. Nenhuma jornada abre um diálogo do sistema, sai do aplicativo, instala uma atualização, usa uma chave real ou abre uma pasta fora das cópias: isso é dito ao modelo, não impedido pelo aplicativo.

```bash
node tools/explore/explore.mjs --check reopen-recent-folder export-pdf # só diz quais são recusadas
node tools/explore/explore.mjs reopen-recent-folder                    # explora, com contadores
bun test --conditions browser tools/explore                                               # os testes destes scripts
```

Conta como terminada a exploração em que o modelo disse que terminou. A que chegou ao limite de passos também conta, se todos os passos têm prova e aconteceram; só os que começam com "Variação" e os de `skip` podem ficar sem prova. Tempo, interrupção ou erro a deixam `partial`. Se o modelo disse que terminou e um passo de `steps` não rodou, a execução termina com o código 3: o `record` a grava como `partial`, e a lista do que faltou fica na saída e em `losses`, no `run.json` dela. O código 4 diz que o aplicativo usou um comando de provedor real; isso é visto depois da execução, não a impede. A trava da janela, a variável do Hyprland e a chave do modelo são de quem chama o script.

## Mapa de cobertura

Cobertura existente por jornada, conforme o relatório de descoberta aprovado. `—` = nenhum arquivo:linha mapeado na descoberta.

| Jornada | Caminhável | Cobertura existente |
|---|---|---|
| `open-folder-first-run` | partial | `packages/ui/src/components/empty-state.vtest.tsx:8`, `packages/ui/src/components/empty-state.vtest.tsx:20`, `tests/e2e/tauri/golden-path.e2e.ts:86`, `tests/e2e/tauri/golden-path.e2e.ts:121`, `tests/e2e/tauri/folder-drop-html5.e2e.ts:146`, `tests/e2e/tauri/folder-drop-html5.e2e.ts:195`, `tests/e2e/tauri/folder-drop-html5.e2e.ts:272` |
| `reopen-recent-folder` | yes | `packages/ui/src/components/empty-state.vtest.tsx:41`, `packages/ui/src/components/empty-state.vtest.tsx:62`, `packages/ui/src/components/empty-state.vtest.tsx:94`, `packages/ui/src/components/empty-state.vtest.tsx:122`, `packages/ui/src/components/empty-state.vtest.tsx:145`, `packages/ui/src/components/empty-state.vtest.tsx:164` |
| `open-file-from-tree` | yes | `packages/ui/src/components/file-tree.vtest.tsx:87`, `packages/ui/src/components/file-tree.vtest.tsx:102`, `packages/ui/src/components/file-tree.vtest.tsx:122`, `packages/ui/src/components/file-tree.vtest.tsx:182`, `tests/e2e/tauri/open-files-in-a-row.e2e.ts:52`, `tests/e2e/tauri/open-files-in-a-row.e2e.ts:69`, `tests/e2e/tauri/open-files-in-a-row.e2e.ts:91`, `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:103`, `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:147`, `tests/e2e/tauri/document-keeps-its-folder.e2e.ts:190`, `tests/e2e/tauri/close-workspace-unsaved-tabs.e2e.ts:445`, `packages/ui/src/composables/document-root.vtest.ts` |
| `create-rename-delete-in-tree` | yes | `packages/ui/src/components/file-tree.vtest.tsx:230`, `packages/ui/src/components/file-tree.vtest.tsx:258`, `tests/e2e/tauri/golden-path.e2e.ts:103` |
| `move-in-tree` | yes | `tests/e2e/tauri/move-in-tree.e2e.ts`, `packages/ui/src/components/file-tree.vtest.tsx:1010`, `packages/ui/src/components/file-tree.vtest.tsx:1032`, `packages/ui/src/components/file-tree.vtest.tsx:2526`, `apps/desktop/src/lib/folder.test.ts:404`, `apps/desktop/src/lib/folder.test.ts:502` |
| `close-and-reopen-tab` | yes | `packages/ui/src/components/tab-bar.vtest.tsx:33`, `packages/ui/src/components/tab-bar.vtest.tsx:128`, `packages/ui/src/components/tab-bar.vtest.tsx:244`, `packages/core/src/tabs.test.ts` |
| `edit-save-document` | yes | `packages/ui/src/components/editor.vtest.tsx:59`, `packages/ui/src/components/editor.vtest.tsx:66`, `packages/ui/src/components/editor.vtest.tsx:101` |
| `preview-modes-and-find` | yes | `packages/ui/src/components/editor.vtest.tsx:90`, `packages/ui/src/components/editor.vtest.tsx:128`, `packages/ui/src/components/editor.vtest.tsx:299`, `packages/ui/src/components/preview.vtest.tsx:142`, `packages/ui/src/components/preview.vtest.tsx:154`, `tests/e2e/tauri/document-stays-in-the-preview.e2e.ts` |
| `open-media-and-diagram-files` | yes | `packages/ui/src/components/preview.vtest.tsx:142`, `apps/desktop/src/lib/media-asset.test.ts`, `packages/ui/src/components/preview-media-notice.vtest.tsx`, `tests/e2e/tauri/document-with-media.e2e.ts`, `tests/e2e/tauri/save-leaves-media.e2e.ts` |
| `quick-open-file` | yes | `packages/ui/src/components/quick-open.vtest.tsx:31`, `packages/ui/src/components/quick-open.vtest.tsx:106`, `packages/ui/src/components/quick-open.vtest.tsx:148`, `packages/ui/src/components/quick-open.vtest.tsx:155`, `packages/ui/src/components/quick-open.vtest.tsx:165`, `packages/ui/src/components/quick-open.vtest.tsx:191`, `apps/desktop/e2e/specs/palettes.webview.test.ts:141`, `apps/desktop/e2e/specs/palettes.webview.test.ts:265`, `packages/ui/src/components/palette-notice.vtest.tsx`, `tests/e2e/tauri/recent-files-follow-the-person.e2e.ts` |
| `command-palette-run` | yes | `packages/ui/src/components/command-palette.vtest.tsx:21`, `packages/ui/src/components/command-palette.vtest.tsx:63`, `packages/ui/src/components/command-palette.vtest.tsx:129`, `apps/desktop/e2e/specs/palettes.webview.test.ts:160`, `apps/desktop/e2e/specs/palettes.webview.test.ts:181` |
| `go-to-symbol-and-workspace-symbol` | yes | `apps/desktop/e2e/specs/palettes.webview.test.ts:237`, `packages/ui/src/components/symbol-palette.vtest.tsx` |
| `find-in-files` | yes | `apps/desktop/e2e/specs/palettes.webview.test.ts:325`, `apps/desktop/e2e/specs/palettes.webview.test.ts:621`, `apps/desktop/e2e/specs/palettes.webview.test.ts:649`, `packages/ui/src/components/find-in-files.vtest.tsx` |
| `outline-and-references-panel` | yes | `packages/ui/src/components/toc-panel.vtest.tsx`, `packages/ui/src/components/backlinks-list.vtest.tsx`, `packages/ui/src/components/preview.vtest.tsx:281` |
| `split-panes` | yes | `apps/desktop/e2e/specs/palettes.webview.test.ts:371`, `apps/desktop/e2e/specs/palettes.webview.test.ts:418`, `apps/desktop/e2e/specs/palettes.webview.test.ts:463`, `apps/desktop/e2e/specs/palettes.webview.test.ts:509`, `apps/desktop/e2e/specs/palettes.webview.test.ts:570`, `packages/ui/src/components/pane-view.vtest.tsx`, `packages/ui/src/components/pane-splitter.vtest.tsx`, `tests/e2e/tauri/bugbash/middle-click-closes-own-pane.e2e.ts`, `tests/e2e/tauri/quit-unsaved-draft.e2e.ts`, `packages/ui/src/composables/collapse-editor.vtest.tsx`, `tests/e2e/tauri/collapse-split-keeps-text.e2e.ts`, `packages/ui/src/composables/desktop-tab-actions.vtest.ts`, `tests/e2e/tauri/bugbash/split-tab-click-wrong-pane.e2e.ts` |
| `open-settings-and-switch-theme` | yes | `apps/desktop/e2e/specs/palettes.webview.test.ts:181`, `packages/ui/src/components/settings-dialog.vtest.tsx:41`, `packages/ui/src/components/settings-dialog.vtest.tsx:54` |
| `settings-sections-tour` | yes | `packages/ui/src/components/settings-dialog.vtest.tsx:41-203`, `packages/ui/src/components/shortcuts-help.vtest.tsx:10-77` |
| `ai-send-and-reply` | yes | `apps/desktop/e2e/specs/ai-panel.webview.test.ts:199`, `packages/ui-races/tests/ai-panel-scroll.tear.tsx` |
| `ai-stop-stream` | yes | `packages/ui/src/components/ai-panel.vtest.tsx`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:205` |
| `ai-edit-resend-and-regenerate` | yes | `packages/ui/src/components/ai-panel.vtest.tsx:186`, `packages/ui/src/components/ai-panel.vtest.tsx:2250`, `packages/ui/src/components/ai-message.vtest.tsx:40-124` |
| `ai-error-and-retry` | yes | `packages/ui/src/components/ai-panel.vtest.tsx`, `packages/ui/src/components/ai-message.vtest.tsx:202` |
| `ai-tool-activity-and-approval` | yes | `packages/ui/src/components/ai-tool-approval.vtest.tsx:24`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:42`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:53`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:70`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:79` |
| `ai-attachments-and-context` | partial | `packages/ui/src/components/ai-panel.vtest.tsx:398`, `packages/ui/src/components/ai-panel.vtest.tsx:422`, `packages/ui/src/components/ai-panel.vtest.tsx:1304-2291` |
| `ai-inline-selection-actions` | partial | `apps/desktop/src/lib/selection-shortcut.test.ts`, `packages/ui/src/composables/create-ai-inline-store.vtest.ts` |
| `ai-model-and-mode-selection` | partial | `packages/ui/src/components/ai-panel.vtest.tsx:349`, `packages/ui/src/components/ai-panel.vtest.tsx:365`, `packages/ui/src/components/ai-elements/model-selector.vtest.tsx` |
| `ai-history-threads` | partial | `packages/ui/src/components/chat-history-menu.vtest.tsx`, `packages/core/src/ai-chat-sessions.test.ts` |
| `ai-empty-states` | partial | `packages/ui/src/components/ai-panel.vtest.tsx:148` |
| `ai-plan-mode` | yes | `packages/ui/src/components/ai-plan.vtest.tsx`, `apps/desktop/src/lib/ai-artifacts.test.ts` |
| `mcp-add-stdio-server` | yes | `apps/desktop/e2e/specs/mcp.webview.test.ts:62-132`, `tests/e2e/tauri/mcp-server-ends.e2e.ts`, `apps/desktop/src-tauri/src/mcp_programs/tests.rs`, `packages/ui/src/components/settings-dialog.vtest.tsx`, `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:9`, `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:47` |
| `mcp-external-client-approval` | partial | `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:9`, `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:47`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:24`, `packages/ui/src/components/ai-tool-approval.vtest.tsx:42` |
| `settings-connect-provider` | no | `packages/ui/src/components/settings-dialog.vtest.tsx:64`, `packages/ui/src/components/settings-dialog.vtest.tsx:95`, `packages/ui/src/components/settings-dialog.vtest.tsx:140` |
| `toolbar-menu-and-native-menu` | partial | `apps/desktop/src/lib/tray.test.ts` |
| `export-pdf` | partial | `packages/core/src/command-palette.test.ts:36`, `packages/ui/src/composables/desktop-export-pdf.vtest.ts`, `packages/ui/src/composables/create-app-state.vtest.tsx`, `apps/desktop/src-tauri/src/lib.rs`, `tests/e2e/tauri/export-open-pdf.e2e.ts` |
| `about-and-updates` | no | `apps/desktop/src/lib/updater-drain.test.ts`, `apps/desktop/src/lib/updater-install.test.ts`, `apps/desktop/src/lib/updater-progress.test.ts`, `apps/desktop/src/lib/updater-window.test.ts` |

## Medir o que foi exercitado

O mapa acima diz onde há teste; a medida diz o que os testes realmente executaram em cada jornada. Ela não é um gate: não há limite mínimo nem job de CI.

```bash
node tools/coverage/coverage.mjs run                          # todas as suítes unitárias, com contadores
node tools/coverage/coverage.mjs run --only core              # uma suíte só
node tools/coverage/coverage.mjs report --missing             # a tabela por jornada e o que ninguém executou
node tools/coverage/coverage.mjs report --journey split-panes # uma jornada
```

- As suítes e os arquivos medidos estão em `coverage.config.json`. Os contadores só existem quando o comando define `COVERAGE_DIR`; `bun run test` continua igual. Na execução medida, os testes de propriedade usam uma semente fixa, para que duas medidas do mesmo conteúdo deem o mesmo número.
- Os números de uma jornada são os dos arquivos listados em `files:`, no frontmatter dela, qualquer que seja o teste que os executou. Ao mudar o código que implementa a jornada, atualize essa lista. Arquivos comuns a quase todas (`app.tsx`, `create-app-state.ts`, `app-shell.tsx`, `pane-view.tsx`) ficam de fora de propósito.
- Leia primeiro as funções: carregar um arquivo já executa as primeiras linhas dele. Uma linha executada não prova que algum teste conferiu o resultado.
- `report` sai com 3 enquanto algo não está medido. Hoje isso inclui o Rust e o site, com o motivo em `notMeasured`, e as fontes que ainda não rodaram nesta máquina.
- As medidas ficam em `.coverage-runs/`, fora do Git, e se somam enquanto o conteúdo dos arquivos for o mesmo. Uma execução que falhou deixa um aviso até a pasta dela ser apagada.
- As personas que as jornadas citam estão copiadas em `docs/ux/personas/`, porque o comando não lê a skill.

### A janela real: e2e e exploração

Pré-requisitos: os mesmos do e2e e da exploração no [`VALIDATION.md`](../../VALIDATION.md) (sessão Hyprland e, para explorar, `MARKDRAW_E2E_MODEL_API_KEY`).

As duas fontes são manuais: o `run` sem `--only` não as inclui, porque elas abrem a instância e2e isolada, uma por vez na máquina, com a página de desenvolvimento instrumentada:

```bash
# a suíte inteira do Tauri (mais de 10 minutos), ou só os arquivos dados
node tools/coverage/coverage.mjs run --only e2e-tauri -- bunx e2e run --target tauri --retries 0
node tools/coverage/coverage.mjs run --only e2e-tauri -- bunx e2e run --target tauri --retries 0 tests/e2e/tauri/shell.e2e.ts

# uma exploração de uma jornada, com a persona dela, e o registro no Git
node tools/explore/explore.mjs create-rename-delete-in-tree
node tools/coverage/coverage.mjs record --journey create-rename-delete-in-tree --persona power-user
```

- `record` escreve em `coverage-records/`: faça o commit junto com a mudança que ele prova. A exploração vale até um arquivo da jornada mudar. Se o comando dela terminar com erro, o registro fica `partial`.
- As explorações feitas antes desta medida não deixaram contadores e não podem ser registradas: a jornada continua `never explored` até uma nova exploração medida.
- A página envia os contadores ao servidor do Vite duas vezes por segundo e ao ser recarregada; `scripts/run-e2e.sh` pede os últimos antes de fechar o app. Quando se sabe que algo se perdeu (a página caiu, o app foi morto), a medida leva um aviso (`WARN`).
- O uso dos comandos do app conta só o nome e como terminou, `ok` ou `error`; argumentos e respostas nunca são guardados. Uma chamada que o próprio teste faz pela ponte não conta, nem um comando que não terminou antes da recarga.
- Os builds de produção nunca têm contadores, mesmo com `COVERAGE_DIR` definido.

## Fora do catálogo

Jornadas de navegador/extensão, provedores reais (chaves, CLIs e rede), atualização (updater desligado na configuração e2e), MCP remoto com OAuth e qualquer superfície que exija uma conta real ficam fora da instância isolada; as rotas documentadas nessas jornadas marcam `walkable: no`.
