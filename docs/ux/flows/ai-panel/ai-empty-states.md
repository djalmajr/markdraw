---
id: ai-empty-states
name: Estados vazios do painel de IA
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
walkable: partial
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx:148`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-elements/suggestion.tsx
  - packages/ui/src/components/chat-history-menu.tsx
start: workspace
steps:
  - 1 packages/ui/src/components/ai-panel.tsx#return { title: m.ai_empty_title(), body: m.ai_empty_body() };
skip:
  - 2 only the release build has this screen
---

## Objetivo do usuário
Entender o que o painel pode fazer antes da primeira pergunta.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Abrir um chat sem mensagens** → o estado vazio acompanha o contexto de documentos (MRK-56): sem documento, "Ask anything" + "Chat with the assistant. Configure a provider to go live."; com um documento, "Ask anything about this document" + "Chat about the document you're editing. Configure a provider to go live."; com vários, "Ask anything about these documents" + "Chat about the documents in context. Configure a provider to go live." As sugestões aparecem junto, em qualquer caso. O placeholder do composer segue a mesma lógica: "Ask anything…" / "Ask about this document…" / "Ask about these documents…". A contagem é a do que é enviado: um documento aberto vazio conta como nenhum, e o mesmo arquivo aberto e anexado conta uma vez só.
2. **Variante sem provedor (build de release)** → "No AI provider configured" e "Add a provider and model in Settings to start chatting." aparecem, com o CTA "Open Settings"; na instância e2e de DEV esse ramo é inalcançável porque o mock assume — por isso o fluxo é parcial.
3. Variação: histórico vazio mostra "No chats yet".

## Resultado esperado
Quem abre o painel pela primeira vez vê as sugestões ou o caminho para conectar um provedor.
