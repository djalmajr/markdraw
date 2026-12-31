---
id: ai-plan-mode
name: Produzir um arquivo de plano
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - scripted mock markers (see apps/desktop/e2e/README.md)
  - Workspace gravável em `.markdraw/plans`
walkable: yes
coverage:
  - `packages/ui/src/components/ai-plan.vtest.tsx`
  - `apps/desktop/src/lib/ai-artifacts.test.ts`
  - `tests/e2e/tauri/plan-in-the-folder.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-plan.tsx
  - packages/ui/src/components/pill-picker.tsx
  - packages/ui/src/components/ai-elements/plan.tsx
  - packages/core/src/ai-prefs.ts
  - apps/desktop/src/lib/ai-artifacts.ts
  - packages/ui/src/lib/chat-export.ts
  - packages/ai/src/mock-provider.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/composables/create-app-state.ts#return PLAN_SYSTEM_PROMPT;
  - 2 packages/ai/src/mock-provider.ts#planText
  - 3 apps/desktop/src/lib/ai-artifacts.ts#savePlanArtifact
---

## Objetivo do usuário
Obter um plano escrito sem nenhuma edição no documento.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No seletor de modo, **escolher "Plan"** ("Plan: no tools — writes a plan to .markdraw/plans") → o modo sem ferramentas é ativado.
2. **Enviar uma tarefa** → a resposta chega como texto de plano (objetivo, passos, arquivos, riscos). O cartão de progresso "{done} of {total} done" não aparece neste modo: ele só é preenchido pela ferramenta `app__update_plan`, que o modo Plan não oferece.
3. **Aguardar a conclusão** → o plano é persistido em `.markdraw/plans` e aparece na árvore do workspace. Uma resposta que falha ou é parada no meio fica só na conversa.
4. Variação: voltar para "Ask" no meio do plano interrompe o modo sem apagar o que já foi escrito.
5. Variação: **com `.markdraw` ou `.markdraw/plans` sendo um link para uma pasta de fora do workspace, enviar uma tarefa** → nada é escrito fora. Um aviso diz "The plan was not saved in “.markdraw/plans”" e "That folder leads outside this workspace. The plan is still in the chat.". Se o plano não pôde ser salvo por outro motivo, o aviso também aparece, e o plano continua na conversa.

## Resultado esperado
O artefato do plano aparece no workspace, sem nenhuma edição nos documentos.
