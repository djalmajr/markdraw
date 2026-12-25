---
id: ai-attachments-and-context
name: Anexar arquivos, seleções e skills
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Um chat aberto
walkable: partial
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx:398`
  - `packages/ui/src/components/ai-panel.vtest.tsx:422`
  - `packages/ui/src/components/ai-panel.vtest.tsx:1304-2291`
  - `packages/ui/src/components/ai-panel-conversation.vtest.tsx`
  - `packages/ui/src/components/ai-panel-writing.vtest.tsx`
  - `packages/ui/src/components/ai-panel-attachments.vtest.tsx`
  - `tests/e2e/tauri/chat-attachments-per-message.e2e.ts`
  - `tests/e2e/tauri/bugbash/context-usage-ignores-attachments.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-elements/context.tsx
  - packages/ui/src/composables/ai-context.ts
  - packages/ui/src/composables/create-ai-drafts.ts
  - packages/ai/src/slash-commands.ts
  - apps/desktop/src/lib/ai-commands.ts
  - apps/desktop/src/lib/skill-discovery.ts
  - apps/desktop/src/lib/selection-shortcut.ts
  - apps/desktop/src/lib/dnd.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/components/ai-panel.tsx#selectMention
  - 2 packages/ui/src/composables/create-app-state.ts#addSelectionToContext
  - 5 packages/ui/src/components/ai-panel.tsx#onClick={() => props.onRemoveContext?.(item.id)}
  - 6 packages/ui/src/components/ai-panel.tsx#if (open) setOpened((n) => n + 1);
skip:
  - 4 a file dropped from outside the window needs a second program
---

## Objetivo do usuário
Dar ao chat exatamente o contexto certo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No composer, **digitar `@`** → a lista de menções aparece (arquivos, pastas e a raiz "workspace"); **selecionar um arquivo** → o token é inserido e um chip de contexto aparece.
2. **Selecionar texto no editor e pressionar `Ctrl+L`** (ou "Add to chat" no menu da árvore) → um chip com a seleção é anexado.
3. **Digitar `/`** → a lista de comandos e skills aparece; **digitar `$`** → a lista de skills aparece; se as skills ainda não carregaram, ela abre sozinha quando chegam. **Pressionar Escape** numa busca sem resultado fecha a busca e mantém o texto.
4. **Soltar um arquivo sobre o composer** → um chip é adicionado (as regras de aceite do arrastar ainda não foram totalmente conferidas).
5. **Clicar no × do chip** ("Remove from context") → o item é desanexado; apagar o token `@` do texto remove o item correspondente. Um arquivo aberto e também mencionado tem um chip só: depois do ×, ele não é enviado, e o texto digitado fica. Um desenho anexado é enviado também quando é o arquivo aberto.
6. No anel de contexto ("{percent}% context"), **abrir o popover** → a distribuição mostra "System prompt", "Tool definitions", "Attached context", "Conversation" e "Total (estimated)". O total é o do botão, e muda na hora com um anexo, uma menção, o modo, um servidor, o modelo ou o chat. Com um modelo de assinatura, as ferramentas são 0: elas não vão no pedido.
7. Variações: rótulos gêmeos são deduplicados com sufixo numérico; enviar durante o streaming enfileira a mensagem com o selo "Queued" e um × para cancelar; outras enviadas depois esperam atrás dela, cada uma com o seu; a mensagem leva os itens que tinha ao ser enviada, também enquanto espera, e o que se anexa depois é da próxima. A menção sai junto com a mensagem; o arquivo anexado pela árvore continua no chat.
8. Variação: **anexar um arquivo e ir para outro chat** → os chips e o "Context usage" são os do chat na tela, e um chat novo começa sem anexos. Ao voltar (outra aba, "Outline", painel escondido, histórico), os anexos continuam lá; excluir o chat os descarta. Um arquivo que ainda estava sendo lido vai para o chat em que foi escolhido.

9. Variação: **enviar logo depois de escolher um arquivo com `@`** → a mensagem espera com o selo "Queued" e "Reading {nome}", também sem resposta em curso, e sai com o arquivo quando ele foi lido. As mensagens saem na ordem em que foram enviadas. Se a leitura falha ou passa de 10 s, a mensagem fica, diz "Failed to read {nome}" e segura as de trás: **"Send anyway"** a envia sem o arquivo, e o × a tira da fila. Uma mensagem que disse que falhou nunca sai sozinha: se o arquivo volta (o documento é aberto de novo, ou o arquivo é anexado outra vez), o aviso some, o arquivo aparece como pronto e o botão vira **"Send"**, que a envia com o texto daquele momento. Se o documento abre vazio, ou é fechado de novo antes do clique, o aviso continua.
10. Variação: **enviar durante uma resposta e trocar o documento aberto** → a mensagem leva o documento que estava aberto quando foi enviada, com o texto que ele tem quando ela sai (o da tela, também sem salvar; se foi fechado, o do disco; renomeado, é o mesmo). Um rascunho salvo enquanto a mensagem espera é o mesmo documento. Também vale para um arquivo fechado que é renomeado ou movido no Markdraw enquanto a mensagem espera. Se o arquivo sumiu, vale a regra do passo 9. "Regenerate" e "Edit and resend" seguem a mesma regra (ver `ai-edit-resend-and-regenerate`).
11. **Clicar no × de um arquivo na linha de uma mensagem que espera** ("Remove {nome} from the message") → ela sai sem ele, e a menção fica como texto. O × dos chips do campo ("Remove from context") não muda as mensagens que esperam.

12. Variação: **sem nenhum chat aberto, "Add to chat" num arquivo da árvore** → um chat abre, a mensagem enviada nele espera o arquivo, e o arquivo fica nesse chat, mesmo com outro na tela quando a leitura termina.

## Resultado esperado
Menções, seleção, comandos e skills entram como chips de contexto, na ordem textual, e vão só com a mensagem e o chat para os quais foram anexados. O arrastar-e-soltar sobre o composer é a parte ainda não confirmada.
