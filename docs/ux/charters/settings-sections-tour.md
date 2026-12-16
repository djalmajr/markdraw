---
id: settings-sections-tour
flow: docs/ux/flows/settings-and-help/settings-sections-tour.md
persona: skeptical
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow settings-sections-tour — Seções de configurações: editor, indexação, atalhos e sobre.
User goal: Adjust editing and search and learn the available shortcuts.
Persona: skeptical: tours sections reading warnings plainly, expects Esc-cancel/reset for shortcuts and the disabled indexing level explained in place.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) "Editor": toggles "Line numbers"/"Show invisibles"/"Wrap text", indent "Spaces"/"Tabs" — inspect each, toggle one and restore it. (2) "Indexing": "Off"/"Fast"/"Complete" cards — observe disabled "Complete" + "Connect an AI provider that supports meaning-based search to turn this on."; connect nothing. (3) "Keybindings": tip "Click a shortcut to record a new key combination. Esc cancels." — "Change shortcut", press an accepted combo (saved), "Change shortcut" + Esc cancels, "Reset to default" restores. (4) "About": "Version"/"Commit" + "Release notes on GitHub"/"Report an issue"/"Website" labels only — follow no link. (5) Ctrl+/ — shortcuts help by File/Tabs/Navigation/AI/Help.
Expected result: Each section shows its controls; shortcut change persists until reset in step 3.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; Settings is closed.
Operator policy: follow the config policy — non-provider Settings sections only; no provider connections, no external links; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
