// MRK-315: the page in the preview of an `.html` file is not the app. It gets an
// answer from no command, and keeps what a page has: its files, its scripts and
// its storage. MRK-317: the files outside its folder are for the app. MRK-319: each
// folder has an address and a storage of its own. MRK-290: the window stays in the
// app, whatever asks for another address. The pages below only write what they got,
// and no address leaves this computer.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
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

/** Runs in the page of the app: the key that its own requests carry. */
const KEY = `async () => {
  const send = window.fetch;
  try {
    return await new Promise((done) => {
      window.fetch = (address, request) => {
        const key = new Headers(request?.headers).get("Tauri-Invoke-Key");
        if (key) done(key);
        return send(address, request);
      };
      void window.__TAURI_INTERNALS__.invoke("plugin:app|version");
    });
  } finally {
    window.fetch = send;
  }
}`;

/** Runs in a page: what the address of the commands says to it. A frame has no
 *  __TAURI_INTERNALS__ on Linux and macOS, so there only this one asks. The test
 *  gives it the key of the app: then only the address of the page can refuse. */
const ASK_BY_ADDRESS = `async (key) => {
  const address = navigator.platform.startsWith("Win") ? "http://ipc.localhost/" : "ipc://localhost/";
  const headers = { "Content-Type": "application/json", "Tauri-Callback": "1", "Tauri-Error": "2", "Tauri-Invoke-Key": key };
  const said = [];
  for (const [command, body] of ${JSON.stringify(COMMANDS)}) {
    const request = { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) };
    said.push(await fetch(address + encodeURIComponent(command), request).then((r) => r.headers.get("Tauri-Response"), String));
  }
  return said;
}`;

const PAGE = `<!doctype html><title>From outside</title><h1>From outside</h1>
<script type="module">
import { word } from "./word.js";
localStorage.setItem("mrk315", "kept");
const text = await (await fetch("./word.txt")).text();
const answered = await (${ASK})();
const outside = await (await fetch("./outside.txt")).text();
const read = await fetch(outside).then((r) => r.text(), () => "refused");
const key = new Promise((done) => addEventListener("message", (event) => done(event.data.key), { once: true }));
parent.postMessage({ mrk315: "ready" }, "*");
const byAddress = await (${ASK_BY_ADDRESS})(await key);
parent.postMessage({ mrk315: { answered, byAddress, read, word, text, stored: localStorage.getItem("mrk315") } }, "*");
</script>`;

/** A page of two folders: `other.json` has the name and the address of the other one. */
const PAGE_OF_A_FOLDER = `<!doctype html><title>Page of a folder</title><script type="module">
const get = (address) => fetch(address).then((r) => (r.ok ? r.text() : "nothing"), () => "nothing");
const { own, name, token, origin } = await (await fetch("./other.json")).json();
const places = ["./NAME", "/TOKEN/NAME", "/NAME?am-token=TOKEN", "/?am-token=TOKEN&am-entry=NAME", origin + "/NAME"];
const others = await Promise.all(places.map((place) => get(place.replace("NAME", name).replace("TOKEN", token))));
const before = localStorage.getItem("mrk319");
localStorage.setItem("mrk319", own);
parent.postMessage({ mrk319: { own: await get("./" + own), others, before } }, "*");
</script>`;

