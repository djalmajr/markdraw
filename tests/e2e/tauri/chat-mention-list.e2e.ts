// C2 (MRK-127): the `@` list shows up to 50 files, scrolls inside itself,
// keeps the keyboard row in view, and says how many are behind the cap.
// The cap, the order and the overflow line are unit-proved in
// packages/ui/src/components/ai-panel.vtest.tsx; this file proves the part
// happy-dom cannot: real layout — the active row stays inside the visible
// list while it scrolls, and focus never leaves the composer.
// Locators are scoped to the chat panel (`.ai-panel .ai-mention-list`).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "chat-mention-list");

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    for (let i = 0; i < 55; i += 1) {
      writeFileSync(join(root, `note-${String(i).padStart(2, "0")}.md`), `# Note ${i}\n`);
    }
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "inner.md"), "# Inner\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const composer = (screen: Screen) => screen.getByPlaceholder(/ask about|ask anything/i);

interface MentionListState {
  rows: string[];
  more: string | null;
  active: string | null;
  activeInView: boolean;
  scrollTop: number;
  focused: boolean;
}

/** The mention list as the screen shows it: rows, the overflow line, and
 *  whether the keyboard row is inside the list's visible box. */
async function mentionList(tauri: Tauri): Promise<MentionListState> {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const list = document.querySelector('.ai-panel .ai-mention-list');
        if (!list) return JSON.stringify({ rows: [], more: null, active: null, activeInView: false, scrollTop: 0, focused: false });
        const active = list.querySelector('.ai-mention-item-active');
        const lr = list.getBoundingClientRect();
        const ar = active?.getBoundingClientRect();
        return JSON.stringify({
          rows: Array.from(list.querySelectorAll('.ai-mention-item .ai-mention-name'), (el) => el.textContent),
          more: list.querySelector('.ai-mention-more')?.textContent ?? null,
          active: active?.querySelector('.ai-mention-name')?.textContent ?? null,
          activeInView: !!ar && ar.top >= lr.top - 1 && ar.bottom <= lr.bottom + 1,
          scrollTop: list.scrollTop,
          focused: document.activeElement?.classList.contains('ai-composer-input') ?? false,
        });
      })()`),
    ),
  ) as MentionListState;
}

describe("the @ list with more than 50 files (C2)", () => {
  test(
    "shows 50 rows, says 5 more, and keeps the keyboard row in view",
    { platforms: ["tauri"] },
    async ({ screen, tauri, root }) => {
      void root;
      await composer(screen).fill("@note");
      await expect
        .poll(async () => (await mentionList(tauri)).rows, { timeout: 10_000 })
        .toHaveLength(50);
      const before = await mentionList(tauri);
      expect(before.rows[0]).toBe("note-00.md");
      expect(before.rows.at(-1)).toBe("note-49.md");
      expect(before.more).toBe("5 more. Type to narrow the list.");
      expect(before.focused).toBe(true);

      // Twenty rows down: the list must scroll so the active row stays in
      // its visible box, with the composer still focused.
      for (let i = 0; i < 20; i += 1) await composer(screen).press("ArrowDown");
      await expect
        .poll(async () => (await mentionList(tauri)).active, { timeout: 10_000 })
        .toBe("note-20.md");
      const after = await mentionList(tauri);
      expect(after.activeInView).toBe(true);
      expect(after.scrollTop).toBeGreaterThan(0);
      expect(after.focused).toBe(true);

      // Enter picks the row the keyboard is on.
      await composer(screen).press("Enter");
      await expect
        .poll(async () => String(await tauri.evalJs(`document.querySelector('.ai-composer-input')?.value ?? ''`)), {
          timeout: 10_000,
        })
        .toContain("@note-20.md");
    },
  );
});
