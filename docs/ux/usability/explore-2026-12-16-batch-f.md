# ai-attachments-and-context + ai-history-threads + reopen-recent-folder + open-settings-and-switch-theme + settings-sections-tour + ai-inline-selection-actions — exploração e2e de 2026-12-16 (triagem estática, fase 1, lote f)

- **Cartas:** [`ai-attachments-and-context`](../charters/ai-attachments-and-context.md) · [`ai-history-threads`](../charters/ai-history-threads.md) · [`reopen-recent-folder`](../charters/reopen-recent-folder.md) · [`open-settings-and-switch-theme`](../charters/open-settings-and-switch-theme.md) · [`settings-sections-tour`](../charters/settings-sections-tour.md) · [`ai-inline-selection-actions`](../charters/ai-inline-selection-actions.md) (não há arquivos de fluxo para estas cartas em `docs/ux/flows/`)
- **Personas:** conforme cada carta (power-user em ai-history-threads; novice/skeptical nas demais) · **Data:** 2026-12-16 (execução dos `e2e explore`); triagem estática em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace`
- **Método:** fase 1 **estática** — os `e2e explore` levantaram 63 hipóteses nas seis cartas (`run.explore.findings`: 15 + 9 + 0 + 21 + 10 + 8); cada uma foi classificada lendo o caminho do app e o caminho da engine, sem rodar o app e sem chamadas de modelo (a instância e2e está ocupada por uma fila de explores; os achados de IA que só dizem “não consegui enviar” por política do operador são `not a defect (policy)` — nenhum achado deste lote é só isso, porque as cartas de IA proibiam enviar e os achados são de estado da UI). Os repros foram escritos como drafts em `tests/e2e/tauri/bugbash/` (tag `bugbash`), no estilo das triagens anteriores; **nenhum draft rodou no app ainda** — a fase 2 roda, confirma os locators e decide os `undecidable`. Os achados de IA rodaram com endpoint de modelo real, mas nenhum prompt foi enviado pelo operador. Relatórios brutos: `.tmp/e2e-cli/explore/<carta>-report.json` (fora do repositório), com o log `<carta>.log` ao lado.
- **Veredito:** ⚠️ completável com atrito — 31 defeitos de app (25 causas; 12 só de i18n), 7 artefatos de engine (5 causas), 13 não-defeitos, 7 duplicados, 5 undecidable (IN0 reclassificado: decisão de produto, ver F1 da revisão `trif-rev-20261216T045501`)

## Achados (priorizados)

### ai-attachments-and-context (AT)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| AT0 | 3 | Mention list: Enter inserts a newline instead of accepting the entry | **artefato de engine — corrigido, pinado na fase 2** | `selectMention` é chamado com `preventDefault` no branch de mention (`onKeyDown`, `packages/ui/src/components/ai-panel.tsx:919`); o branch Enter do `execPress` (`tools/e2e-engine-tauri/src/perform.ts:588`) emula a newline do textarea, o clique de botão e o submit **sem olhar `keydownPrevented`** (olha só para Tab em `:563` e para o scroll de setas) — o default nativo dispara por cima do handler que aceitou a menção | `mention-enter-engine.e2e.ts` (pin na fase 2) |
| AT1 | 4 | Mention entry click does not attach a chip; @token remains plain text | **não é defeito** (token inline por desenho; o caso PNG é duplicado do OM12) | `selectMention` substitui `@query` pelo token literal `"@label "` que **fica no texto** e esconde o item da barra de chips enquanto rastreado (`packages/ui/src/components/ai-panel.tsx:919`, `visibleContextItems` logo abaixo); pinado por unidade em `ai-panel.vtest.tsx` (“selecting a mention inserts '@label ' inline…”). Para `sample.png` o host pula o item silenciosamente — mesmo defeito já draftado em `add-to-chat-png.e2e.ts` (OM12) | `mention-token-and-skill-token.e2e.ts` (fixa o token; plain) |
| AT2 | 3 | "@media/" query hides all media/ files; folder selection never lists contents | **defeito de app** (filtro; drill-down não é defeito) | `fileMatches` filtra só por `f.label` (`packages/ui/src/components/ai-panel.tsx:884`), então a query com caminho casa só a pasta (`"media/"` carrega a barra no label); os path hints exibidos nunca são buscados. Selecionar a pasta anexar a listagem da subárvore é o desenho (`addFileMention` ramo `dir`, `apps/desktop/src/app.tsx`), sem lista de drill-down a exigir | `mention-path-filter.e2e.ts` (esperado falhar) |
| AT3 | 4 | Ctrl+L on a text selection inserts plain text "@notes.md:1-2" in the composer, not a chip | **não é defeito** (mesmo desenho do AT1) | `insertItemToken` (`packages/ui/src/components/ai-panel.tsx:777`) insere o token `@<label> ` e rastreia como item ref — o chip some da barra de propósito (“how tokened selection chips disappear”, `visibleContextItems`); pinado pelo bloco “inline selection tokens” em `ai-panel.vtest.tsx` | coberto pelo caso de menção em `mention-token-and-skill-token.e2e.ts` + unidade citada — sem draft novo (seleção no editor é o passo frágil da engine, ver Phase 2) |
| AT4 | 3 | notes.md chat context duplicated: identical "notes.md" chips with no dedup or numeric suffix | **defeito de app** (exibição, uma causa com AT14) | a barra de chips renderiza o chip do documento ativo (`activeFileContext`, `packages/ui/src/composables/create-app-state.ts:669`) **e** cada item explícito, sem suprimir o item que duplica o caminho ativo; a dedupe existe só no envio (`getContext`: “skip one that just duplicates the active file by path”, `create-app-state.ts:931`) | `duplicate-context-chip.e2e.ts` (esperado falhar) |
| AT5 | 2 | Escape with an unmatched "/" query wipes the whole composer text | **defeito de app** | os branches de Escape de slash/skill/mention só disparam com matches (`slashMatches().length` etc.); com zero matches a tecla cai no catch-all que chama `cancelEditing()` (`packages/ui/src/components/ai-panel.tsx:1024`), que esvazia o input mesmo fora de edição — o caso com matches está pinado (“Escape closes the list without touching the composer text”, `ai-panel.vtest.tsx`) | `composer-escape-wipes.e2e.ts` (esperado falhar) |
| AT6 | 3 | Context usage button (2% context) opens no popover in the chat composer | **artefato de engine — corrigido, pinado na fase 2** (uma causa com IN7) | o botão é trigger de HoverCard (`packages/ui/src/components/ai-elements/context.tsx`): por desenho só hover/foco abre (“only hover and focus open the card”, core em `packages/ui/node_modules/@ui-sdk/core/dist/components/hover-card/hover-card.js:52`), e o core liga `pointerenter` (`.../foundation/popups/popup-slots.js:90`) ou `focusin`; o `hover` da engine (`tools/e2e-engine-tauri/src/perform.ts:770`) nunca despacha `pointerenter`/`mouseenter`. Tap não abre por desenho | `context-usage-hover.e2e.ts` (pin na fase 2) |
| AT7 | 4 | Tree "Add to chat" for guide.adoc loses the notes.md chip and shows two identical guide.adoc chips | **duplicado do MRK-46** (borbulha do item da linha) + causa do AT4 | o clique no item borbulha para o `handleClick` da linha e abre `guide.adoc` (mecanismo do MRK-46); o chip “perdido” era o chip do documento ativo, que segue o arquivo selecionado (`create-app-state.ts:669`), e os dois `guide.adoc` são a duplicação AT4 | — (correção do MRK-46 + draft do AT4 cobrem) |
| AT8 | 3 | Send stays enabled after the composer is emptied in the "New chat" panel | **artefato de engine — corrigido, pinado na fase 2** (uma causa com IN6) | Send é `disabled={!input().trim()}` (`packages/ui/src/components/ai-panel.tsx:1402`), dirigido pelo evento `input`; o `fill("")` da engine passa por `typeText` (`tools/e2e-engine-tauri/src/perform.ts:291`), cujo clear usa o setter nativo sem evento `input` — e com zero caracteres nenhum evento por caractere segue, então o sinal do app fica com o rascunho velho enquanto o DOM (o que o reader lê) está vazio | `send-after-clear.e2e.ts` (pin na fase 2) |
| AT9 | 2 | Context usage drops from "2% context" to "0% context" with the same chips after Outline/References round-trip | **undecidable estaticamente** | o percentual é `(system + tools + conversation) / limite do modelo` (`ContextUsage` em `packages/ui/src/components/ai-panel.tsx:1535` — chips de contexto **não** entram no total, então a premissa “mesmos chips ⇒ mesmo %” não vale) e a base carrega assíncrono (`loadBase` no `onSettled`); trocar de aba desmonta o painel do chat (só o chat ativo monta, `toc-panel.tsx`), então um 0% transitório pós-remontagem é esperado — permanente, não. O limite do modelo do endpoint real do explore não está no repo para recomputar o 2% | `context-percent-stable.e2e.ts` (probe plain: poll até o % voltar; timeout na fase 2 = defeito) |
| AT10 | 3 | Outline tab claims "No headings found in this document." although README.md has a heading | **não é defeito** (fase 2: em Edit & Preview o Outline lista o heading — pin) | o conversor markdown sempre prepende `#toc` quando há headings (`buildTocHtml`, `packages/core/src/markdown.ts:146`), o Preview o move para o container e reporta `onTocChange(!!toc)` (`packages/ui/src/components/preview.tsx:1788`), e o placeholder só aparece com `hasToc` falso (`toc-panel.tsx:156`). O que a leitura estática não fecha é qual passo falhou no run (timing da conversão, binding do container com o painel oculto, ou documento aberto só em Edit — o resumo do run diz que o Outline nunca listou headings ali) | `outline-headings.e2e.ts` (probe plain em Edit & Preview lendo o pane no DOM) |
| AT11 | 2 | Chat history search empty state reads "No chats yet" although chats exist | **defeito de app** (uma causa com HI2) | o `isEmpty()` do popover é verdade para qualquer agrupamento vazio — zero chats e zero matches renderizam o mesmo `ai_history_empty` (`packages/ui/src/components/chat-history-menu.tsx:58`, `:150`) | `chat-history-search.e2e.ts` (2º caso; esperado falhar) |
| AT12 | 4 | Skills list ("$") entry accepts as plain text, not a context chip | **não é defeito** (token por desenho, como slash) | `selectSkill` insere `"$name "` (`packages/ui/src/components/ai-panel.tsx:486`) e a doc do prop afirma: “A sent "$name" token remains in the user's text; the host/orchestrator uses it to inject the matching skill instructions” (`ai-panel.tsx:150`) | `mention-token-and-skill-token.e2e.ts` (2º caso; plain) |
| AT13 | 3 | Bare "@" mention list stops after 8 files, hiding notes.md, README.md and all folders | **não é defeito** (cap intencional) | `fileMatches` termina em `.slice(0, 8)` (`packages/ui/src/components/ai-panel.tsx:890`) com comentário de desenho na raiz (nunca sujeita ao cap) logo acima; pinado por unidade (“pins the root above the files on '@' even when files fill the 8-entry cap”, `ai-panel.vtest.tsx:1091`). Digitar estreita a lista até o alvo | — (unidade citada basta) |
| AT14 | 3 | Duplicated "guide.adoc" chip in New chat composer has no remove control | **defeito de app** (mesma causa do AT4) | mesma renderização duplicada ativo+explícito (`create-app-state.ts:669`); a leitura “um botão `guide.adocguide.adoc` sem remove” é a árvore semântica fundindo chip e token na mesma linha — a fase 2 confirma a estrutura exata da barra | `duplicate-context-chip.e2e.ts` (mesmo draft do AT4) |

