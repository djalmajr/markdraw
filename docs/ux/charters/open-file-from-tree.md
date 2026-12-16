---
id: open-file-from-tree
flow: docs/ux/flows/files-and-tabs/open-file-from-tree.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow open-file-from-tree — Abrir e alternar entre arquivos.
User goal: Read several documents in one workspace.
Persona: novice: clicks tree files, expects each rendered in its tab, a chevron to expand a folder, and filter to narrow then restore plainly.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Click guide.adoc — AsciiDoc preview including partials/intro.adoc content. (2) Click notes.md — new active tab, Markdown preview. (3) Click a folder chevron (not the row) — folder expands; row click alone does not, so observe both. (4) Type in "Filter files..." — tree filters; "Clear filter" — full tree returns. (5) Variation: Ctrl+Tab / Ctrl+Shift+Tab advances/returns the active tab.
Expected result: Each file renders in its tab; filter narrows and restores the tree.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — open/filter files in-workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
