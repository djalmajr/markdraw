# batch-d (open-media-and-diagram-files, toolbar-menu-and-native-menu, about-and-updates) — exploração e2e de 2026-12-16 (triagem estática, fase 1)

- **Fluxos:** [`open-media-and-diagram-files`](../flows/editing-and-preview/open-media-and-diagram-files.md) · [`toolbar-menu-and-native-menu`](../flows/app-menu-and-window/toolbar-menu-and-native-menu.md) · [`about-and-updates`](../flows/app-menu-and-window/about-and-updates.md) — **Cartas:** [`open-media-and-diagram-files`](../charters/open-media-and-diagram-files.md) · [`toolbar-menu-and-native-menu`](../charters/toolbar-menu-and-native-menu.md) · [`about-and-updates`](../charters/about-and-updates.md)
- **Personas:** `novice` (as três) · **Data:** 2026-12-16 (execução do `e2e explore`); triagem estática em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace` sob `.tmp/e2e-explore/…`
- **Método:** fase 1 **estática** — o `e2e explore` levantou 24 hipóteses nas três cartas (`run.explore.findings`: 13 + 8 + 3); cada uma foi classificada lendo o caminho do app e o caminho da engine, sem rodar o app (a instância e2e está ocupada por uma fila de explores). Os repros foram escritos como drafts em `tests/e2e/tauri/bugbash/` (tag `bugbash`), no estilo das duas triagens anteriores; **nenhum draft rodou no app ainda** — a fase 2 roda, confirma os locators e decide os `undecidable`. Relatórios brutos: `.tmp/e2e-cli/explore/<carta>-report.json` (fora do repositório).
- **Veredito:** ⚠️ completável com atrito — 8 defeitos de app (1 corrigido no baseline), 4 artefatos de engine (2 causas), 5 não-defeitos, 6 duplicados, 2 undecidable (um deles a metade de um achado)

## Achados (priorizados)

| Carta | # | Severidade | Finding | Veredito | Evidência | Teste |
|---|---|---|---|---|---|---|
| open-media | 1 | média | sample.pdf shows "Unable to display" instead of an embedded viewer | **defeito de app, corrigido no baseline** | a cópia do explore vive sob `.tmp/…` (componente com ponto) → rota blob (`routeMediaAsset`, `apps/desktop/src/lib/media-asset.ts:82`); o código antigo entregava a URL `blob:` ao fetch do worker do pdf.js (status 0 no WebKitGTK); o baseline busca os bytes na thread principal (`packages/ui/src/components/media-viewer.tsx:166`, `getDocument({ data })` em `:174`), fix `fb1c276` com regressão unitária nomeada para este sintoma em `media-viewer.vtest.tsx` | `pdf-displays.e2e.ts` (plain; prova a correção no WebKitGTK real na fase 2) |
| open-media | 3 | média | probe.html footer "2 words" after undo (doc de 7) | **defeito de app** | o loader mantém `html()` vazio para `.html` (`apps/desktop/src/lib/file-loader.ts:526` — `isSupportedFile` é só md/adoc), então o contador lê o texto cru (`readingMetrics`, `packages/ui/src/composables/create-app-state.ts:503`); mas toda edição passa por `debouncedConvert`→`convertWith` (`:1935`, `:1762`), que roteia não-markdown para o AsciiDoc — medido com bun: `convertAdoc("# Probe heading\nHello…")` devolve só `<h1>Probe heading</h1>` (2 palavras); quando a conversão pousa (debounce de 300ms em `:1932`), o contador passa a ler o fragmento | `html-word-counter-after-undo.e2e.ts` (esperado falhar) |
| open-media | 12 | média | "Add to chat" on sample.png adds no chip, no feedback | **defeito de app** | o menu oferece Add to chat para todo arquivo sem filtro de tipo (`packages/ui/src/components/file-tree-item.tsx:515`); o handler só especializa PDF (`apps/desktop/src/app.tsx:2798`) e o resto vai por `readFileContent` UTF-8, que lança para binário — e o catch engole: “silently skip” (`app.tsx:2821`). PDF, excalidraw e html anexaram no mesmo explore | `add-to-chat-png.e2e.ts` (esperado falhar) |
| open-media | 2 | — | sketch.excalidraw opens without an editor (só nome + chip) | **artefato de engine** (cegueira a iframe) | o editor é o app guest num iframe same-origin do `<z-frame>` (`guestOrigin = window.location.origin`, `apps/desktop/src/components/excalidraw-frame.tsx:276`) e o reader pula todo `IFRAME` (`tools/e2e-engine-tauri/src/reader.ts:22`) — canvas e controles do guest nunca entram na árvore semântica | `excalidraw-guest-mounted.e2e.ts` (probe via `evalJs` no documento do guest; plain; fase 2: guest montado, probe pinado) |
| open-media | 6, 11 | — | Edit & Preview / Preview de probe.html sem preview renderizado | **artefato de engine** (mesma causa do nº 2) | o preview desktop é um iframe de origem isolada (`markdraw-preview://`, `packages/ui/src/components/html-preview.tsx:62`), invisível ao reader (`reader.ts:22`); a toolbar de preview ausente é por desenho (`!isHtml()` esconde a ContentToolbar em `packages/ui/src/components/pane-view.tsx:622`) | `html-preview-iframe.e2e.ts` (asserta o frame montado via probe no host; plain) |
| open-media | 13 (metade) | — | opening a 6th file silently closes an existing tab | **não é defeito** (reciclagem intencional) | abrir com clique simples recicla a aba preview (no máximo uma por painel, paridade VS Code em `packages/ui/src/composables/create-tab-store.ts:290`); os drops do explore foram aberturas simples sobre a aba preview | já fixado por `tree-click-replaces-preview-tab.e2e.ts` — sem teste novo |
| open-media | 13 (metade) | — | "Scroll tabs left/right" do nothing | **não é defeito** (fase 2: overflow real com 13 abas, botões renderizam e o handler chama `scrollBy`; a animação smooth não avança na janela e2e oclusa — limite de ambiente) | os botões só renderizam com overflow e rolam via `scrollBy({behavior:"smooth"})` (`packages/ui/src/components/tab-bar.tsx:203`, `:237`) — leitura correta; se a faixa transborda no tamanho da janela e2e e se o smooth scroll se move nesta WebKitGTK só a fase 2 mostra | `tab-scroll-buttons.e2e.ts` (pin na fase 2: overflow + wiring; animação smooth é limite de ambiente) |
| open-media | 10 | — | "Open in New Tab" on an already-open file creates no tab | **não é defeito** (comportamento intencional) | documentado no handler: “activate + pin in place rather than duplicating (VSCode semantics)” (`apps/desktop/src/app.tsx:2675`); a store promove a aba existente em vez de duplicar (`create-tab-store.ts:338`) | `open-in-new-tab-dedupes.e2e.ts` (fixa o comportamento) |
| open-media | 4 | — | Split editor on probe.html shows "Select a file" | **duplicado — intencional já fixado** | `splitFromActive` abre painel novo e vazio e o ativa; comportamento fixado por `split-editor-empty-pane.e2e.ts` da primeira triagem — sem teste novo | — |
| open-media | 5 | — | "Go back" enabled but does not navigate anywhere | **duplicado do F14** (edit-save-document) | mesmo mecanismo: `pushNavHistory` sem dedupe (`create-app-state.ts:1411`); coberto por `go-back-duplicate-entry.e2e.ts` — sem teste novo | — |
| open-media | 7 | — | Empty pane says "Choose an .adoc file…" | **duplicado do MRK-50** | mesmo texto (`empty_select_file_hint`, `packages/i18n/messages/en.json:52`); coberto por `empty-pane-adoc-copy.e2e.ts` — sem teste novo | — |
| open-media | 8 | — | "Copy path" on sample.png opens the file | **duplicado do MRK-46** | clique do item do menu borbulha para o `onClick` da linha (`file-tree-item.tsx:346`,`:696`); a correção do MRK-46 cobre a classe — sem teste novo | — |
| open-media | 9 | — | "Toggle table of contents" hides the chat panel | **duplicado do F5** (edit-save-document) | mesmo mecanismo; coberto por `toc-toggle-hides-chat.e2e.ts` — sem teste novo | — |
| toolbar | 2 | baixa | File tab strip accumulates extra tabs on history navigation | **defeito de app** | abertura por clique recicla a aba preview, mas a navegação de histórico abre aba **pinada** quando o alvo não está em aba (`apps/desktop/src/lib/navigation.ts:158`, ligado em `apps/desktop/src/app.tsx:1670` a `openFile(…, true, false)`); cada voltar/avançar para arquivo reciclado acrescenta uma aba permanente | `go-back-tab-accumulation.e2e.ts` (esperado falhar) |
| toolbar | 5 | média | "Undo" stays enabled with no edits made | **não reproduz nesta via** (fase 2: pin — round-trip por árvore com Edit montado mantém Undo desabilitado; a causa segue defeito via PV-15 na troca de abas) | o swap de conteúdo ao carregar o arquivo (`packages/ui/src/components/editor.tsx:595`) marca só a anotação própria `externalContentSwap` (suprime `onChange`), mas a history do CodeMirror grava toda mudança sem `Transaction.addToHistory === false` (`packages/ui/node_modules/@codemirror/commands/dist/index.js:242`) — o próprio load vira evento desfazível, e `canUndo` sai de `undoDepth > 0` (`editor.tsx:405`) | `undo-enabled-after-load.e2e.ts` (pin na fase 2) |
| toolbar | 7 | baixa | Settings dismiss button labelled "Reject" | **defeito de app** (rótulo) | o X do Settings usa a chave do Reject da IA inline (`ai_inline_reject`, `packages/ui/src/components/settings-dialog.tsx:356`) em vez de um rótulo de fechar — `about_close: "Close"` já existe (`en.json:198`) e é o que o X idêntico do AboutDialog usa | `settings-close-label.e2e.ts` (esperado falhar) |
| toolbar | 8 | baixa | Menu "Settings" vs Keybindings "Open Settings" (+ entradas ausentes) | **defeito de app** (só o rótulo; entradas ausentes não são defeito) | um comando, duas chaves: `menu_settings` ("Settings", `en.json:485`) × `shortcut_app_settings` ("Open Settings", `en.json:359`); as entradas ausentes são por desenho — a aba lista só o catálogo de atalhos remapeáveis menos os não-remapeáveis (`settings-dialog.tsx:1964`, `:2017`), e botões sem atalho corretamente não têm linha | `settings-keybindings-label.e2e.ts` (esperado falhar) |
| toolbar | 1 | — | Window submenu is a radio group without "Keep the app running" | **não é defeito** (leitura da carta) | o submenu é um radio de comportamento de fechamento por desenho (`DropdownMenuRadioGroup`, `packages/ui/src/components/toolbar.tsx:327`); "Keep the app running" é o **rótulo da mesma opção** “tray” quando o ícone da bandeja está desligado (`toolbar.tsx:335`) — não é um terceiro comando ausente | `window-submenu-radio.e2e.ts` (fixa o radio de duas opções) |
| toolbar | 4 | — | Toggling a view button while Split is pressed desyncs tabs/status bar | **não é defeito** (modelo de painel ativo) | Split ativa o painel novo e vazio, e tabs/footer leem o painel **ativo** (`supportsEdit` em `packages/ui/src/components/app-shell.tsx:895`); qualquer mousedown no painel 1 o reativa (`pane-view.tsx:472` → `setActivePane` em `app-shell.tsx:1055`) — o clique no toggle de line numbers mora no painel 1, então o clique o ativa antes de alternar | `split-pane-activation.e2e.ts` (fixa o modelo) |
| toolbar | 6 | — | "Check for updates" stuck on "Loading" with no result | **undecidable estaticamente** (ramo bloqueado em e2e) | o resultado de um check manual é um `message()` nativo nos dois desfechos (`checkForAppUpdates` em `apps/desktop/src/lib/updater.ts:199`) — superfície de SO invisível à árvore webview — e a config e2e desliga o updater (`"active": false` em `apps/desktop/src-tauri/tauri.e2e.conf.json:26`); os runs divergem (um “Loading” preso, três silenciosos com o item reabilitado) | `check-for-updates-inventory.e2e.ts` (só inventário; **não clica** — ver Phase 2) |
| toolbar | 3 | — | "New File" in a row menu opens that file | **duplicado do MRK-46** | mesmo mecanismo de borbulha dos itens de menu da linha (Cut/Copy path/Rename das triagens anteriores) — sem teste novo | — |
| about | 2 | baixa | Settings → About shows version but no commit | **defeito de app** (fiação ausente) | a superfície legada foi desenhada com a linha Commit (“short SHA injected at build time”, `packages/ui/src/components/about-dialog.tsx:17`, render em `:77`), mas ninguém a alimenta: `app.tsx:3692` passa só `aboutVersion` (o `commit` chega `undefined` em `app-shell.tsx:797`), nenhum build injeta SHA, e o About do Settings renderiza só a versão (`settings-dialog.tsx:414`) | `settings-about-commit.e2e.ts` (esperado falhar) |
| about | 3 | — | Settings dialog is modal but Tab focus escapes to background | **artefato de engine** | o AlertDialog do ui-sdk é modal com wrap de Tab e inert da página por desenho (`packages/ui/node_modules/@ui-sdk/solid/docs/popups.md:106`); o Tab da engine não é Tab nativo: `execPress` calcula o próximo focável da lista pré-keydown e chama `focus()` incondicionalmente (`tools/e2e-engine-tauri/src/perform.ts:456`, `:462`), ignorando o `preventDefault` do trap e sem reavaliar a lista após o keydown | `settings-focus-trap.e2e.ts` (esperado falhar até a engine honrar o trap) |
| about | 1 | — | No "About Markdraw" entry in the toolbar menu | **não é defeito** (realocação intencional) | “About moved into the Settings dialog” por desenho (`toolbar.tsx:348`); a versão é alcançável em Settings → About e pelo comando Help: About da paleta (`help.about`, `apps/desktop/src/app.tsx:3146`) — a expectativa da carta antecede a mudança | `settings-about-version.e2e.ts` (fixa a superfície alcançável) |

