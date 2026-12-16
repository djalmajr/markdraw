---
id: split-panes
flow: docs/ux/flows/navigation/split-panes.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow split-panes — Trabalhar em dois painéis.
User goal: Compare or edit two files side by side.
Persona: power-user: splits editor, expects per-pane tabs/modes, Ctrl+1/Ctrl+2 focus, tab move across panes, persisted layout.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: notes.md not open yet — open it from the tree first; no second pane at start.
Steps: (1) notes.md open, "Split editor" toolbar (or Ctrl+\) — second pane appears. (2) Activate pane 2, open guide.adoc there — per-pane tabs/modes. (3) Ctrl+1 / Ctrl+2 — focus alternates. (4) Tab menu "Move to Other Pane" — tab moves across. (5) Ctrl+\ again — collapses to one pane. (6) Variations: drag tab across when a drag action is offered. Relaunch persistence is not exercised (closing the window is forbidden) — stop there and report blocked.
Expected result: Two independent panes with alternating focus in this run; relaunch persistence from the flow is not proved here.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — open/move tabs in-workspace only; do not quit/close window; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
