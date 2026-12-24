---
id: ai-error-and-retry
name: Recuperar-se de uma falha no turno
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - scripted mock markers (see apps/desktop/e2e/README.md)
walkable: yes
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx`
  - `packages/ui/src/components/ai-message.vtest.tsx:202`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-message.tsx
  - packages/ui/src/composables/create-ai-chat-store.ts
  - packages/ui/src/components/ai-elements/tool.tsx
  - packages/ui/src/components/ai-elements/stack-trace.tsx
  - packages/ai/src/mock-provider.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ai/src/mock-provider.ts#Mock provider error (
  - 2 packages/ui/src/composables/create-ai-chat-store.ts#retryLast
  - 3 packages/ai/src/mock-provider.ts#Unknown tool "${marker.toolName}"
---

## Objetivo do usuário
Entender a falha e tentar de novo, sem perder o turno.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Disparar o erro roteirizado do mock** → um banner aparece sob a conversa, com a mensagem da falha ou "Something went wrong. Please try again.".
2. **Acionar a nova tentativa** → o turno é executado novamente.
3. **Chamar uma ferramenta que não existe** (com o mock: `#mock-tool no_such_tool {}`) → falhas de ferramenta aparecem como etapas "Tool failed: {name}" e "Failed to run" na mensagem.
4. Variação: falha repetida mantém o banner e o caminho de nova tentativa; erro com fila de mensagens não perde as mensagens enfileiradas.

## Resultado esperado
O erro fica visível no contexto, com um caminho claro de nova tentativa e sem perda silenciosa.
