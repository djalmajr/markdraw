---
id: close-and-reopen-tab
flow: docs/ux/flows/files-and-tabs/close-and-reopen-tab.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow close-and-reopen-tab — Fechar e reabrir uma aba.
User goal: Clear out the tabs without losing your place.
Persona: power-user: fast with tabs — Ctrl+W closes, Ctrl+Shift+T restores, context menu closes others/right/all, + opens scratch.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Adapted precondition: no files open — open notes.md and guide.adoc from the tree first (two tabs).
Steps: (1) Tab x ("Close Tab") or Ctrl+W — tab closes. (2) Ctrl+Shift+T — closed tab restored. (3) Open README.md (third tab); tab menu "Close Others" — only chosen tab stays. Reopen notes.md/guide.adoc, then "Close to the Right" on the first tab. (4) + ("New Tab") — scratch tab opens; close it saving nothing. (5) Variation: "Close All" on the last tabs — panel returns to "Select a file".
Expected result: Tab strip matches each action; reopen restores the closed tab.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open at start.
Operator policy: follow the config policy — tab actions in-workspace only; save no scratch content; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
