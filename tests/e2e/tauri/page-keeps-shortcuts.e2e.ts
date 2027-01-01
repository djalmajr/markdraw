// MRK-393: the shortcuts of the app with the focus in the page of an `.html`. The
// page is a frame of another origin and the key stays in it: the app only hears it
// because the script put in the page tells it (`PREVIEW_LINKS` in html_preview.rs),
// and it answers to the short list of commands and to nothing more
// (`PAGE_KEY_COMMANDS` in html-preview.tsx). The engine of the tauri tests sends keys
// it synthesizes itself, which no real page produces with the focus in it: the page
// of the test sends the message of the key by itself, as any page can do in life.
// The focus in the page and the engine's blessing are checked before each sending.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { fileTabs } from "./support/locators.ts";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;
type Tauri = TauriFixtures["tauri"];

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "page-keeps-shortcuts");

/** Says the key when the app asks for it, as the script of the page would with a real one. */
const PAGE = `<!doctype html><title>Keys page</title><h1>Keys page</h1>
<script>
addEventListener("message", function (event) {
  if (event.data?.want === "markdraw-key") top.postMessage(event.data.key, "*");
});
parent.postMessage({ mrk393: "ready" }, "*");
</script>`;

/** A key of the page with Ctrl, in the shape `PREVIEW_LINKS` sends. */
const keyMessage = (key: string, code: string) => ({
  type: "markdraw-key", key, code, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
});

/** Puts the focus in the page, asks for one key of it, and says where the focus went. */
const askKey = (key: object) => `(() => {
  const frame = document.querySelector("iframe.html-preview-frame");
  if (!frame) return "no page";
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
  frame.focus();
  frame.contentWindow.postMessage({ want: "markdraw-key", key: ${JSON.stringify(key)} }, "*");
  return document.activeElement === frame ? "in the page" : "elsewhere";
})()`;

const test = base.extend<{ wsRoot: string }>({
  wsRoot: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      writeFileSync(join(root, "page.html"), PAGE);
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(root)}); 'opened'`,
      );
      await expect(screen.getByRole("navigation").getByText("page.html")).toBeVisible();
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Opens the page in Preview and waits until its script announces itself. */
async function openPage(screen: Screen, tauri: Tauri) {
  await tauri.evalJs(`(() => {
    window.mrk393 = "waiting";
    addEventListener("message", (event) => { if (event.data?.mrk393 === "ready") window.mrk393 = "page ready"; });
    return "ready";
  })()`);
  await screen.getByRole("navigation").getByText("page.html").doubleTap();
  await expect(screen.getByRole("tab", "Preview")).toBeEnabled();
  await screen.getByRole("tab", "Preview").tap();
  await expect
    .poll(async () => String(await tauri.evalJs(`(() => String(window.mrk393))()`)), { timeout: 30_000 })
    .toBe("page ready");
}

describe("the shortcuts of the app with the focus in a page (MRK-393)", () => {
  test(
    "open-media-and-diagram-files: a key sent in the page opens Quick Open",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openPage(screen, tauri);
      // The focus really went into the page before the key was sent.
      expect(String(await tauri.evalJs(askKey(keyMessage("p", "KeyP"))))).toBe("in the page");
      const input = screen.getByRole("combobox");
      await expect(input).toBeVisible();
      await input.press("Escape");
      await expect(input).toBeHidden();
    },
  );

  test(
    "open-media-and-diagram-files: Ctrl+W sent the same way closes nothing",
    { platforms: ["tauri"] },
    async ({ screen, tauri, wsRoot }) => {
      void wsRoot;
      await openPage(screen, tauri);
      const tabs = `String(document.querySelectorAll('[data-tab-id]').length)`;
      const before = await settled(async () => String(await tauri.evalJs(tabs)));
      expect(String(await tauri.evalJs(askKey(keyMessage("w", "KeyW"))))).toBe("in the page");
      // Nothing of the app closes: the key of closing is not on the short list.
      expect(await settled(async () => String(await tauri.evalJs(tabs)))).toBe(before);
      await expect(screen.getByRole("combobox")).toBeHidden();
      await expect(fileTabs(screen, "page.html")).toBeVisible();
    },
  );
});
