// MRK-236: what the conversation of the AI panel keeps and offers. A message
// shows its lines as typed; a reply that failed stays marked with its reason;
// the row of a file that the assistant created opens that file, or says that it
// is gone; the bar of an edit says how many messages it replaces.
// The replies come from the scripted mock (packages/ai/src/mock-provider.ts).
// Unit proof: packages/ui/src/components/ai-panel-conversation.vtest.tsx.
import { cpSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(
      PROJECT_ROOT,
      ".tmp",
      "mrk236",
      `conversation-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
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

/** The texts that `selector` draws inside the messages, lines included. */
async function drawn(tauri: Tauri, selector: string): Promise<string[]> {
  return JSON.parse(
    String(
      await tauri.evalJs(
        `(() => JSON.stringify(Array.from(document.querySelectorAll(${JSON.stringify(`.ai-messages-wrap ${selector}`)}), (el) => el.innerText.trim())))()`,
      ),
    ),
  ) as string[];
}
const BUBBLES = '[data-slot="bubble-content"]';
const FAILURES = ".ai-error";
const TITLES = `(() => JSON.stringify(Array.from(document.querySelectorAll('.preview-panel h1'), (el) => el.textContent.trim())))()`;

/** Sends `text` and waits for its reply to end: "Send" is back. */
async function send(screen: Screen, tauri: Tauri, text: string): Promise<void> {
  const before = (await drawn(tauri, BUBBLES)).length;
  const composer = screen.getByPlaceholder(/ask about|ask anything/i);
  await composer.fill(text);
  await composer.press("Enter");
  await expect.poll(async () => (await drawn(tauri, BUBBLES)).length).toBe(before + 1);
  await expect(screen.getByRole("button", "Send")).toBeVisible();
}

describe("MRK-236 the conversation", () => {
  test(
    "the typed lines and the failure of a reply stay after the next send and after reopening the chat",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      const failure = "Mock provider error (#mock-error)";
      await send(screen, tauri, "first line\nsecond line #mock-error");
      await expect.poll(() => drawn(tauri, FAILURES)).toEqual([failure]);
      expect(await drawn(tauri, BUBBLES)).toEqual(["first line\nsecond line #mock-error"]);

      await send(screen, tauri, "and now?");
      expect(await drawn(tauri, FAILURES)).toEqual([failure]);

      await screen.getByRole("button", { name: "Close" }).last().tap();
      await expect.poll(() => drawn(tauri, BUBBLES)).toEqual([]);
      await screen.getByRole("button", "Chat history").tap();
      await screen.getByText(/^first line second line/).last().tap();
      await expect
        .poll(() => drawn(tauri, BUBBLES))
        .toEqual(["first line\nsecond line #mock-error", "and now?"]);
      expect(await drawn(tauri, FAILURES)).toEqual([failure]);
      await expect(screen.getByText("Response failed.")).toBeVisible();
    },
  );

  test(
    "the row of a created file opens that file by mouse and by keyboard, and says when it is gone",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const create = (path: string, title: string) =>
        `#mock-tool app__create_file ${JSON.stringify({ path, content: `# ${title}\n` })}`;
      await send(screen, tauri, `${create("one/plan.md", "Plan one")} ${create("two/plan.md", "Plan two")}`);
      const row = (path: string) => screen.getByRole("button", `Open ${path} (Added)`);
      const titles = async () => JSON.parse(String(await tauri.evalJs(TITLES))) as string[];

      await row("two/plan.md").tap();
      await expect.poll(titles).toEqual(["Plan two"]);
      await row("one/plan.md").press("Enter");
      await expect.poll(titles).toEqual(["Plan one"]);

      rmSync(join(wsRoot, "two", "plan.md"));
      await row("two/plan.md").tap();
      // The live region that announces the toast has the same text: the
      // visible one is the first.
      await expect(screen.getByText("This file is no longer there.").first()).toBeVisible();
      expect(await titles()).toEqual(["Plan one"]);
    },
  );

  test(
    "the row of a file whose folder was closed says so, and opens no folder",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      // The panel leaves the screen with the last folder, so a second one stays.
      const other = `${wsRoot}-other`;
      cpSync(SAMPLE, other, { recursive: true });
      try {
        const create = `#mock-tool app__create_file ${JSON.stringify({ path: "plan.md", content: "# Plan\n" })}`;
        await send(screen, tauri, create);
        await tauri.evalJs(`(async () => { await window.__DEV__.openFolder(${JSON.stringify(other)}); return 'opened'; })()`);
        const folders = async () =>
          JSON.parse(
            String(
              await tauri.evalJs(
                "(() => JSON.stringify(Array.from(document.querySelectorAll('.workspace-root-name'), (el) => el.textContent.trim())))()",
              ),
            ),
          ) as string[];
        await expect.poll(folders).toEqual([basename(wsRoot), basename(other)]);

        // The menu of the first folder, as a person closes it.
        await tauri.evalJs(
          `(() => { const b = document.querySelector('.workspace-root-actions button'); if (!(b instanceof HTMLElement)) throw new Error('folder menu button not found'); b.click(); return 'opened'; })()`,
        );
        await screen.getByRole("menuitem", "Close Workspace").tap();
        await expect.poll(folders).toEqual([basename(other)]);

        await screen.getByRole("button", "Open plan.md (Added)").tap();
        await expect(screen.getByText("The folder of this file is closed.").first()).toBeVisible();
        expect(await settled(async () => (await folders()).join())).toBe(basename(other));
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    },
  );

  test(
    "the bar of an edit says how many messages it replaces",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await send(screen, tauri, "one");
      await send(screen, tauri, "two");
      const edit = screen.getByRole("button", "Edit and resend");
      await edit.first().tap();
      await expect(screen.getByText("3 messages after it will be replaced")).toBeVisible();
      await edit.last().tap();
      await expect(screen.getByText("1 message after it will be replaced")).toBeVisible();
    },
  );
});
