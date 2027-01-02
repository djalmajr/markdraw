// MRK-264 part 2: chats live in files. A chat made, then a restart (page
// reload), is there with its text; and more than 50 chats keep the oldest
// one — the app never deletes a chat by itself.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    const root = join(PROJECT_ROOT, ".tmp", "chat-files", `restart-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    cpSync(SAMPLE, root, { recursive: true });
    try {
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(root)}); return 'opened'; })()`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const composer = (screen: Screen) => screen.getByPlaceholder(/ask about|ask anything/i);

async function send(screen: Screen, text: string): Promise<void> {
  const field = composer(screen);
  await field.fill(text);
  await field.press("Enter");
  await expect(screen.getByRole("button", "Send")).toBeVisible();
}

const chatTabs = (tauri: Tauri) =>
  tauri.evalJs(`document.querySelectorAll('[data-rp-tab^="chat:"]').length`) as Promise<number>;

async function reload(tauri: Tauri): Promise<void> {
  await tauri.evalJs(`window.__chatFilesReloaded = true; setTimeout(() => location.reload(), 0); 'reloading'`);
  await expect
    .poll(
      async () => {
        try {
          return await tauri.evalJs(`String(window.__chatFilesReloaded !== true && typeof window.__DEV__ === 'object')`);
        } catch {
          return "loading";
        }
      },
      { timeout: 20_000 },
    )
    .toBe("true");
}

async function clickChatTab(tauri: Tauri, index: number): Promise<void> {
  await tauri.evalJs(
    `(() => { const tab = document.querySelectorAll('[data-rp-tab^="chat:"]')[${index}]; if (!(tab instanceof HTMLElement)) throw new Error('chat tab not found'); tab.click(); return 'shown'; })()`,
  );
}

const messages = (tauri: Tauri) =>
  tauri.evalJs("(() => document.querySelector('.ai-messages-wrap')?.innerText ?? '')()") as Promise<string>;

/** The chats that are in the storage of the page, where older versions had them. */
const inPage = (tauri: Tauri) =>
  tauri.evalJs("JSON.stringify(Object.keys(localStorage).filter((key) => key.startsWith('markdraw-ai-chat')))") as Promise<string>;

describe("MRK-264 chats in files", () => {
  test("a chat made before a restart is there with its text", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    await send(screen, "chat-files-restart-marker");
    await expect.poll(() => messages(tauri)).toContain("chat-files-restart-marker");
    await reload(tauri);
    await expect.poll(() => chatTabs(tauri), { timeout: 20_000 }).toBe(1);
    await expect.poll(() => messages(tauri), { timeout: 20_000 }).toContain("chat-files-restart-marker");
    expect(await inPage(tauri)).toBe("[]");
  });

  test("more than 50 chats keep the oldest one", { platforms: ["tauri"] }, async ({ screen, tauri, wsRoot }) => {
    void wsRoot;
    await send(screen, "oldest-chat-marker");
    await expect.poll(() => messages(tauri)).toContain("oldest-chat-marker");
    for (let i = 0; i < 50; i++) {
      await screen.getByRole("button", "New chat").tap();
    }
    await expect.poll(() => chatTabs(tauri), { timeout: 20_000 }).toBe(51);
    await reload(tauri);
    await expect.poll(() => chatTabs(tauri), { timeout: 20_000 }).toBe(51);
    await clickChatTab(tauri, 0);
    await expect.poll(() => messages(tauri), { timeout: 20_000 }).toContain("oldest-chat-marker");
  });

  test("the chats of an older version go to files, with their names and pins", { platforms: ["tauri"] }, async ({ tauri, wsRoot }) => {
    void wsRoot;
    const older = {
      "markdraw-ai-chat-sessions": {
        sessions: ["a", "b"].map((id) => ({
          id: `chat-older-${id}`, title: `Older ${id}`, createdAt: 1, lastActiveAt: 2, isArchived: false, isOpen: true, isPinned: id === "b",
        })),
        activeId: "chat-older-a",
      },
      "markdraw-ai-chat-msgs-chat-older-a": [{ role: "user", content: "older-text-a" }],
      "markdraw-ai-chat-msgs-chat-older-b": [{ role: "user", content: "older-text-b" }],
    };
    await tauri.evalJs(
      `(() => { for (const [key, value] of Object.entries(${JSON.stringify(older)})) localStorage.setItem(key, JSON.stringify(value)); return 'set'; })()`,
    );
    await reload(tauri);
    // With the chat that was on the screen: nothing of the two places is left out.
    await expect.poll(() => chatTabs(tauri), { timeout: 20_000 }).toBe(3);
    await expect.poll(() => inPage(tauri), { timeout: 20_000 }).toBe("[]");
    expect(JSON.parse((await tauri.invoke("chats_read", { name: "chat-older-b" })) as string)).toEqual(older["markdraw-ai-chat-msgs-chat-older-b"]);
    const index = JSON.parse((await tauri.invoke("chats_read", { name: "index" })) as string) as { sessions: { title: string; isPinned?: boolean }[] };
    expect(index.sessions.filter((m) => m.title.startsWith("Older")).map((m) => [m.title, m.isPinned === true])).toEqual([["Older a", false], ["Older b", true]]);
    await reload(tauri);
    await expect.poll(() => chatTabs(tauri), { timeout: 20_000 }).toBe(3);
    for (const id of ["a", "b"]) {
      await tauri.evalJs(
        `(() => { const tab = document.querySelector('[data-rp-tab="chat:chat-older-${id}"]'); if (!(tab instanceof HTMLElement)) throw new Error('chat tab not found'); tab.click(); return 'shown'; })()`,
      );
      await expect.poll(() => messages(tauri), { timeout: 20_000 }).toContain(`older-text-${id}`);
    }
  });
});
