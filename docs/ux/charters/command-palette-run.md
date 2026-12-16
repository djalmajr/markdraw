---
id: command-palette-run
flow: docs/ux/flows/navigation/command-palette-run.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow command-palette-run — Executar qualquer comando pelo nome.
User goal: Do anything without finding the corresponding menu.
Persona: power-user: runs commands by name, expects filtering as they type, execution on Enter, recents first on reopen.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Ctrl+Shift+P — palette lists commands. (2) Type Theme: Dark — list filters to it. (3) Enter — dark theme applied, palette closes. (4) Reopen: recent command first; type an unknown query — empty state; Esc cancels. (5) Variation, read only: palette also exposes open folder, new file/folder, save, Export PDF, split editor, sidebar toggle, settings, language — do not execute entries opening another folder, exporting outside, or touching Settings providers/keys/MCP; report those blocked here.
Expected result: Chosen command executed, palette closed.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — palette commands in-instance only; no other-folder/export/provider-settings entries; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
