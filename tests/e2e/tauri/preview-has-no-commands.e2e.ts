// MRK-315: the page in the preview of an `.html` file is not the app. It gets an
// answer from no command, and keeps what a page has: its files, its scripts and
// its storage. MRK-290: the window stays in the app, whatever asks for another
// address. The page below only writes what it got, and no address leaves this
// computer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "preview-has-no-commands");

const COMMANDS = [
  ["window_is_maximized", {}],
  ["plugin:app|version", {}],
  ["plugin:event|emit", { event: "mrk315", payload: 1 }],
] as const;

/** Runs in a page: which of the commands gave it an answer. */
const ASK = `async () => {
  const answered = [];
  for (const [command, body] of ${JSON.stringify(COMMANDS)}) {
    const call = window.__TAURI_INTERNALS__?.invoke(command, body) ?? Promise.reject();
    const late = new Promise((_, reject) => setTimeout(reject, 3000));
    await Promise.race([call, late]).then(() => answered.push(command), () => {});
  }
  return answered;
}`;

const PAGE = `<!doctype html><title>From outside</title><h1>From outside</h1>
<script type="module">
import { word } from "./word.js";
localStorage.setItem("mrk315", "kept");
const text = await (await fetch("./word.txt")).text();
const answered = await (${ASK})();
parent.postMessage({ mrk315: { answered, word, text, stored: localStorage.getItem("mrk315") } }, "*");
</script>`;

const test = base.extend<{ wsRoot: string; site: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "outside.html"), PAGE);
      writeFileSync(join(root, "word.js"), `export const word = "module";`);
      writeFileSync(join(root, "word.txt"), "file");
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("outside.html")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  site: async ({}, use) => {
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end("<title>site</title>");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  },
});

describe("the page of the preview is not the app (MRK-315)", () => {
  test(
    "open-media-and-diagram-files: it gets an answer from no command, and works as a page",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await tauri.evalJs(`(() => {
        window.mrk315 = null;
        window.addEventListener("message", (event) => { if (event.data?.mrk315) window.mrk315 = event.data.mrk315; });
        return "ready";
      })()`);
      await screen.getByRole("navigation").getByText("outside.html").doubleTap();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await screen.getByRole("tab", "Preview").tap();
      await expect
        .poll(async () => JSON.parse(String(await tauri.evalJs("(() => JSON.stringify(window.mrk315))()"))), { timeout: 30_000 })
        .toEqual({ answered: [], word: "module", text: "file", stored: "kept" });
      // The same question from the page of the app.
      const answered = JSON.parse(String(await tauri.evalJs(`(async () => JSON.stringify(await (${ASK})()))()`)));
      expect(answered).toEqual(COMMANDS.map(([command]) => command));
    },
  );

  test(
    "preview-modes-and-find: the window stays in the app when its page asks for another address",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot, site }) => {
      void wsRoot;
      const where = async () => String(await tauri.evalJs("(() => `${window.mrk290} ${location.href}`)()"));
      await tauri.evalJs(`(() => { window.mrk290 = "same page"; return "ready"; })()`);
      const before = await where();
      expect(before).toContain("same page");
      for (const address of [site, "file:///"]) {
        await tauri.evalJs(`(() => { setTimeout(() => { location.href = ${JSON.stringify(address)}; }, 0); return "asked"; })()`);
        expect(await settled(where)).toBe(before);
      }
      await expect(screen.getByRole("navigation").getByText("outside.html")).toBeVisible();
    },
  );
});
