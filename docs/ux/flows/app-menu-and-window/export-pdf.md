---
id: export-pdf
name: Exportar o documento como PDF
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Um documento aberto
walkable: partial
coverage:
  - `packages/core/src/command-palette.test.ts:36`
  - `packages/ui/src/components/media-viewer.vtest.tsx`
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/core/src/command-palette.ts
  - apps/desktop/src/lib/menu.ts
  - packages/ui/src/composables/create-app-state.ts
  - packages/ui/src/components/media-viewer.tsx
blocked: "it needs the save dialog of the system"
---

## Objetivo do usuário
Compartilhar um documento pronto como PDF.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **abrir o ⋯ e clicar em "Export PDF"** (ou executar "Export PDF" na paleta de comandos) → o diálogo nativo Salvar Como abre.
2. **Escolher o destino** → o PDF é escrito nesse caminho.
3. Variação: sem arquivo aberto, a ação fica indisponível.
4. Variação: **exportar com um PDF aberto** → o arquivo exportado tem todas as páginas do PDF, inteiras, qualquer que seja o zoom. A barra do visualizador mostra "Loading…" enquanto as páginas são preparadas, e o diálogo abre em seguida. Um segundo clique nesse tempo não abre outra exportação. Depois do diálogo, com o arquivo salvo ou não, a página, o zoom e a posição são os de antes.
   - Um PDF muito longo sai com menos pontos por página: até 52 páginas A4 com 200 por polegada, e cerca de 100 com 200 páginas.
   - Uma página que não pode ser desenhada sai em branco, e as outras saem normalmente.
5. Variação: **trocar de aba ou fechar o PDF enquanto as páginas são preparadas** → a exportação termina ali, sem abrir o diálogo.

## Resultado esperado
O PDF aparece no caminho escolhido. A rota está provada no código; o diálogo Salvar Como é nativo, por isso o fluxo é parcial.
