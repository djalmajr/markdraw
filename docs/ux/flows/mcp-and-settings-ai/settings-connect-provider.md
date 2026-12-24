---
id: settings-connect-provider
name: Conectar um provedor de IA real
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - Chaves de API ou CLIs instaladas
  - Rede disponível
walkable: no
coverage:
  - `packages/ui/src/components/settings-dialog.vtest.tsx:64`
  - `packages/ui/src/components/settings-dialog.vtest.tsx:95`
  - `packages/ui/src/components/settings-dialog.vtest.tsx:140`
files:
  - packages/ui/src/components/settings-dialog.tsx
  - packages/ui/src/components/model-picker.tsx
  - apps/desktop/src/lib/ai-config.ts
  - apps/desktop/src/lib/ai-credentials.ts
  - apps/desktop/src/lib/ai-provider-merge.ts
  - apps/desktop/src/lib/cli-agent.ts
  - apps/desktop/src/lib/model-cache.ts
  - apps/desktop/src/lib/model-refresh.ts
  - apps/desktop/src/lib/model-sources.ts
  - packages/ai/src/builtin-providers.ts
  - packages/ai/src/cli-providers.ts
  - packages/ai/src/config-schema.ts
  - packages/ai/src/model-catalog.ts
  - packages/ai/src/models-dev.ts
  - packages/ai/src/resolve-credential.ts
start: workspace
allows: [settings]
steps:
  - 1 packages/ui/src/components/settings-dialog.tsx#enterProvider
  - 2 apps/desktop/src/lib/ai-credentials.ts#setApiKey
blocked: "it needs the key of a real provider"
---

## Objetivo do usuário
Sair do mock e usar um modelo real.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Em Configurações → "AI assistant", **clicar em "Connect provider"** (ou "Connect" no provedor desejado).
2. **Colar a chave no campo** "API key (stored in OS keychain)" — ou seguir o fluxo de assinatura via CLI até "Continue" — e salvar.
3. Em "Manage models", **alternar quais modelos aparecem** no seletor do chat.

## Resultado esperado
O provedor fica conectado e os modelos, utilizáveis. O fluxo não é caminhável na instância e2e: exige chaves reais, CLIs da máquina e rede, todos fora do ambiente isolado.
