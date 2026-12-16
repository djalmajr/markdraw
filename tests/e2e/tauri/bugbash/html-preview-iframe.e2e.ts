// Bugbash OM6+OM11 (open-media-and-diagram-files explore triage,
// 2026-12-16, phase 1 static): probe.html's Preview tab was
// completely empty and Edit & Preview showed source only — no
// rendered preview anywhere. Verdict: engine artifact (observation
// blindness) over an intended design. Desktop HTML preview is an
// isolated-origin iframe (HtmlPreview in
// packages/ui/src/components/html-preview.tsx, title "HTML
// preview", served from markdraw-preview://<token>), and the
// engine reader skips every IFRAME
// (tools/e2e-engine-tauri/src/reader.ts, SKIP table), so neither
// the rendered document nor the frame itself can appear in a
// semantic tree. The missing preview toolbar is by design: the
// pane hides the font/find toolbar for html files
// (packages/ui/src/components/pane-view.tsx, `!isHtml()` on the
// ContentToolbar). This draft proves the frame mounts (host-side
// src probe; the cross-origin document itself is unreadable from
// the host page) in both Preview and Edit & Preview. Needed
// engine change, for the engine batch: surface same-page IFRAMEs
// as nodes (at least title/src) instead of skipping them silently.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance
// is busy — phase 2 runs these drafts and adjusts locators/probes).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "../../../../tools/e2e-engine-tauri/src/index.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);
const SAMPLE = join(
  PROJECT_ROOT,
  "apps/desktop/e2e/fixtures/sample-workspace",
);

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "bugbash",
      `bd-om5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    );
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const FRAME_SRC_PROBE =
  `(() => { const f = document.querySelector('iframe.html-preview-frame'); return f ? (f.getAttribute('src') || '') : ''; })()`;

// The workspace-actions button sits in a hover-reveal wrapper
// (resting opacity 0, .workspace-root-actions in index.css); see
// openRowMenu above for why a locator cannot tap it.
async function openWorkspaceMenu(
  tauri: TauriFixtures["tauri"],
): Promise<void> {
  await tauri.evalJs(
    `(() => { const b = document.querySelector('.workspace-root-btn'); if (!(b instanceof HTMLElement)) throw new Error('workspace actions button not found'); b.focus(); const seq = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']; for (const t of seq) { const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent; b.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true })); } return 'opened'; })()`,
  );
}

describe("bugbash OM6+OM11 html preview frame", () => {
  test(
    "probe.html mounts its preview iframe in Preview and Edit & Preview",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openWorkspaceMenu(tauri);
      await expect(screen.getByRole("menuitem", /new file/i)).toBeVisible();
      await screen.getByRole("menuitem", /new file/i).tap();
      const input = screen.getByPlaceholder("name.md");
      await expect(input).toBeVisible();
      await input.fill("probe.html");
      await input.press("Enter");
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      // Unnamed CodeMirror textbox; phase 2 confirms its position.
      const editor = screen.getByRole("textbox").nth(1);
      await editor.fill("# Probe heading");

      // Preview alone: the (cross-origin) preview frame is mounted
      // for this file even though the reader cannot see into it.
      await screen.getByRole("tab", "Preview").tap();
      await expect
        .poll(async () => String(await tauri.evalJs(FRAME_SRC_PROBE)), {
          timeout: 20_000,
        })
        .toContain("probe.html");

      // Edit & Preview: source editor plus the same mounted frame.
      await screen.getByRole("tab", "Edit & Preview").tap();
      await expect(
        screen.getByRole("textbox").filter({ hasText: "Probe heading" }),
      ).toBeVisible();
      await expect
        .poll(async () => String(await tauri.evalJs(FRAME_SRC_PROBE)), {
          timeout: 20_000,
        })
        .toContain("probe.html");
    },
  );
});
