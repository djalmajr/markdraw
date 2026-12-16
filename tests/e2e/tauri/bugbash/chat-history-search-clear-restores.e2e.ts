// Bugbash AE15/AE16 (ai-empty-states explore triage, 2026-12-16,
// phase 1 static): in Chat history, after searching a no-match
// query ("new") and clearing the field again, the list stayed
// empty; closing and reopening the popover brought the field
// back holding "new" with the list still empty. Verdict: engine
// artifact, ALREADY FIXED in the baseline engine. The search
// input is controlled by the query signal (value={query()},
// onInput setQuery — packages/ui/src/components/
// chat-history-menu.tsx:133), so a field that READS empty in the
// DOM while the list stays filtered means the clear never
// reached the app's signal: the old engine's fill("") cleared
// via the native setter with no `input` event (the same cause
// as AE2/AT8, Send staying enabled — send-after-clear.e2e.ts).
// The baseline engine announces a landed clear with an `input`
// event (MIGRATION.md, synthetic-input paragraph), so these
// plain cases pin the now-correct behaviour and must pass; the
// no-match empty TEXT itself is the separate app defect AT11
// (chat-history-search.e2e.ts), not asserted here.
// NOT YET RUN ON THE APP (phase 1 static triage; the app instance is
// busy — phase 2 runs these drafts and adjusts locators).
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
      `tg-ae15-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

const READ_HISTORY_ROWS =
  `(() => { const list = document.querySelector('.rp-history-list'); return list ? String(list.querySelectorAll('.rp-history-row').length) : ''; })()`;

describe("bugbash AE15/AE16 Chat history search clear (engine-fixed pin)", () => {
  test(
    "clearing a no-match search brings the chat rows back",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("button", /chat history/i).tap();
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .not.toBe("0");

      const search = screen.getByPlaceholder("Search chats…");
      await search.fill("zzqx-no-such-chat");
      await expect(search).toHaveValue("zzqx-no-such-chat");
      // Intermediate discriminating setup: the no-match query
      // really did filter the rows out before the clear (else
      // the final assertion would pass in both regimes).
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .toBe("0");

      // The engine's clear now announces an `input` event, so the
      // query signal empties and the grouped list re-renders.
      await search.fill("");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .not.toBe("0");
    },
  );

  test(
    "after clearing, closing and reopening Chat history shows the rows and an empty search field",
    { platforms: ["tauri"], tags: ["bugbash"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const trigger = screen.getByRole("button", /chat history/i);
      await trigger.tap();
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .not.toBe("0");

      const search = screen.getByPlaceholder("Search chats…");
      await search.fill("zzqx-no-such-chat");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .toBe("0");
      await search.fill("");

      await trigger.tap();
      await expect(search).toBeHidden();
      await trigger.tap();

      await expect(screen.getByPlaceholder("Search chats…")).toHaveValue("");
      await expect
        .poll(async () => String(await tauri.evalJs(READ_HISTORY_ROWS)), {
          timeout: 10_000,
        })
        .not.toBe("0");
    },
  );
});
