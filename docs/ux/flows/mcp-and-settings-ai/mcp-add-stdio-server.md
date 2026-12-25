---
id: mcp-add-stdio-server
name: Conectar um servidor MCP local
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `node` disponível na máquina
  - Fixture `apps/desktop/e2e/fixtures/mcp-echo-server.mjs` presente (ferramentas echo e add)
walkable: yes
coverage:
  - `apps/desktop/e2e/specs/mcp.webview.test.ts:62-132`
  - `packages/ui/src/components/settings-dialog.vtest.tsx`
  - `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:9`
  - `packages/ui/src/components/mcp-approval-dialog.vtest.tsx:47`
files:
  - packages/ui/src/components/settings-dialog.tsx
  - apps/desktop/src/lib/ai-mcp.ts
  - apps/desktop/src/lib/mcp-discovery.ts
  - apps/desktop/src/lib/reconnect-breaker.ts
  - apps/desktop/src/lib/ai-config.ts
  - packages/ai/src/config-schema.ts
  - packages/ai/src/mcp-tools.ts
  - packages/ai/src/sanitize-schema.ts
start: workspace
allows: [settings, mcp-local]
steps:
  - 1 packages/ui/src/components/settings-dialog.tsx#openAdd
  - 2 apps/desktop/src/lib/ai-config.ts#applyMcpServerChange
  - 2 apps/desktop/src/lib/ai-mcp.ts#connectMcpServer
skip:
  - 5 it reads the configuration of another program
---

## Objetivo do usuário
Dar ao assistente ferramentas extras de um servidor local.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Em Configurações → "MCP servers", **clicar em "Add server"** → o formulário pede "ID", "Name (optional)", "Transport", "Command" e "Arguments (space-separated)".
2. **Preencher ID `echo-e2e`, Command `node` e Arguments com o caminho da fixture, e clicar em "Save"** → a linha do servidor aparece como "Connected", com os chips das ferramentas.
3. **Usar "Remove" ou "Edit" numa linha** → o servidor é removido ou editado.
4. Variação: **"New MCP Server" com um ID que já existe** → o campo diz "A server with this ID already exists. Choose another ID.", o botão fica desativado e nada é gravado. Maiúsculas e minúsculas contam. Servidores com o mesmo nome mostram o ID no cartão.
5. Variação: a importação de servidores do OpenCode ("Import MCP servers from OpenCode") está presente na interface, mas seu efeito fora desta máquina não é caminhável aqui.

## Resultado esperado
O servidor aparece conectado, com suas duas ferramentas listadas, tudo local e sem rede.
