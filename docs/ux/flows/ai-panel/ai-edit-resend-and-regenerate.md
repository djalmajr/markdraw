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
  - `packages/ui/src/components/ai-panel-writing.vtest.tsx`
  - `packages/ui/src/components/ai-panel-attachments.vtest.tsx`
  - `tests/e2e/tauri/chat-conversation.e2e.ts`
  - `tests/e2e/tauri/chat-keeps-what-was-written.e2e.ts`
  - `tests/e2e/tauri/chat-attachments-per-message.e2e.ts`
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
1. **Passar o mouse sobre a própria mensagem e clicar em "Edit and resend"** → o composer entra no modo de edição, com um chip cujo × cancela. O chip diz quantas mensagens depois dela serão substituídas ("3 messages after it will be replaced"); sem nenhuma depois dela, não diz nada. As menções da mensagem voltam com o texto, com os arquivos. Se um arquivo da mensagem foi renomeado ou movido depois pelo Markdraw, o texto continua como foi escrito, a menção com o nome antigo volta marcada, e o arquivo dela é o de agora. O chip, a linha da conversa e o pedido mostram o nome de agora, também de um trecho selecionado, que mantém as linhas.
2. **Alterar o texto e pressionar Enter** → o turno é reenviado a partir dali, e o rascunho que estava no campo antes da edição volta, com as menções e os anexos.
3. **Na mensagem do assistente, clicar em "Regenerate"** → a resposta é gerada de novo, com os anexos que a mensagem tinha ao ser enviada, e não com os que foram anexados depois. O documento também é o da mensagem (passo 8).
4. Variação: numa resposta incompleta, o mesmo "Regenerate" aparece inline; **"Copy" vira "Copied"** ao copiar; cancelar a edição com o × (ou Escape) devolve o rascunho anterior, com as menções, os anexos e o cursor.
5. Variação: **com a edição aberta, ir para outra aba, um chat novo, o histórico ou o "Outline" e voltar** → a edição continua no mesmo chat, com o texto alterado. Se a mensagem não existe mais, o texto editado vira rascunho, antes do que estava atrás dele, com uma linha em branco entre os dois.
6. Variação: **num chat duplicado** → os dois botões enviam os arquivos que a mensagem tinha; na edição, os anexos aparecem como chips e saem com ela.

7. Variação: **reenviar uma edição com um arquivo ainda sendo lido e fechar o chat** → ao abrir de novo pelo histórico, a edição volta aberta, com o rascunho atrás dela, e reenviar substitui a mensagem.

8. Variação: **perguntar com um documento aberto, abrir outro e clicar em "Regenerate" ou "Edit and resend"** → vai o documento da mensagem, com o texto que ele tem agora: o da tela, em qualquer aba ou painel, também sem salvar; se foi fechado, o do disco. Renomeado, movido ou salvo a partir de um rascunho pelo Markdraw, é o mesmo documento, e vai uma vez só, também quando foi anexado ou mencionado. Os outros arquivos anexados ou mencionados seguem a mudança de nome do mesmo jeito, com o texto que tinham ao ser anexados. Se a mensagem foi enviada sem documento, ou com ele retirado do contexto, nenhum vai, mesmo com um aberto agora.
9. **Durante a edição, o documento do campo é o da mensagem**: o chip mostra esse documento, com o nome de agora, e abrir outro não muda nada. Um arquivo novo com o nome antigo dele é outro arquivo, e vai também quando é mencionado. O × o retira só da edição, e renomear ou mover o documento não o traz de volta; outro arquivo entra com `@` ou "Add to chat". Quando a edição termina, o chip volta a ser o do documento aberto.
10. Variação: **o documento da mensagem está fechado** → enquanto o disco é lido, o pedido espera com o selo "Queued" e "Reading {nome}", e a resposta antiga continua na conversa. Se o arquivo sumiu ou não pode ser lido, a linha diz "Failed to read {nome}" e oferece **"Send anyway"**, que envia sem ele. O × da linha desiste do pedido, e a resposta antiga fica. Um segundo "Regenerate" toma o lugar do que espera.
11. Variação: **reiniciar o app, duplicar o chat ou abri-lo pelo histórico** → o documento da mensagem continua sendo o mesmo. O Markdraw guarda com a mensagem o nome, a pasta e o caminho dele, nunca o texto. Quando o arquivo é renomeado ou movido pelo Markdraw, o que está guardado muda também, com o chat aberto ou fechado: depois de reiniciar, vai o arquivo certo. Sem espaço para guardar, o nome novo vale até o app fechar, o que está guardado fica com o antigo, e nenhuma conversa se perde por isso. **Se ele mudou de nome fora do Markdraw**, é procurado pelo caminho antigo: a linha diz "Failed to read {nome}", ou, se outro arquivo tem esse nome, é esse outro que vai. Um rascunho conta como arquivo que sumiu, também quando foi salvo depois do envio.
12. Variação: **editar e reenviar a mensagem que um "Regenerate", ou outra edição, ainda espera para substituir** → o que esperava sai da fila na hora, também se a linha dizia "Failed to read {nome}". O texto de uma edição volta ao campo como rascunho, e as mensagens de trás seguem na ordem.

## Resultado esperado
A pergunta editada substitui o turno, e nenhum texto digitado se perde; regenerar produz uma resposta nova.
