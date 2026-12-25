---
id: find-in-files
name: Buscar texto em todo o workspace
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:325`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:621`
  - `apps/desktop/e2e/specs/palettes.webview.test.ts:649`
  - `packages/ui/src/components/find-in-files.vtest.tsx`
files:
  - packages/ui/src/components/find-in-files.tsx
  - apps/desktop/src/lib/fs.ts
  - apps/desktop/src/lib/navigation.ts
  - apps/desktop/src/lib/navigation-target.ts
---

## Objetivo do usuário
Encontrar toda menção de um termo no workspace.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+Shift+F`** ("Search in files…") → o painel de resultados fica oculto enquanto a busca está vazia.
2. **Digitar um termo presente nas fixtures (por exemplo `Sample`)** → o resumo "{count} matches in {fileCount} files" aparece com os resultados (no singular: "1 match in 1 file").
3. **Alternar "Case sensitive"** → os resultados são recalculados.
4. **Clicar num resultado** → o arquivo abre na ocorrência correspondente.
5. Variação: fechar e reabrir mantém consulta e resultados; termo sem ocorrências mostra "No matches"; limpar a consulta recolhe o painel, com o mouse ou com Enter/Espaço em "Clear search".
6. **Esc** → o foco volta para onde estava antes do painel.

## Resultado esperado
Todas as ocorrências são listadas e navegáveis até o arquivo e a linha.
