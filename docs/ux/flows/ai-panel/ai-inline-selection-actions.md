---
id: ai-inline-selection-actions
name: Anexar a seleção ao chat com Ctrl+I
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - `notes.md` aberto no modo Edit, com um trecho selecionado
walkable: partial
coverage:
  - `apps/desktop/src/lib/selection-shortcut.test.ts`
  - `packages/ui/src/composables/create-ai-inline-store.vtest.ts`
  - `tests/e2e/tauri/add-to-chat-names-its-pane.e2e.ts`
  - `packages/ui/src/components/selection-add-to-chat-per-pane.vtest.tsx`
files:
  - apps/desktop/src/lib/selection-shortcut.ts
  - packages/ui/src/composables/ai-context.ts
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/editor.tsx
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/composables/create-app-state.ts#addSelectionToContext
  - 2 packages/ui/src/composables/create-ai-chat-store.ts#sendMessage
---

## Objetivo do usuário
Levar o texto selecionado ao chat de IA para pedir correção, tradução ou resumo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Selecionar um parágrafo e pressionar `Ctrl+I`** → a seleção é anexada ao chat como chip de contexto ("@notes.md:1-2") e o composer do chat ganha o foco; nenhum overlay inline abre sobre a seleção (o componente existe mas não está montado — rastreado pelo MRK-3; se um overlay aparecer, reportar como defeito contra a decisão IN0/Q2 de 2026-12-16).
2. **Escrever um pedido** — por exemplo "Fix grammar" — e enviar → o chat responde sobre a seleção anexada com o texto do mock de DEV, não uma reescrita real.
3. Variação: sem seleção, `Ctrl+I` não anexa nada e não muda nada (`Ctrl+L` é a tecla do dia a dia para abrir o chat).
4. Variação: pressionado de dentro do composer do chat, `Ctrl+I` não faz nada; não reanexa uma seleção antiga (quem recoloca o foco no composer é o `Ctrl+L`).
5. Variação: com o app dividido, selecionar o texto em um painel, usar o outro painel e então clicar em "Add to chat" (ou pressionar `Ctrl+I`) → o chip traz o nome, as linhas e a pasta do documento onde o texto foi selecionado, não os do painel em uso; fechado esse documento antes do clique, o chip vai sem nome de arquivo, nunca com o nome de outro (MRK-410).

## Resultado esperado
O chip "@notes.md" aparece no composer do chat e o chat responde sobre ele; o texto do documento não muda em nenhum momento.