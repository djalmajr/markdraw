---
id: open-folder-first-run
name: Abrir uma pasta na primeira execução
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Dados do aplicativo vazios
  - Nenhuma raiz (workspace) aberta
walkable: partial
coverage:
  - `packages/ui/src/components/empty-state.vtest.tsx:8`
  - `packages/ui/src/components/empty-state.vtest.tsx:20`
  - `tests/e2e/tauri/golden-path.e2e.ts:86`
  - `tests/e2e/tauri/golden-path.e2e.ts:121`
  - `tests/e2e/tauri/folder-drop-html5.e2e.ts:146`
  - `tests/e2e/tauri/folder-drop-html5.e2e.ts:195`
  - `tests/e2e/tauri/folder-drop-html5.e2e.ts:272`
  - `tests/e2e/tauri/folder-that-cannot-be-watched.e2e.ts`
files:
  - packages/ui/src/components/empty-state.tsx
  - packages/ui/src/components/file-tree.tsx
  - packages/ui/src/components/file-tree-item.tsx
  - packages/ui/src/components/frontmatter-panel.tsx
  - apps/desktop/src/lib/folder.ts
  - apps/desktop/src/lib/dnd.ts
  - apps/desktop/src/lib/file-loader.ts
  - packages/core/src/file-type-visibility.ts
  - packages/core/src/frontmatter.ts
blocked: "it needs the folder dialog of the system"
---

## Objetivo do usuário
Começar a usar o Markdraw numa pasta de notas existente.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na entrada, **clicar na área de soltar** ("Drop a folder/file here or click to open") → abre o seletor nativo de pastas do sistema.
2. **Escolher a pasta `apps/desktop/e2e/fixtures/sample-workspace`** → a árvore lista `notes.md`, `guide.adoc`, `diagramas/` e `media/`; o painel mostra "Select a file".
3. **Clicar em `notes.md` na árvore** → a aba abre e a prévia renderiza o frontmatter e os títulos.
4. Variação: **cancelar o seletor** → permanece na área de soltar; **soltar a pasta sobre a janela** → mesmo resultado; pasta sem arquivos suportados → "No supported files found".
5. Variação: **escolher ou soltar uma pasta que o disco não deixa ler** → um único aviso diz o nome da pasta e o motivo em palavras simples (sem permissão, não está mais lá, o disco não respondeu, ou o que o sistema respondeu), e a tela fica exatamente como estava (MRK-397).

## Resultado esperado
Os arquivos da fixture ficam visíveis na árvore e a nota é renderizada. O seletor nativo é o único trecho fora da webview, por isso o fluxo é parcial.
