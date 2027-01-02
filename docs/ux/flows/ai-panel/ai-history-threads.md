---
id: ai-history-threads
name: Chats paralelos, arquivar, restaurar e exportar
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Dois chats criados
walkable: partial
coverage:
  - `packages/ui/src/components/chat-history-menu.vtest.tsx`
  - `packages/ui/src/components/ai-panel-attachments.vtest.tsx`
  - `packages/core/src/ai-chat-sessions.test.ts`
  - `tests/e2e/tauri/chat-history-keyboard.e2e.ts`
  - `tests/e2e/tauri/chat-delete-asks.e2e.ts`
files:
  - packages/ui/src/components/chat-history-menu.tsx
  - packages/ui/src/components/right-panel-tabs.tsx
  - packages/ui/src/composables/create-ai-chat-sessions.ts
  - packages/ui/src/composables/create-ai-drafts.ts
  - packages/core/src/ai-chat-sessions.ts
  - packages/core/src/right-panel-tabs.ts
  - packages/ui/src/lib/chat-export.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/composables/create-app-state.ts#newChat
  - 2 packages/ui/src/components/chat-history-menu.tsx#setQuery(e.currentTarget.value)
  - 3 packages/ui/src/components/chat-history-menu.tsx#command(props.onArchive, true)
  - 3 packages/ui/src/components/chat-history-menu.tsx#command(props.onRestore, true)
  - 3 packages/ui/src/components/chat-history-menu.tsx#props.onForkSession?.(id)
  - 3 packages/ui/src/components/chat-history-menu.tsx#props.onDelete(id)
  - 4 packages/ui/src/composables/create-ai-chat-sessions.ts#setPinned
  - 4 packages/ui/src/composables/create-ai-chat-sessions.ts#renameSession
  - 5 packages/ui/src/components/ai-panel.tsx#draftRegistry.set(sessionId, draft)
skip:
  - 4 "Export…" opens a dialog of the system
---

## Objetivo do usuário
Manter conversas separadas e reencontrar as antigas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No painel direito, **clicar no +** ("New chat") → uma nova aba de chat abre; os chats fazem streaming de forma independente.
2. **Clicar em "Chat history"** → o popover agrupa por "Today", "Earlier" e "Archived"; **digitar em "Search chats…"** → a lista filtra pelo nome que está na tela, também "New chat"; sem nenhuma correspondência, o texto é "No chat matches your search.".
3. No ⋯ de uma linha, **clicar em "Archive"** → o chat vai para Archived; **"Restore" traz de volta**; **"Delete" pergunta antes** ("Delete chat", com o nome do chat): "Delete" remove e "Cancel" não muda nada. Um chat sem mensagem e sem texto escrito é removido sem pergunta; **"Duplicate chat" bifurca** a conversa. O histórico continua aberto e nenhum comando abre a conversa da linha, exceto "Restore".
4. No menu de contexto da aba do chat, **usar "Pin"**, **"Rename"** (renomeação inline), **"Export…"**, **"Archive"** ou **"Delete"** (faz a mesma pergunta); Exportar abre o Salvar Como nativo (fluxo parcial). **Arrastar uma aba** muda a ordem.
5. **Alternar de chat no meio de um rascunho** → o rascunho de cada composer é mantido por conversa.
6. **Só com o teclado**, no histórico: ↓ sai da busca para a primeira linha; ↑, ↓, Home e End percorrem as linhas; Enter ou Espaço abre a conversa e o foco vai para o campo da mensagem; → ou Shift+F10 abre o menu da linha; letras vão para a busca; Esc fecha o menu e depois o histórico.
7. Variações: renomear para vazio devolve o nome tirado da primeira mensagem; apagar o chat ativo desloca o foco para a aba vizinha.

## Resultado esperado
As conversas persistem entre sessões; arquivar, restaurar, duplicar e apagar refletem no histórico. A exportação depende do diálogo nativo do sistema.

## Onde ficam as conversas (MRK-264)

Cada conversa vive num arquivo próprio (`<app_data_dir>/chats/<id>.json`, e a lista em `index.json`), lido antes do primeiro desenho. Não há limite de conversas, e o app nunca apaga uma por conta própria: só a pessoa apaga.

- **Versão anterior:** a primeira abertura leva as conversas do `localStorage` para os arquivos. Cada texto só sai do `localStorage` depois que o arquivo dele foi lido de volta. Quem volta para uma versão antiga não vê as conversas, porque ela só lê o `localStorage`.
- **A pasta não responde em 5 segundos:** o app abre com um aviso. O que a pessoa escreve fica no `localStorage`, e a próxima abertura leva para os arquivos.
- **Um arquivo não abre:** o aviso diz quais conversas faltam. O arquivo não é alterado nem apagado, nem quando a pessoa apaga essa conversa.
- **Um arquivo estragado, ou com algo que esta versão não lê:** ele é guardado com outro nome antes da primeira gravação por cima.
- **Não foi possível gravar:** o app avisa uma vez, mantém a conversa na tela e tenta de novo na próxima mudança e ao sair.
