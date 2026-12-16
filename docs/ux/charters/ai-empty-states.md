---
id: ai-empty-states
flow: docs/ux/flows/ai-panel/ai-empty-states.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-empty-states — Estados vazios do painel de IA.
User goal: Understand what the panel can do before the first question.
Persona: novice: first-time user who expects the panel to explain itself — suggestions, or a plain path to connect a provider — before asking anything.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted precondition: no chat open — open the panel first (Ctrl+L); send nothing.
Steps: (1) Open an empty chat — "Ask anything about this document" and "Chat about the document you're editing. Configure a provider to go live." appear, with suggestions. (2) Variation: empty history shows "No chats yet". (3) Release provider-less variant ("No AI provider configured", "Add a provider and model in Settings to start chatting.", "Open Settings" CTA) is unreachable here because the DEV mock assumes: observe which branch shows, do not open Settings to connect one, report the absent branch blocked.
Expected result: A first-time opener sees the suggestions or the path to connect a provider; here the suggestions branch is the one to observe.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no chat is open.
Operator policy: follow the config policy — observe the panel only; do not send messages or open Settings to connect a provider; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
