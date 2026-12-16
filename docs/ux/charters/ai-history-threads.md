---
id: ai-history-threads
flow: docs/ux/flows/ai-panel/ai-history-threads.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-history-threads — Chats paralelos, arquivar, restaurar e exportar.
User goal: Keep conversations separate and find the old ones again.
Persona: power-user: parallel chats; expects archive/restore/duplicate and per-chat drafts reflected at once.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted: no chats yet — two empty + ("New chat") tabs meet the two-chats precondition; send nothing.
Steps: (1) Click + ("New chat") twice, send nothing — two empty tabs. (2) "Chat history": groups "Today"/"Earlier"/"Archived"; filter via "Search chats...", then clear. (3) Row ...: "Archive" to Archived, "Restore" back, "Duplicate chat" forks; Delete the copy. (4) Tab menu: "Pin"; "Rename" inline (probe-chat, Enter); "Archive" — restore it from history. (5) Draft in one composer (do not send), switch tabs and back — drafts per conversation. (6) Variations: rename-to-empty; deleting active focuses neighbour. "Export..." blocked (native Save As) — do not select; stop there, report blocked.
Expected result: Archive/restore/duplicate/delete show in history; export (native dialog) not exercised.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no chat open.
Operator policy: follow the config policy — chat tabs/history only; no sends, no Export, no Settings providers/keys/MCP; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
