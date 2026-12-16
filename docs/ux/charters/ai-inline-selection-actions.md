---
id: ai-inline-selection-actions
flow: docs/ux/flows/ai-panel/ai-inline-selection-actions.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-inline-selection-actions — Reescrever a seleção com Ctrl+I.
User goal: Correct, translate or summarize the selected text in place.
Persona: novice: selects text, expects Ctrl+I overlay in the editor, Accept to replace, Reject to leave untouched.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted: notes.md closed — open it in Edit mode, select a paragraph first.
Steps: (1) Press Ctrl+I on the selection — inline overlay opens over it. (2) Choose one of "Fix grammar", "Rewrite", "Summarize", "Translate" — proposal streams over the selection (DEV mock text, not a real rewrite). (3) "Reject" — text unchanged. Repeat selection + action, then "Accept" — proposal replaces selection; "Keep"/"Keep all"/"Undo" govern accepted chunks when shown. Undo the mock replacement before ending. (4) Variations: no selection = overlay unreachable (Ctrl+L attaches context; send nothing). Diagram mode: "Describe the diagram..."/"Generate"/"Insert into block" only if diagram mode opens, else report not reached.
Expected result: Accept replaces the selection, Reject changes nothing; Undo reverts the mock acceptance.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — editor overlay only; no panel sends, no Settings provider changes; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