### ai-history-threads (HI)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| HI0 | 1 | Context usage shows "2% context" on an empty chat with no messages | **não é defeito** (leitura do modelo) | o total inclui a base sempre enviada — prompt do sistema + definições de ferramentas + conversa (`packages/ui/src/components/ai-panel.tsx:1535`); um chat vazio **deve** mostrar a base, não 0% (o breakdown abre com esses três termos, `ai-panel.vtest.tsx:528`) | — (fórmula citada; o probe do AT9 cobre a estabilidade) |
| HI1 | 1 | "Scroll to bottom" button visible on empty chat with no messages | **artefato de engine** (cegueira do reader a opacity) | o botão `not-data-visible:opacity-0 not-data-visible:pointer-events-none` sem `data-visible` quando no fim (`packages/ui/src/components/ui/message-scroller.tsx:102`) — some visualmente e fica inerte (pinado em `message-scroller.vtest.tsx:105`); o `isHidden` do reader só exclui `display:none`/`visibility:hidden` (`tools/e2e-engine-tauri/src/reader.ts:49`), então o nó aparece na observação como “presente” | `scroll-to-bottom-hidden.e2e.ts` (fixa o contrato do app via DOM; plain) |
| HI2 | 3 | Chat history search "Search chats…" does not match the displayed title "New chat" | **defeito de app** (uma causa com AT11) | a linha exibe `s.title \|\| defaultTitle` (`packages/ui/src/components/chat-history-menu.tsx:63`), mas `searchChatSessions` casa só o título armazenado (`packages/core/src/ai-chat-sessions.ts:390`) — chats sem título guardam `""` e o nome visível fica imbuscável | `chat-history-search.e2e.ts` (1º caso; esperado falhar) |
| HI3 | 4 | Archive on a history row leaves no "Archived" group and no "Restore" option | **defeito de app** (borbulha da linha, classe MRK-46) | a linha ativa no clique (`onClick` da div em `packages/ui/src/components/chat-history-menu.tsx:74`); o menu é descendente DOM e os itens não param a propagação (só o trigger para, `:76`) — o clique em Archive chega à linha e `activateSession`→`openFromHistory` desfaz o arquivamento (`isArchived: false`, `packages/ui/src/composables/create-ai-chat-sessions.ts:419`, logo após `archiveSession` em `:439`). Grupo Archived/Restore existem e são unitários (`chat-history-menu.vtest.tsx:82`) | `chat-history-archive-row.e2e.ts` (esperado falhar) |
| HI4 | 2 | Pinning a chat tab leaves no visible indicator on the tab strip or in Chat history | **undecidable estaticamente** | o código prevê dois traces: glifo de pin + classe `rp-tab-pinned` (`packages/ui/src/components/right-panel-tabs.tsx:296`) e ordenação pinned-first (`rightPanelTabs`, `packages/ui/src/composables/create-app-state.ts:1092`). O glifo é svg sem nome (invisível na árvore — esperado) e o menu do histórico não tem item de pin por desenho; mas a ordem pinned-first contradiz a ordem inalterada observada, e a leitura estática não explica (o menu virou “Unpin”, então o estado foi setado) | `chat-pin-order.e2e.ts` (probe plain por ids de aba no DOM) |
| HI5 | 3 | Unsent composer drafts are lost when switching between AI chat tabs | **não é defeito** (desenho documentado) | o painel é instância única alimentada pelo store do chat ativo e um efeito no store chama `cancelEditing()` (`packages/ui/src/components/ai-panel.tsx:228`), que esvazia o input — a unidade pinada é explícita: “clears a draft on session change” (`ai-panel.vtest.tsx:130`) | — (unidade citada basta) |
| HI6 | 2 | Archiving the last chat tab empties the AI panel with no fallback state or message | **defeito de app** | `archiveChat`→`reconcileActiveTab` cai para `setActiveTabSig("")` quando não resta chat nem especial (`packages/ui/src/composables/create-app-state.ts:1161`) e o pane do chat só monta com aba ativa (`toc-panel.tsx:174`) — some composer e contexto sem explicação, embora o boot crie um chat de propósito para o painel “always boots onto a usable chat” (`create-app-state.ts:1022`) | `chat-tab-archive-last.e2e.ts` (esperado falhar) |
| HI7 | 3 | Duplicate chat on archived row drops the Archived group in Chat history | **defeito de app** (mesma causa do HI3) | Duplicate cria a cópia não-arquivada e a ativa; o clique do item borbulha para a linha e `openFromHistory` desarquiva a **origem** (`create-ai-chat-sessions.ts:419`) | `chat-history-archive-row.e2e.ts` (2º caso; esperado falhar) |
| HI8 | 3 | History row "Archive" opens the chat as a tab instead of archiving it | **defeito de app** (mesma causa do HI3) | mesmo borbulha: Archive arquiva, a ativação da linha reabre (`openFromHistory`, `create-ai-chat-sessions.ts:416`) | `chat-history-archive-row.e2e.ts` (mesmo draft do HI3) |

