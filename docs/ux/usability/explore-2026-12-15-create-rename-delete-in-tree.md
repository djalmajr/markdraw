# create-rename-delete-in-tree — exploração e2e de 2026-12-15 (triagem C2)

- **Fluxo:** [`create-rename-delete-in-tree`](../flows/files-and-tabs/create-rename-delete-in-tree.md) · **Carta:** [`docs/ux/charters/create-rename-delete-in-tree.md`](../charters/create-rename-delete-in-tree.md)
- **Persona:** `power-user` · **Data:** 2026-12-15 (execução do `e2e explore`); triagem reproduzida em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace`
- **Método:** o `e2e explore` dirigido por modelo levantou 10 hipóteses (`run.explore.findings`). Cada hipótese foi reproduzida como teste determinístico (`tests/e2e/tauri/bugbash/`, tag `bugbash`) no app real via engine tauri, começando de `app.clearState()` com cópia da fixture aberta por `__DEV__.openFolder`; a causa foi decidida lendo o caminho do app e o caminho da engine. Relatório bruto da exploração: `.tmp/e2e-cli/explore-run1-report.json` (fora do repositório).
- **Veredito:** ⚠️ completável com atrito — 6 defeitos de app, 1 artefato de engine (corrigido), 3 não-defeitos

## Achados (priorizados)

| # | Severidade | Finding | Veredito | Evidência |
|---|---|---|---|---|
| 1 | medium | Trashing a file leaves its editor tab, which then shows a raw OS error | **defeito de app** (condicional ao split) | `apps/desktop/src/app.tsx:3741` fecha abas só do painel ativo; teste `trash-leaves-tab-in-inactive-pane.e2e.ts` (esperado falhar) |
| 2 | medium | "Expand All" in Workspace actions leaves diagramas and media collapsed | **defeito de app** | `packages/ui/src/components/file-tree.tsx:182` (read-modify-write) + `file-tree-item.tsx:206`; teste `expand-all.e2e.ts` (esperado falhar) |
| 3 | medium | Cut in a file row menu opens the file in a Preview tab and adds it to chat context | **defeito de app** | clique do item borbulha para o `onClick` da linha (`file-tree-item.tsx:696`, item Cut em `:555`); confirmado também com `.click()` puro — um clique real borbulha igual; teste `cut-opens-file.e2e.ts` (esperado falhar) |
| 4 | medium | "Move to Trash" in a file row menu opens the file in an editor tab and chat context | **defeito de app** | mesmo mecanismo do nº 3 (item em `file-tree-item.tsx:590`); diálogo abre e o chip “Remove from context” aparece atrás dele; teste `move-to-trash-opens-file.e2e.ts` (esperado falhar) |
| 5 | medium | New File with an existing name (README.md) is silently discarded, no message | **defeito de app** | `apps/desktop/src/app.tsx:2653` só faz `console.error`; teste `new-file-duplicate-name.e2e.ts` (esperado falhar) |
| 6 | low | Empty editor pane says only .adoc files can be chosen, but .md files open fine | **defeito de app** (texto) | `packages/i18n/messages/en.json:52` (`empty_select_file_hint`), renderizado em `empty-state.tsx:193`; teste `empty-pane-adoc-copy.e2e.ts` (esperado falhar) |
| 7 | — | Stuck inline rename in tree: defocus clicks neither commit nor cancel, row stays disabled | **artefato de engine, corrigido** | app confirma no `onBlur` (`file-tree-item.tsx:728`, `commitRename` em `:613`); esta WebKitGTK dispara `focusout` mas nunca `blur` em troca de foco programática, e o `tap` focava antes do `mousedown` e nunca desfocava alvos não-focáveis. Fix em `tools/e2e-engine-tauri/src/perform.ts:552` (`moveFocusForTap`, usado em `fireClick` `:578`) + capacidades `doubleTap`/`secondaryTap` declaradas (`index.ts:514`); teste `rename-defocus-commit.e2e.ts` passa |
| 8 | — | Sidebar folder rows do not expand or collapse when clicked (diagramas) | **não é defeito** (comportamento intencional) | `handleClick` em `file-tree-item.tsx:346` foca/seleciona a pasta sem expandir (“Expansion is the chevron's job (or a double-click)”); chevron em `:360`, duplo-clique em `:366`; teste `folder-row-click-expand.e2e.ts` fixa o comportamento |
| 9 | — | File row menu offers "Cut Ctrl+X" / "Copy Ctrl+C" but no Paste command exists to complete a move | **não é defeito** (leitura incompleta do modelo) | “Paste Ctrl+V” existe nos menus de **pasta** (e no Workspace actions) quando a área de transferência está armada (`file-tree-item.tsx:579`); a linha cortada ganha a classe `cut-pending` (invisível na árvore semântica lida pelo modelo); teste `paste-from-folder-menu.e2e.ts` move `README.md` para `media/` de ponta a ponta |
| 10 | — | Split editor with guide.adoc open adds an empty "Select a file" pane and drops the footer | **não é defeito** (comportamento intencional) | `splitFromActive` (`create-pane-manager.ts:102`) abre um painel **novo e vazio** e o ativa (“so subsequent file-tree clicks land there”); barra de ferramentas/rodapé/chip refletem o painel ativo (o novo, vazio) e o clique seguinte cai nele — `guide.adoc` permanece no painel 1; teste `split-editor-empty-pane.e2e.ts` fixa o comportamento |

## Artefato de engine corrigido (nº 7) — e o limite da prova

O `tap`/`doubleTap` da engine agora executa o default nativo do `mousedown`: `pointerdown → mousedown →` (se o `mousedown` não foi `defaultPrevented`) a troca de foco para o ancestral focável mais próximo do alvo — ou o desfoque do elemento focado para `<body>` quando não há ancestral — `→ pointerup → mouseup → click`. Como esta WebKitGTK dispara `focusout` mas nunca `blur` numa troca de foco programática (provado com dois `<input>` puros em probe), a engine sintetiza o `blur` que falta **exatamente** quando sua própria sonda mostra que a webview não o disparou; uma webview conforme nunca vê duplicado. Testes unitários em `tools/e2e-engine-tauri/tests/perform-press.test.ts` (ordem do foco, síntese única do `blur`, supressão do `preventDefault`, desfoque para `<body>`, sequência do `doubleTap`, declaração de capacidades), cada um morto por mutação (reverter o fix → o teste falha).

Limite honesto: com entrada sintética não dá para provar o que um `mousedown` confiável (usuário real) dispararia nesta WebKitGTK antiga (605.1.15) — o caminho programático não dispara `blur`, e é plausível que o caminho do mouse também não. Se não disparar nem para o usuário real, o commit-no-desfoque do rename também está quebrado no app real e o conserto certo é no app (ouvir `focusout` além de `blur`). Isso é evidência para a investigação de entrada confiável/WebDriver (MRK-42), não um impeditivo: pela especificação e pelas webviews modernas o app está certo e a engine estava errada.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Fechar abas de todos os painéis ao mover para a lixeira

- **Passos:** criar `tab-b.md` (aba no painel 1) → “Split editor” → no painel 2 ativo, “More options” de `tab-b.md` → “Move to Trash” → confirmar.
- **Esperado:** nenhuma aba aponta para o arquivo lixado.
- **Atual:** a aba do painel 1 (inativo) permanece e mostra “Error converting file: No such file or directory (os error 2)”. Com um só painel, a aba fecha corretamente.
- **Severidade:** medium

### 2. [app] “Expand All” expande só a última pasta

- **Passos:** “Workspace actions” → “Expand All” (com ou sem ciclo de esconder/mostrar a barra lateral antes).
- **Esperado:** todas as pastas expandem (`arquitetura`, filhos de `media/`, `intro.adoc` visíveis) e o item vira “Collapse All”.
- **Atual:** só `partials` expande; `diagramas` e `media` seguem recolhidas com o item já em “Collapse All”.
- **Severidade:** medium

### 3. [app] Itens do menu da linha não devem abrir o arquivo (Cut)

- **Passos:** sem arquivo aberto, “More options” de `README.md` → “Cut”.
- **Esperado:** só arma a transferência (linha `cut-pending`); arquivo não abre.
- **Atual:** abre `README.md` em aba Preview e adiciona o chip no contexto do chat.
- **Severidade:** medium

### 4. [app] Itens do menu da linha não devem abrir o arquivo (Move to Trash)

- **Passos:** sem aba aberta, “More options” de `guide.adoc` → “Move to Trash”.
- **Esperado:** só o diálogo “Delete file” aparece.
- **Atual:** o diálogo abre com a aba `guide.adoc` (heading “Sample guide”), o chip de contexto e o breadcrumb atrás dele.
- **Severidade:** medium

### 5. [app] Nome duplicado em “New File” é descartado em silêncio

- **Passos:** “Workspace actions” → “New File” → digitar `README.md` → Enter.
- **Esperado:** recusa visível (o campo fica aberto com erro é a sugestão; um toast é aceitável).
- **Atual:** o campo fecha sem mensagem alguma; uma única linha `README.md` permanece.
- **Severidade:** medium

### 6. [app] Texto do painel vazio diz que só `.adoc` pode ser escolhido

- **Passos:** abrir o workspace sem abrir documento e ler o painel vazio.
- **Esperado:** o texto descreve qualquer documento suportado da barra lateral.
- **Atual:** “Choose an .adoc file from the sidebar to preview it.” embora `notes.md`/`README.md` abram no mesmo painel.
- **Severidade:** low

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos achados e os testes `bugbash` nomeados na tabela. Logs das rodadas de probe e dos gates ficam junto ao relatório da sessão (`triage-impl-20261215T235045.*.log` no diretório de relatórios do soho).
