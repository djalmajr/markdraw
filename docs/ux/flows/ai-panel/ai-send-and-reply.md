---
id: ai-send-and-reply
name: Enviar uma mensagem e receber a resposta do mock
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/ai-panel.webview.test.ts:199`
  - `packages/ui-races/tests/ai-panel-scroll.tear.tsx`
  - `packages/ui/src/components/ai-panel-conversation.vtest.tsx`
  - `tests/e2e/tauri/chat-conversation.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-message.tsx
  - packages/ui/src/composables/create-ai-chat-store.ts
  - packages/ui/src/components/ai-elements/suggestion.tsx
  - packages/ui/src/components/ai-elements/reasoning.tsx
  - packages/ui/src/components/ui/message-scroller.tsx
  - packages/ui/src/lib/chat-markdown.ts
  - packages/ui/src/lib/streaming-markdown.ts
  - packages/ai/src/mock-provider.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/composables/create-app-state.ts#focusAiComposer
  - 2 packages/ui/src/components/ai-panel.tsx#fillComposer
  - 3 packages/ui/src/composables/create-ai-chat-store.ts#sendMessage
---

## Objetivo do usuário
Perguntar algo sobre o documento aberto.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Pressionar `Ctrl+L`** → o painel direito mostra um chat; vazio, ele exibe o título do estado vazio conforme o contexto (MRK-56): "Ask anything" sem documento, "Ask anything about this document" com um documento, "Ask anything about these documents" com vários — e as sugestões "Summarize this document", "Outline the main sections" e "Find open TODOs in the workspace". O placeholder do composer varia igual: "Ask anything…" / "Ask about this document…" / "Ask about these documents…".
2. **Clicar numa sugestão** → o texto preenche o composer sem enviar.
3. **Digitar uma pergunta e pressionar Enter** (ou clicar em "Send") → a bolha do usuário aparece, surge o estado "Thinking" e a resposta do mock chega em fluxo.
4. **Rolar para cima durante o streaming e deixar a resposta crescer** → a vista mantém a posição.
5. Variação: `Shift+Enter` quebra a linha sem enviar, e a mensagem enviada mostra as linhas como foram digitadas; com o composer vazio, "Send" fica desativado; a resposta só acompanha a rolagem quando a vista está colada no fim.

## Resultado esperado
A pergunta é ecoada e a resposta do mock chega até o fim sem nenhum empurrão manual.
