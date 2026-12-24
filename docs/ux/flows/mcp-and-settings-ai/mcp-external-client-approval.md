---
id: mcp-external-client-approval
name: Aprovar uma solicitação de outro cliente MCP
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Um cliente MCP local autenticado conectado ao endpoint em tempo de execução
walkable: partial
coverage:
  - `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:9`
  - `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:47`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:24`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:42`
files:
  - packages/ui/src/components/ai-tool-approval.tsx
  - packages/ui/src/components/mcp-approval-dialog.tsx
  - packages/ui/src/components/ai-elements/confirmation.tsx
  - apps/desktop/src/lib/approval-arrival.ts
  - apps/desktop/src/lib/mcp-live-state.ts
start: workspace
steps:
  - 1 packages/ui/src/components/mcp-approval-dialog.tsx#enqueue
  - 2 packages/ui/src/components/mcp-approval-dialog.tsx#decide
blocked: "it needs a second program: an MCP client connected to the app"
---

## Objetivo do usuário
Permitir ou negar com segurança uma operação de outro cliente local.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Um cliente MCP autenticado envia uma operação** → o cartão inline "MCP operation request" mostra origem ("Authenticated local MCP client"), "Operation", "Target" e "Summary".
2. **Clicar em "Allow once"** → a operação é aprovada uma vez; **"Deny" rejeita** — cada clique decide uma única vez.
3. Variações: cartões simultâneos de ferramenta interna e de MCP empilham de forma independente; se o servidor encerra a solicitação enquanto ela está na fila, a solicitação é descartada sem resposta.

## Resultado esperado
Operações externas nunca executam sem aprovação. O fluxo é parcial porque exige um cliente MCP real conectado, que a ponte e2e sozinha não dirige.
