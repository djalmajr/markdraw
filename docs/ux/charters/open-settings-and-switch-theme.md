---
id: open-settings-and-switch-theme
flow: docs/ux/flows/settings-and-help/open-settings-and-switch-theme.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow open-settings-and-switch-theme — Alterar a aparência.
User goal: Make the app readable: theme, font and language.
Persona: novice: opens Settings with Ctrl+, expects Appearance theme to apply at once and persist, language via palette relabeling.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Ctrl+, (or "..." Settings) — opens on "AI assistant"; observe only, change nothing there. (2) "Appearance" — "Theme" selector ("System"/"Light"/"Dark") + font rows. (3) Choose "Dark" — UI changes at once; reopen Settings/Appearance and confirm "Dark" selected, close. (4) Variation: "System" follows the OS theme, then re-pick "Dark". (5) Palette: "Language: Portuguese (Brazil)" — labels switch to Portuguese; end there.
Expected result: Theme/font/language apply without restarting; relaunch persistence beyond reopening Settings is not exercised here.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; Settings is closed.
Operator policy: follow the config policy — appearance/language only; no provider/key/MCP changes in AI assistant section, no quit; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