## Artefatos de engine (batch-d) — e os limites da prova

Duas causas, quatro achados:

1. **Reader cego a iframe** (`tools/e2e-engine-tauri/src/reader.ts:22`, `IFRAME: 1` na tabela SKIP): o guest do Excalidraw (same-origin) e o preview HTML (origem isolada) existem no DOM real mas nunca numa observação — o modelo leu “pane vazio/sem editor” onde a fase 2 precisa sondar por fora da semântica. Mudança necessária, para o batch da engine: poetar IFRAMEs como nós (ao menos título/src) em vez de pulá-los em silêncio; para o guest same-origin, descer ao documento do frame quando acessível. Os drafts `excalidraw-guest-mounted.e2e.ts` e `html-preview-iframe.e2e.ts` sondam via `evalJs` e **não** dependem dessa mudança — são a prova do lado do app.
2. **Tab sintético ignora o trap** (`tools/e2e-engine-tauri/src/perform.ts:456` dispensa o keydown e guarda `keydownPrevented`, mas `:462` foca o alvo pré-computado sem olhar para ele): um diálogo modal que envolve o foco no keydown (e torna a página inerte) é atropelado pela engine. Mudança necessária, para o batch da engine: se o keydown foi prevenido, não mover o foco (ou reavaliar lista/alvo depois do dispatch). O draft `settings-focus-trap.e2e.ts` usa o press global de teclado para seguir o foco real e está marcado `fail` até a engine honrar o trap — um passe depois do fix sinaliza remover a marca.

