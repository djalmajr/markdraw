// MRK-168 and MRK-407, on a real Mac and a real Windows: an audio or a video of the folder
// plays in a document and in an `.html` page, and a link to a file that Markdraw does not
// show opens it in the program of the system.
//
//   bun tests/e2e/native/media-and-program.ts <program>
//
// <program> is the same debug build as for session-end/app.ts. It opens a program of the
// system, and on Windows it writes a type of file of its own in the registry of the user, so
// it is for the GitHub runner only. It empties the storage of `app.markdraw-e2e`.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App, until } from "../session-end/app.ts";

const mac = process.platform === "darwin";
const PRESS = `const seen = (el) => el.getClientRects().length > 0;
  const press = (el) => { for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
    el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, detail: 1, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse" })); };`;

const press = (app: App, selector: string, text: string) =>
  until(`"${text}" to press`, 10_000, () => app.read(`${PRESS}
    const has = (each) => seen(each) && (each.textContent.trim() === ${JSON.stringify(text)} || (each.getAttribute("aria-label") ?? "").startsWith(${JSON.stringify(text)}));
    let el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(has);
    for (let inner = el; inner; inner = [...inner.children].find(has)) el = inner;
    if (el) press(el); return Boolean(el);`));

/** Shows the file of the tree in Preview: the mode is of the document on the screen, so
 *  the press waits for the tab of the file. */
async function show(app: App, file: string): Promise<void> {
  await press(app, "nav *", file);
  // Twice in a row: while the file opens, the mode can still change.
  let still = false;
  await until(`${file} on the screen`, 20_000, async () => {
    if (!await app.read(`return (document.querySelector(".tab-bar-item-active .tab-bar-item-name")?.textContent ?? "").includes(${JSON.stringify(file)});`)) return false;
    if (await app.read(`return [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Preview" && tab.getAttribute("aria-selected") === "true") && ![...document.querySelectorAll(".cm-content")].some((el) => el.getClientRects().length > 0);`)) {
      if (still) return true;
      still = true;
    } else {
      still = false;
      await press(app, '[role="tab"]', "Preview");
    }
    await Bun.sleep(700);
    return false;
  });
}

const CLIPS = ["clip.mp4", "clip.webm"];
/** The one that each system must play. The other is told, not asked: a Windows with no media
 *  pack has no H.264, and an old macOS has no WebM. */
const MUST = mac ? "clip.mp4" : "clip.webm";

async function inDocument(app: App): Promise<string> {
  await show(app, "media.adoc");
  await until("the players of the document", 20_000, () => app.read(`return document.querySelectorAll("article.doc-body video").length === ${CLIPS.length};`));
  await app.read(`window.__players = [...document.querySelectorAll("article.doc-body video")]; for (const el of window.__players) { el.muted = true; el.play().catch((error) => { el.__error = error.name; }); } return true;`);
  const seen = async () => JSON.parse(String(await app.read(`return JSON.stringify(window.__players.map((el) => ({ time: el.currentTime, width: el.videoWidth, error: el.__error ?? el.error?.message ?? "" })));`))) as { time: number; width: number; error: string }[];
  const must = CLIPS.indexOf(MUST);
  await until(`${MUST} to play in the document`, 20_000, async () => { const all = await seen(); return all[must]!.time > 0.2 && all[must]!.width > 0; })
    .catch(async (error) => { throw new Error(`${(error as Error).message}; ${JSON.stringify(await seen())}`); });
  // The other one is told as it is: it gets the time to start, or to say its error.
  await until("the other clip", 10_000, async () => (await seen()).every((each) => each.time > 0.2 || each.error)).catch(() => {});
  return (await seen()).map((each, i) => `${CLIPS[i]} ${each.time > 0.2 ? "plays" : `does not (${each.error || "no error, and it never moved"})`}`).join(", ");
}

async function inPage(app: App): Promise<string> {
  await app.read(`window.__said = []; addEventListener("message", (event) => { if (event.data?.media) window.__said.push(event.data.media); }); return true;`);
  await show(app, "page.html");
  const said = async () => String(await app.read(`return JSON.stringify(window.__said);`));
  await until(`${MUST} to play in the page`, 30_000, async () => (await said()).includes(`${MUST} plays`))
    .catch(async (error) => { throw new Error(`${(error as Error).message}; said ${await said()}`); });
  await Bun.sleep(1_000);
  return JSON.parse(await said()).join(", ");
}

