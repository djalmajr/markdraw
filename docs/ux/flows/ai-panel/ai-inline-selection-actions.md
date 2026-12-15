---
id: ai-inline-selection-actions
name: Reescrever a seleção com Ctrl+I
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - `notes.md` aberto no modo Edit, com um trecho selecionado
walkable: partial
coverage:
  - `apps/desktop/src/lib/selection-shortcut.test.ts`
  - `packages/ui/src/composables/create-ai-inline-store.vtest.ts`
---

## Objetivo do usuário
Corrigir, traduzir ou resumir o texto selecionado no lugar.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Selecionar um parágrafo e pressionar `Ctrl+I`** → o overlay inline abre sobre a seleção.
2. **Escolher uma ação** — "Fix grammar", "Rewrite", "Summarize" ou "Translate" → a proposta chega em fluxo por cima da seleção.
3. **Clicar em "Accept"** → o texto proposto substitui a seleção; **"Reject" descarta**; os recursos de diff "Keep", "Keep all" e "Undo" controlam trechos aceitos.
4. Variação de diagrama: no modo diagrama, o overlay mostra "Describe the diagram…" → **"Generate"** → **"Insert into block"**.
5. Variação: sem seleção, o overlay é inalcançável e `Ctrl+L` anexa o contexto ao chat; com o mock roteirizado, o texto produzido é o texto roteirizado, não uma reescrita real — por isso o fluxo é parcial.

## Resultado esperado
O texto aceito substitui a seleção no documento; o rejeitado não muda nada.
