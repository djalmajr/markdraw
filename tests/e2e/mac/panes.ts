// MRK-372 and MRK-385, on a real Mac: with a drawing in one pane and a web page in the
// other, a real click makes a pane the active one, and the page scrolls and follows its
// links. A click that a script makes in the page of the app never gets into those frames.
// MRK-393: after a click in the page, the real keyboard still runs commands of the app.
//
//   bun tests/e2e/mac/panes.ts <program>
//
// <program> is the same debug build as for system-quit.ts. It uses the real mouse and
// keyboard, so it is for the GitHub runner only. It starts and ends only the app it is
// given. It empties the storage of `app.markdraw-e2e`.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, until } from "../session-end/app.ts";

type Point = { x: number; y: number };

/** Runs a script of the system, which has `post` to send an event as the computer does. */
async function system(script: string): Promise<void> {
  const post = 'ObjC.import("CoreGraphics"); const post = (event) => { $.CGEventPost($.kCGHIDEventTap, event); delay(0.05); };';
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", post + script], { stdout: "ignore", stderr: "pipe" });
  const error = await new Response(child.stderr).text();
  if (await child.exited !== 0) throw new Error(`the system did not do it: ${error}`);
}

/** Codes of the keys of a Mac. */
const KEY = { p: 35, one: 18, escape: 53 };

/** The keyboard of the system: a key, with ⌘ or alone. */
const keyboard = (key: number, command = true) =>
  system(`for (const down of [true, false]) {
    const event = $.CGEventCreateKeyboardEvent(null, ${key}, down);
    $.CGEventSetFlags(event, ${command ? "$.kCGEventFlagMaskCommand" : "0"}); post(event);
  }`);

