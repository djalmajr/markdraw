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
---

## Objetivo do usuário
Sair do mock e usar um modelo real.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Em Configurações → "AI assistant", **clicar em "Connect provider"** (ou "Connect" no provedor desejado).
2. **Colar a chave no campo** "API key (stored in OS keychain)" — ou seguir o fluxo de assinatura via CLI até "Continue" — e salvar.
3. Em "Manage models", **alternar quais modelos aparecem** no seletor do chat.

## Resultado esperado
O provedor fica conectado e os modelos, utilizáveis. O fluxo não é caminhável na instância e2e: exige chaves reais, CLIs da máquina e rede, todos fora do ambiente isolado.
