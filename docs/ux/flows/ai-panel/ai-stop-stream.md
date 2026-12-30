---
id: ai-stop-stream
name: Parar uma resposta em andamento
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Uma resposta em streaming no chat
walkable: yes
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:205`
  - `packages/ui/src/components/ai-conversation-scope.vtest.tsx`
  - `packages/ui/src/components/ai-panel-writing.vtest.tsx`
  - `tests/e2e/tauri/chat-approval-scope.e2e.ts`
  - `tests/e2e/tauri/chat-keeps-what-was-written.e2e.ts`
  - `tests/e2e/tauri/assistant-program-ends.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-message.tsx
  - packages/ui/src/composables/create-ai-chat-store.ts
  - packages/ui/src/components/ai-tool-approval.tsx
  - packages/ai/src/mock-provider.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/components/ai-panel.tsx#props.store.cancel()
---

## Objetivo do usuário
Cortar uma resposta errada ou indesejada.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Durante o streaming, clicar em "Stop"** (ele substitui o botão de enviar) → a geração é abortada. O texto do mock termina em menos de um segundo; para ter tempo, no modo "Ask" enviar `#mock-tool app__create_file {"path": "notes/ideas.md", "content": "# Ideas"}`: o turno fica parado no cartão de aprovação, com o "Stop" à mostra.
2. **Conferir a resposta parcial** → se cortada no meio do turno, a mensagem pode mostrar "Response stopped before it finished.".
3. Variação: parar com uma aprovação de ferramenta pendente tira o cartão sem registrar decisão: a linha da ferramenta mostra "Interrupted", e não "Rejected", e a resposta diz "Response stopped before it finished.". Fechar o chat e abrir de novo mostra a mesma linha, sem "Stop" e sem animação.
4. Variação: **enviar duas mensagens durante o streaming e clicar em "Stop"** → as duas saem da fila sem envio, e o texto delas volta ao campo, em ordem, antes do que já estava escrito, com uma linha em branco entre cada um, e com as menções e os anexos de cada mensagem. Um comando (`/nome`) devolvido junto de outro texto continua a ser um comando no envio.

## Resultado esperado
A geração para no ato e o composer volta a ficar utilizável.

## Recarga e saída do app
Ao recarregar a página, o programa do assistente e o que ele começou terminam; um programa que a nova página pedir não é tocado. Ao sair do app, os mesmos programas terminam depois que o texto do usuário está salvo, junto com os servidores MCP.
