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
---

## Objetivo do usuário
Entender o que o painel pode fazer antes da primeira pergunta.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Abrir um chat sem mensagens** → "Ask anything about this document" e "Chat about the document you're editing. Configure a provider to go live." aparecem, junto com as sugestões.
2. **Variante sem provedor (build de release)** → "No AI provider configured" e "Add a provider and model in Settings to start chatting." aparecem, com o CTA "Open Settings"; na instância e2e de DEV esse ramo é inalcançável porque o mock assume — por isso o fluxo é parcial.
3. Variação: histórico vazio mostra "No chats yet".

## Resultado esperado
Quem abre o painel pela primeira vez vê as sugestões ou o caminho para conectar um provedor.
