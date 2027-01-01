// MRK-390, on a real Mac: an `.html` page exports as a PDF of its own, printed by a
// hidden paper window (print_page.rs). The check opens a folder with an accent in its
// name, shows a page, exports it by the action of the app, and reads the PDF that the
// paper wrote (`MARKDRAW_E2E_PAPER`) with PDFKit, through `osascript -l JavaScript`.
//
//   bun tests/e2e/mac/page-pdf.ts <program>
//
// <program> is the same debug build as for system-quit.ts. It moves the real mouse to
// follow the link of the page, so it is for the GitHub runner only. It starts and ends
// only the app it is given. It empties the storage of `app.markdraw-e2e`.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, until } from "../session-end/app.ts";

/** What the paper writes instead of the dialog: set before the app starts. */
let paper = "";

/** The mouse of the system: one click at `point` (of panes.ts). */
async function mouse(point: { x: number; y: number }): Promise<void> {
  const script = `ObjC.import("CoreGraphics"); const at = $.CGPointMake(${point.x}, ${point.y});
    const post = (event) => { $.CGEventPost($.kCGHIDEventTap, event); delay(0.05); };
    post($.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, at, 0)); delay(0.2);
    post($.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, at, 0)); post($.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, at, 0));`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "ignore", stderr: "pipe" });
  const error = await new Response(child.stderr).text();
  if (await child.exited !== 0) throw new Error(`the mouse did not move: ${error}`);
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

/** A point of the page's frame on the screen. */
async function inFrame(app: App, right: number, down: number): Promise<{ x: number; y: number }> {
  const found = await until("the frame of the page", 20_000, () => app.read(`const frame = [...document.querySelectorAll("iframe.html-preview-frame")].find((el) => el.getClientRects().length > 0);
    if (!frame) return ""; const box = frame.getBoundingClientRect();
    return JSON.stringify({ x: screenX + box.x + box.width * ${right}, y: screenY + outerHeight - innerHeight + box.y + box.height * ${down} });`));
  return JSON.parse(String(found));
}

/** Asks the process to end, as the Dock does (of system-quit.ts). */
async function askToEnd(pid: number): Promise<void> {
  const script = `ObjC.import("AppKit");
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
    app.isNil() ? "unknown" : String(app.terminate);`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "ignore", stderr: "inherit" });
  if (await child.exited !== 0) throw new Error("the end was not sent");
}

/** What PDFKit reads of the paper: the sheets and the whole text. */
async function pdf(file: string): Promise<{ pages: number; text: string }> {
  const script = `ObjC.import("Quartz");
    const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(${JSON.stringify(file)}));
    if (doc.isNil()) throw new Error("PDFKit cannot read " + ${JSON.stringify(file)});
    JSON.stringify({ pages: Number(doc.pageCount), text: ObjC.unwrap(doc.string) });`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(child.stdout).text();
  const error = await new Response(child.stderr).text();
  if (await child.exited !== 0) throw new Error(`PDFKit: ${error}`);
  return JSON.parse(out);
}

/** The sizes of the windows that the process has, also the hidden ones: option 0 lists all. */
async function sizes(app: App): Promise<string[]> {
  const script = `ObjC.import("CoreGraphics");
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0))) ?? [];
    JSON.stringify(list.filter((w) => w.kCGWindowOwnerPID === ${app.pid} && w.kCGWindowLayer === 0).map((w) => w.kCGWindowBounds.Width + "x" + w.kCGWindowBounds.Height).sort());`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error(`the window list failed: ${await new Response(child.stderr).text()}`);
  return JSON.parse(out);
}

/** The names of the windows that the app knows: the paper is `paper-<n>`. */
async function names(app: App): Promise<string> {
  await app.read(`window.__names = ""; window.__TAURI_INTERNALS__.invoke("plugin:window|get_all_windows").then((all) => { window.__names = JSON.stringify(all.map((each) => each.label ?? each)); }, (error) => { window.__names = "no answer: " + error; }); return true;`);
  return String(await until("the names of the windows", 5_000, () => app.read(`return window.__names;`)));
}

/** Asks for the export by the menu of the toolbar, and reads the new PDF. */
async function exportPage(app: App): Promise<{ pages: number; text: string }> {
  rmSync(paper, { force: true });
  await press(app, "button", "Menu");
  await press(app, '[role="menuitem"]', "Export PDF");
  await until("the paper to write the PDF", 60_000, () => existsSync(paper) && statSync(paper).size > 0);
  // The print writes the file whole before the paper closes: one beat to be sure.
  await Bun.sleep(500);
  return pdf(paper);
}

