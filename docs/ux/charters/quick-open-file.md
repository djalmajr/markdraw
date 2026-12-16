---
id: quick-open-file
flow: docs/ux/flows/navigation/quick-open-file.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow quick-open-file — Ir para um arquivo pelo nome.
User goal: Open a file without hunting in the tree.
Persona: power-user: Ctrl+P by name, expects filtering while typing, query/line kept on reopen, x to clear, Esc to open nothing.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Ctrl+P — Quick Open ("Type a file name..."). (2) Type guide — list filters. (3) Enter — guide.adoc opens, palette closes. (4) Reopen Ctrl+P — previous query/line persist; click x — query clears, full list returns. (5) Variation: no-match term shows "No matches"; Esc on a reopened palette closes opening nothing.
Expected result: Matching file opens from the typed name.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — open files in-workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
