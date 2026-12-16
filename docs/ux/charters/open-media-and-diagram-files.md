---
id: open-media-and-diagram-files
flow: docs/ux/flows/editing-and-preview/open-media-and-diagram-files.md
persona: novice
entry: "Markdraw (e2e) window, empty app data"
---

Explore flow open-media-and-diagram-files — Ver imagens, PDF, Excalidraw e HTML.
User goal: Check the assets that live beside the notes.
Persona: novice: opens each type from the tree, expects its viewer — image, embedded PDF, Excalidraw, HTML source + preview — and disabled edit tabs where unsupported.
Entry: Markdraw (e2e) window, empty app data.
Preconditions: a throwaway copy of apps/desktop/e2e/fixtures/sample-workspace is already open as the workspace.
Steps: (1) Open media/sample.png — media viewer shows it. (2) Open media/sample.pdf — embedded PDF viewer shows it. (3) Open diagramas/arquitetura/sketch.excalidraw — embedded Excalidraw editor opens it. (4) Adapted step: no .html in the starting tree, so create probe.html at workspace root via "New File", type a minimal heading, Ctrl+S, reopen it — editable source beside isolated live preview. (5) Variation: corrupt/unsupported binary notice — no such fixture file, report not present instead of inventing one; note disabled Edit/Preview tabs per format.
Expected result: Each type opens in its viewer (HTML via the probe file in step 4); Edit/Preview stay disabled where the format cannot edit.
Starting state: the workspace copy in Preconditions is open in the Markdraw (e2e) window, with empty app data; no file open.
Operator policy: follow the config policy — open/create/save inside the workspace copy only; anything the policy forbids is blocked: report it instead of doing it.
Report deviations from these steps, undocumented states, errors and message texts, and incoherences between this charter and the screen, naming the step or screen each belongs to. A hypothesis is not a defect until it is reproduced.
