---
id: ai-model-and-mode-selection
flow: docs/ux/flows/ai-panel/ai-model-and-mode-selection.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-model-and-mode-selection — Escolher modelo, modo e raciocínio.
User goal: Choose what answers and how much it may do.
Persona: power-user: switches model/mode/reasoning in the footer, expects the label to reflect a persisted choice.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted: no chat open — open one (Ctrl+L if needed); send nothing.
Steps: (1) Model button — selector ("Search models...") by provider, "API"/"Subscription" labels; here observe the no-provider state ("Select..."/"Mock (dev)"), close without connecting. (2) Mode ("Chat mode"): "Ask"/"Build"/"Plan" — choose "Build", confirm label, choose "Ask" again. (3) Reasoning ("Reasoning effort") — levels the active model exposes; if hidden here, report as shown. (4) Variation: model refresh needs network — do not refresh or use any Settings/provider entry; stop there, report blocked.
Expected result: Choice persists and the label reflects it; mode is walkable here, the model list is limited by the no-provider state.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no chat open.
Operator policy: follow the config policy — composer selectors only; no sends, no network refresh, no Settings providers/keys/MCP; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
