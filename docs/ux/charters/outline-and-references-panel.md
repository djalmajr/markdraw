---
id: outline-and-references-panel
flow: docs/ux/flows/navigation/outline-and-references-panel.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow outline-and-references-panel — Painel de outline e referências.
User goal: Navigate by document structure and see who points to it.
Persona: novice: uses right-panel Outline to jump headings, expects Backlinks or a plain no-references message in References.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: notes.md not open yet — open it from the tree first.
Steps: (1) notes.md open, toggle right panel ("Toggle table of contents") — "Outline" tab shows. (2) Click an outline heading — preview jumps there. (3) "References" tab: "Backlinks" lists docs linking here, else "No other documents reference this file." (4) Levels menu ("Show {n} Level"): pick another depth — heading tree adjusts. (5) Variation: heading-less document shows "No headings found in this document."
Expected result: Outline drives scrolling; references show who links to the document.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — read/navigate in-workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