Limites honestos: estaticamente não dá para fechar (a) se o guest do Excalidraw **carrega** de fato na instância spawnada (o probe da fase 2 distingue “guest não montou” de “reader cego”), nem (b) de onde veio o “Loading” preso do check de updates naquela run (as outras três ficaram silenciosas) — por isso os dois drafts são probes/inventário sinalizados, não asserções de sintoma.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Editar um arquivo `.html` roda o conteúdo pelo conversor AsciiDoc e corrompe o contador

- **Passos:** criar `probe.html` → digitar `# Probe heading` + uma linha de texto → esperar a conversão do edit → (undo).
- **Esperado:** o contador lê o documento (7 palavras), antes e depois do undo.
- **Atual:** quando a conversão pousa, o contador lê o HTML do AsciiDoc — só o título (2 palavras); o corpo inteiro some da contagem.
- **Severidade:** medium

### 2. [app] “Add to chat” em arquivo binário (imagem) não faz nada

- **Passos:** “More options” de `media/sample.png` → “Add to chat”.
- **Esperado:** anexa como chip de contexto (como PDF/excalidraw/html) ou o comando não é oferecido/se explica para binários.
- **Atual:** nada acontece, sem chip nem mensagem — o erro da leitura UTF-8 é engolido em silêncio.
- **Severidade:** medium

