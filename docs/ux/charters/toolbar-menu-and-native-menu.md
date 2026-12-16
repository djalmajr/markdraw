---
id: toolbar-menu-and-native-menu
flow: docs/ux/flows/app-menu-and-window/toolbar-menu-and-native-menu.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow toolbar-menu-and-native-menu — Ações do menu do aplicativo.
User goal: Reach the app-level actions.
Persona: novice: expects the toolbar ... menu to surface app-level actions by plain labels, matching palette commands.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Open notes.md, click toolbar ... ("Menu") and inventory without executing: "Open Folder", "Open Recent" submenu, "Window" submenu ("Minimize to tray", "Quit app", "Keep the app running"), "Settings", "Export PDF", "Check for updates" — open submenus only to read labels, then close. (2) Open guide.adoc, click "Go back" then "Go forward" — history navigation moves. (3) Blocked: native system menu, tray and window controls (minimize/maximize/close) are OS surfaces unreachable from the webview — do not execute Open Folder, Open Recent, Window/Quit or Export PDF items; stop at each and report blocked.
Expected result: Toolbar items match palette commands for the walkable items; native menu/tray/window controls are OS surfaces not driven here.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — read the toolbar menu and navigate in-workspace only; no Open Folder/Window/Quit/Export execution, no quit; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
