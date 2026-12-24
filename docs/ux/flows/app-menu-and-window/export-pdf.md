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
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/core/src/command-palette.ts
  - apps/desktop/src/lib/menu.ts
start: workspace
blocked: "it needs the save dialog of the system"
---

## Objetivo do usuário
Compartilhar um documento pronto como PDF.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **abrir o ⋯ e clicar em "Export PDF"** (ou executar "Export PDF" na paleta de comandos) → o diálogo nativo Salvar Como abre.
2. **Escolher o destino** → o PDF é escrito nesse caminho.
3. Variação: sem arquivo aberto, a ação fica indisponível.

## Resultado esperado
O PDF aparece no caminho escolhido. A rota está provada no código; o diálogo Salvar Como é nativo, por isso o fluxo é parcial.
