---
id: find-in-files
flow: docs/ux/flows/navigation/find-in-files.md
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow find-in-files — Buscar texto em todo o workspace.
User goal: Find every mention of a term in the workspace.
Persona: skeptical: wants every occurrence listed trustworthily, case toggle recomputing, a click landing on exact file/line.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Ctrl+Shift+F ("Search in files...") — results panel hidden while query empty. (2) Type Sample — "{count} matches in {fileCount} files" summary + results; quote shown counts only. (3) Toggle "Case sensitive" — results recompute. (4) Click a result — file opens at that occurrence. (5) Variation: close/reopen panel keeps query + results; no-hit term shows "No matches"; clearing query collapses panel.
Expected result: All occurrences listed, navigable to file and line.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — search/read in-workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
