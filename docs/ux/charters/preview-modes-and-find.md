---
id: preview-modes-and-find
flow: docs/ux/flows/editing-and-preview/preview-modes-and-find.md
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow preview-modes-and-find — Alternar modos de exibição e buscar texto.
User goal: Read comfortably and locate a passage in a long document.
Persona: rushed: wants split view and find in editor and preview on the shortest path, without losing content or place.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: guide.adoc not open yet — open it from the tree first.
Steps: (1) Open guide.adoc, toolbar "Edit & Preview" — split editor + preview. (2) Drag splitter — proportion changes; double-click splitter — default returns; if drag is not offered, report blocked and continue. (3) "Sync scroll" on in editor bar — scrolling one panel scrolls the other. (4) Ctrl+F in editor ("Find in editor"), type Sample — occurrences highlighted. (5) Ctrl+F in preview — highlights in the rendered document. (6) Variation: preview-only mode hides the editor bar.
Expected result: Modes switch without losing content or position; find highlights in both panels.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — read/modes/search in-workspace only; do not edit or save; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
