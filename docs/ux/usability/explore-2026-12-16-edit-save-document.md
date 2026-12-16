# edit-save-document — exploração e2e de 2026-12-16 (triagem estática, fase 1)

- **Fluxo:** [`edit-save-document`](../flows/editing-and-preview/edit-save-document.md) · **Carta:** [`docs/ux/charters/edit-save-document.md`](../charters/edit-save-document.md)
- **Persona:** `novice` · **Data:** 2026-12-15 (execução do `e2e explore`); triagem estática em 2026-12-16
- **Entrada:** janela “Markdraw (e2e)” (engine tauri, modo spawn), cópia descartável da fixture `apps/desktop/e2e/fixtures/sample-workspace`
- **Método:** fase 1 **estática** — o `e2e explore` levantou 15 hipóteses (`run.explore.findings`); cada uma foi classificada lendo o caminho do app e o caminho da engine, sem rodar o app (a instância e2e está ocupada por uma fila de runs). Os repros foram escritos como drafts em `tests/e2e/tauri/bugbash/` (tag `bugbash`), no estilo da primeira triagem; **nenhum draft rodou no app ainda** — a fase 2 roda, confirma os locators e decide os `undecidable`. Relatório bruto: `.tmp/e2e-cli/explore/edit-save-document-report.json` (fora do repositório).
- **Veredito:** ⚠️ completável com atrito — 7 defeitos de app, 2 artefatos de engine (mesma classe, corrigidos), 4 não-defeitos, 2 duplicados

## Achados (priorizados)

