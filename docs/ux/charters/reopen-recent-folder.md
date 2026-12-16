---
id: reopen-recent-folder
flow: docs/ux/flows/workspace/reopen-recent-folder.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow reopen-recent-folder — Reabrir uma pasta dos recentes.
User goal: Return to a folder used before, without the picker.
Persona: novice: expects Recent on the entry screen to reopen a known folder in one click, pin/remove/clear reflected plainly.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: copy already open, entry/Recent not shown — use tree "Close Workspace" (not closing the window) to reach the entry first; if no Recent block appears, report blocked and stop, do not populate via another folder/native picker.
Steps: (1) Workspace row menu "Close Workspace" — entry appears, window stays open; "Recent" row click — same copy reopens, no picker. (2) Close Workspace again, pin ("Pin <name>") — entry pinned top, button becomes "Unpin <name>". (3) Reopen from row, close again, entry x ("Remove <name>") — entry leaves list. (4) Variation: "Clear" empties remaining recents; empty recents hide the block. If step 3 removed the sole entry, report "Clear" not reachable with one entry instead of opening another folder.
Expected result: Same folder reopens from Recent; pin/remove/clear show in the list.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open, entry/Recent not shown.
Operator policy: follow the config policy — same copy via Recent only; no other folders/native picker, no quit/window close; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
