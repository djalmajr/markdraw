# ai-empty-states + open-file-from-tree + quick-open-file — exploração e2e de 2026-12-16 (triagem estática, fase 1, lote g)

- **Cartas:** [`ai-empty-states`](../charters/ai-empty-states.md) · [`open-file-from-tree`](../charters/open-file-from-tree.md) · [`quick-open-file`](../charters/quick-open-file.md)
- **Personas:** conforme cada carta (novice/skeptical em ai-empty-states; as demais nas suas cartas) · **Data:** 2026-12-16 (execução dos `e2e explore`); triagem estática em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace` (estado limpo; os relatórios herdados `*.inherited-state.*` ficaram fora)
- **Método:** fase 1 **estática** — os `e2e explore` levantaram 38 hipóteses nas três cartas (`run.explore.findings`: 19 + 10 + 9); cada uma foi classificada lendo o caminho do app e o caminho da engine, sem rodar o app e sem chamadas de modelo (a instância e2e está ocupada por uma fila de explores; os achados de IA que só dizem “não consegui enviar” por política do operador seriam `not a defect (policy)` — a carta ai-empty-states proibia enviar, mas os achados são de estado da UI, nenhum é só isso). Os repros foram escritos como drafts em `tests/e2e/tauri/bugbash/` (tag `bugbash`), no estilo das triagens anteriores; **nenhum draft rodou no app ainda** — a fase 2 roda, confirma os locators e decide os `undecidable`. Os achados de IA rodaram com endpoint de modelo real, mas nenhum prompt foi enviado pelo operador. Relatórios brutos: `.tmp/e2e-cli/explore/<carta>-report.json` (fora do repositório), com o log `<carta>.log` ao lado.
- **Veredito:** ⚠️ completável com atrito — 8 defeitos de app (8 causas), 5 artefatos de engine já corrigidos no baseline (3 causas), 8 não-defeitos, 1 undecidable, 16 duplicados de lotes anteriores (total 38; OF8 reclassificado na rodada de correção 1, revisão F1)

## Achados (priorizados)

### ai-empty-states (AE)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| AE0 | 2 | "New chat" button adds a second identical "New chat" tab instead of returning to the chat tab | **não é defeito** (o "+" cria por desenho) | o botão do header é o criador de chats: `newChat()` — “Create a chat, front it, and focus the composer (the `+` button)” (`packages/ui/src/composables/create-app-state.ts:1114`), renderizado com o rótulo `ai_new_chat` (“New chat”, `packages/ui/src/components/right-panel-tabs.tsx:412`); criar um chat novo é o contrato do controle, não voltar ao existente | — (contrato citado; o acúmulo de sessões vazias no histórico é o AE13) |
| AE1 | 2 | Chat history search with no matches falsely claims "No chats yet" | **duplicado do AT11** (batch f) | o estado vazio do filtro é o mesmo `ai_history_empty` dos dois casos (`packages/ui/src/components/chat-history-menu.tsx:58` area, `:150`); já draftado | `chat-history-search.e2e.ts` 2º caso (batch f) — sem teste novo |
| AE2 | 3 | "Send" stays enabled after the composer is cleared back to empty | **artefato de engine, já corrigido** (uma causa com AE15/AE16; duplicado do AT8/IN6) | Send é `disabled={!input().trim()}` (`packages/ui/src/components/ai-panel.tsx:1402`) dirigido pelo evento `input`; o clear antigo da engine escrevia pelo setter nativo sem `input`, então o sinal do app guardava o rascunho enquanto o DOM lido pelo reader estava vazio. O baseline anuncia o clear com `input` (`MIGRATION.md`, parágrafo de synthetic-input) | `send-after-clear.e2e.ts` (batch f; pin na fase 2 — fail removido) — sem teste novo |
| AE3 | 3 | Unsent composer text is lost when switching between chat tabs | **duplicado em conflito** (AI-7 × HI5) | o lote e classificou **defeito** (draft `fail` abaixo) e o lote f reclassificou **não-defeito por desenho documentado** (unidade “clears a draft on session change”, `ai-panel.vtest.tsx:130`; efeito de troca roda `cancelEditing()`, `ai-panel.tsx:233`): os dois lotes discordam sobre o mesmo caminho — quem reconcilia é o orquestrador/produto, não um terceiro draft | `chat-composer-draft-lost-on-switch.e2e.ts` (batch e, `fail`) — sem teste novo |
| AE4 | 3 | No-document state: AI panel still says "this document" and "you're editing" with no file open | **duplicado do CP-6/CP-19** (batch e) | título/corpo/placeholder incondicionais (`packages/ui/src/components/ai-panel.tsx:1376` area, `:1592`); já draftado | `chat-copy-no-document.e2e.ts` (batch e) — sem teste novo |
| AE5 | 1 | "Scroll to bottom" is enabled and inert while the chat is empty | **artefato de engine, já corrigido** (duplicado do HI1) | o botão some via `not-data-visible:opacity-0` sem `data-visible` no fim da conversa (`packages/ui/src/components/ui/message-scroller.tsx:102`) e o reader antigo não excluía opacidade 0; o baseline exclui nós com opacidade computada 0 (`MIGRATION.md`, seção do reader) | `scroll-to-bottom-hidden.e2e.ts` (batch f, plain via DOM) — sem teste novo |
| AE6 | 2 | Clicking "Context usage" ("2% context") shows no popover or explanation | **artefato de engine, já corrigido** (uma causa com AE9; duplicado do AT6/IN7/CP-7) | o gatilho é HoverCard, que abre só com hover/foco (`pointerenter` no core do ui-sdk) e a engine antiga nunca despachava `pointerenter`; o baseline despacha a sequência de boundary events no hover (`MIGRATION.md`, synthetic-input) — clique sozinho continua não abrindo, por desenho do HoverCard | `context-usage-hover.e2e.ts` (batch f; pin na fase 2 — fail removido) — sem teste novo |
| AE7 | 3 | Removed context file cannot be re-added by selecting it in the file tree | **defeito de app** | remover o chip do documento ativo seta `activeFileContextDismissed` (`packages/ui/src/composables/create-app-state.ts:663`, `:741`) e o memo zera o chip (`:669`); o único reset é o efeito sobre `selectedFile()?.path` — “re-show the active-file chip on a file switch” (`:677`). Reclicar o arquivo já aberto não é troca de path, então nada reseta: o arquivo só volta ao contexto via outra troca (confirmado na run) ou pelo “Add to chat” explícito, que cria item duplicado (AT4) | `remove-context-chip-readd.e2e.ts` (esperado falhar) |
| AE8 | 3 | Opening an image or PDF drops the context chip and leaves the panel with no context | **não é defeito** (chip segue o arquivo ativo; mídia fora por desenho) + copy duplicada do CP-6 | o chip é o do documento ATIVO (`activeFileContext`, `create-app-state.ts:669`): só kinds `document`/`excalidraw` entram — “images/PDFs stay out since there's nothing textual to read” — pinado por unidade (“stays hidden for media and plain-text kinds”, `create-app-state.vtest.tsx:528`). Trocar o arquivo ativo troca o chip por contrato; itens explícitos (Add to chat/@mention) sobrevivem na barra de chips. A copy “this document” inalterada é o AE4 | — (unidade citada basta) |
| AE9 | 3 | "Context usage" breakdown appears on keyboard focus but not on click | **duplicado do CP-7/AI-10** (batch e) | HoverCard abre por hover/foco e Enter/clique não são toggle por desenho (`packages/ui/node_modules/@ui-sdk/solid/docs/components/hover-card.md:42`, via batch e); a run provou o texto pela rota de foco, que é a rota real | `context-usage-hovercard.e2e.ts` (batch e, plain) — sem teste novo |
| AE10 | 2 | Activating a suggestion silently overwrites the composer draft | **defeito de app** (baixo) | `fillComposer` faz `setInput(text)` incondicional (`packages/ui/src/components/ai-panel.tsx:255`) — desenho para carregar a sugestão num composer vazio (pinado em `ai-panel.vtest.tsx:223`), sem guarda para rascunho não-vazio: o texto digitado some sem confirmação nem volta | `suggestion-overwrites-draft.e2e.ts` (esperado falhar; asserta preservação do rascunho, não um remédio específico) |
| AE11 | 3 | Model picker restores a search value the user had cleared | **duplicado do AI-9** (batch e) | o sinal `query` vive no picker sempre montado e nenhum caminho de abrir/fechar o reseta (`packages/ui/src/components/model-picker.tsx:92`) — a reabertura com a query anterior já está draftada; o sub-passo “limpar” desta run provavelmente também sofreu do clear sem `input` da engine antiga (causa do AE2), mas o defeito de retenção é o mesmo | `model-picker-retains-search-query.e2e.ts` (batch e) — sem teste novo |
| AE12 | 1 | Model picker dialog has no visible cancel or close control | **não é defeito** (semântica de Popover) | o picker é um `Popover` do ui-sdk (`packages/ui/src/components/model-picker.tsx:158`), não um Dialog: fechar por Escape, clique fora ou no próprio trigger é o comportamento nativo de popup — a rota Escape devolve o foco ao trigger (pinada no batch e) | — (pin citado: `picker-escape-returns-focus.e2e.ts`, batch e) |
| AE13 | 3 | "Chat history" lists three "New chat" chats while the panel shows one tab | **não é defeito** (histórico ≠ abas abertas, por desenho) | a lista recebe `allSessions()` — “Every session (open + closed + archived)” (`packages/ui/src/components/app-shell.tsx:640`, `chat-history-menu.tsx:24`) — e fechar uma aba de chat “keeps it in history” (`create-app-state.ts:1164`). Três linhas “New chat” com uma aba aberta é exatamente esse contrato (duas sessões fechadas na run). Que sessões vazias nunca usadas se acumulem indistinguíveis é questão de produto, não contradição com o desenho declarado | — |
| AE14 | 3 | Chat history search for "new" hides the three rows that read "New chat" | **duplicado do HI2/AT11** (batch f) | a busca lê o título armazenado (`""` em chats sem título) e não o rótulo exibido (`packages/core/src/ai-chat-sessions.ts:390`, via batch f); já draftado | `chat-history-search.e2e.ts` 1º caso (batch f) — sem teste novo |
| AE15 | 3 | Chat history list stays empty after the search field is cleared | **artefato de engine, já corrigido** (uma causa com AE2/AE16) | o input é controlado pelo sinal (`value={query()}`, `onInput` → `setQuery`, `chat-history-menu.tsx:133`): campo lendo vazio no DOM com a lista ainda filtrada = clear que nunca chegou ao sinal (setter nativo sem `input` da engine antiga), a mesma assinatura do AE2. Com o `input` do clear no baseline, `query()` esvazia e o agrupamento recalcula | `chat-history-search-clear-restores.e2e.ts` 1º caso (plain; passa com a engine nova) |
| AE16 | 3 | Chat history search keeps a stale value when the popover is reopened | **artefato de engine, já corrigido** (mesma causa do AE15) | o sinal `query` mora no `ChatHistoryMenu` montado (`chat-history-menu.tsx:48`) e sobrevive ao fecha/abre do Popover — por isso o campo reaberto relê o valor do sinal; como o passo de limpar nunca chegou ao sinal (engine antiga), o valor velho “new” volta. Com o clear anunciado, o sinal está vazio ao reabrir | `chat-history-search-clear-restores.e2e.ts` 2º caso (plain) |
| AE17 | 3 | "Toggle table of contents" removes the whole AI panel, not a TOC | **duplicado do F5** (edit-save-document) | mesmo toggle do painel direito (`packages/ui/src/components/app-shell.tsx:918` area); já draftado | `toc-toggle-hides-chat.e2e.ts` — sem teste novo |
| AE18 | 3 | "Context usage" label stays "2% context" while the composer draft grows | **duplicado do AI-2** (batch e) | o total é sistema + ferramentas + conversa (`packages/ui/src/components/ai-panel.tsx:1535`) — rascunho não enviado e anexos explícitos nunca entram (causa já draftada no AI-2). Nesta instância nem a conta fecha a favor do achado: ~30 palavras ≈ 50 tokens sobre ~3,1k/128k não moveriam o percentual arredondado | `context-usage-ignores-attachments.e2e.ts` (batch e) — sem teste novo |

### open-file-from-tree (OF)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| OF0 | 3 | Clicking another file in the tree replaces the open tab instead of opening a second tab | **duplicado — intencional já pinado** | reciclagem da aba preview (máx. uma por painel) pinada por `tree-click-replaces-preview-tab.e2e.ts`; é o comportamento documentado nas triagens anteriores | — (draft citado) |
| OF1 | 2 | New Tab empty state says "Choose an .adoc file" though .md files render too | **duplicado do MRK-50** | mesmo texto (`empty_select_file_hint`, `packages/i18n/messages/en.json:52`); já draftado | `empty-pane-adoc-copy.e2e.ts` — sem teste novo |
| OF2 | 3 | Closing the last file tab removes the whole tab strip, including the "New Tab" button | **defeito de app** (baixo; uma causa com o QO8) | o `TabBar` só monta com abas presentes — `<Show when={showEditorTabs && pane().tabs.tabs().length > 0}>` (`packages/ui/src/components/pane-view.tsx:474`) — e o botão “New Tab” mora dentro dele (`tab-bar.tsx:321`): a zero abas o controle de criar aba some junto com a strip | `closing-last-tab-new-tab.e2e.ts` (esperado falhar) |
| OF3 | 3 | "Toggle table of contents" toggles the AI chat panel, never a document TOC | **duplicado do F5** | mesmo toggle do AE17 | `toc-toggle-hides-chat.e2e.ts` — sem teste novo |
| OF4 | 2 | Font family menu stays open after picking an option in the preview toolbar | **não é defeito** (radio do ui-sdk fica aberto por desenho; duplicado da causa do CP-3) | o seletor é `DropdownMenuRadioGroup` (`packages/ui/src/components/content-toolbar.tsx:166`): itens radio “stay open by default” no ui-sdk (`menu.md:461`, via batch e) — o mesmo comportamento já pinado para o menu Indent; Escape fecha | — (pin citado: `indent-menu-radio-stays-open.e2e.ts`, batch e) |
| OF5 | 3 | First open of a media file shows "Unable to display sample.jpg", reopening renders the image | **não é defeito** (fase 2: o primeiro clique decodifica e renderiza, sem “Unable to display” — pin via DOM) | candidatos citados sem mecanismo provado: a cópia sob `.tmp/…` (componente com ponto) força a rota blob (`routeMediaAsset`, `apps/desktop/src/lib/media-asset.ts:82`); `mediaBlob()` recria a identidade do loader a cada leitura (`pane-view.tsx:210`) enquanto o efeito de carga do viewer chaveia nela e revoga a object URL anterior (`media-viewer.tsx:71-96`) — uma corrida de revogação fixaria o erro via `onError`→`setImageError` (`:377`); um timing do read confinado no primeiro clique pousaria no mesmo ramo. Para o PDF soma-se o fetch do OM1 já corrigido (`media-viewer.tsx:161`, draft `pdf-displays.e2e.ts`) | `media-first-open.e2e.ts` (probe plain: primeiro clique no jpg; passar pina o transitório, timeout reproduz o defeito) |
| OF6 | 2 | Tree menu item "Collapse All" leaves the folders expanded | **duplicado do MRK-48** (Expand All) | “Expand All”/“Collapse All” são o mesmo mecanismo de ação em massa (`triggerRootExpandAll`/`triggerRootCollapseAll`, `packages/ui/src/components/file-tree.tsx:408`, `:418`) aplicado por item via `setPathExpanded` read-modify-write (`:182`) — a causa do MRK-48 (cartão já conhecido) nas duas direções; a run viu o colapso parar num nível, o sintoma simétrico ao de expandir uma pasta só | `expand-all.e2e.ts` (draft do MRK-48) — sem teste novo |
| OF7 | 3 | "Open in New Tab" on notes.md replaces the sample.png tab and creates two "notes.md" tabs | **duplicado do PV-10** (batch c) | o clique do item borbulha para o `handleClick` da linha e recicla a aba preview (`packages/ui/src/components/file-tree-item.tsx:506` area, via batch c); já draftado | `open-in-new-tab-duplicates.e2e.ts` (batch c) — sem teste novo |
| OF8 | 2 | Keyboard tree navigation opens files with no row showing a focused or selected state | **não é defeito** (a linha focada É a destacada; reclassificado na correção 1/F1) | o sinal único `focusedPath` é documentado como o nó ativo que dirige o highlight `.selected` e o alvo do teclado (`packages/ui/src/components/file-tree.tsx:152`); a raiz ativa passa o mesmo sinal como focusedPath E selectedPath (`:1013-1014`), a linha emite as duas classes juntas (`packages/ui/src/components/file-tree-item.tsx:688`) e `.tree-item.selected` pinta `hsl(var(--bg-selected))` (`packages/ui/src/styles/index.css:1063`, token `:127`) — o `.focused { outline: none }` (`:1216`) é redundante, não invisível. A run não viu estado porque a div da linha não expõe role/aria ao reader (cegueira do reader, não do usuário). Sub-observações para a fase 2, sem defeito draftado: Home/End ESTÃO implementados (`file-tree.tsx:869-878`); type-ahead por letra não existe no switch (default retorna, `file-tree.tsx:879`) e nenhum contrato do repo o promete; se o foco DOM do nav sobrevive ao Enter/abertura por mouse (clique em arquivo não chama `focusNav` como o de pasta, `file-tree-item.tsx:346-358`) só o app decide | `tree-keyboard-focus-visible.e2e.ts` (plain: pina o highlight da linha focada via `.selected`; era draft `fail` vácuo — passava nos dois regimes — convertido na correção 1; fase 2: pin passa via assert de classe) |
| OF9 | 3 | Folder rows in the tree have no expand chevron and ignore a single click | **duplicado — intencional já pinado** | clique simples em pasta só seleciona/foca (“Expansion is the chevron's job (or a double-click)”, `file-tree-item.tsx:350`); o chevron é um span/svg sem nome acessível, invisível na árvore semântica do reader mas presente no DOM | `folder-row-click-expand.e2e.ts` (pin) — sem teste novo |

### quick-open-file (QO)

| # | Sev. (explore) | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|
| QO0 | 2 | Quick Open path suffix duplicates the file name when the match hits the folder path | **defeito de app** (baixo) | `renderRowMeta` troca o formato pelo tipo de match (`packages/ui/src/components/quick-open.tsx:96`): match no caminho (`pathPositions`, `:98`) imprime o `file.path` COMPLETO com basename; match no nome/query vazia imprime só `parentDir`. “s” erra o basename de intro.adoc mas acerta “partials” no caminho — o sufixo vira “partials/intro.adoc” | `quick-open-path-suffix.e2e.ts` (pino após a correção do MRK-95) |
| QO1 | 3 | Quick Open shows "No matches" for uppercase query "GUIDE" despite guide.adoc existing | **defeito de app** (baixo) | os dois passes do fzf usam `casing: "smart-case"` (`packages/core/src/fuzzy.ts:63`, `:75`): query com maiúscula vira busca case-sensitive e “GUIDE” não casa “guide.adoc”. O filtro da sidebar na mesma workspace é case-insensitive total (`file-tree.tsx:105`) — os dois localizadores discordam para entrada em caps-lock; a unidade só pina a direção minúscula (`fuzzy.test.ts:86`) | `quick-open-uppercase-query.e2e.ts` (esperado falhar) |
| QO2 | 3 | Sidebar "Filter files…" shows "No supported files found" for path query "media/sample.png" | **defeito de app** (baixo) | o walk de visibilidade casa a busca só contra `entry.name` (`file-tree.tsx:113` pasta, `:122` arquivo; query em minúsculas em `:105`): uma query com “/” nunca é substring de basename, então árvore inteira some — enquanto o Quick Open casa caminho pelo passe de path do fzf (`fuzzy.ts` path Fzf) | `sidebar-filter-path-query.e2e.ts` (esperado falhar) |
| QO3 | 2 | Quick Open listbox ignores End and Home keys (dead keys) | **não é defeito** (desenho deliberado do Palette) | o handler guarda Home/End para o caret do texto e só pula a lista com Ctrl/Cmd (`packages/ui/src/components/palette.tsx:111`, `:117`), com PageUp/PageDown ±10 nas linhas `:103`/`:107` — End simples no combobox é fim-de-query em qualquer campo de texto, como manda o padrão combobox | `quick-open-home-end.e2e.ts` (plain: pina a rota Ctrl+End/Ctrl+Home) |
| QO4 | 3 | Quick Open ignores "Show All Files": palette lists media files the tree hides | **defeito de app** (baixo) | a preferência é persistida e aplicada pela árvore (`showAllFiles` em `create-app-state.ts`, `visiblePaths` em `file-tree.tsx`), mas a fonte da paleta é `flattenWorkspace(s.rootsList())` incondicional enquanto aberta (`packages/ui/src/components/app-shell.tsx:517`) — nenhum sinal de visibilidade entra. Se “a paleta busca tudo” for a regra de produto, a fase 2 vira este draft em pin (ver Phase 2) | `quick-open-show-all-files.e2e.ts` (esperado falhar) |
| QO5 | 3 | Quick Open in split mode adds a second "README.md" tab instead of using the open one | **não é defeito** (dedupe por painel, declarado) + sub-observação duplicada do Close-11/Split-3 | `handleOpenInNewTab` documenta o escopo: “If the file is already open in **this pane**, activate + pin in place rather than duplicating” (`apps/desktop/src/app.tsx:2677`), e `openFile` resolve a aba existente só no painel ativo (`apps/desktop/src/lib/tab-actions.ts:189`): o mesmo arquivo nos dois painéis de um split é o modelo (o `QuickOpenSelect` usa esse caminho, `app.tsx:2879`). O “colapsar remove a segunda aba” é a causa já draftada do colapso de split | — (pin citado: `split-pane-activation.e2e.ts`; colapso: `split-collapse-drops-pane-tabs.e2e.ts`) |
| QO6 | 3 | Quick Open Escape discards keyboard focus instead of restoring it to the opener | **defeito de app** (baixo, acessibilidade) | o Palette foca o input ao abrir (`inputRef?.focus()`, `palette.tsx:59`) sem registrar alvo de retorno nem restaurar ao fechar: o Escape só chama `onClose` (`:90`; host esconde o overlay em `app.tsx:3687`), o input focado desmonta e o foco cai para `<body>` — digitar depois não vai a lugar nenhum (observado nos dois focos iniciais da run). Contraste: popovers do ui-sdk devolvem o foco ao trigger na rota Escape (pin AI-0) | `quick-open-escape-focus.e2e.ts` (esperado falhar; na fase 2 falha no assert de restauração — motivo certo. Nota de setup: Ctrl+P com foco no input de filtro nem chega ao handler, que o input faz stopPropagation em toda tecla; o probe usa o nav como foco inicial) |
| QO7 | 2 | New Tab empty state names only .adoc files though the previewer shows .md and images | **duplicado do MRK-50** | mesmo texto do OF1 | `empty-pane-adoc-copy.e2e.ts` — sem teste novo |
| QO8 | 2 | Closing the last tab makes the toolbar "New Tab" button disappear | **duplicado do OF2** (mesma causa) | mesmo `<Show>` de `pane-view.tsx:474` | `closing-last-tab-new-tab.e2e.ts` (draft do OF2) — sem teste novo |

## Artefatos de engine (batch-g) — e os limites da prova

Nenhuma mudança de engine é necessária neste lote: os cinco achados de engine foram causados por gaps **que o baseline já corrigiu** (o lote rodou com a engine antiga). Três causas:

1. **Clear sem evento `input`** (AE2, AE15, AE16): o `fill("")`/clear antigo escrevia pelo setter nativo sem anunciar, então sinais Solid dirigidos por `input` (`ai-panel.tsx:1402`, `chat-history-menu.tsx:133`) ficavam com o valor velho enquanto o DOM lido pelo reader mostrava vazio — a assinatura comum dos três (Send habilitado com campo vazio; lista filtrada com campo vazio; campo “restaurado” ao reabrir). O baseline anuncia o clear com `input` (`MIGRATION.md`, synthetic-input). O draft novo `chat-history-search-clear-restores.e2e.ts` é plain e deve passar; os `fail` antigos de `send-after-clear.e2e.ts` (AT8) saem na fase 2.
2. **Reader cego a `opacity: 0`** (AE5): o botão de scroll-to-end some visualmente e aparecia como presente. O baseline exclui opacidade computada 0 do reader e da ordem de Tab (`MIGRATION.md`).
3. **`hover` sem boundary events** (AE6): HoverCard abre com `pointerenter`, que o `hover` antigo nunca despachava. O baseline despacha a sequência completa de enter/leave (`MIGRATION.md`). Clique isolado continua não abrindo HoverCard — por desenho, não por gap (AE9).

Limites honestos: (a) no OF5, estaticamente não dá para fechar se a corrida é revogação de blob URL, timing do read confinado, ou transitório de leitura do explore — o probe plain separa as hipóteses no app real; (b) no OF8, se o foco DOM do nav sobrevive ao Enter e à abertura por mouse (Home/End estão implementados e o highlight focado=selecionado está pinado) — a sequência Enter→Home/End fica para a fase 2, sem defeito afirmado; (c) no AE11, o sub-passo “limpei o campo” pode ter sido contaminado pelo clear antigo, mas a retenção entre aberturas já está draftada como AI-9.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Chip de contexto removido não volta ao reclicar o arquivo já aberto

- **Passos:** abrir `README.md` → “Remove from context” no chip → clicar `README.md` na árvore de novo.
- **Esperado:** o chip volta ao contexto (o arquivo foi selecionado de novo deliberadamente).
- **Atual:** nenhum chip; ele só retorna ao trocar para outro arquivo e voltar. O reset só escuta troca de `selectedFile` (`create-app-state.ts:677`).
- **Severidade:** low

### 2. [app] Sugestão do estado vazio sobrescreve o rascunho sem aviso

- **Passos:** digitar uma pergunta própria no composer → ativar “Outline the main sections”.
- **Esperado:** o texto digitado é preservado (sugestão anexa/completa ou pede confirmação).
- **Atual:** o composer passa a conter só a sugestão — `fillComposer` substitui o input incondicionalmente (`ai-panel.tsx:255`).
- **Severidade:** low

### 3. [app] Fechar a última aba some com o botão “New Tab”

- **Passos:** abrir um arquivo → fechar sua aba pelo “Close Tab”.
- **Esperado:** a strip (ou ao menos o “+”) continua visível para criar aba a partir dela.
- **Atual:** strip e botão somem juntos — o `TabBar` só monta com `tabs().length > 0` (`pane-view.tsx:474`).
- **Severidade:** low

_Cartão OF8 removido na correção 1/F1: a linha focada por teclado carrega `.selected` e é o highlight desenhado (`file-tree.tsx:152`, `:1013-1014`; `index.css:1063`) — ver a linha OF8 na tabela._

### 4. [app] Sufixo do Quick Open duplica o nome quando o match é no caminho

- **Passos:** Ctrl+P → digitar `s`.
- **Esperado:** o sufixo da linha `intro.adoc` continua “partials” (pasta), como nas linhas casadas pelo nome.
- **Atual:** vira “partials/intro.adoc” — `renderRowMeta` imprime o path completo com basename para matches de caminho (`quick-open.tsx:98`).
- **Severidade:** low

### 5. [app] Quick Open não acha nada com query em maiúsculas

- **Passos:** Ctrl+P → digitar `GUIDE`.
- **Esperado:** `guide.adoc` na lista, como com `guide` minúsculo.
- **Atual:** “No matches” — smart-case do fzf torna a query maiúscula case-sensitive (`fuzzy.ts:63`, `:75`), enquanto o filtro da sidebar é case-insensitive.
- **Severidade:** low

### 6. [app] Filtro da sidebar não busca por caminho

- **Passos:** “Filter files…” → `media/sample.png`.
- **Esperado:** `sample.png` continua listado (o Quick Open acha a mesma query).
- **Atual:** “No supported files found” — o filtro só casa `entry.name` (`file-tree.tsx:122`), e query com “/” nunca é substring de basename.
- **Severidade:** low

### 7. [app] Quick Open ignora o “Show All Files” desligado

- **Passos:** Tree options → desligar “Show All Files” → Ctrl+P.
- **Esperado:** a paleta concorda com a árvore (sem os arquivos ocultos).
- **Atual:** os 14 arquivos continuam listados — a fonte da paleta (`app-shell.tsx:517`) nunca lê a preferência. **Decisão de produto pendente:** se a busca global ignorar filtros da árvore for a regra, este cartão vira pin em vez de correção.
- **Severidade:** low

### 8. [app] Escape do Quick Open joga o foco para o `<body>`

- **Passos:** focar um campo (filtro da sidebar, composer) → Ctrl+P → Escape → digitar.
- **Esperado:** o foco volta ao campo anterior e a digitação continua nele.
- **Atual:** nenhum elemento focado — o Palette não registra nem restaura o foco (`palette.tsx:59` só foca ao abrir).
- **Severidade:** low

_Nota (sem cartão): AE3 tem dois vereditos conflitantes entre os lotes e (defeito, AI-7) e f (desenho, HI5) sobre o mesmo `cancelEditing` — reconciliar antes de registrar. AE13 (histórico com sessões vazias indistinguíveis) e AE0 seguem o desenho declarado (“close keeps in history”); podar sessões nunca usadas seria feature/decisão, não correção. OF5 undecidable tem probe plain na Phase 2. OF8 não é defeito (correção 1/F1): Home/End implementados, type-ahead sem contrato e sobrevivência do foco DOM pós-Enter são observações de fase 2._

## Phase 2 — to confirm on the app

- [ ] Rodar os 12 arquivos draft novos (13 casos) no app real (`bugbash`): os `fail` de defeito de app devem falhar pelo motivo certo; os plain devem passar (`chat-history-search-clear-restores` ×2 — engine corrigida; `quick-open-home-end` — pin Ctrl+Home/End; `media-first-open` — probe do OF5; `tree-keyboard-focus-visible` — pin do highlight focado=selecionado, OF8).
- [ ] Engine corrigida: remover o `fail` de `send-after-clear.e2e.ts` (AT8/AE2) e `context-usage-hover.e2e.ts` (AT6/AE6) ao confirmar o passe; `scroll-to-bottom-hidden.e2e.ts` (HI1/AE5) já é plain via DOM.
- [ ] AE3: reconciliar AI-7 (defeito) × HI5 (desenho) — um dos dois drafts/vereditos cai; não manter os dois.
- [ ] AE10: confirmar o precondition “sugestões renderizam” na instância spawn (estado provider-ready; a run do explore tinha endpoint real) antes de julgar o draft.
- [x] OF5: se o probe estourar o timeout na imagem, reproduziu: bisectar revogação de blob (`media-viewer.tsx:71-96`) vs read confinado; incluir o caso PDF via `pdf-displays.e2e.ts` (OM1) na mesma passada.
- [x] OF8: o pin plain deve passar (linha focada com highlight `.selected`); confirmar a sequência Enter→Home/End e se o foco DOM do nav sobrevive ao Enter e à abertura por mouse; type-ahead por letra é decisão de produto, sem contrato no repo.
- [ ] QO4: decisão de produto (paleta respeita a preferência da árvore ou busca tudo) antes de manter o `fail`; AE7 idem para o gesto de re-adicionar (reclicar a linha vs só o menu “Add to chat”).
- [ ] OF2: decidir “New Tab” visível-habilitado vs visível-desabilitado com zero abas (o draft asserta visível).
- [ ] Confirmar a rota `Control+p` via `press` no elemento (nenhum draft anterior usava Ctrl+P; o análogo Ctrl+Shift+P está em `command-palette-shortcut.e2e.ts`) e os reads DOM dos drafts de quick-open (`.quick-open-row`, `[aria-selected="true"]`).
- [ ] Decisões de comportamento alvo antes de manter os `fail`: QO1 (case-insensitive total vs smart-case), QO2 (casar path além de `entry.name`), AE10 (preservar rascunho: anexar vs confirmar).

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos relatórios brutos, as linhas de código da tabela e os testes `bugbash` nomeados. Logs dos gates ficam junto ao relatório da sessão (`trig-impl-20261216T051851.*.log` no diretório de relatórios do soho).