| # | Severidade | Finding | Veredito | Evidência |
|---|---|---|---|---|
| 3 | alta | Typing one character in notes.md editor deleted its first line and dropped the word count 51→47 | **artefato de engine, corrigido** | inserção em contenteditable fazia cirurgia de DOM na seleção viva + `input` falso + sucesso falso (`tools/e2e-engine-tauri/src/perform.ts:166`); o editor é CodeMirror (`packages/ui/src/components/editor.tsx:423`) e sincroniza o DOM mutilado de volta como edição do usuário; teste `typing-first-line-notes.e2e.ts` (prova no app na fase 2) |
| 4 | alta | Typing in README.md editor also deletes the document's first line | **artefato de engine, corrigido** | mesma classe do nº 3, mesmo fix; teste `typing-first-line-readme.e2e.ts` |
| 2 | média | Undo history lost when switching Edit → Preview → Edit & Preview though the edit remains | **não é defeito** (fase 2: não reproduz — Undo sobrevive ao round-trip; pin) | editor só monta fora de Preview (`packages/ui/src/components/pane-view.tsx:520`) e cada montagem cria um `history()` novo (`editor.tsx:423`, `canUndo` em `:405`); teste `undo-lost-on-mode-switch.e2e.ts` (pin na fase 2) |
| 11 | média | Tree options toggle switches are dead controls; only the row label toggles | **defeito de app** | item alterna no `onSelect` (`packages/ui/src/components/file-tree.tsx:952`) mas o `Switch` aninhado é só controlado (`checked`, sem `onChange`, `:955`) e o `press` do ui-sdk faz `preventDefault`; teste `tree-options-switches.e2e.ts` (esperado falhar) |
| 12 | média | scratch-note.md word counter reads "31 words" for a one-line ~15-word document | **defeito de app** | contador lê o HTML renderizado (`packages/ui/src/composables/create-app-state.ts:503`), cuja conversão prepende um bloco TOC que duplica cada heading + título (`packages/core/src/markdown.ts:143`, `:422`); medido na fixture: notes.md = 33 palavras pelo HTML (o “33 words” inicial da exploração), 24 só do corpo; teste `word-counter-includes-toc.e2e.ts` (esperado falhar) |
| 14 | média | Banner "Go back" is a no-op first click after re-clicking the open file in the tree | **defeito de app** | `pushNavHistory` empilha sem dedupe (`create-app-state.ts:1411`) e abertos da árvore empilham mesmo com o arquivo já aberto (`apps/desktop/src/lib/file-loader.ts:393`); teste `go-back-duplicate-entry.e2e.ts` (esperado falhar) |
| 5 | baixa | Preview toolbar "Toggle table of contents" hides/shows the AI chat panel, never a TOC | **defeito de app** (rótulo × comportamento) | toggle só alterna a visibilidade do painel direito (`packages/ui/src/components/app-shell.tsx:918`); a aba TOC fica montada mas oculta e o chat é a aba padrão (`toc-panel.tsx:75`), com o nome acessível prometendo sumário (`packages/i18n/messages/en.json:15`); já sinalizado no percurso de 2026-12-15; teste `toc-toggle-hides-chat.e2e.ts` (esperado falhar) |
| 13 | baixa | Status bar counter reads "1 words" (non-singular) | **defeito de app** | rótulo fixo no plural (`app-shell.tsx:1127`, `{words} words`); teste `word-counter-singular.e2e.ts` (esperado falhar) |
| 15 | baixa | Workspace root menu omits keyboard shortcut hints shown by file-level menus | **defeito de app** (consistência) | menu de arquivo renderiza `<kbd>` por item (`packages/ui/src/components/file-tree-item.tsx:765`); itens do menu raiz são escritos à mão sem hint (`packages/ui/src/components/file-tree.tsx:498`); teste `workspace-menu-shortcut-hints.e2e.ts` (esperado falhar) |
| 1 | — | No unsaved-changes indicator after typing in the notes.md editor | **não é defeito** (leitura do modelo de autosave) | autosave grava 1s após a última edição (`apps/desktop/src/lib/file-autosave.ts:45`); os sinais existentes são transitórios por desenho — ponto na aba (`tab-bar.tsx:151`) e `*` na árvore (`file-tree-item.tsx:741`) — e somem quando o save lands, antes da próxima observação do modelo; teste `autosave-no-unsaved-marker.e2e.ts` fixa o modelo |
| 6 | — | Preview leaves literal "include::" text and an unresolved "emphasis" reference in guide.adoc | **não é defeito** (leitura incompleta do modelo) | a frase incluída é “This text is included from `partials/intro.adoc` via `include::`.” (`partials/intro.adoc` da fixture): os `<code>` inline e o `<em>emphasis</em>` viram nós separados na árvore semântica; o include resolve (`packages/core/src/asciidoc.ts`, `collectIncludes`/`convertAdoc`); a linha de frontmatter garbled no topo do preview era resíduo da corrupção de digitação dos nºs 3–4; teste `preview-include-and-emphasis.e2e.ts` fixa a renderização íntegra |
| 7 | — | Opening a file from the tree silently replaces another open tab in the tab bar | **não é defeito** (comportamento intencional) | paridade com o VS Code: no máximo uma aba preview (não-fixada) por painel, reciclada pelo próximo clique simples, com snapshot do buffer ativo antes (`packages/ui/src/composables/create-tab-store.ts:290`, `:296`); duplo-clique ou primeira edição fixa a aba (`pane-view.tsx:592`); teste `tree-click-replaces-preview-tab.e2e.ts` fixa o comportamento |
| 9 | — | Banner Menu has no "Save" entry for the new scratch-note.md file | **não é defeito** (leitura do modelo de autosave) | o modelo é autosave (nº 1); Save explícito existe via Ctrl+S/paleta (`apps/desktop/src/app.tsx:3063`, atalho em `:3537`) e não entra no menu do banner nem no menu File nativo (`apps/desktop/src/lib/menu.ts`) — por desenho nos dois; teste `banner-menu-no-save.e2e.ts` fixa o modelo |
| 8 | — | Tree menu "Rename" on notes.md switches the open document away from guide.adoc | **duplicado do MRK-46** | mesmo mecanismo dos itens Cut/Move to Trash da primeira triagem: o popover do menu é descendente DOM da linha e o clique do item borbulha para o `handleClick` da linha (`file-tree-item.tsx:346`, `:696`; item Rename em `:535`), que seleciona/abre o arquivo; sem teste novo — a correção do MRK-46 cobre a classe |
| 10 | — | Split editor opens "Select a file" placeholder instead of a second editor pane | **duplicado — intencional já fixado** | `splitFromActive` abre painel novo e vazio e o ativa (“so subsequent file-tree clicks land there”, `packages/ui/src/composables/create-pane-manager.ts:102`); toolbar/rodapé refletem o painel ativo; comportamento já fixado pelo teste `split-editor-empty-pane.e2e.ts` da primeira triagem — sem teste novo |

