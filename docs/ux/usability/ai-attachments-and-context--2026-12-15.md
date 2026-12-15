# ai-attachments-and-context — percurso de 2026-12-15

- **Fluxo:** [`ai-attachments-and-context`](../../../docs/ux/flows/ai-panel/ai-attachments-and-context.md)
- **Persona:** `power-user`
- **Ambiente:** Instância e2e isolada (`app.markdraw-e2e`, bridge 9323, Vite 2446) via `E2E_HOLD=1 scripts/run-e2e.sh`, branch `test/ux-flows-catalog`, cópia da fixture `apps/desktop/e2e/fixtures/sample-workspace`. Interações pela bridge do Tauri MCP (cliques e teclas sintéticos). Sem provedor de IA: mock de DEV com marcadores roteirizados.
- **Veredito:** ⚠️ completável com atrito

## Percurso

1. `@gui` abre a lista com `guide.adoc`; Enter insere o token destacado “@guide.adoc” (token na linha, sem chip, por projeto).
2. No turno enviado, o rótulo CONTEXT lista só `notes.md`.
3. “/” no meio do texto não abre lista (provavelmente só no início; não testado no início).

## Achados (por prioridade)

| # | Severidade | Passo | O que aconteceu | Correção sugerida |
|---|---|---|---|---|
| 1 | low | 2 | Não dá para ver que a menção foi anexada. Não foi verificado se o conteúdo chegou ao modelo (o mock ignora). | Listar os arquivos mencionados no CONTEXT do turno. |

## Telas-chave

- Sem captura relevante.