const reg = (...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(["reg", ...args]);
  if (exitCode !== 0) throw new Error(`reg ${args[0]}: ${stderr}`);
};
/** One of the types that the app opens, and that no program of the runner has. */
const TYPE = "HKCU\\Software\\Classes\\.odt";
const KIND = "HKCU\\Software\\Classes\\markdraw.probe";

async function inProgram(app: App, root: string): Promise<string> {
  const copy = join(root, "opened.txt");
  // The association of a person is not of this check to change.
  if (!mac && Bun.spawnSync(["reg", "query", TYPE]).exitCode === 0) throw new Error(".odt has a program of its own already: nothing was changed");
  const editor = () => Bun.spawnSync(["pgrep", "-x", "TextEdit"]).stdout.toString().trim();
  if (mac && editor()) throw new Error("TextEdit is open already: this proves nothing");
  try {
    if (!mac) {
      reg("add", TYPE, "/ve", "/d", "markdraw.probe", "/f");
      reg("add", `${KIND}\\shell\\open\\command`, "/ve", "/d", `cmd.exe /c copy /y "%1" "${copy}"`, "/f");
    }
    await show(app, "links.md");
    await press(app, "article.doc-body a", "The letter");
    if (mac) await until("TextEdit to open", 30_000, editor);
    else await until("the program of the file", 30_000, () => existsSync(copy) && readFileSync(copy, "utf8").includes("a letter"));
    await until("the document still on the screen", 5_000, () => app.read(`return [...document.querySelectorAll("article.doc-body a")].some((a) => a.textContent === "The letter");`));
    return mac ? "TextEdit opened" : "the program of the type got the file, with an accent and a space in its name";
  } finally {
    if (mac) Bun.spawnSync(["pkill", "-x", "TextEdit"]);
    else for (const key of [TYPE, KIND]) Bun.spawnSync(["reg", "delete", key, "/f"]);
  }
}

const program = resolve(process.argv[2] ?? "");
if (!["darwin", "win32"].includes(process.platform) || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("This check opens a program of the system: only on the GitHub runner, on macOS and Windows.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
const root = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-native-")));
const letter = mac ? "a carta é.rtf" : "a carta é.odt";
let app: App | undefined;
let failed = 0;
try {
  app = await App.start(program, root, "café");
  const folder = resolve(app.file, "..");
  for (const clip of CLIPS) copyFileSync(join("tests/e2e/tauri/support", clip), join(folder, clip));
  writeFileSync(join(folder, "media.adoc"), `= Media\n\n${CLIPS.map((clip) => `video::${clip}[]`).join("\n\n")}\n\nthe end\n`);
  writeFileSync(join(folder, "page.html"), `<!doctype html><title>page</title>${CLIPS.map((clip) => `<video src="${clip}" muted></video>`).join("")}<script>
    for (const el of document.querySelectorAll("video")) {
      const name = el.getAttribute("src"); let told = false; const say = (word) => top.postMessage({ media: name + " " + word }, "*");
      el.addEventListener("timeupdate", () => { if (!told && el.currentTime > 0.2) { told = true; say("plays"); } });
      el.addEventListener("error", () => say("does not"));
      addEventListener("load", () => el.play().catch((error) => say(error.name)));
    }</script>`);
  writeFileSync(join(folder, letter), mac ? "{\\rtf1 a letter}" : "a letter");
  writeFileSync(join(folder, "links.md"), `# Links\n\n[The letter](${encodeURIComponent(letter)})\n`);
  await app.open();
  for (const [name, run] of [["media-in-document", inDocument], ["media-in-page", inPage], ["file-in-its-program", (one: App) => inProgram(one, root)]] as const) {
    try {
      console.log(`PASS ${name}: ${await run(app)}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}: ${(error as Error).message}`);
      console.log(`  ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
      if (mac) { mkdirSync(".tmp/mac-quit", { recursive: true }); await Bun.spawn(["screencapture", "-x", resolve(`.tmp/mac-quit/${name}.png`)]).exited; }
    }
  }
} catch (error) {
  failed += 1;
  console.log(`FAIL start: ${(error as Error).message}`);
} finally {
  await app?.stop();
  // The workflows keep these folders when a check fails.
  const kept = mac ? ".tmp/mac-quit" : ".tmp/session-end";
  if (failed && existsSync(join(root, "café.log"))) { mkdirSync(kept, { recursive: true }); copyFileSync(join(root, "café.log"), join(kept, "media-and-program.log")); }
  rmSync(root, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
