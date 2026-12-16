---
id: edit-save-document
flow: docs/ux/flows/editing-and-preview/edit-save-document.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow edit-save-document — Editar e salvar um documento.
User goal: Fix a passage in a note and keep the fix.
Persona: novice: a first-time user who expects typing to mark unsaved changes, Save to persist them, and Preview to show the saved text rendered.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: notes.md is not open yet — open it from the tree and switch it to the Edit mode as your first step (the flow's precondition has it open; the run's starting state does not).
Steps: (1) Click in the editor and type a small change — the document has unsaved changes. (2) Press Ctrl+S (command palette: "Save") — the file is saved. (3) Switch the toolbar to "Preview" — the saved text appears rendered. (4) In the editor bar click "Undo" and then "Redo" — the edit is reverted and reapplied. (5) Variation: switching mode with an unsaved edit keeps the content in the editor.
Expected result: the change persists on disk and appears in the preview, inside the open workspace copy only.
Starting state: the workspace copy named in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — edit and save inside the open workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
