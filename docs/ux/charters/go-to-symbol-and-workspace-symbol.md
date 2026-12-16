---
id: go-to-symbol-and-workspace-symbol
flow: docs/ux/flows/navigation/go-to-symbol-and-workspace-symbol.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow go-to-symbol-and-workspace-symbol — Ir para um título.
User goal: Reach a section fast in a long document or workspace.
Persona: power-user: jumps by heading in current file and workspace, expects Enter to scroll editor+preview to the heading.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: notes.md not open yet — open it from the tree first.
Steps: (1) notes.md open, Ctrl+Shift+O ("Type a heading...") — active-file headings listed. (2) Type Section B, Enter — editor+preview scroll there. (3) Ctrl+Alt+O ("Type a heading or file...") — list covers workspace. (4) Pick "First section" (guide.adoc) — that file opens already scrolled to it. (5) Variation: heading-less file shows "No headings found in this document." — only if such a file is openable in-tree, else report not reached.
Expected result: View jumps to the chosen heading, current or other workspace file.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — navigate/read in-workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
