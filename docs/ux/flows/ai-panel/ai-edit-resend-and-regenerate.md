---
id: ai-edit-resend-and-regenerate
name: Editar e reenviar uma pergunta, regenerar uma resposta
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Uma troca concluída no chat
walkable: yes
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx:186`
  - `packages/ui/src/components/ai-panel.vtest.tsx:2250`
  - `packages/ui/src/components/ai-message.vtest.tsx:40-124`
  - `packages/ui/src/components/ai-panel-conversation.vtest.tsx`
  - `tests/e2e/tauri/chat-conversation.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-message.tsx
  - packages/ui/src/composables/create-ai-chat-store.ts
  - packages/ui/src/composables/create-ai-drafts.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/components/ai-panel.tsx#startEditing
  - 2 packages/ui/src/composables/create-ai-chat-store.ts#editAndResend
  - 3 packages/ui/src/composables/create-ai-chat-store.ts#retryLast
---

## Objetivo do usuário
Corrigir uma pergunta enviada ou pedir outra resposta.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Passar o mouse sobre a própria mensagem e clicar em "Edit and resend"** → o composer entra no modo de edição, com um chip cujo × cancela. O chip diz quantas mensagens depois dela serão substituídas ("3 messages after it will be replaced"); na última mensagem, não diz nada.
2. **Alterar o texto e pressionar Enter** → o turno é reenviado a partir dali.
3. **Na mensagem do assistente, clicar em "Regenerate"** → a resposta é gerada de novo.
4. Variação: numa resposta incompleta, o mesmo "Regenerate" aparece inline; **"Copy" vira "Copied"** ao copiar; cancelar a edição com o × devolve o rascunho anterior.

## Resultado esperado
A pergunta editada substitui o turno; regenerar produz uma resposta nova.
