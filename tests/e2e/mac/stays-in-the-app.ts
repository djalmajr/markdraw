// MRK-404, on a real Mac: a page from outside never takes the place of the app in the
// window — not for an instant. The window refuses it where WebKit asks, before the page
// opens: the stranger's server is never even called. A preview of an `.html` file and a
// drawing keep opening, in their frames, as before.
//
//   bun tests/e2e/mac/stays-in-the-app.ts <program>
//
// <program> is the same debug build as for system-quit.ts. It starts and ends only the
// app it is given. It empties the storage of `app.markdraw-e2e`.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, until } from "../session-end/app.ts";

/** The stranger: a page of its own, counting every time someone asks it for one. */
class Stranger {
  readonly hits: string[] = [];
  private server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      this.hits.push(new URL(request.url).pathname);
      return new Response("<!doctype html><title>stranger</title><h1>stranger</h1>");
    },
  });

  page(name: string): string {
    return `http://127.0.0.1:${this.server.port}/${name}`;
  }

  stop(): void {
    this.server.stop(true);
  }
}

const PRESS = `const seen = (el) => el.getClientRects().length > 0;
  const press = (el) => { for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
    el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, detail: 1, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse" })); };`;

/** Presses it as soon as it is on: the button of a mode is off while a drawing is shown. */
const press = (app: App, selector: string, text: string) =>
  until(`"${text}" to press`, 10_000, () => app.read(`${PRESS}
    const has = (each) => seen(each) && !each.disabled && each.getAttribute("aria-disabled") !== "true" && (each.textContent.trim() === ${JSON.stringify(text)} || (each.getAttribute("aria-label") ?? "").startsWith(${JSON.stringify(text)}));
    let el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(has);
    for (let inner = el; inner; inner = [...inner.children].find(has)) el = inner;
    if (el) press(el); return Boolean(el);`));

/** The window still shows the app: the address is the app's, and the file tree is there. */
const stillTheApp = (app: App) =>
  until("the app to hold the window", 5_000, async () => {
    const where = await app.read(`return location.protocol + " " + String(Boolean(document.querySelector("[data-pane-index], nav")));`);
    return where === "tauri: true";
  });

/** The drawing and the preview still stand: a canvas and the page's own word. */
const stillOpen = (app: App) =>
  until("the drawing and the page to stand", 5_000, () => app.read(`
    const canvas = [...document.querySelectorAll("[data-pane-index] iframe")]
      .some((frame) => Boolean(frame.contentDocument?.querySelector("canvas")));
    return canvas && (window.__said ?? []).includes("preview");`));

async function stays(program: string, root: string, stranger: Stranger): Promise<string> {
  const box = { id: "r1", type: "rectangle", x: 100, y: 100, width: 200, height: 120, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, index: "a0" };
  const app = await App.start(program, root, "stays");
  const folder = resolve(app.file, "..");
  writeFileSync(join(folder, "sketch.excalidraw"), JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements: [box], appState: { viewBackgroundColor: "#ffffff" }, files: {} }));
  writeFileSync(join(folder, "page.html"), `<!doctype html><html><head><title>a preview</title></head><body><h1>A preview of the file</h1>
    <script>top.postMessage({ test: "preview" }, "*");</script></body></html>`);
  try {
    await app.open();
    await app.read(`window.__said = []; addEventListener("message", (event) => { if (event.data?.test) window.__said.push(event.data.test); }); return true;`);
    await press(app, "nav *", "sketch.excalidraw");
    await press(app, "button", "Split editor");
    await until("two panes", 10_000, async () => (await app.read(`return document.querySelectorAll("[data-pane-index]").length;`)) === 2);
    await press(app, "nav *", "page.html");
    // The new pane took Edit from the first one. While the file is read the app shows
    // Preview as the mode in use, and a press on it then does nothing (MRK-444).
    await until("the text of the page", 20_000, () => app.read(`return [...document.querySelectorAll('[data-pane-index="1"] .cm-content')]
      .some((el) => el.getClientRects().length > 0 && el.textContent.toLowerCase().includes("<!doctype html>"));`));
    await press(app, '[role="tab"]', "Preview");
    await stillOpen(app);

    // The window is asked for three ways. None of them may reach the stranger.
    const asks: Array<[string, string]> = [
      ["location", `location.href = ${JSON.stringify(stranger.page("by-location"))}; return true;`],
      ["a link", `const a = document.createElement("a"); a.href = ${JSON.stringify(stranger.page("by-link"))};
        a.textContent = "stranger"; document.body.append(a); a.click(); return true;`],
      ["a form", `const f = document.createElement("form"); f.action = ${JSON.stringify(stranger.page("by-form"))}; f.method = "get";
        document.body.append(f); f.submit(); return true;`],
    ];
    for (const [how, body] of asks) {
      await app.read(body);
      await Bun.sleep(1_500);
      if (stranger.hits.length) throw new Error(`${how}: the stranger was asked for (${stranger.hits.join(", ")})`);
      await stillTheApp(app);
      await stillOpen(app);
    }
    return `location, a link and a form were all refused before the stranger's page (${stranger.hits.length} requests to it); the drawing and the preview stood`;
  } finally {
    await app.stop();
  }
}

const program = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin" || process.env.CI !== "true") throw new Error("This check is only on the GitHub runner, on darwin.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
// Not in `.tmp`: a file in a hidden folder has no address in the app.
const root = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-mac-")));
const stranger = new Stranger();
let failed = false;
try {
  console.log(`PASS stays-in-the-app: ${await stays(program, root, stranger)}`);
} catch (error) {
  failed = true;
  console.log(`FAIL stays-in-the-app: ${(error as Error).message}`);
} finally {
  await Bun.spawn(["screencapture", "-x", resolve(".tmp/mac-quit/stays-in-the-app.png")]).exited.catch(() => {});
  stranger.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(failed ? "0 passed, 1 failed" : "1 passed, 0 failed");
process.exit(failed ? 1 : 0);
