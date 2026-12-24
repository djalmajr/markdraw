---
id: about-and-updates
name: Diálogo About e verificação de atualizações
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Instância e2e em execução
walkable: no
coverage:
  - `apps/desktop/src/lib/updater-drain.test.ts`
  - `apps/desktop/src/lib/updater-install.test.ts`
  - `apps/desktop/src/lib/updater-progress.test.ts`
  - `apps/desktop/src/lib/updater-window.test.ts`
files:
  - packages/ui/src/components/about-dialog.tsx
  - packages/ui/src/components/update-available-dialog.tsx
  - packages/ui/src/components/toolbar.tsx
  - apps/desktop/src/lib/updater.ts
  - apps/desktop/src/lib/updater-progress.ts
  - packages/core/src/format-bytes.ts
---

## Objetivo do usuário
Identificar a versão em uso e saber se há atualização.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No ⋯ da barra de ferramentas, **clicar em "About Markdraw"** → o diálogo About mostra "Version" e "Commit" e o texto "AsciiDoc and Markdown viewer with diagrams, math, and live preview.".
2. **Clicar em "Check for updates"** → o fluxo de atualização responde "Update available" ou "You are on the latest version of Markdraw.".

## Resultado esperado
O diálogo identifica a versão e a verificação informa sobre atualizações. O fluxo não é caminhável na instância e2e: a configuração e2e desativa o updater e a verificação exige rede.
