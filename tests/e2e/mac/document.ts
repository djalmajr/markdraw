// MRK-358 and MRK-308, on a real Mac: what a document shows from a folder with an
// accent in its name, and an image far below on the page that is printed.
//
//   bun tests/e2e/mac/document.ts <program>
//
// <program> is the same debug build as for system-quit.ts. A Mac finds a file by both
// ways to write an accent, and a person can open a folder by the way that the disk
// does not have. The print is stopped before the panel of the system: the paper
// itself is not checked here.
//
// It starts and ends only the app it is given. It empties the storage of
// `app.markdraw-e2e`.
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, EDITOR, until } from "../session-end/app.ts";

const PICTURE = resolve("apps/desktop/e2e/fixtures/sample-workspace/media/sample.png");
/** For the page: a press of the mouse on an element. */
const PRESS = `const press = (el) => { for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
  el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, detail: 1, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse" })); };
  const seen = (el) => el.getClientRects().length > 0;`;

const press = (app: App, selector: string, text: string) =>
  until(`"${text}" to press`, 10_000, () => app.read(`${PRESS}
    const has = (each) => seen(each) && (each.textContent.trim() === ${JSON.stringify(text)} || each.getAttribute("aria-label") === ${JSON.stringify(text)});
    let el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(has);
    for (let inner = el; inner; inner = [...inner.children].find(has)) el = inner;
    if (el) press(el); return Boolean(el);`));

/** Opens a file from the tree and shows its preview: it opens in the mode of the tab before it. */
async function preview(app: App, name: string, text: string): Promise<void> {
  await press(app, "nav *", name);
  await until(`${name} in the editor`, 10_000, () => app.read(`return ${EDITOR}?.textContent.includes(${JSON.stringify(text)});`));
  await press(app, '[role="tab"]', "Preview");
  await until("the preview", 10_000, () => app.read(`return ${EDITOR} === undefined;`));
}

/** Opens the folder by the name `opened`, which can be another way to write the one on the disk. */
async function openAs(app: App, root: string, opened: string): Promise<void> {
  (app as { file: string }).file = join(root, opened, "notes.md");
  await app.open();
}

/** The pictures of a document that was there when the folder opened. */
async function pictures(app: App, root: string, opened: string): Promise<string> {
  const onDisk = resolve(app.file, "..");
  copyFileSync(PICTURE, join(onDisk, "gr\u00e1fico.png"));
  copyFileSync(PICTURE, join(root, "beside.png"));
  // The address that the app makes on a Mac.
  const beside = `asset://localhost/${encodeURIComponent(join(root, "beside.png"))}`;
  writeFileSync(join(onDisk, "letter.md"), `# Letter\n\n![same](gr\u00e1fico.png)\n\n![other](gra\u0301fico.png)\n\n![beside](${beside})\n`);
  await openAs(app, root, opened);
  await preview(app, "letter.md", "Letter");
  const images = () => app.read(`return JSON.stringify([...document.querySelectorAll("article.doc-body img")].filter((el) => el.alt).map((el) => [el.alt, el.complete && el.naturalWidth > 1]));`);
  const wanted = JSON.stringify([["same", true], ["other", true], ["beside", false]]);
  let last: unknown;
  await until("the pictures", 15_000, async () => (last = await images()) === wanted).catch(() => { throw new Error(`pictures: ${String(last)}`); });
  return "both ways to write the picture show it, and the one beside the folder stays out";
}

/** Another program changes the open file. */
async function outsideChange(app: App, root: string, opened: string): Promise<string> {
  await openAs(app, root, opened);
  await Bun.sleep(1_000);
  writeFileSync(app.file, "changed outside\n");
  const start = Date.now();
  await until("the new text in the editor", 15_000, () => app.read(`return ${EDITOR}?.textContent.includes("changed outside");`));
  return `the editor had the new text after ${Date.now() - start} ms`;
}

async function farImage(app: App): Promise<string> {
  const folder = resolve(app.file, "..");
  writeFileSync(join(folder, "far.svg"), "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>");
  writeFileSync(join(folder, "far.html"), `<!doctype html><p>top</p><div style="height: 20000px"></div><img loading="lazy" src="far.svg" onload="parent.postMessage('far image', '*')">`);
  await app.open();
  await app.read(`window.__said = []; window.addEventListener("message", (event) => { if (event.data === "far image") window.__said.push(event.data); });
    const Original = window.MessageChannel;
    window.__stopThePrint = () => { window.MessageChannel = function () {
      window.MessageChannel = Original;
      const channel = new Original();
      const post = channel.port1.postMessage.bind(channel.port1);
      channel.port1.postMessage = (message) => { if (message !== "print") return post(message); window.__atPrint = window.__said.join(); };
      return channel;
    }; };
    return true;`);
  await preview(app, "far.html", "far.svg");
  await until("the page", 20_000, () => app.read(`return document.querySelector("iframe.html-preview-frame[data-ready]") !== null;`));
  await Bun.sleep(1_000);
  const early = await app.read("return window.__said.join();");
  if (early !== "") throw new Error("the image came with no print: this proves nothing");
  await app.read("window.__stopThePrint(); return true;");
  await press(app, "button", "Menu");
  await press(app, '[role="menuitem"]', "Export PDF");
  await until("the print", 15_000, () => app.read("return window.__atPrint !== undefined;"));
  const atPrint = await app.read("return window.__atPrint;");
  if (atPrint !== "far image") throw new Error(`at the print the page had: ${JSON.stringify(atPrint)}`);
  return "the image was there when the page was asked to print";
}

const COMPOSED = "caf\u00e9 a\u00e7\u00e3o";
const DECOMPOSED = COMPOSED.normalize("NFD");
const cases: Record<string, [folder: string, run: (app: App, root: string) => Promise<string>]> = {
  "outside-change-plain-name": ["plain", (app, root) => outsideChange(app, root, "plain")],
  "outside-change-composed": [COMPOSED, (app, root) => outsideChange(app, root, COMPOSED)],
  "outside-change-decomposed": [DECOMPOSED, (app, root) => outsideChange(app, root, DECOMPOSED)],
  "outside-change-composed-opened-the-other-way": [COMPOSED, (app, root) => outsideChange(app, root, DECOMPOSED)],
  "outside-change-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => outsideChange(app, root, COMPOSED)],
  "pictures-composed": [COMPOSED, (app, root) => pictures(app, root, COMPOSED)],
  "pictures-composed-opened-the-other-way": [COMPOSED, (app, root) => pictures(app, root, DECOMPOSED)],
  "pictures-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => pictures(app, root, COMPOSED)],
  "far-image": ["pages", farImage],
};

const program = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin") throw new Error("This check is for darwin only.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
let failures = 0;
for (const [name, [folder, run]] of Object.entries(cases)) {
  // Not in `.tmp`: a file in a hidden folder has no address in the app.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-mac-")));
  let app: App | undefined;
  try {
    app = await App.start(program, root, folder);
    console.log(`PASS ${name}: ${await run(app, root)}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
    if (app) console.log(`  ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
  } finally {
    await app?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
console.log(`${Object.keys(cases).length - failures} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