### 3. [app] Navegação “Go back/forward” acumula abas pinadas

- **Passos:** abrir `notes.md` (clique simples) → abrir `README.md` (clique simples, recicla a aba) → “Go back”.
- **Esperado:** a faixa mantém uma aba; voltar reusa a superfície de abas.
- **Atual:** voltar abre uma **nova aba pinada** para `notes.md` e a de `README.md` fica — a faixa cresce a cada navegação.
- **Severidade:** low

### 4. [app] Undo habilitado sem nenhuma edição (swap de load entra no histórico)

- **Passos:** abrir `notes.md` → clicar `README.md` → voltar para `notes.md` → ler o Undo (sem digitar).
- **Esperado:** Undo desabilitado — nada do usuário para desfazer.
- **Atual:** Undo habilitado (Redo não): o swap do conteúdo carregado foi gravado como evento de histórico; desfazer voltaria o documento ao estado pré-load. (Fase 2: não reproduz nesta via — ver veredito.)
- **Severidade:** medium

### 5. [app] Botão de fechar do Settings chama-se “Reject”

- **Passos:** Menu → “Settings” → ler o nome acessível do botão X (único controle de fechar).
- **Esperado:** “Close” (ou “Cancel”).
- **Atual:** “Reject” — a chave `ai_inline_reject` da IA inline reusada no X.
- **Severidade:** low

