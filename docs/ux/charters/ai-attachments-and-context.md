---
id: ai-attachments-and-context
flow: docs/ux/flows/ai-panel/ai-attachments-and-context.md
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow ai-attachments-and-context — Anexar arquivos, seleções e skills.
User goal: Give the chat exactly the right context.
Persona: power-user: fast in the composer, expects @, selection and skills as chips in textual order; knows Ctrl+L.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace. Empty AI config (DEV mock). Adapted: no chat open, notes.md closed — open a chat (Ctrl+L if needed); open notes.md and select text before step 2; send nothing.
Steps: (1) Type @ — mention list (files, folders, "workspace"); select a file — token + chip. (2) Select text, Ctrl+L (or tree "Add to chat") — selection chip. (3) Type / — commands/skills list; type $ — skills list. (4) Drop a workspace file on the composer if offered — chip; else report blocked, continue. (5) Chip x ("Remove from context") detaches; deleting @ token removes its item. (6) Context ring ("{percent}% context") popover: "System prompt", "Tool definitions", "Conversation", "Total (estimated)". (7) Variation: twin labels deduped with numeric suffix; queueing by sending during streaming ("Queued") is forbidden — stop there, report blocked.
Expected result: Chips enter in textual order and leave only on send; nothing sent here, so remove manually. Drag-drop unconfirmed.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data.
Operator policy: follow the config policy — composer chips only; no panel sends, no Settings providers/keys/MCP; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