## Artefato de engine corrigido (nºs 3–4) — e o limite da prova

A digitação em contenteditable da engine (`fill`/`keyboard.type`/`press` de caractere) tinha três problemas que, combinados, apagam linhas num editor que sincroniza o DOM (CodeMirror, como o da Markdraw):

1. se `execCommand('insertText')` recusava, o fallback **apagava o conteúdo da seleção viva** (`range.deleteContents()`) e inseria um text node à mão — com a seleção abrangendo linhas inteiras, isso remove os nós de linha do próprio editor;
2. um evento `input` sintético era disparado **independentemente** de a inserção ter acontecido, fazendo o editor ler como edição dele uma mudança que nunca landou direito;
3. o resultado era sempre sucesso (`{ok: true}`), então a exploração via a perda persistida pelo autosave sem nenhum erro da engine.

O fix (mesmo slice): inserção em contenteditable é só `execCommand('insertText')`; recusa vira `UNSUPPORTED_CAPABILITY` nomeada, sem mutar nada nem anunciar `input` falso — também no `clear`/`fill` (nada de wipe via `textContent`, mesma classe de cirurgia). Testes unitários em `tools/e2e-engine-tauri/tests/perform-press.test.ts` (recusa no `press` não apaga a seleção, `keyboard.type` recusado falha em vez de fingir sucesso, controle aceito anuncia uma vez por caractere, `fill` recusado falha antes de digitar), cada um morto por mutação na cópia descartável (restaurar o fallback → o teste de recusa falha; restaurar o `input` incondicional → o de `keyboard.type` falha; ignorar o resultado no `fill` → o de `fill` falha; controle restaurado verde).

Limite honesto: estaticamente não dá para dizer qual sub-caminho disparou em cada keystroke da exploração (a seleção viva no momento exato e o retorno do `execCommand` na WebKitGTK real só a fase 2 loga, com uma sonda de `getSelection()` antes de digitar). O que é decidível pelo código é a classe: o caminho antigo mutava o DOM do editor por fora da transação dele e reportava sucesso sempre — defeito da engine independentemente do sub-caminho. A fase 2 confirma a correção no app real com os testes dos nºs 3–4.

## Rascunhos de cartão (defeitos de app — só rascunhos; o orquestrador registra)

### 1. [app] Undo/Redo devem sobreviver ao ciclo Edit → Preview → Edit

- **Passos:** abrir `notes.md` → Edit → digitar (Undo habilita) → Preview → Edit & Preview.
- **Esperado:** o texto editado continua no editor **e** continua desfazível.
- **Atual:** o texto permanece, mas Undo/Redo voltam desabilitados — a montagem do editor recria o histórico do CodeMirror do zero.
- **Severidade:** medium

### 2. [app] Switches das Tree options não respondem ao toque

- **Passos:** “Tree options” → tocar direto no switch de “Show Hidden” (idem “Show All Folders”).
- **Esperado:** a opção alterna e a árvore atualiza.
- **Atual:** nada acontece (3 tentativas); só tocar o rótulo da linha alterna.
- **Severidade:** medium

### 3. [app] Contador de palavras conta o TOC gerado, não o documento

