# open-file-from-tree — percurso de 2026-12-15

- **Fluxo:** [`open-file-from-tree`](../../../docs/ux/flows/files-and-tabs/open-file-from-tree.md)
- **Persona:** `novice`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. Clique em `guide.adoc` abre em aba de pré-visualização (itálico) e resolve o `include::partials/intro.adoc`. OK.
2. Filtro “sample”: a pasta `media/` aparece com a seta fechada enquanto os 9 filhos estão listados.
3. Clique na linha de uma pasta só seleciona; só a seta expande.
4. Um duplo clique num arquivo ainda fechado deixa **duas** abas do mesmo arquivo (uma fixa e uma de pré-visualização), ambas com o sufixo “— ws” (2/2).

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | medium | 4 | Duplo clique cria aba duplicada (fixa + pré-visualização) e sufixo “— ws” desnecessário. | Promover a aba de pré-visualização existente em vez de abrir outra. Corrigido neste PR, com teste de regressão. |
| 2 | low | 2 | Seta fechada com filhos visíveis durante o filtro. | Mostrar a seta aberta enquanto o filtro expõe filhos. |
| 3 | low | 3 | Clique na linha da pasta não expande (comportamento proposital em `file-tree.vtest.tsx`). | Avaliar expandir no clique da linha, como em editores comuns. |

## Telas-chave

- Duas abas `notes.md — ws` após um duplo clique (captura local, não versionada)
