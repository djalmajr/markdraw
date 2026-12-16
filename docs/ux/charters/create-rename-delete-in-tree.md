---
id: create-rename-delete-in-tree
flow: docs/ux/flows/files-and-tabs/create-rename-delete-in-tree.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow create-rename-delete-in-tree — Gerenciar arquivos na árvore.
User goal: Create and organize files without leaving the app.
Persona: power-user: works fast in the file tree, expects inline create, rename and trash to update the tree immediately, and knows the Ctrl+N / Ctrl+Shift+N shortcuts.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) In the "Workspace actions" menu click "New File", type idea.md in the inline field (placeholder "name.md") and press Enter — the file is created and opened. (2) In a row menu click "Rename" and rename inline — the tree shows the new name. (3) In a row menu click "Move to Trash" and confirm — the entry leaves the tree. (4) Click "New Folder" — a folder is created through the same inline field. (5) Variation: Ctrl+N creates a file and Ctrl+Shift+N a folder; an empty name or a name with ../ is refused; Esc cancels inline creation.
Expected result: creation, rename and trash are reflected in the tree and on disk, inside the open workspace only.
Starting state: the workspace copy named in Preconditions is open; no file is opened yet.
Operator policy: follow the config policy — open, create, edit, rename, move to trash and save inside the open workspace only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