### open-settings-and-switch-theme (OS)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| OS0 | 2 | Settings dialog dismiss control is labeled "Reject" | **duplicado do TB7** (batch d) | mesmo `ai_inline_reject` no X (`packages/ui/src/components/settings-dialog.tsx:356`); já draftado | `settings-close-label.e2e.ts` (batch d) — sem teste novo |
| OS1 | 2 | Sidebar "Tree options" button stays English after switching to Portuguese (Brazil) | **defeito de app** (i18n, hardcoded) | `aria-label="Tree options"` literal (`packages/ui/src/components/file-tree.tsx:921`), sem chave i18n alguma | `i18n-hardcoded-tree-and-tabs.e2e.ts` (esperado falhar) |
| OS2 | 2 | Palette Workspace commands "Find in Files…" and "Refresh Workspace" stay English in Portuguese | **defeito de app** (i18n, uma causa com OS3) | títulos literais no registro (`apps/desktop/src/app.tsx:3006`, `:3025`) enquanto os vizinhos usam `m.command_*()` | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |
| OS3 | 2 | Palette category tags (File, View, Theme, Language, Help…) stay English after language switch | **defeito de app** (i18n, mesma causa do OS2) | a linha renderiza `command.group` cru (`packages/ui/src/components/command-palette.tsx:58`) e os grupos são registados em inglês (`apps/desktop/src/app.tsx:3005`); o ShortcutsHelp já traduz grupos via `GROUP_TITLE_KEYS`, a paleta não | `i18n-hardcoded-toolbars.e2e.ts` (mesmo caso do OS2) |
| OS4 | 1 | Document-font options stay English in the Portuguese settings dialog | **não é defeito** (nomes de família genéricos de CSS) | os labels são nomes de exibição das famílias genéricas CSS (`packages/core/src/font-prefs.ts:11`) — “Serif”/“Sans-serif” funcionam como nomes próprios técnicos de fonte, como no resto do diálogo traduzido | — |
| OS5 | 3 | Tree options menu items stay English in the Portuguese UI | **defeito de app** (i18n, hardcoded) | spans literais `Show Hidden`/`Show All Folders`/`Show All Files` (`packages/ui/src/components/file-tree.tsx:954`, `:967`, `:980`) ao lado do item gitignore localizado na mesma lista — e `tree_show_hidden`/`tree_show_all_dirs`/`tree_show_all_files` já têm valores pt-BR (`packages/i18n/messages/pt-BR.json:145`) | `i18n-hardcoded-tree-and-tabs.e2e.ts` (esperado falhar) |
| OS6 | 2 | Sidebar workspace button label only localizes after first expansion | **defeito de app** (assinatura de locale, uma causa com OS7) | o trigger lê `m.tree_workspace_actions()` **sem** o `(useLocale(), …)` que todos os vizinhos usam (`packages/ui/src/components/file-tree.tsx:498`) — o atributo é avaliado uma vez na montagem; o conteúdo do menu monta sob demanda, daí “localizar ao expandir” | `workspace-button-locale-stale.e2e.ts` (esperado falhar) |
| OS7 | 2 | Sidebar workspace button keeps Portuguese label "Ações do workspace" in Spanish UI | **defeito de app** (mesma causa do OS6) | mesmo ponto (`file-tree.tsx:498`): sem assinatura, o label congela no locale da montagem/primeira leitura | `workspace-button-locale-stale.e2e.ts` (mesmo draft) |
| OS8 | 1 | Chat suggestions group label "Suggestions" stays English in the Spanish UI | **defeito de app** (i18n, uma causa com OS17) | `Suggestions` cai no fallback literal `"Suggestions"` (`packages/ui/src/components/ai-elements/suggestion.tsx:42`) e o `AiPanel` não passa label localizado (`packages/ui/src/components/ai-panel.tsx:1612`) | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |
| OS9 | 2 | Document preview toolbar labels stay English in the Spanish UI | **defeito de app** (i18n, uma causa com OS16) | aria-labels literais em `content-toolbar.tsx` (`:65` Auto-refresh, `:83` Wrap wide tables, `:101` Find in preview, `:159` Font family) e o título `Properties` literal em `frontmatter-panel.tsx:243` | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |
| OS10 | 2 | Tab strip "New Tab" button stays English in the Portuguese UI | **defeito de app** (i18n, hardcoded) | `title="New Tab"`/`aria-label="New Tab"` literais (`packages/ui/src/components/tab-bar.tsx:321`), embora `tab_new_tab` exista em pt-BR (“Nova aba”, `packages/i18n/messages/pt-BR.json:150`) | `i18n-hardcoded-tree-and-tabs.e2e.ts` (esperado falhar) |
| OS11 | 2 | Settings "Editor" tab carries no typography rows (no font, size or spacing) | **não é defeito** (tipografia mora em Appearance por desenho; par do ST5) | a aba Editor lista só comportamento (`settings_editor_wrap_text` etc., `packages/ui/src/components/settings-dialog.tsx:448`) e fonte/tamanho vivem na aba Appearance (`settings_appearance_font_family` em `:527`, tamanho em `:547`) — expectativa da carta, não do produto | — |
| OS12 | 1 | Settings tab label "Skills" stays English in the Portuguese UI | **não é defeito** (valor do catálogo pt-BR) | `settings_nav_skills` é “Skills” no pt-BR e no es de propósito (`packages/i18n/messages/pt-BR.json:363`) — empréstimo consagrado; o código usa a chave (`settings-dialog.tsx:318`) | — |
| OS13 | 2 | "Atalhos" settings tab group headings stay English in Portuguese UI | **defeito de app** (i18n, headings crus) | `KeybindingsSection` renderiza `{group}` cru (`packages/ui/src/components/settings-dialog.tsx:2055`), enquanto o ShortcutsHelp traduz os mesmos grupos (`GROUP_TITLE_KEYS`, `shortcuts-help.tsx:21`) | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |
| OS14 | 2 | Banner "Menu" button stays English in Portuguese UI | **não é defeito** (a palavra é a mesma em pt/key usada) | o botão usa `m.toolbar_menu()` com assinatura (`packages/ui/src/components/toolbar.tsx:267`) e o valor pt-BR é “Menu” (`packages/i18n/messages/pt-BR.json:19`) — idêntico ao inglês por coincidência ortográfica | — |
| OS15 | 2 | Status bar "37 words" and "1 min" stay English in Portuguese UI | **defeito de app** (i18n, hardcoded — só a metade `words`) | a barra compõe `"{n} words"` literal (`packages/ui/src/components/app-shell.tsx:1127`, o mesmo ponto do “1 words” já draftado); o “1 min” **não** é asserção — `formatReadingTime` (`packages/core/src/reading-metrics.ts:91`) devolve `"N min"`, abreviação agnóstica válida em pt/es (revisão F4) | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar; asserta só contra `words`) |
| OS16 | 2 | Document preview toolbar labels stay English in the Portuguese UI | **defeito de app** (mesma causa do OS9) | mesmos literais de `content-toolbar.tsx` (`:65`, `:83`, `:101`, `:159`) | `i18n-hardcoded-toolbars.e2e.ts` (mesmo caso do OS9) |
| OS17 | 1 | Chat suggestions group label "Suggestions" stays English in the Portuguese UI | **defeito de app** (mesma causa do OS8) | mesmo fallback literal (`suggestion.tsx:42`) | `i18n-hardcoded-toolbars.e2e.ts` (mesmo caso do OS8) |
| OS18 | 2 | Editor toolbar labels stay English in the Portuguese UI | **defeito de app** (i18n, hardcoded) | aria-labels literais em `editor-toolbar.tsx` (`:56` Find in editor, `:98` Show line numbers, `:150` Sync scroll, `:172` Indent settings) | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |
| OS19 | 2 | Command palette keeps stale query across close and reopen | **não é defeito** (persistência intencional documentada) | o `Palette` persiste query+seleção entre ciclos de abertura de propósito — comentário em `packages/ui/src/components/palette.tsx:50` (“matches VS Code's Cmd+P behavior”, com `select()` ao reabrir para a digitação substituir); a expectativa da carta contradiz o desenho declarado | — |
| OS20 | 3 | Palette empty-state message "No matching command" stays English in Portuguese UI | **defeito de app** (i18n, hardcoded) | props literais `emptyItemsMessage`/`emptyResultsMessage` (`packages/ui/src/components/command-palette.tsx:36`) | `i18n-hardcoded-toolbars.e2e.ts` (esperado falhar) |

### settings-sections-tour (ST)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| ST0 | 3 | About section lacks the charter's named links and shows different controls | **duplicado do AB2** (batch d) | a seção About renderiza só versão + Privacy policy/Release notes (`packages/ui/src/components/settings-dialog.tsx:414`); a parte “sem commit” já é o AB2 draftado — os links nomeados pela carta não existem em nenhum lugar do código | `settings-about-commit.e2e.ts` (batch d) — sem teste novo |
| ST1 | 3 | Keyboard shortcuts help (Ctrl+/) omits the AI group present in Keybindings settings | **defeito de app** | `GROUP_TITLE_KEYS` tem a chave AI (`packages/ui/src/components/shortcuts-help.tsx:21`), mas `GROUP_ORDER` é `["File", "Tabs", "Navigation", "Help"]` (`:37`) — o grupo AI do catálogo (`packages/core/src/keyboard-shortcuts.ts:129`) nunca renderiza no help | `shortcuts-help-ai-group.e2e.ts` (esperado falhar) |
| ST2 | 3 | Settings always reopens on "AI assistant" tab, not the last visited section | **defeito de app** (baixo) | a seção vive em sinal local inicializado com `props.initialSection ?? "ai"` (`packages/ui/src/components/settings-dialog.tsx:345`) e nenhum caller persiste a última seção — cada montagem volta à primeira aba | `settings-reopen-tab.e2e.ts` (esperado falhar) |
| ST3 | 3 | Keybindings silently accept a duplicate shortcut (Ctrl+L on two rows), no conflict warning | **defeito de app** | o gravador chama `setStoredKeybinding` sem checagem de conflito em nenhum ponto do caminho (`packages/ui/src/components/settings-dialog.tsx:2031`) e o dispatcher pega o primeiro match do catálogo (`apps/desktop/src/app.tsx` loop de atalhos) — a segunda binding morre em silêncio | `keybinding-duplicate.e2e.ts` (esperado falhar) |
| ST4 | 3 | Recording Space as a shortcut leaves the row button stuck on "Press a key…" instead of the new value | **artefato de engine** | dois gaps do `execPress`: eventos sintéticos não carregam `code`, então o `keyToken` do gravador (`packages/ui/src/components/settings-dialog.tsx`, ramo Space por `code`) perde e guarda `" "`; e Space em botão ativa no keyup **mesmo com keydown prevenido** (`activateAfterKeyup`, `tools/e2e-engine-tauri/src/perform.ts:586`), reentrando `startRecording` — um Space real carrega `code: "Space"` e tem a ativação suprimida pelo `preventDefault` | `keybinding-space-recording.e2e.ts` (`fail` até a engine derivar `code` e honrar o `preventDefault` no Space) |
| ST5 | 2 | Document toolbar controls (font size, font family, wrap tables, auto-refresh, find) absent from Settings > Editor | **não é defeito** (par do OS11 — mesma expectativa) | tipografia em Appearance por desenho (font family/size em `settings-dialog.tsx:527`, `:547`); a aba Editor é de comportamento (`:448`) | — (mesma evidência do OS11) |
| ST6 | 3 | Escape closes the "Find in preview" bar only while focus is inside the field | **defeito de app** (baixo) | `handleKeyDown` trata Escape só no input (`packages/ui/src/components/search-overlay.tsx:255`, ligado em `:369`); não há handler global da barra — fora do campo, só o botão Close fecha | `find-preview-escape.e2e.ts` (esperado falhar) |
| ST7 | 2 | Find bar toggles "Ignore case"/"Ignore accents" never announce pressed/unpressed state | **duplicado do PV-6/PV-7** (batch c) | mesmo toggle do `SearchOverlay` sem `aria-pressed` (só a classe `search-option-btn-active`) — o Ignore accents é o segundo botão do mesmo componente | `find-ignore-case-pressed-state.e2e.ts` (batch c) — sem teste novo |
| ST8 | 3 | Settings > Skills truncates long skill descriptions mid-sentence with no ellipsis | **não é defeito** (fase 2: o detalhe lê completo no DOM — pin) | a preview da lista é clampada por CSS com ellipsis de propósito (`.settings-skill-description-preview`, `packages/ui/src/styles/index.css:5062`) e o detalhe não tem clamp (`:5071`); um corte no meio da frase no detalhe teria de vir do texto de discovery ou do truncamento de text node do reader — a leitura estática não fecha qual | `skills-description-markdown.e2e.ts` (2º caso, probe plain lendo o DOM) |
| ST9 | 1 | Settings > Skills shows raw markdown markers and escaped quotes in descriptions | **defeito de app** (baixo) | card e detalhe renderizam `props.skill.description` como nó de texto puro (`packages/ui/src/components/settings-dialog.tsx:1241`, `:1283`) — markdown do frontmatter (`**MANDATORY**`, aspas escapadas) chega verbatim ao usuário | `skills-description-markdown.e2e.ts` (1º caso; esperado falhar) |

### ai-inline-selection-actions (IN)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| IN0 | 4 | Ctrl+I in notes.md editor attaches chat context instead of opening an inline AI overlay | **undecidable — decisão de produto** (fontes em conflito no repo) | um lado documenta o overlay como o widget do ⌘I/DJA-13 (`packages/ui/src/components/ai-inline-overlay.tsx:24`, ações em `:92`) e nada renderiza `AiInlineOverlay`; o outro lado define o mesmo comando `ai.inlineAction` como anexar ao chat: título da paleta “Add Selection to Chat” (`apps/desktop/src/app.tsx:3110`, `command_add_selection_to_chat` em `packages/i18n/messages/en.json:117`) e comentário do handler “⌘I attaches the current selection to the chat as a chip” (`apps/desktop/src/app.tsx:3522`) — por desenho declarado. O rótulo do catálogo “Inline AI on selection” (`packages/core/src/keyboard-shortcuts.ts:129`) é ambíguo entre os dois. Sem uma spec DJA-13 fora do repo, não fecha como defeito: decidir montar o overlay no Ctrl+I ou reconciliar catálogo/carta/documentação com o attach-to-chat | `ctrl-i-inline-overlay.e2e.ts` (probe plain: registra qual dos dois comportamentos existe, sem falhar nenhum deles; para antes de qualquer chamada de modelo) |
| IN1 | 1 | Charter's "More options" button does not exist in the notes.md editor toolbar | **não é defeito** (leitura da carta) | a toolbar do editor é exatamente Find in editor/Undo/Redo/Show line numbers/Show invisibles/Wrap text/Sync scroll/Indent settings (`packages/ui/src/components/editor-toolbar.tsx:56`, `:75`, `:98`, `:150`, `:172`) — não há botão “More options” a procurar; o fallback da carta antecede a toolbar atual | — |
| IN2 | 1 | Misspelled placeholder "defintion" in Mermaid to Excalidraw dialog (diagram mode) | **defeito de app — fora deste repo** | `rg defintion` no worktree não acha a string: o diálogo é do guest Excalidraw, que “lives in the sibling `djalmajr/frame` repo, NOT in this one” (`apps/desktop/scripts/prepare-excalidraw-guest.mjs:4`) e entra como asset estático | `mermaid-placeholder-spelling.e2e.ts` (esperado falhar até o bundle do guest corrigir) |
| IN3 | 3 | Tree click on a never-opened file replaces the active tab; a previously opened file adds one | **duplicado — intencional já pinado** | reciclagem da aba preview (máx. uma por painel; abrir de novo uma aba pinada promove em vez de duplicar) — comportamento fixado por `tree-click-replaces-preview-tab.e2e.ts`/`open-in-new-tab-dedupes.e2e.ts` | — (drafts citados) |
| IN4 | 2 | Word count in notes.md status bar jumps inconsistently with small typed edits | **duplicado do contador-com-TOC** (edit-save-document) | o contador lê o HTML convertido, cuja conversão prepende o TOC — a base “33 words” e os saltos 33↔45 são a troca de fonte cru→HTML já pinada em `word-counter-includes-toc.e2e.ts` | — |
| IN5 | 3 | Split editor opens an empty "Select a file" pane instead of the open notes.md | **duplicado — intencional já pinado** | `splitFromActive` abre painel novo e vazio e o ativa; pinado por `split-editor-empty-pane.e2e.ts` | — |
| IN6 | 2 | Chat "Send" stays enabled after context removal and input cleared in notes.md panel | **artefato de engine — corrigido, pinado na fase 2** (mesma causa do AT8) | mesmo `disabled={!input().trim()}` (`ai-panel.tsx:1402`) vs. clear sem evento `input` da engine (`perform.ts:291`) | `send-after-clear.e2e.ts` (mesmo draft do AT8) |
| IN7 | 2 | "Context usage" button in AI panel opens nothing on click or hover | **artefato de engine — corrigido, pinado na fase 2** (mesma causa do AT6) | HoverCard abre só com hover/foco (`pointerenter` no core) e a engine nunca o despacha (`perform.ts:770`); clique nunca foi o caminho de hover card | `context-usage-hover.e2e.ts` (mesmo draft do AT6) |

### reopen-recent-folder (0 findings)

O run terminou `finished` com 4 steps (2 passed, 1 blocked por política, 1 passed) e **alcançou o outcome observável da carta**: `Close Workspace` levou à tela de entrada com o bloco Recent, o clique na linha reabriu a mesma cópia em um clique sem picker, Pin virou Unpin e sobreviveu ao fechar/reabrir, e Remove apagou a única linha junto com o bloco inteiro. A cauda (Clear e o empty-state de recentes vazios) **parou cedo por desenho da própria carta + política**: com uma só entrada, removê-la some com o heading e o botão Clear, e repovoar exigiria o picker nativo proibido — o step 3 registrou exatamente esse bloqueio (`POLICY_DENIED`) em vez de contornar. Ou seja: passe limpo no núcleo; a cauda não foi exercida e não é defeito. Nada a draftar neste lote (a fase 2 pode pinar o reopen/Pin flip se quiser — o resumo do run sugere os dois cenários).

## Artefatos de engine (batch-f) — e os limites da prova

Cinco causas, sete achados:

1. **Enter/Space ignoram o `keydownPrevented`** (`tools/e2e-engine-tauri/src/perform.ts:588`, `:586`): AT0 (newline por cima da menção aceita) e ST4 (clique do Space reentrando o gravador). O fix do Tab no batch d honrou o `preventDefault` só para Tab e scroll de setas. Mudança necessária, para o batch da engine: pular o default emulado de Enter/Space (newline em textarea, clique de botão/link, submit de form) quando o keydown despachado foi prevenido.
2. **`hover` sem `pointerenter`/`mouseenter`** (`perform.ts:770`): AT6/IN7. HoverCards (e qualquer `pointerenter` da página) abrem só com hover/foco no core do ui-sdk (`popup-slots.js:90`). Mudança necessária: despachar `pointerenter`+`mouseenter` no hover (e os leave correspondentes ao sair).
3. **`fill("")` não anuncia o clear** (`perform.ts:291` via `typeText`/`clearValue` em `:254` — setter nativo sem evento quando não há caracteres): AT8/IN6. O `clear` dedicado já despacha `input`; o caminho do `fill` vazio, não. Mudança necessária: o passo de clear do `typeText` despacha o mesmo `input` do `clear`.
4. **Reader cego a `opacity: 0`** (`tools/e2e-engine-tauri/src/reader.ts:49`): HI1. O botão de scroll-to-end some via `not-data-visible:opacity-0` (`message-scroller.tsx:102`) e continua na árvore semântica. Mudança necessária: sinalizar nós com opacidade computada 0 (ou honrar `data-visible`/classes `not-data-visible:`) como hidden na observação.
5. **Eventos sintéticos sem `code`** (`perform.ts` execPress): ST4 (segunda metade). Gravadores que leem `e.code` (o do keybindings lê, `settings-dialog.tsx` `keyToken`) recebem `""` e caem no fallback por `e.key`. Mudança necessária: derivar/injetar `code` nos KeyboardEvents despachados (letras `KeyX`, dígitos `DigitN`, `Space`/`Enter`/`Tab` nomeados).

Limites honestos: estaticamente não dá para fechar (a) se o `keydown` sintético do Enter no composer real é prevenido antes da seleção do Solid commitar (a fase 2 loga o valor do textarea logo após o Enter), nem (b) se o leitor do explore truncou text nodes longos no ST8 (o probe lê o DOM direto e separa as hipóteses). Os drafts de engine estão marcados `fail` com esse motivo — um passe depois do fix sinaliza remover a marca.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Filtro de menção "@" não busca pelo caminho exibido

- **Passos:** focar o composer → digitar `@media/`.
- **Esperado:** a lista inclui os arquivos sob `media/` (o hint de caminho os mostra), além da pasta.
- **Atual:** só a entrada da pasta aparece; os arquivos somem porque o filtro casa só o label.
- **Severidade:** low

### 2. [app] Arquivo ativo aparece duas vezes nos chips de contexto

- **Passos:** abrir `notes.md` → “Add to chat” no `notes.md` da árvore.
- **Esperado:** um chip só para `notes.md`.
- **Atual:** dois chips idênticos lado a lado (o do documento ativo + o item explícito); a dedupe só acontece no envio, não na tela.
- **Severidade:** low

### 3. [app] Escape num rascunho comum apaga o composer

- **Passos:** digitar `/zz` no composer (sem matches) → Escape.
- **Esperado:** fecha a lista (se houver) e preserva o texto.
- **Atual:** o campo inteiro é esvaziado — o Escape sem matches cai no cancelamento de edição.
- **Severidade:** medium

### 4. [app] Busca do histórico não acha chat pelo nome exibido

- **Passos:** abrir “Chat history” (linhas “New chat”) → digitar `New chat` em “Search chats…”.
- **Esperado:** as linhas continuam listadas.
- **Atual:** somem todas e aparece “No chats yet” — a busca só lê o título armazenado (vazio em chats sem título) e o estado vazio é o mesmo para “sem matches” e “sem chats”.
- **Severidade:** medium

### 5. [app] “Archive” na linha do histórico abre o chat em vez de arquivá-lo

- **Passos:** “Chat history” → “More options” de uma linha → “Archive” → reabrir o histórico.
- **Esperado:** linha sob o grupo “Archived”, com “Restore” no menu.
- **Atual:** nada muda de grupo; o chat abre como aba — o clique do item borbulha para a linha, que ativa (e desarquiva) o chat. Duplicate numa linha arquivada sofre o mesmo.
- **Severidade:** medium

### 6. [app] Arquivar o último chat deixa o painel de IA vazio, sem saída

- **Passos:** com um só chat aberto → menu da aba → “Archive”.
- **Esperado:** um chat novo ou um estado vazio explicado com caminho adiante.
- **Atual:** faixa e painel somem por completo — nem composer, nem texto.
- **Severidade:** low

### 7. [app] Rótulos hardcoded em inglês ignoram o idioma (superfícies diversas)

- **Passos:** trocar para Português (Brasil) na paleta → ler: botão “Tree options” e itens do menu da árvore; botão “+” da faixa (“New Tab”); toolbars de preview/editor (“Auto-refresh”, “Find in editor”, …); barra de status (“37 words” — o “1 min” é abreviação válida em pt/es e não entra); grupo “Suggestions” do chat; paleta (“Find in Files…”, “Refresh Workspace”, tags File/View/…, “No matching command”); headings de grupos dos Atalhos.
- **Esperado:** tudo no idioma escolhido (várias chaves pt-BR já existem; o menu da árvore mistura um item traduzido com três literais).
- **Atual:** inglês literal em cada superfície, no meio de UI traduzida.
- **Severidade:** low

### 8. [app] Botão do workspace não troca de idioma junto (label congelado)

- **Passos:** trocar o idioma (pt, depois es) sem tocar no botão “Workspace actions”.
- **Esperado:** o label segue o idioma na hora.
- **Atual:** fica no idioma anterior até o menu ser aberto uma vez — o label é lido sem assinatura de locale.
- **Severidade:** low

### 9. [app] Help de atalhos (Ctrl+/) omite o grupo AI

- **Passos:** Ctrl+/ → comparar com Settings → Atalhos.
- **Esperado:** os mesmos grupos nos dois lugares.
- **Atual:** o help lista File/Tabs/Navigation/Help; “Inline AI on selection” (Ctrl+I) e “Open AI chat” (Ctrl+L) só aparecem nos Atalhos.
- **Severidade:** low

### 10. [app] Settings reabre sempre na primeira seção

- **Passos:** abrir Settings → Atalhos → Escape → reabrir Settings.
- **Esperado:** volta para Atalhos.
- **Atual:** sempre “AI assistant” — nenhuma seção é lembrada entre aberturas.
- **Severidade:** low

### 11. [app] Atalho duplicado é aceito em silêncio (binding morto)

- **Passos:** Settings → Atalhos → gravar Ctrl+L na linha “Show keyboard shortcuts” (já usado por “Open AI chat”).
- **Esperado:** recusa ou aviso de conflito.
- **Atual:** duas linhas mostram Ctrl+L; o primeiro match do catálogo vence e o segundo binding nunca dispara — sem nenhum aviso.
- **Severidade:** medium

### 12. [app] Escape não fecha a barra de busca do preview fora do campo

- **Passos:** Preview → “Find in preview” → digitar → clicar no artigo → Escape.
- **Esperado:** a barra fecha.
- **Atual:** fica aberta com o contador — o Escape só é tratado dentro do campo de busca.
- **Severidade:** low

### 13. [app] Descrições de skills mostram markdown cru

- **Passos:** Settings → Skills → ler um card com markdown na descrição (ex.: `figma-use`).
- **Esperado:** prosa legível, sem marcadores.
- **Atual:** `**MANDATORY prerequisite**` e aspas escapadas aparecem verbatim — a descrição é renderizada como texto puro.
- **Severidade:** low

### 14. [decisão] Ctrl+I: overlay inline (DJA-13) ou anexar a seleção ao chat?

- **Passos:** selecionar texto no editor → Ctrl+I.
- **Questão de produto (não é cartão de defeito):** as fontes do repo se contradizem. O componente se documenta como “the floating AI widget anchored to the editor selection (DJA-13, ⌘I)” (`packages/ui/src/components/ai-inline-overlay.tsx:24`) e nada o renderiza; mas o título da paleta para o mesmo `ai.inlineAction` é “Add Selection to Chat” (`apps/desktop/src/app.tsx:3110`) e o comentário do handler declara por desenho “⌘I attaches the current selection to the chat as a chip” (`apps/desktop/src/app.tsx:3522`). O rótulo “Inline AI on selection” (`packages/core/src/keyboard-shortcuts.ts:129`) não decide.
- **Decidir:** (a) montar/abrir o overlay no Ctrl+I — então título da paleta, comentário do handler e carta estão desatualizados; ou (b) reconciliar catálogo/carta/documentação do overlay com o attach-to-chat. Uma spec DJA-13 fora do repo confirmando ⌘I=overlay inverteria esta leitura para defeito.
- **Atual observado:** o token `@arquivo:1-2` cai no composer do chat (probe `ctrl-i-inline-overlay.e2e.ts` registra qual comportamento existe, sem falhar nenhum dos dois).

### 15. [app] Placeholder “defintion” no diálogo Mermaid→Excalidraw (guest externo)

- **Passos:** abrir um `.excalidraw` → “More tools” → “Mermaid to Excalidraw”.
- **Esperado:** “…definition…”.
- **Atual:** “defintion” — a string mora no guest do repo `djalmajr/frame`, não neste; o draft fixa o contrato para provar a atualização do bundle.
- **Severidade:** low

_Nota (sem cartão): AT9/AT10/HI4/ST8 estão `undecidable` com probes na Phase 2 — se um probe falhar pelo motivo certo, ele vira cartão na fase 2. IN0 é `undecidable — decisão de produto` (ver cartão 14): o probe registra o comportamento, quem decide é o dono._

## Phase 2 — to confirm on the app

- [ ] Rodar os 25 arquivos draft novos (37 casos) no app real (`bugbash`): os `fail` de defeito de app devem falhar pelo motivo certo; os `fail` de engine (AT0, AT6, AT8, ST4) devem falhar **só** pelo motivo da engine descrita; os plain (token AT1/AT12, HI1 DOM, probes AT9/AT10/HI4/ST8 e o probe de decisão do IN0) devem passar.
- [ ] Troca de idioma é o locator mais frágil dos drafts (paleta via `Control+Shift+p` + busca “Language”): confirmar o alvo do `press`, o placeholder e o título da opção em cada locale; se o `press` global não existir no harness, usar o atalho por elemento focado como nos drafts existentes.
- [ ] AT3 (Ctrl+L): a seleção no editor contenteditable via `doubleTap` é o passo incerto — se a fase 2 não conseguir selecionar, o token já está pinado por unidade; não forçar o draft.
- [ ] IN0: confirmar como selecionar no editor (o caminho do explore inseriu o token, então algo selecionou); o probe plain registra se o Ctrl+I anexou ao chat ou abriu o overlay, sem falhar nenhum dos dois — nenhuma chamada de modelo. A decisão (overlay DJA-13 vs. attach-to-chat) é do dono, cartão 14.
- [ ] AT9/AT10/HI4/ST8 (undecidables): AT9 — se o poll convergir, fechar como transitório; AT10 — se passar em Edit & Preview, repetir em Edit-only para isolar; HI4 — ids de aba no DOM decidem; ST8 — comparar textContent do DOM com a árvore semântica.
- [ ] AT14: confirmar a estrutura real da barra de chips (qual entrada não tem remove na leitura).
- [ ] Tile de i18n: várias asserções são negativas sobre o inglês (a wording pt é do fixer quando a chave não existe — “Tree options” não tem chave hoje); a fase 2 só precisa provar que o inglês sumiu, depois apertar para o rótulo certo quando o fix pousar.
- [ ] Skills (ST8/ST9): confirmar o precondition de skills globais descobertas na instância spawnada (o explore as viu); sem elas, os dois casos são indecidíveis por ambiente, não por código.
- [ ] IN2: confirmar o caminho More tools → Generate → Mermaid dentro do iframe do guest; se o placeholder não surfacear na árvore, sondar via DOM do frame como em `excalidraw-guest-mounted.e2e.ts`.
- [ ] Decisões de comportamento alvo antes de manter os `fail`: HI4 (se o probe falhar, pinned-first é o contrato), IN0 (montar o overlay vs. reconciliar catálogo/carta com o attach — decidir com o dono), ST2 (persistir seção vs. aceitar o reset documentando), AT2 (buscar por path além do label).

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos relatórios brutos, as linhas de código da tabela e os testes `bugbash` nomeados. Logs dos gates ficam junto ao relatório da sessão (`trif-impl-20261216T043800.*.log` no diretório de relatórios do soho).
