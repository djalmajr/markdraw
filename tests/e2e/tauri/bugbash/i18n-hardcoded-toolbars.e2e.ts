// Bugbash OS2/OS3/OS8/OS9/OS13/OS15/OS16/OS17/OS18/OS20
// (open-settings-and-switch-theme explore triage, 2026-12-16,
// phase 1 static): toolbars, palette chrome, status bar and
// shortcut-group headings stayed English in the Portuguese
// (and Spanish) UI. Verdict: app defect (hardcoded English or
// unlocalized group names), one class with per-surface sites:
// preview toolbar aria-labels are literals (packages/ui/src/
// components/content-toolbar.tsx: "Auto-refresh", "Wrap wide
// tables", "Find in preview", font-size/family labels; the
// "Properties" frontmatter title in frontmatter-panel.tsx),
// editor toolbar labels are literals (editor-toolbar.tsx:
// "Find in editor", "Show line numbers", "Sync scroll", …),
// the status bar composed "{n} words" literally (OS15, fixed by
// MRK-139: app-shell.tsx status-words reads the catalog, and the
// case asserts the Portuguese word; its reading time is NOT
// asserted — formatReadingTime in
// packages/core/src/reading-metrics.ts returns "N min", the
// language-agnostic abbreviation valid in pt/es, review F4),
// the Suggestions group falls back to the literal "Suggestions"
// (ai-elements/suggestion.tsx; AiPanel passes no localized
// label), palette command titles "Refresh Workspace" / "Find
// in Files…" are literal registrations (apps/desktop/src/
// app.tsx) while neighbours use m.command_*(), palette rows
// render command.group raw (command-palette.tsx) and its
// empty states are literal props ("No matching command"),
// and Keybindings group headings render the raw English group
// names (settings-dialog.tsx KeybindingsSection) although
// ShortcutsHelp already maps them through GROUP_TITLE_KEYS.
// Fixed by MRK-93: the texts come from packages/i18n/messages.
// Each case waits for the Portuguese text and then pins that the
// English one is gone
// after switching to Portuguese (Brazil) — OS9/OS16 are the same
// preview surface in Spanish/Portuguese, OS8/OS17 the same
// Suggestions group.
// Not defects in this batch (no drafts): OS4 font-family
// option names are CSS generic-family display names
// (packages/core/src/font-prefs.ts), OS12 "Skills" is the
// pt-BR/es catalog value itself, OS14 "Menu" is the pt-BR
// value of toolbar_menu (toolbar.tsx uses the key).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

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
      `tf-os16-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

type Screen = {
  getByText: (t: string) => { press: (k: string) => Promise<void> };
  getByPlaceholder: (t: string) => { fill: (v: string) => Promise<void> };
  getByRole: (role: string, name?: unknown) => {
    tap: () => Promise<void>;
    fill: (v: string) => Promise<void>;
    press: (k: string) => Promise<void>;
    getByText: (t: string) => {
      tap: () => Promise<void>;
      press: (k: string) => Promise<void>;
    };
  };
};
type Tauri = { evalJs: (s: string) => Promise<unknown> };

async function switchToPortuguese(screen: Screen): Promise<void> {
  await screen.getByRole("navigation").getByText("notes.md").press("Control+Shift+p");
  await screen.getByPlaceholder("Type a command…").fill("Language");
  await screen.getByRole("option", /Language: Portuguese \(Brazil\)/).tap();
}

const BUTTON_LABELS =
  `(() => Array.prototype.map.call(document.querySelectorAll('button'), (b) => b.getAttribute('aria-label') || '').join('|'))()`;

function buttonLabels(tauri: Tauri): Promise<string> {
  return tauri.evalJs(BUTTON_LABELS) as Promise<string>;
}

describe("bugbash OS hardcoded toolbar/palette/status labels", () => {
  test(
    "preview toolbar labels are not the English literals in Portuguese (OS9/OS16)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("guide.adoc").tap();
      await switchToPortuguese(screen as never);
      await expect
        .poll(async () => (await buttonLabels(tauri as never)).split("|"), { timeout: 10_000 })
        .toEqual(
          expect.arrayContaining(["Recarregar quando o arquivo mudar no disco", "Quebrar tabelas largas", "Buscar na visualização"]),
        );
      const labels = String(await buttonLabels(tauri as never));
      for (const en of ["Reload when the file changes on disk", "Wrap wide tables", "Find in preview"]) {
        expect(labels.split("|")).not.toContain(en);
      }
    },
  );

  test(
    "editor toolbar labels are not the English literals in Portuguese (OS18)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("notes.md").tap();
      // Mode tabs stay disabled while the file converts; poll until enabled.
      await expect(screen.getByRole("tab", "Edit")).toBeEnabled();
      await screen.getByRole("tab", "Edit").tap();
      await switchToPortuguese(screen as never);
      await expect(screen.getByRole("button", "Buscar no editor")).toBeVisible();
      await expect(screen.getByRole("button", "Find in editor")).toHaveCount(0);
    },
  );

  test(
    "status bar word count is rendered in Portuguese (OS15)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const wordCount = async () =>
        String(
          await tauri.evalJs(
            `(() => { const el = document.querySelector('.status-bar .status-words'); return el ? el.textContent.trim() : ''; })()`,
          ),
        );
      await screen.getByRole("navigation").getByText("guide.adoc").tap();
      // The count is on screen in English before the switch, so the
      // Portuguese label below is the same counter, relabelled.
      await expect
        .poll(wordCount, { timeout: 10_000 })
        .toMatch(/^[\d.,]+ words$/);
      await switchToPortuguese(screen as never);
      // The Portuguese word is asserted, not only the absence of
      // "words": an empty status bar would pass that. "N min" from
      // formatReadingTime is the same abbreviation in en/pt/es and
      // is not asserted (review F4).
      await expect
        .poll(wordCount, { timeout: 10_000 })
        .toMatch(/^[\d.,]+ palavras$/);
    },
  );

  test(
    "chat suggestions group is not named 'Suggestions' in Portuguese (OS8/OS17)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      await expect(screen.getByRole("group", "Sugestões")).toBeVisible();
      await expect(screen.getByRole("group", "Suggestions")).toHaveCount(0);
    },
  );

  test(
    "palette workspace commands and category tags are not English in Portuguese (OS2/OS3)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      await screen.getByRole("navigation").getByText("notes.md").press("Control+Shift+p");
      // The palette comes back with the last search ("Language").
      await screen.getByPlaceholder("Digite um comando…").fill("");
      await expect(screen.getByRole("option", /Buscar nos arquivos…/)).toHaveCount(1);
      await expect(screen.getByRole("option", /Atualizar workspace/)).toHaveCount(1);
      await expect(screen.getByRole("option", /Find in Files…/)).toHaveCount(0);
      await expect(screen.getByRole("option", /Refresh Workspace/)).toHaveCount(0);
      const tags = String(
        await tauri.evalJs(
          `(() => Array.prototype.map.call(document.querySelectorAll('.quick-open-row-root'), (el) => (el.textContent || '').trim()).join('|'))()`,
        ),
      );
      for (const pt of ["Arquivo", "Visualização", "Tema", "Idioma", "Workspace", "Ajuda"]) {
        expect(tags.split("|")).toContain(pt);
      }
      // "Workspace" is also the word of the Portuguese messages.
      for (const en of ["File", "View", "Theme", "Language", "Help"]) {
        expect(tags.split("|")).not.toContain(en);
      }
    },
  );

  test(
    "palette empty state is not 'No matching command' in Portuguese (OS20)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      await screen.getByRole("navigation").getByText("notes.md").press("Control+Shift+p");
      await screen.getByPlaceholder("Digite um comando…").fill("zzzqx");
      await expect(screen.getByText("Nenhum comando correspondente")).toBeVisible();
      await expect(screen.getByText("No matching command")).toHaveCount(0);
    },
  );

  test(
    "keybindings group headings are not the English group names in Portuguese (OS13)",
    {
      platforms: ["tauri"],
      tags: ["bugbash"],
    },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await switchToPortuguese(screen as never);
      await screen.getByRole("navigation").getByText("notes.md").press("Control+,");
      await screen.getByRole("tab", /atalhos/i).tap();
      const headings = String(
        await tauri.evalJs(
          `(() => Array.prototype.map.call(document.querySelectorAll('.settings-kb-group-title'), (el) => (el.textContent || '').trim()).join('|'))()`,
        ),
      );
      for (const pt of ["Abas", "Navegação", "Ajuda"]) {
        expect(headings.split("|")).toContain(pt);
      }
      for (const en of ["Tabs", "Navigation", "Help"]) {
        expect(headings.split("|")).not.toContain(en);
      }
    },
  );
});
