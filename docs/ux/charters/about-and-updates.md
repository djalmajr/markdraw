---
id: about-and-updates
flow: docs/ux/flows/app-menu-and-window/about-and-updates.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow about-and-updates — Diálogo About e verificação de atualizações.
User goal: Identify the version in use and know whether there is an update.
Persona: novice: opens the toolbar ... menu, expects About to state version/commit plainly and the update check to answer plainly.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Toolbar ...: "About Markdraw" — dialog shows "Version", "Commit" and "AsciiDoc and Markdown viewer with diagrams, math, and live preview." (2) Close it, reopen ..., click "Check for updates" — record the exact response shown ("Update available", "You are on the latest version of Markdraw.", or a disabled/error text). (3) A development or test build does not look for updates when it starts, but this item asks the real server: with a newer release the "Update available" offer opens — choose "Later"; if the check fails or is offline, report that branch blocked. Do not retry repeatedly, download or install anything.
Expected result: About identifies the version; the check reports on updates as far as the network allows, with nothing installed.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — About/update readout only; no downloads or installs, no Settings provider changes, no quit; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
