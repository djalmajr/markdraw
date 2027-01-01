// MRK-358 and MRK-389, on a real Mac: the pictures of a folder with an accent in its
// name, and what another program changes in it: the open file, the tree, the
// references and the recent files.
//
//   bun tests/e2e/mac/document.ts <program>
//
// <program> is the same debug build as for system-quit.ts. A Mac finds a file by both
// ways to write an accent, and a person can open a folder by the way that the disk
// does not have.
//
// It starts and ends only the app it is given. It empties the storage of
// `app.markdraw-e2e`.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, EDITOR, until } from "../session-end/app.ts";

const PICTURE = resolve("apps/desktop/e2e/fixtures/sample-workspace/media/sample.png");
/** For the page: a press of the mouse on an element. */
const PRESS = `const press = (el) => { for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
  el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, detail: 1, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse" })); };
  const seen = (el) => el.getClientRects().length > 0;`;

/** Presses it as soon as it is on: the button of a mode is off while a drawing is shown. */
const press = (app: App, selector: string, text: string) =>
  until(`"${text}" to press`, 10_000, () => app.read(`${PRESS}
    const has = (each) => seen(each) && !each.disabled && each.getAttribute("aria-disabled") !== "true" && (each.textContent.trim() === ${JSON.stringify(text)} || each.getAttribute("aria-label") === ${JSON.stringify(text)});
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

/** Another program changes the file while the person has text that is not saved. The
 *  notice can come from the watcher or from the save: what counts is that no text is lost. */
async function saveOverChange(app: App, root: string, opened: string): Promise<string> {
  await openAs(app, root, opened);
  await app.type(" mine");
  writeFileSync(app.file, "changed outside\n");
  await until("the notice", 15_000, () => app.read(`return document.querySelector('[data-slot="pane-notice"] [role="alert"]')?.textContent.includes("changed somewhere else");`));
  // Longer than the save by itself, which waits 1 s after the last key.
  await Bun.sleep(3_000);
  const onDisk = readFileSync(app.file, "utf8");
  if (onDisk !== "changed outside\n") throw new Error(`the file has ${JSON.stringify(onDisk)}`);
  if (await app.read(`return ${EDITOR}?.textContent.includes("mine");`) !== true) throw new Error("the text of the person is gone");
  return "the notice came, the file has the text of the other program and the editor the one of the person";
}

/** The tree, the references and the recent files, with a file that another program makes. */
async function treeAndReferences(app: App, root: string, opened: string): Promise<string> {
  const onDisk = resolve(app.file, "..");
  writeFileSync(join(onDisk, "before.md"), "# Before\n\n[n](notes.md)\n");
  await openAs(app, root, opened);
  const list = (what: string, body: string, wanted: string[]) => {
    let last: unknown;
    return until(what, 15_000, async () => (last = await app.read(`return JSON.stringify((${body}).sort());`)) === JSON.stringify(wanted))
      .catch(() => { throw new Error(`${what}: ${String(last)}`); });
  };
  const rows = `[...document.querySelectorAll("nav.file-tree .tree-item")].map((row) => row.dataset.path)`;
  await list("the tree", rows, ["before.md", "notes.md"]);
  await press(app, ".rp-strip .rp-icon-btn", "More options");
  await until("the references in the menu", 10_000, () => app.read(`${PRESS}
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => /references/i.test(el.textContent)); if (item) press(item); return Boolean(item);`));
  const links = `[...document.querySelectorAll('.toc-panel-pane[data-pane="backlinks"] .backlinks-link')].map((link) => link.title)`;
  await list("the references", links, ["before.md"]);
  writeFileSync(join(onDisk, "later.md"), "# Later\n\n[n](notes.md)\n");
  await list("the tree with the new file", rows, ["before.md", "later.md", "notes.md"]);
  await list("the references with the new file", links, ["before.md", "later.md"]);
  await press(app, "nav *", "later.md");
  await until("the new file in the editor", 10_000, () => app.read(`return ${EDITOR}?.textContent.includes("Later");`));
  // Only a file that the person edited, or whose tab they fixed, is a recent one.
  await app.type(" mine");
  await until("the text in the new file", 10_000, () => readFileSync(join(onDisk, "later.md"), "utf8").includes("mine"));
  const folder = join(root, opened);
  const recent = `JSON.parse(localStorage.getItem("markdraw-recent-files-v2") ?? "[]").filter((file) => file.path === "later.md").map((file) => file.rootPath)`;
  await list("the recent files", recent, [folder]);
  return "the tree, the references and the recent files have the new file, once";
}

const COMPOSED = "caf\u00e9 a\u00e7\u00e3o";
const DECOMPOSED = COMPOSED.normalize("NFD");
const cases: Record<string, [folder: string, run: (app: App, root: string) => Promise<string>]> = {
  "outside-change-plain-name": ["plain", (app, root) => outsideChange(app, root, "plain")],
  "outside-change-composed": [COMPOSED, (app, root) => outsideChange(app, root, COMPOSED)],
  "outside-change-decomposed": [DECOMPOSED, (app, root) => outsideChange(app, root, DECOMPOSED)],
  "outside-change-composed-opened-the-other-way": [COMPOSED, (app, root) => outsideChange(app, root, DECOMPOSED)],
  "outside-change-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => outsideChange(app, root, COMPOSED)],
  "save-over-a-change-composed-opened-the-other-way": [COMPOSED, (app, root) => saveOverChange(app, root, DECOMPOSED)],
  "save-over-a-change-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => saveOverChange(app, root, COMPOSED)],
  "tree-and-references-plain-name": ["plain", (app, root) => treeAndReferences(app, root, "plain")],
  "tree-and-references-composed-opened-the-other-way": [COMPOSED, (app, root) => treeAndReferences(app, root, DECOMPOSED)],
  "tree-and-references-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => treeAndReferences(app, root, COMPOSED)],
  "pictures-composed": [COMPOSED, (app, root) => pictures(app, root, COMPOSED)],
  "pictures-composed-opened-the-other-way": [COMPOSED, (app, root) => pictures(app, root, DECOMPOSED)],
  "pictures-decomposed-opened-the-other-way": [DECOMPOSED, (app, root) => pictures(app, root, COMPOSED)],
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
