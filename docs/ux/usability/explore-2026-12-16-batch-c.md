# preview-modes-and-find + find-in-files — exploração e2e de 2026-12-16 (triagem estática, fase 1, lote c)

- **Fluxos:** [`preview-modes-and-find`](../flows/editing-and-preview/preview-modes-and-find.md) · [`find-in-files`](../flows/navigation/find-in-files.md) · **Cartas:** [`docs/ux/charters/preview-modes-and-find.md`](../charters/preview-modes-and-find.md), [`docs/ux/charters/find-in-files.md`](../charters/find-in-files.md)
- **Persona:** `novice`/`skeptical` (conforme a carta) · **Data:** 2026-12-15/16 (execução do `e2e explore`); triagem estática em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace`
- **Método:** fase 1 **estática** — o `e2e explore` levantou 18 hipóteses em `preview-modes-and-find` e 1 em `find-in-files` (`run.explore.findings`); cada uma foi classificada lendo o caminho do app e o caminho da engine, sem rodar o app (a instância e2e está ocupada por uma fila de runs). Os repros foram escritos como drafts em `tests/e2e/tauri/bugbash/` (tag `bugbash`), no estilo das triagens anteriores; **nenhum draft rodou no app ainda** — a fase 2 roda, confirma os locators e decide o que ficou `undecidable`. Relatórios brutos: `.tmp/e2e-cli/explore/preview-modes-and-find-report.json` e `.tmp/e2e-cli/explore/find-in-files-report.json` (fora do repositório).
- **Veredito:** ⚠️ completável com atrito — 8 defeitos de app (5 causas), 1 artefato de engine (corrigido), 1 não-defeito novo pinado, 9 duplicados

## Achados (priorizados)

| # | Severidade | Finding | Veredito | Evidência |
|---|---|---|---|---|
| PV-13 | média | Closing one of two “guide.adoc” tabs closed both tabs but kept its pane and find state | **defeito de app** | `closeTabs` tira um da lista de trabalho mas publica filtrando por id (`packages/ui/src/composables/create-tab-store.ts:392`), removendo todo duplicado de mesmo id; o `nextId` resolve para o sobrevivente de mesmo id e o retorno precoce deixa a pane órfã; teste `close-duplicate-tab-orphans-pane.e2e.ts` (esperado falhar) |
| PV-10 | média | “Open in New Tab” on notes.md dropped the guide.adoc tab and created two notes.md tabs | **defeito de app** (classe do MRK-46, manifestação própria) | o popover do menu é descendente DOM da linha e o item “Open in New Tab” (`packages/ui/src/components/file-tree-item.tsx:506`) não para a propagação — o clique também chega ao `handleClick` da linha (`:696`) e recicla a aba preview (`create-tab-store.ts:296`); viola o contrato declarado em `apps/desktop/src/app.tsx:2680` (já aberto ⇒ ativar + fixar, “rather than duplicating”); teste `open-in-new-tab-duplicates.e2e.ts` (esperado falhar) |
| PV-15/PV-17 | média | “Undo” enabled on never-edited README.md tab (PV-15); “Go back” re-enables “Undo” on never-edited guide.adoc (PV-17) | **defeito de app** (PV-15 confirmado na fase 2; PV-17 não reproduz nesta via — pin) | a troca de documento no editor (`packages/ui/src/components/editor.tsx:595`) marca só a anotação customizada `externalContentSwap` (suprime `onChange`) sem `Transaction.addToHistory.of(false)`; o `historyField` do CodeMirror só pula `addToHistory === false`, então toda troca vira entrada desfazível e `canUndo` (`editor.tsx:405`, `undoDepth > 0`) acende numa aba pristina; teste `undo-enabled-after-switch.e2e.ts` (PV-15 esperado falhar; PV-17 pin na fase 2) |
| PV-5/PV-12 | média | Find-in-editor query/counter reset after mode switch and back (PV-5); both find bars lose query after opening/closing a New Tab (PV-12) | **defeito de app** (uma causa) | query/options vivem em `SearchOverlay` (`packages/ui/src/components/search-overlay.tsx:109`) e no editor (`editor.tsx:174`), mas só a visibilidade (`editorSearchOpen`, `create-app-state.ts:359`) sobe para o estado; Preview desmonta o editor (`pane-view.tsx:520`) e a aba vazia desmonta os dois painéis (`selectedFile` nulo fecha os dois `Show`), então as barras reabrem vazias; teste `find-query-lost-on-unmount.e2e.ts` (2 casos, esperado falhar) |
| PV-6/PV-7 | média | Editor/preview “Ignore case” state contradicts actual case handling | **defeito de app** (a11y, uma causa) | o toggle sinaliza o estado ativo só com a classe `search-option-btn-active` (`search-overlay.tsx:372`), sem `aria-pressed`; o reader (`tools/e2e-engine-tauri/src/reader.ts:216`) — como a tecnologia assistiva — só lê `pressed` de `aria-pressed`. O padrão nasce ativo (`ignoreCase: true`, `search-overlay.tsx:111`), então o primeiro toque liga o modo sensível, aparentemente “ao contrário”; teste `find-ignore-case-pressed-state.e2e.ts` (2 casos, esperado falhar) |
| FIF-1 | — | Menu has no search-in-files item, so the workspace search panel is unreachable | **artefato de engine, corrigido** | a feature existe e é shortcut-first: Ctrl+Shift+F alterna o painel (`apps/desktop/src/app.tsx:1641`, comando `nav.findInFiles` em `:3023`, handler com `preventDefault` em `:3478`); o Menu do banner é mínimo por desenho (`packages/ui/src/components/toolbar.tsx:261`); quem recusava a tecla era a engine — correção em `tools/e2e-engine-tauri/src/perform.ts:426` (+ testes); teste `search-in-files-shortcut.e2e.ts` fixa o fluxo |
| PV-9 | baixa | Font size counter moves in uneven steps: 28→32→40→48, then −8 on decrease | **não é defeito** (escala intencional) | o contador anda pela lista fixa `FontSizes = [13,14,15,16,18,20,24,28,32,40,48]` (`packages/core/src/font-prefs.ts:16`), um índice por toque (`packages/ui/src/components/content-toolbar.tsx:41`/`:48`); os passos crescem com o tamanho — exatamente a sequência observada; teste `font-size-steps.e2e.ts` fixa a escala |
| PV-1/PV-2/PV-14 | — | Preview renders emphasis/include sentences with stray nodes (PV-1/PV-2); preview find shows “1/1” for “emphasis” whose paragraph renders “Body paragraph with .” (PV-14) | **não é defeito — duplicado da triagem edit-save (#6)** | as frases são íntegras na fixture (`partials/intro.adoc`: “This text is included from `partials/intro.adoc` via `include::`.”); `<em>`/`<code>` inline viram nós separados na árvore semântica e o find do preview varre os text nodes do artigo (`search-overlay.tsx:160`), contando o `<em>emphasis</em>` visível; o include resolve (`packages/core/src/asciidoc.ts:70`/`:195`); já pinado por `preview-include-and-emphasis.e2e.ts` — sem teste novo |
| PV-3 | — | “Split editor” disables mode tabs and shows empty “Select a file” pane with guide.adoc open | **duplicado — intencional já pinado** | `splitFromActive` (`packages/ui/src/composables/create-pane-manager.ts:102`) abre painel novo e vazio e o ativa; pinado por `split-editor-empty-pane.e2e.ts` — sem teste novo |
| PV-4 | — | Opening notes.md from the tree replaced the guide.adoc tab instead of adding a second tab | **duplicado — intencional já pinado** | reciclagem da aba preview (máx. uma por painel, `create-tab-store.ts:296`); pinado por `tree-click-replaces-preview-tab.e2e.ts` — sem teste novo |
| PV-8 | — | “Toggle table of contents” button toggles the chat panel; no table of contents exists | **duplicado da triagem edit-save (#5)** | mesmo toggle do painel direito (`app-shell.tsx:918`); pinado por `toc-toggle-hides-chat.e2e.ts` — sem teste novo |
| PV-11 | — | Empty “New Tab” pane says “Choose an .adoc file” although .md files preview fine | **duplicado do MRK-50** | `empty_select_file_hint` (`packages/i18n/messages/en.json:52`, renderizado em `empty-state.tsx:193`); pinado por `empty-pane-adoc-copy.e2e.ts` — sem teste novo |
| PV-16/PV-18 | — | “Go back”/“Go forward” ping-pong between two files and never become disabled | **duplicado da triagem edit-save (#14)** | a navegação em si não empilha nada: `navigateToStackEntry` move o índice e ativa a aba (`apps/desktop/src/lib/navigation.ts:146`), e ativar aba aberta não empilha (`handleActivateTab` sem pushHistory, `apps/desktop/src/app.tsx:3308`); quem enche a pilha de entradas alternadas/duplicadas é o re-open pela árvore empilhando a cada clique (`pushNavHistory` sem dedupe, `create-app-state.ts:1411`; `selectTab` com push em `tab-actions.ts:158`) — o mecanismo do #14, cujo draft `go-back-duplicate-entry.e2e.ts` já cobre a classe; sem teste novo |

## Artefato de engine corrigido (FIF-1) — e o limite da prova

A engine recusava **toda** combinação Ctrl/Cmd exceto Ctrl+A (`execPress` em `tools/e2e-engine-tauri/src/perform.ts`): um `KeyboardEvent` sintético nunca roda o default nativo, então a regra era “emula ou recusa”. Para atalhos de app isso é largo demais — o handler do app é um listener de `keydown` em `window` que age e chama `preventDefault` (o catálogo de atalhos faz isso em todo comando; o do editor, Ctrl+F em `editor.tsx:547`, também), e o evento sintético que borbulha entrega exatamente isso. A recusa nomeada fez a exploração concluir “não existe busca no workspace” a partir do Menu mínimo.

O fix (mesmo slice): combinação Ctrl/Cmd (+Shift, sem Alt) de qualquer tecla fora select-all é **despachada** (`keydown`/`keyup` apenas — sem inserção, sem default emulado) e só reporta sucesso quando um handler a **reivindica** com `preventDefault` no `keydown`; sem reivindicação, recusa nomeada depois do dispatch, sem mutar nada. Alt continua recusado antes do dispatch; Shift+letra usa a forma maiúscula (a derivável); Shift+dígito/pontuação segue recusado (forma depende do layout). Testes unitários em `tools/e2e-engine-tauri/tests/perform-press.test.ts` (Ctrl+Shift+F reivindicado despacha com modificadores sem inserir; Ctrl+Z não reivindicado recusa após o dispatch com o valor intacto; Ctrl+F reivindicado em contenteditable despacha em vez de recusar; Ctrl+Tab reivindicado despacha a tecla nomeada; Alt e Ctrl+Shift+1 recusados antes do dispatch), cada um morto por mutação na cópia descartável (restaurar a recusa total → os 3 casos reivindicados + o de recusa-após-dispatch falham; remover a checagem de reivindicação → só o caso não-reivindicado falha; controle restaurado verde, suíte da engine 111/111). `MIGRATION.md` atualizado na tabela de teclas do `press`.

Limite honesto: estaticamente não dá para provar que o listener do app reivindica Ctrl+Shift+F na WebKitGTK real sob evento sintético — mas é o mesmo caminho `keydown` borbulhando que os handlers já usam para Escape/F2 nos testes existentes, e o spec bun `palettes.webview.test.ts:649` já prova o atalho no app real por outro harness. A fase 2 roda `search-in-files-shortcut.e2e.ts` e fecha a questão; se algum handler não reivindicar, o `press` recusa nomeado em vez de fingir sucesso.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Fechar uma aba duplicada fecha as duas e orfana a pane

- **Passos:** deixar duas abas do mesmo arquivo abertas (via “Open in New Tab” + reabrir pela árvore) → fechar uma delas pelo “Close Tab”.
- **Esperado:** fecha só aquela aba; a outra guia continua correspondendo ao documento na tela.
- **Atual:** as duas abas somem da barra, mas a pane, o breadcrumb e as barras de busca continuam mostrando o arquivo — nenhum tab corresponde ao documento visível.
- **Severidade:** medium

### 2. [app] “Open in New Tab” derruba outra aba e duplica a sua

- **Passos:** abas `guide.adoc` + `README.md` abertas → “More options” de `notes.md` → “Open in New Tab”.
- **Esperado:** uma terceira aba `notes.md` (selecionada), as outras duas intactas.
- **Atual:** a aba `guide.adoc` some e a barra mostra `notes.md` duas vezes.
- **Severidade:** medium

### 3. [app] “Undo” fantasma em documento nunca editado após trocar de aba / navegar

- **Passos:** abrir dois arquivos sem editar → alternar entre as abas (ou ir e voltar com “Go back”).
- **Esperado:** Undo/Redo desabilitados nos dois.
- **Atual:** Undo habilita após a primeira troca — a troca de conteúdo entra no histórico do editor como edição desfazível (desfazer restauraria o texto do arquivo anterior no buffer atual).
- **Severidade:** medium

### 4. [app] Barras de busca perdem a query ao desmontar (modo Preview / aba vazia)

- **Passos:** “Find in editor” com `Sample` (contador 1/2) → Preview → voltar a “Edit & Preview”; ou abrir/fechar uma “New Tab” com as duas barras preenchidas.
- **Esperado:** a barra reabre com a mesma query e contador.
- **Atual:** reabre vazia, `0/0` — a visibilidade da barra sobrevive, a query não.
- **Severidade:** medium

### 5. [app] Toggle “Ignore case” não expõe o estado (sem `aria-pressed`)

- **Passos:** abrir o find (editor ou preview), digitar `sample` minúsculo.
- **Esperado:** matching é case-insensitive **e** o botão se declara pressionado; cada toque alterna os dois juntos.
- **Atual:** o botão nunca se declara pressionado; o primeiro toque desliga o ignore-case, contra a aparência.
- **Severidade:** medium

## Phase 2 — to confirm on the app

- [ ] Rodar os 7 drafts novos no app real (`bugbash`): os `fail` dos defeitos de app (PV-5/PV-12, PV-6/PV-7, PV-10, PV-13, PV-15/PV-17) devem falhar pelo motivo certo; os plain (PV-9, FIF-1) devem passar.
- [ ] FIF-1: confirmar que `press("Control+Shift+f")` via locator é reivindicado pelo handler do app na WebKitGTK real (o painel abre); se o locator de `press` exigir outro alvo/forma, ajustar o draft.
- [ ] PV-10/PV-13: confirmar os passos que produzem as abas duplicadas no app (o draft encadeia PV-10 → re-open pela árvore, como na run); se o setup divergir, documentar a sequência real nos headers.
- [ ] PV-15/PV-17: confirmar que o Undo habilitado desfaz para o conteúdo do arquivo anterior (prova do risco, só em cópia descartável — nunca commitar o buffer restaurado).
- [ ] PV-5/PV-12: confirmar os locators dos inputs de find (placeholder) e dos contadores (leitura via DOM `.search-count` — os dois contadores têm o mesmo texto, então o draft ordena antes de comparar).
- [ ] PV-6/PV-7: confirmar a sintaxe do locator/assert de estado (`aria-pressed` via atributo); o comportamento (contador 1/2 ↔ 0/0 por toque) já é o controle.
- [ ] PV-9: devem passar como estão (escala pinada); conferir só o locator do contador (texto puro `15`…`48`).

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos achados, as linhas de código da tabela e os testes `bugbash` nomeados. Logs dos gates e das mutações ficam junto ao relatório da sessão (`tric-impl-20261216T023849.*.log` no diretório de relatórios do soho).