### 6. [app] Keybindings lista o comando de settings com outro nome que o Menu

- **Passos:** Menu (lê “Settings”, Ctrl+,) → Settings → aba Keybindings (lê “Open Settings”, Ctrl+,).
- **Esperado:** o mesmo rótulo nos dois lugares.
- **Atual:** duas chaves i18n para um comando; só confere o atalho.
- **Severidade:** low

### 7. [app] About nunca mostra o commit (fiação do build ausente)

- **Passos:** Menu → Settings → About (e paleta Help: About).
- **Esperado:** versão **e** commit do build, como o `AboutDialog` foi desenhado para mostrar.
- **Atual:** só a versão — `commit` está desenhado mas nenhum build injeta nem nenhum caller passa um SHA.
- **Severidade:** low

_Nota (sem cartão): o defeito do PDF (open-media nº 1) já está corrigido no baseline pelo `fb1c276`; o draft `pdf-displays.e2e.ts` é a prova no WebKitGTK real que falta — se a fase 2 passar, encerra; se falhar, vira cartão._

## Phase 2 — to confirm on the app

- [ ] Rodar os 17 drafts novos no app real (`bugbash`): os `fail` dos defeitos de app devem falhar pelo motivo certo; os plain devem passar (OM1 PDF, OM2 guest, OM6+OM11 frame HTML, OM10 dedupe, OM13-scroll, TB1 radio, TB4 split-painel, TB6 inventário, AB1 versão).
- [ ] OM2: se o probe `evalJs` não achar guest, checar o prep do guest (`prepare-excalidraw-guest.mjs` via `dev:frontend` no spawn) antes de culpar o app — e só então decidir se o reader precisa descer ao iframe same-origin.
- [ ] OM1: confirmar no WebKitGTK real que o fetch `blob:` na thread principal pousa (o unitário usa mock de pdf.js); incluir a sonda do png que piscou “Unable to display” na volta por Go back (observado na step 1 da carta, não reproduzido na sweep da step 4).
- [ ] Locators a confirmar/ajustar: textbox do editor sem nome acessível (drafts usam `nth(1)` na word-counter e no frame HTML); expansão do submenu Window por hover (TB1); contagem de abas por `button` com nome (OM10/TB2 — a árvore usa treeitem, a faixa usa button).
- [x] OM13-scroll: confirmar que seis abas pinadas transbordam a faixa na largura da janela e2e; se não transbordarem, aumentar a contagem antes de julgar os botões.
- [x] AB3: rodar só depois que o batch da engine honrar o `preventDefault` no Tab (senão o draft falha pelo motivo esperado e o `fail` documenta isso); um passe sinaliza remover a marca.
- [ ] TB6 (updates): **não clicar** no item sem uma sonda ciente do diálogo nativo (screenshot/nível de SO) — o resultado é `message()` do SO e o updater e2e está desligado por desenho; decidir se “Loading” preso volta a aparecer.
- [ ] TB2 (acúmulo de abas): a fase 2 confirma o sintoma; a decisão de produto (reusar a superfície vs. pinar no histórico — comportamento hoje intencional no código, `navigation.ts:158`) fica com o orquestrador/dono antes de manter o `fail`.
- [ ] Decisões de comportamento alvo antes de manter os `fail`: OM12 (anexar binário como chip vs. esconder o comando), AB2 (injetar commit vs. remover a expectativa/prop morta).
- [ ] MRK-46 (duplicados OM8/TB3): a fase 2 do MRK-46 deve incluir Copy path e New File entre os itens cobertos pela correção do borbulhamento.

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos relatórios brutos, as linhas de código da tabela e os testes `bugbash` nomeados. Logs dos gates ficam junto ao relatório da sessão (`trid-impl-20261216T023851.*.log` no diretório de relatórios do soho).