/** The mouse of the system: a click, or a turn of the wheel at `point`. */
async function mouse(point: Point, turns = 0): Promise<void> {
  await system(`const at = $.CGPointMake(${point.x}, ${point.y});
    post($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, at, 0)); delay(0.2);
    if (${turns}) for (let i = 0; i < Math.abs(${turns}); i++) post($.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${Math.sign(turns) * 5}));
    else { post($.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, at, 0)); post($.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, at, 0)); }`);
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

/** A point of the frame in a pane, on the screen. */
async function inFrame(app: App, pane: number, right: number, down: number): Promise<Point> {
  const found = await until(`a frame in pane ${pane}`, 20_000, () => app.read(`const frame = [...document.querySelectorAll('[data-pane-index="${pane}"] iframe')].find((el) => el.getClientRects().length > 0);
    if (!frame) return ""; const box = frame.getBoundingClientRect();
    return JSON.stringify({ x: screenX + box.x + box.width * ${right}, y: screenY + outerHeight - innerHeight + box.y + box.height * ${down} });`));
  return JSON.parse(String(found));
}

const active = (app: App) => app.read(`return [...document.querySelectorAll("[data-pane-index]")].findIndex((pane) => pane.classList.contains("pane-view-active"));`);

async function becomesActive(app: App, pane: number, what: string): Promise<void> {
  await until(`pane ${pane} to be the active one after ${what}`, 5_000, async () => (await active(app)) === pane)
    .catch(async (error) => { throw new Error(`${(error as Error).message}; it is ${await active(app)}`); });
}

/** What the pages of the test said last. */
const said = (app: App) => app.read(`return JSON.stringify(window.__said ?? []);`);

async function panes(app: App): Promise<string> {
  const folder = resolve(app.file, "..");
  const box = { id: "r1", type: "rectangle", x: 100, y: 100, width: 200, height: 120, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, index: "a0" };
  writeFileSync(join(folder, "sketch.excalidraw"), JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements: [box], appState: { viewBackgroundColor: "#ffffff" }, files: {} }));
  // The title has the text that the app once took for the start of the page.
  const tell = (name: string) => `<script>const tell = () => top.postMessage({ test: "${name}", y: Math.round(scrollY) }, "*"); addEventListener("scroll", tell); addEventListener("load", tell);</script>`;
  const lines = Array.from({ length: 200 }, (_, i) => `<p>Line ${i}</p>`).join("\n");
  writeFileSync(join(folder, "page.html"), `<!doctype html><html><head><title>a <head in a title</title>${tell("page")}</head><body style="margin:0"><a href="second.html" style="display:block;height:45vh;font-size:40px">to the second one</a>${lines}</body></html>`);
  writeFileSync(join(folder, "second.html"), `<!doctype html><html><head><title>second</title>${tell("second")}</head><body><h1>Second page</h1></body></html>`);
  await app.open();
  await app.read(`window.__said = []; addEventListener("message", (event) => { if (event.data?.test) window.__said.push(event.data); }); return true;`);
  await press(app, "nav *", "sketch.excalidraw");
  await inFrame(app, 0, 0.5, 0.5);
  await press(app, "button", "Split editor");
  await until("two panes", 10_000, async () => (await app.read(`return document.querySelectorAll("[data-pane-index]").length;`)) === 2);
  await press(app, "nav *", "page.html");
  // The new pane took Edit from the first one. While the file is read the app shows
  // Preview as the mode in use, and a press on it then does nothing (MRK-444).
  await until("the text of the page", 20_000, () => app.read(`return [...document.querySelectorAll('[data-pane-index="1"] .cm-content')]
    .some((el) => el.getClientRects().length > 0 && el.textContent.toLowerCase().includes("<!doctype html>"));`));
  await press(app, '[role="tab"]', "Preview");
  await until("the web page", 20_000, async () => String(await said(app)).includes('"page"'));
  // The drawing starts after its frame is there.
  await until("the drawing", 20_000, () => app.read(`const frame = document.querySelector('[data-pane-index="0"] iframe');
    const canvas = frame?.contentDocument?.querySelector("canvas"); return Boolean(canvas && canvas.getBoundingClientRect().width > 0);`));

  const drawing = await inFrame(app, 0, 0.5, 0.8);
  const page = await inFrame(app, 1, 0.5, 0.8);
  await mouse(drawing);
  await becomesActive(app, 0, "a click in the drawing");
  await mouse(page);
  await becomesActive(app, 1, "a click in the web page");
  await mouse(drawing);
  await becomesActive(app, 0, "one more click in the drawing");

  await mouse(page, -10);
  await until("the page to scroll", 5_000, async () => JSON.parse(String(await said(app))).some((each: { test: string; y: number }) => each.test === "page" && each.y > 100));
  await mouse(page, 40);
  await until("the page at its start", 5_000, async () => JSON.parse(String(await said(app))).at(-1).y === 0);
  await mouse(await inFrame(app, 1, 0.3, 0.1));
  await until("the second page", 10_000, async () => String(await said(app)).includes('"second"'));

  const palette = () => app.read(`return [...document.querySelectorAll('[role="combobox"]')].some((el) => el.getClientRects().length > 0);`);
  await mouse(page);
  await becomesActive(app, 1, "a click in the second page");
  await keyboard(KEY.p);
  await until("Quick Open after ⌘P in the page", 5_000, palette);
  await keyboard(KEY.escape, false);
  await until("Quick Open to close", 5_000, async () => !(await palette()));
  await mouse(page);
  await becomesActive(app, 1, "one more click in the second page");
  await keyboard(KEY.one);
  await becomesActive(app, 0, "⌘1 in the page");
  return "each click made its pane the active one; the page scrolled and went to the second one; ⌘P and ⌘1 worked from it";
}

const program = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin" || process.env.CI !== "true") throw new Error("This check moves the mouse: only on the GitHub runner, on darwin.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
// Not in `.tmp`: a file in a hidden folder has no address in the app.
const root = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-mac-")));
let app: App | undefined;
let failed = false;
try {
  app = await App.start(program, root, "panes");
  console.log(`PASS panes: ${await panes(app)}`);
} catch (error) {
  failed = true;
  console.log(`FAIL panes: ${(error as Error).message}`);
  if (app) console.log(`  said ${await Promise.race([said(app), Bun.sleep(5_000)]).catch(String)}; ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
} finally {
  await Bun.spawn(["screencapture", "-x", resolve(".tmp/mac-quit/panes.png")]).exited;
  await app?.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(failed ? "0 passed, 1 failed" : "1 passed, 0 failed");
process.exit(failed ? 1 : 0);