const test = base.extend<{ wsRoot: string; outside: string; site: string }>({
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
  /** A file outside the folder. Not under `.tmp`: in a hidden folder it has no address. */
  outside: async ({}, use) => {
    const folder = mkdtempSync(join(tmpdir(), "markdraw-outside-"));
    try {
      writeFileSync(join(folder, "page.pdf"), "%PDF-1.7 outside");
      await use(join(folder, "page.pdf"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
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
    async ({ screen, tauri, wsRoot, outside }) => {
      const ofApp = async (script: string) => JSON.parse(String(await tauri.evalJs(`(async () => JSON.stringify(${script}))()`)));
      const address = await ofApp(
        `window.__TAURI_INTERNALS__.convertFileSrc(${JSON.stringify(outside)}, navigator.platform.startsWith("Win") ? "asset.page" : "asset")`,
      );
      writeFileSync(join(wsRoot, "outside.txt"), address);
      // The app itself reads only from an open folder (MRK-358): the page of the
      // other one is refused also then.
      await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(dirname(outside))}); 'opened'`);
      const key = await ofApp(`await (${KEY})()`);
      await tauri.evalJs(`(() => {
        window.mrk315 = null;
        window.addEventListener("message", (event) => {
          if (event.data?.mrk315 === "ready") event.source.postMessage({ key: ${JSON.stringify(key)} }, "*");
          else if (event.data?.mrk315) window.mrk315 = event.data.mrk315;
        });
        return "ready";
      })()`);
      await screen.getByRole("navigation").getByText("outside.html").doubleTap();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await screen.getByRole("tab", "Preview").tap();
      await expect
        .poll(async () => JSON.parse(String(await tauri.evalJs("(() => JSON.stringify(window.mrk315))()"))), { timeout: 30_000 })
        .toEqual({
          answered: [],
          byAddress: COMMANDS.map(() => "error"),
          read: "refused",
          word: "module",
          text: "file",
          stored: "kept",
        });
      // The same questions from the page of the app.
      expect(await ofApp(`await (${ASK})()`)).toEqual(COMMANDS.map(([command]) => command));
      expect(await ofApp(`await (${ASK_BY_ADDRESS})(${JSON.stringify(key)})`)).toEqual(COMMANDS.map(() => "ok"));
      expect(await ofApp(`await (await fetch(${JSON.stringify(address)})).text()`)).toBe("%PDF-1.7 outside");
    },
  );

  test(
    "open-media-and-diagram-files: a link of it opens nothing before a yes, and the whole site can be read",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await screen.getByRole("navigation").getByText("outside.html").doubleTap();
      await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
      await screen.getByRole("tab", "Preview").tap();
      const site = `accounts.example.com.${"a".repeat(60)}.${"b".repeat(60)}.site.test`;
      // As the page tells it. The test never says yes: that would open a browser.
      const ask = `(() => {
        const page = document.querySelector("iframe.html-preview-frame");
        if (!page) return "no page";
        Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
        const data = { type: "markdraw-open-link", url: ${JSON.stringify(`https://${site}/${"c".repeat(300)}`)} };
        window.dispatchEvent(new MessageEvent("message", { data, origin: page.src.split("/").slice(0, 3).join("/") }));
        delete navigator.userActivation;
        return "asked";
      })()`;
      await expect.poll(async () => String(await tauri.evalJs(ask))).toBe("asked");
      const notice = `(() => {
        const text = document.querySelector('[data-slot="toast-description"]');
        const box = text?.closest('[data-slot="toast"]').getBoundingClientRect();
        if (!box) return "no notice";
        const range = document.createRange();
        range.setStart(text.firstChild, 0);
        range.setEnd(text.firstChild, ${site.length});
        const rects = [...range.getClientRects()];
        const isInside = rects.every((r) => r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom);
        return JSON.stringify({ first: text.innerText.split("\\n")[0], isInside, box: box.bottom <= innerHeight && box.top >= 0 });
      })()`;
      await expect
        .poll(async () => String(await tauri.evalJs(notice)))
        .toBe(JSON.stringify({ first: site, isInside: true, box: true }));
    },
  );

  test(
    "open-media-and-diagram-files: the pages of two folders share no file and no storage",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      const second = mkdtempSync(join(TMP_BASE, "second-"));
      try {
        const open = async (page: string) => {
          await tauri.evalJs(`(() => { window.mrk319 = null; return "ready"; })()`);
          await screen.getByRole("navigation").getByText(page).doubleTap();
          // The tab in front is the one that can be closed.
          await expect(fileTabs(screen, page)).toBeVisible();
          await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
          await screen.getByRole("tab", "Preview").tap();
        };
        const said = async () => JSON.parse(String(await tauri.evalJs("(() => JSON.stringify(window.mrk319))()")));
        const nothing = Array.from({ length: 5 }, () => "nothing");
        await tauri.evalJs(`(() => {
          window.addEventListener("message", (event) => { if (event.data?.mrk319) window.mrk319 = event.data.mrk319; });
          return "ready";
        })()`);

        writeFileSync(join(wsRoot, "first.html"), PAGE_OF_A_FOLDER);
        writeFileSync(join(wsRoot, "first.txt"), "first.txt");
        writeFileSync(join(wsRoot, "other.json"), JSON.stringify({ own: "first.txt", name: "second.txt", token: "r1", origin: "" }));
        await expect(screen.getByRole("navigation").getByText("first.html")).toBeVisible();
        await open("first.html");
        await expect.poll(said, { timeout: 30_000 }).toEqual({ own: "first.txt", others: nothing, before: null });

        const address = new URL(String(await tauri.evalJs(`(() => document.querySelector("iframe.html-preview-frame").src)()`)));
        const token = address.hostname.replace(/^markdraw-preview\./, "").replace(/\.preview\.localhost$/, "");
        // The same one when the app opens again: it comes from a key that the app keeps.
        const settings = String(
          await tauri.evalJs(`(() => window.__TAURI_INTERNALS__.invoke("plugin:path|resolve_directory", { directory: 13, path: "" }))()`),
        );
        const folder = (process.platform === "win32" ? "\\\\?\\" : "") + realpathSync.native(wsRoot);
        const kept = createHash("sha256").update(readFileSync(join(settings, "preview-key"))).update(folder).digest("hex");
        expect(token).toBe(kept.slice(0, 32));
        const other = { own: "second.txt", name: "first.txt", token, origin: `${address.protocol}//${address.host}` };
        writeFileSync(join(second, "second.html"), PAGE_OF_A_FOLDER);
        writeFileSync(join(second, "second.txt"), "second.txt");
        writeFileSync(join(second, "other.json"), JSON.stringify(other));
        await tauri.evalJs(`await window.__DEV__.openFolder(${JSON.stringify(second)}); 'opened'`);
        await expect(screen.getByRole("navigation").getByText("second.html")).toBeVisible();
        await open("second.html");
        await expect.poll(said, { timeout: 30_000 }).toEqual({ own: "second.txt", others: nothing, before: null });
        // The first one still has its own.
        await open("first.html");
        await expect.poll(said, { timeout: 30_000 }).toEqual({ own: "first.txt", others: nothing, before: "first.txt" });
      } finally {
        rmSync(second, { recursive: true, force: true });
      }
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
