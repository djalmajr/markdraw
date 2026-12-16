---
id: ai-inline-selection-actions
flow: docs/ux/flows/ai-panel/ai-inline-selection-actions.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-inline-selection-actions — Anexar a seleção ao chat com Ctrl+I.
User goal: Correct, translate or summarize the selected text through the AI chat.
Persona: novice: selects text, expects Ctrl+I to bring the selection into the chat as a context chip and asks for the correction there; the document text is never rewritten in place by the shortcut itself.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted: notes.md closed — open it in Edit mode, select a paragraph first.
Steps: (1) Press Ctrl+I on the selection — the selection is attached to the chat as a context chip ("@notes.md:1-2") and the composer gains focus; NO inline overlay opens over the selection (the overlay component exists but is unmounted — tracked by MRK-3; if an overlay appears, report it as a defect against the IN0/Q2 decision of 2026-12-16). (2) Type a request such as "Fix grammar" and send — the chat answers about the attached selection with the DEV mock text, not a real rewrite. (3) Variation: no selection — Ctrl+I attaches nothing and changes nothing (Ctrl+L is the everyday "open chat" key). (4) Variation: pressed from inside the chat composer — Ctrl+I does nothing; it does not re-attach a stale selection (refocusing the composer is Ctrl+L).
Expected result: the "@notes.md" chip lands in the chat composer and the chat responds about it; the document text is unchanged throughout.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — editor selection + chat panel only; no Settings provider changes; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.