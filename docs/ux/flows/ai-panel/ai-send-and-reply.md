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
  - `packages/ui/src/components/desktop-reply-link.vtest.tsx`
  - `tests/e2e/tauri/chat-link-outside.e2e.ts`
  - `packages/ui/src/components/desktop-folder-link.vtest.tsx`
  - `tests/e2e/tauri/folder-link.e2e.ts`
  - `tests/e2e/tauri/rare-links-and-images.e2e.ts`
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
  - apps/desktop/src/lib/navigation.ts
  - apps/desktop/src-tauri/src/reply_link.rs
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
6. Variação: **incluir `#mock-cut` na mensagem** → a resposta para no meio, e um aviso diz "The response reached the size limit of the model and was cut.", com "Regenerate"; no modo "Plan", nada é gravado.
7. Variação: **clicar num link da resposta que aponta para um arquivo ou uma pasta** → dentro das pastas abertas, um arquivo abre na hora, e uma pasta fica selecionada e aberta na árvore, sem entrar outra vez nas pastas abertas; se a árvore não a lista, um aviso diz que ela está oculta na lista. Fora delas, uma pergunta mostra o caminho real inteiro ("Open a file outside your folders?" ou "Open a folder outside your folders?"), com o foco em "Cancel"; "Cancel" e `Esc` não mudam nada, e só "Open" abre. Uma pasta de fora entra nas pastas abertas, e a pergunta diz isso. Se não há nada no caminho, "File not found" aparece depois de "Open". Para ter um link com o mock: `#mock-tool [plano](../fora/plano.md) {}`. Um link `mailto:` na resposta abre o programa de e-mail do sistema, pela mesma regra de um link `mailto:` de um documento, e nenhum outro esquema abre.

## Resultado esperado
A pergunta é ecoada e a resposta do mock chega até o fim sem nenhum empurrão manual.
