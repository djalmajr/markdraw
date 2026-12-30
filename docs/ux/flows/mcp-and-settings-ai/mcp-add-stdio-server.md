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
  - `apps/desktop/src-tauri/src/mcp_programs/tests.rs`
  - `apps/desktop/src/lib/ai-mcp.test.ts`
  - `packages/ui/src/composables/desktop-mcp-servers.vtest.ts`
  - `tests/e2e/tauri/mcp-server-ends.e2e.ts`
  - `apps/desktop/src/lib/mcp-discovery-controller.test.ts`
  - `apps/desktop/src/lib/mcp-gesture-queue.test.ts`
  - `tests/e2e/tauri/mcp-discovery-approval.e2e.ts`
files:
  - packages/ui/src/components/settings-dialog.tsx
  - apps/desktop/src-tauri/src/ai_mcp.rs
  - apps/desktop/src-tauri/src/mcp_programs.rs
  - apps/desktop/src/lib/ai-mcp.ts
  - apps/desktop/src/lib/mcp-discovery.ts
  - apps/desktop/src/lib/mcp-discovery-controller.ts
  - apps/desktop/src/lib/mcp-gesture-queue.ts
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
  - 6 it reads the configuration of another program
  - 7 it needs a configuration that cannot be written
---

## Objetivo do usuário
Dar ao assistente ferramentas extras de um servidor local.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Em Configurações → "MCP servers", **clicar em "Add server"** → o formulário pede "ID", "Name (optional)", "Transport", "Command" e "Arguments (space-separated)".
2. **Preencher ID `echo-e2e`, Command `node` e Arguments com o caminho da fixture, e clicar em "Save"** → a linha do servidor aparece como "Connected", com os chips das ferramentas.
3. **Usar "Remove" ou "Edit" numa linha** → o servidor é removido ou editado. Ao remover, desligar pela chave da linha ou salvar uma edição, o programa do servidor termina junto com o que ele iniciou, em até 3 segundos, mesmo que ignore o pedido. Um servidor desligado enquanto ainda conecta também termina. Nesse tempo ele ainda pode terminar a resposta de uma chamada e gravar o que precisa. Ligar de novo ou salvar uma edição espera o programa anterior terminar antes de iniciar o novo, também quando a conexão anterior falhou ou ainda não estava pronta. Se o sistema não deixa o programa anterior terminar, a primeira nova conexão falha e o servidor aparece como não conectado; a seguinte inicia o novo. Se o assistente chama uma ferramenta enquanto o servidor conecta, a chamada espera essa conexão e a linha mostra o estado real no fim.
4. Variação: **"New MCP Server" com um ID que já existe** → o campo diz "A server with this ID already exists. Choose another ID.", o botão fica desativado e nada é gravado. Maiúsculas e minúsculas contam. Servidores com o mesmo nome mostram o ID no cartão.
5. Variação: a importação de servidores do OpenCode ("Import MCP servers from OpenCode") está presente na interface, mas seu efeito fora desta máquina não é caminhável aqui.
6. Variação: **com servidores que o Claude, o Codex ou o OpenCode já usam** → nenhum deles inicia sozinho, seja de todos os projetos ou de um só. Um único aviso diz quantos aguardam ("{count} MCP servers found in other programs are waiting for your answer."), e "Review" leva a eles. Cada um tem "Allow" e "Don't allow". **Clicar em "Allow"** → ele inicia e mostra as ferramentas. **Clicar em "Take back"** → ele termina e volta a esperar, mesmo que não responda. Se o comando, os argumentos, as variáveis, o endereço ou os cabeçalhos mudam, o aplicativo pergunta de novo.
7. Variação: **quando a gravação da configuração falha ao salvar um servidor** → o formulário diz o motivo ("The server could not be saved: …") e guarda o que foi digitado. Ligar e desligar rápido, ou salvar e desligar em seguida, termina como o último gesto pediu.

## Resultado esperado
O servidor aparece conectado, com suas duas ferramentas listadas, tudo local e sem rede.
