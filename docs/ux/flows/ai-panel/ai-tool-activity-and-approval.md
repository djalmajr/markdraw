---
id: ai-tool-activity-and-approval
name: Acompanhar ferramentas e aprovar no modo Ask
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - scripted mock markers (see apps/desktop/e2e/README.md)
  - Modo do chat em "Ask"
walkable: yes
coverage:
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:24`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:42`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:53`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:70`
  - `packages/ui/src/components/ai-tool-approval.vtest.tsx:79`
  - `packages/ui/src/components/ai-panel-conversation.vtest.tsx`
  - `tests/e2e/tauri/chat-conversation.e2e.ts`
  - `packages/ui/src/composables/create-ai-chat-files.vtest.ts`
  - `packages/ui/src/components/ai-conversation-scope.vtest.tsx`
  - `tests/e2e/tauri/chat-approval-scope.e2e.ts`
  - `packages/ui/src/composables/desktop-ai-secrets.vtest.ts`
  - `tests/e2e/tauri/generated-diagram-keeps-pictures.e2e.ts`
  - `tests/e2e/tauri/drawing-first-stroke-and-undo.e2e.ts`
  - `tests/e2e/tauri/drawing-after-failed-diagram.e2e.ts`
files:
  - packages/ui/src/components/ai-message.tsx
  - packages/ui/src/components/ai-tool-approval.tsx
  - packages/ui/src/components/mcp-approval-dialog.tsx
  - packages/ui/src/components/pill-picker.tsx
  - packages/ui/src/components/ai-elements/confirmation.tsx
  - packages/ui/src/components/ai-elements/tool.tsx
  - packages/ui/src/components/ai-elements/chain-of-thought.tsx
  - packages/ui/src/components/ai-elements/reasoning.tsx
  - packages/ui/src/composables/create-ai-chat-store.ts
  - packages/ui/src/composables/create-ai-chat-approvals.ts
  - apps/desktop/src/lib/ai-tools.ts
  - apps/desktop/src/lib/approval-arrival.ts
  - packages/ai/src/approval-policy.ts
  - packages/ai/src/secret-vault.ts
  - packages/ai/src/mock-provider.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 apps/desktop/src/lib/ai-tools.ts#const numbered = a.numbered === true;
  - 2 packages/ui/src/components/ai-tool-approval.tsx#props.onDecide(approved);
  - 2 packages/ui/src/components/ai-tool-approval.tsx#props.onDecide(false);
---

## Objetivo do usuário
Deixar o assistente ler o workspace mantendo o controle sobre as ações.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No modo "Ask", **fazer uma pergunta que exija ler um arquivo** (com o mock: `#mock-tool app__read_file {"path": "notes.md"}`) → as linhas de ferramenta aparecem com o verbo do tipo de chamada e o alvo ("Reading the active document", "Read notes.md", "Searching for “needle”", "Listed the files"), passando do estado em execução para o concluído, com o bloco de raciocínio "Thinking". A linha isolada e a etapa de uma lista dizem a mesma coisa: um `read_file` é "Read <caminho>" nos dois lugares; sem caminho, o alvo é o substantivo do tipo ("a file", "a folder", "the active document", "the files", "the plan", "a drawing"). Uma ferramenta do app que respondeu com um erro diz que falhou ("Failed to edit notes.md"), com o motivo ao abrir a linha. Uma chamada interrompida fica "Interrupted <alvo>"; uma ferramenta de um servidor MCP ou desconhecida mantém "Running"/"Ran".
2. Para uma ferramenta que exige confirmação, **conferir o cartão inline** "Allow this tool to run?" com "Details" → **"Accept" executa** a ferramenta; **"Reject" nega**. Fazer as duas coisas, uma em cada chamada.
3. No seletor de modo, **alternar para "Build"** → nenhum cartão de aprovação aparece.
4. Alternar para "Plan" → o turno roda sem ferramentas: nenhuma linha de ferramenta nem cartão de aprovação aparece.
5. **Clicar na linha de um arquivo criado ou alterado** (com o mock: `#mock-tool app__create_file {"path": "a.md"}`), ou pressionar Enter nela → o arquivo abre. Se ele não existe mais, o aviso "This file is no longer there." aparece; se a pasta dele foi fechada, aparece "The folder of this file is closed.", e nenhuma pasta é aberta. Um arquivo que o aplicativo não sabe qual é, ou que está fora das pastas abertas, é só texto.
6. Variações: cartões simultâneos de ferramentas internas e de MCP aparecem lado a lado, cada um decidindo uma vez; argumentos hostis são renderizados escapados; desmontar o cartão não conta como recusa.
7. Com um cartão aberto, **abrir outro chat** (aba, "New chat" ou histórico) → o outro chat não mostra o cartão, e a aba de quem pediu mostra a marca "Waiting for your decision". Voltar a ela mostra o cartão de novo. Dois chats podem pedir ao mesmo tempo: cada um mostra o seu, e responder um não mexe no outro.
8. No cartão ("Source") e no chat exportado, uma ferramenta do aplicativo diz "Markdraw". Na linha da ferramenta ela não diz a origem. A de um servidor MCP diz o id dele nos três lugares, também quando o id é "app".
9. Com um cartão aberto, **fechar o chat**, ou **fechar uma pasta que estava aberta quando ele pediu** → é uma recusa: nada é executado. Esconder o painel não é resposta: o cartão está lá quando o painel abre.
10. No cartão, uma senha ou chave que o aplicativo reconhece aparece como será usada: numa ferramenta do aplicativo, o valor real, que é o que vai para o arquivo; na de um servidor MCP, o marcador `[secret-…]`, que é o que o servidor recebe.
11. **Pedir um diagrama em um desenho que já existe** (com o mock: `#mock-tool app__excalidraw_generate {"path": "a.excalidraw", "mode": "append", "spec": {"nodes": [{"id": "a", "lane": "l", "title": "A"}], "edges": []}}`) → as formas novas ficam abaixo das que estavam lá, e o arquivo mantém as imagens, o fundo, a grade e o tema. Com `"mode": "replace-all"`, as formas e as imagens saem, e o fundo, a grade e o tema ficam.
    - Com o desenho aberto: **pressionar `Ctrl+Z` uma vez** → sai só o que o assistente desenhou, e volta o que ele tirou, com as imagens. `Ctrl+Shift+Z` traz o diagrama de novo. Um traço feito depois do diagrama é outro passo. O arquivo acompanha.
    - **Desenhar enquanto o diagrama é gerado, e a geração falha** → o traço é salvo sozinho. Fechar a aba antes disso pergunta.
    - **Outro programa muda o arquivo, e a pessoa tem um traço que ainda não foi salvo** → o diagrama não é gravado, e a faixa do desenho pergunta qual versão fica. Vale em qualquer ordem, também com o disco lento.
    - **Outro programa muda o arquivo, e a pessoa não desenhou nada** → com `"mode": "append"`, o diagrama entra abaixo do que o arquivo tem agora. Com `"mode": "replace-all"`, nada é gravado: o desenho mostra a mudança, e pedir de novo a substitui.
    - Se a última gravação do desenho não termina em alguns segundos, ou o disco não responde à leitura do arquivo em 2 segundos, a geração desiste sem gravar nada, e um aviso diz que o desenho não foi salvo porque o disco não respondeu.

## Resultado esperado
A atividade de cada ferramenta fica visível e a aprovação decide exatamente uma vez, seja aceitando, seja negando.