- **Passos:** abrir `notes.md` e ler a barra de status; idem um doc de uma linha com um heading.
- **Esperado:** o número de palavras do corpo (24 para `notes.md`; ~15 para o doc de uma linha).
- **Atual:** 33 (e 31 no doc de uma linha): cada heading entra duas vezes (corpo + TOC prependado) mais o título “Table of Contents”; o contador ainda pula quando a conversão termina porque a fonte troca de `editorContent` cru para o HTML.
- **Severidade:** medium

### 4. [app] “Go back” consome um clique com entrada duplicada no histórico

- **Passos:** abrir `guide.adoc` → abrir `notes.md` → clicar `notes.md` de novo na árvore → “Go back” uma vez.
- **Esperado:** um clique volta para `guide.adoc`.
- **Atual:** o primeiro clique não navega (só habilita o “Go forward”); o segundo chega lá — o re-clique empilhou uma entrada duplicada.
- **Severidade:** medium

### 5. [app] Botão “Toggle table of contents” esconde o chat, nunca mostra o sumário

- **Passos:** abrir `guide.adoc` em Preview → clicar “Toggle table of contents”.
- **Esperado:** mostrar/esconder a lista de headings do documento (ou o nome refletir o painel à direita).
- **Atual:** alterna o painel direito inteiro, cuja aba padrão é o chat de IA; nenhum sumário aparece em nenhum estado.
- **Severidade:** low

### 6. [app] Contador de uma palavra usa o plural (“1 words”)

- **Passos:** deixar um documento de uma palavra aberto e ler a barra de status.
- **Esperado:** “1 word”.
- **Atual:** “1 words”.
- **Severidade:** low

### 7. [app] Menu “Workspace actions” omite os atalhos que o menu de arquivo mostra

- **Passos:** abrir “Workspace actions” (raiz) e comparar com “More options” de um arquivo.
- **Esperado:** os mesmos hints (`New File Ctrl+N`, `Copy path Alt+Shift+C`, …) nas ações comuns.
- **Atual:** o menu raiz lista os rótulos puros, sem hint algum.
- **Severidade:** low

## Phase 2 — to confirm on the app

- [ ] Rodar os 13 drafts novos no app real (`bugbash`): os `fail` dos defeitos de app devem falhar pelo motivo certo; os plain (nºs 1, 3, 4, 6, 7, 9) devem passar.
- [ ] Confirmar/ajustar o locator do textbox do editor (o conteúdo CodeMirror não tem nome acessível; os drafts usam `getByRole("textbox").filter({ hasText })`).
- [ ] Sonda da fase 2 dos nºs 3–4: logar `getSelection()` e o retorno de `execCommand('insertText')` imediatamente antes de digitar, para fechar qual sub-caminho disparava — e confirmar que, com o fix, a digitação insere sem apagar linhas nos dois arquivos.
- [ ] Nº 12: confirmar o “24 words” esperado no app (medido estaticamente do corpo do HTML convertido: 33 com TOC, 24 sem).
- [ ] Nº 1: o `*`/ponto de dirty é transitório por desenho (autosave de 1s) — confirmar que a fase 2 não deve esperar marcador persistente; o teste fixa a persistência, não o marcador.
- [ ] Nº 5: decidir o comportamento alvo (toggle mostra a aba Outline vs. renomear o botão) antes de manter o `fail`.
- [ ] Nº 11: confirmar com clique real que o caminho do switch é o mesmo do sintético (provável, pelo `preventDefault` do `press` do primitive).
- [ ] Nº 8 (duplicado MRK-46): não precisa de teste novo; a fase 2 do MRK-46 deve incluir o item Rename entre os casos cobertos pela correção.

## Key screens

Sem capturas (a engine tauri não oferece screenshot); as evidências são a árvore semântica citada nos achados, as linhas de código da tabela e os testes `bugbash` nomeados. Logs dos gates e das mutações ficam junto ao relatório da sessão (`esd-triage-impl-20261216T005552.*.log` no diretório de relatórios do soho).