async function pagePdf(app: App): Promise<string> {
  const folder = resolve(app.file, "..");
  // What the page shows on the screen and what only the paper may show; a page
  // printed as source text would carry the `<` of the code, which is not here.
  const tell = (name: string) => `<script>addEventListener("load", () => top.postMessage({ test: "${name}" }, "*"));</script>`;
  const rows = Array.from({ length: 160 }, (_, i) => `<tr><td>Row ${i}</td><td>cell ${i}</td><td>more ${i}</td></tr>`).join("");
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>page</title>${tell("page")}<style>
    @font-face { font-family: FolderFont; src: url(font.ttf); }
    html { font-family: FolderFont, Arial, sans-serif; background: #f2b33d; }
    table { border-collapse: collapse; } td { border: 1px solid #333; padding: 6px; }
    .paper { display: none; } .screen { display: block; }
    @media print { .paper { display: block; } .screen { display: none; } }
  </style></head><body>
    <a href="second.html" style="display:block;height:160px;background:#fff">to the second one</a>
    <h1>Start of the page</h1>
    <p class="paper">ONLY ON PAPER</p><p class="screen">ONLY ON SCREEN</p>
    <table><tbody>${rows}</tbody></table>
    <p><img src="dot.png" loading="lazy" width="40" height="40"></p>
    <h1>End of the page</h1>
  </body></html>`;
  const second = `<!doctype html><html><head><meta charset="utf-8"><title>second</title>${tell("second")}</head>
    <body><h1>Start of the second page</h1><p>SECOND PAGE TEXT</p></body></html>`;
  writeFileSync(join(folder, "page.html"), page);
  writeFileSync(join(folder, "second.html"), second);
  copyFileSync("apps/desktop/e2e/fixtures/sample-workspace/media/sample.png", join(folder, "dot.png"));
  // A real font of the running Mac, put in the folder: the paper must load it
  // like any other asset of the page (the proof program served the same ones).
  const font = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Supplemental/Verdana.ttf", "/Library/Fonts/Arial.ttf"]
    .find((path) => existsSync(path));
  if (!font) throw new Error("no font to put in the folder");
  copyFileSync(font, join(folder, "font.ttf"));

  await app.open();
  await app.read(`window.__said = []; addEventListener("message", (event) => { if (event.data?.test) window.__said.push(event.data.test); }); return true;`);
  await press(app, "nav *", "page.html");
  // The mode is of the document on the screen: a press before the page is there is of the one before it.
  await until("the source of the page", 20_000, () => app.read(`return (document.querySelector(".cm-content")?.textContent ?? "").includes("<!doctype html>");`));
  const isPreview = () => app.read(`return [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Preview" && tab.getAttribute("aria-selected") === "true");`);
  await until("the preview of the page", 20_000, async () => {
    if (await isPreview()) return true;
    await press(app, '[role="tab"]', "Preview");
    await Bun.sleep(500);
    return isPreview();
  });
  await until("the page in the frame", 30_000, () => app.read(`return String(window.__said ?? []).includes("page");`));

  const start = await sizes(app);
  // The export by the action of the app: the page goes on the paper.
  const first = await exportPage(app);
  if (first.pages < 2) throw new Error(`the page of a table of three sheets came with ${first.pages} sheet(s)`);
  for (const want of ["Start of the page", "End of the page", "Row 159", "ONLY ON PAPER"]) {
    if (!first.text.includes(want)) throw new Error(`the PDF has no "${want}"`);
  }
  for (const not of ["ONLY ON SCREEN", "<!doctype", "<td>"]) {
    if (first.text.includes(not)) throw new Error(`the PDF has "${not}" it must not have`);
  }

  await until("the first paper to close", 10_000, async () => (await names(app)) === '["main"]');
  await Bun.sleep(1_000);
  const afterFirst = await sizes(app);

  // The link, with the real mouse: a script's click never gets into the frame.
  await mouse(await inFrame(app, 0.3, 0.08));
  await until("the second page in the frame", 10_000, () => app.read(`return String(window.__said ?? []).includes("second");`));
  const secondPdf = await exportPage(app);
  if (!secondPdf.text.includes("SECOND PAGE TEXT")) throw new Error("the PDF of the second page has no text of it");

  // One more export right after: the paper opens again for the page that stays.
  const again = await exportPage(app);
  if (!again.text.includes("SECOND PAGE TEXT")) throw new Error("the second export came without the page");

  // Nothing of the paper is left, not even hidden. The app forgets the window at once. The
  // system frees it when the app takes its next event, and here nobody moves the mouse.
  await until("only the window of the app", 10_000, async () => (await names(app)) === '["main"]')
    .catch(async (error) => { throw new Error(`${(error as Error).message}; the windows are ${await names(app)}`); });
  const still = await sizes(app);
  await until("no window of the size of the paper", 10_000, async () => {
    await mouse(await inFrame(app, 0.5, 0.9));
    return !(await sizes(app)).includes("1024x768");
  }).catch(async (error) => { throw new Error(`${(error as Error).message}; start ${start}; first ${afterFirst}; now ${await sizes(app)}`); });
  console.log(`  windows: start ${start}; after the first paper ${afterFirst}; at the end ${still}; after a click ${await sizes(app)}`);
  // The app ends by itself, as always.
  await askToEnd(app.pid);
  const ms = await app.ends();
  return `the page came on ${first.pages} sheets with its end and its print styles; the link and a second export came; no window of the paper was left; the app ended in ${ms} ms`;
}

const program = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin" || process.env.CI !== "true") throw new Error("This check moves the mouse: only on the GitHub runner, on darwin.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
// Not in `.tmp`: a file in a hidden folder has no address in the app.
const root = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-mac-")));
paper = join(root, "paper.pdf");
process.env.MARKDRAW_E2E_PAPER = paper;
mkdirSync(".tmp/mac-page-pdf", { recursive: true });
let app: App | undefined;
let failed = false;
try {
  // The folder of the document has the accent; the paper sits beside it.
  app = await App.start(program, root, "café");
  console.log(`PASS page-pdf: ${await pagePdf(app)}`);
} catch (error) {
  failed = true;
  console.log(`FAIL page-pdf: ${(error as Error).message}`);
  if (app) console.log(`  said ${await Promise.race([app.read(`return JSON.stringify(window.__said ?? []);`), Bun.sleep(5_000)]).catch(String)}; ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
} finally {
  await Bun.spawn(["screencapture", "-x", resolve(".tmp/mac-page-pdf/page-pdf.png")]).exited.catch(() => undefined);
  await app?.stop();
  rmSync(root, { recursive: true, force: true });
}
console.log(failed ? "0 passed, 1 failed" : "1 passed, 0 failed");
process.exit(failed ? 1 : 0);
