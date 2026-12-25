---
id: ai-model-and-mode-selection
name: Escolher modelo, modo e raciocínio
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
walkable: partial
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx:349`
  - `packages/ui/src/components/ai-panel.vtest.tsx:365`
  - `packages/ui/src/components/ai-elements/model-selector.vtest.tsx`
  - `packages/ui/src/components/ai-conversation-scope.vtest.tsx`
  - `tests/e2e/tauri/chat-approval-scope.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/model-picker.tsx
  - packages/ui/src/components/pill-picker.tsx
  - packages/core/src/ai-prefs.ts
  - apps/desktop/src/lib/ai-default-model.ts
  - packages/ai/src/reasoning.ts
  - packages/ai/src/resolve-model.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/components/model-picker.tsx#scrollActiveIntoView
  - 2 packages/core/src/ai-prefs.ts#setStoredAiMode
skip:
  - 3 the mock has no reasoning levels
  - 5 it needs the network
---

## Objetivo do usuário
Escolher o que responde e quanto ele pode fazer.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No rodapé do composer, **clicar no botão de modelo** → o seletor abre ("Search models…"), agrupado por provedor, com as etiquetas de origem "API" e "Subscription".
2. **Clicar no modo** ("Chat mode") → "Ask", "Build" e "Plan" ficam disponíveis para escolha, também com setas, Home, End e Enter; a opção atual é anunciada como marcada. **Esc** volta para o botão; um clique no campo da mensagem fecha a lista e já escreve nele. O modo é de cada chat: trocar em um não muda os outros, também depois de fechar e abrir, e um chat novo começa com o último modo escolhido. Uma resposta em andamento termina no modo em que começou; a troca vale para a próxima mensagem.
3. **Clicar no raciocínio** ("Reasoning effort") → os níveis que o modelo ativo expõe aparecem; para modelos de CLI, o seletor é ocultado.
4. Sem modelo resolvido, o placeholder "Select…" aparece; em DEV, o rodapé mostra "Mock (dev)".
5. Variação: atualizar a lista de modelos exige rede e não é caminhável offline — na instância e2e não há provedores conectados, só o modo é caminhável de ponta a ponta, por isso o fluxo é parcial.

## Resultado esperado
A seleção persiste nas preferências de IA e o rótulo do botão reflete a escolha.
