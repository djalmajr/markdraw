// MRK-193, on a real Mac: the system asks the built app to end, as "Quit" in the
// menu of the Dock does, and this reads whether the process is still there and
// what is on the disk. The job `mac-quit` of `native-checks.yml` runs it.
//
//   bun tests/e2e/mac/system-quit.ts <program>
//
// <program> is a debug build with `tauri.e2e.conf.json` (the bridge exists only in
// debug builds) and with the built frontend. `NSRunningApplication.terminate`
// sends the same Apple Event `quit` as the Dock. A log out, a restart and a shut
// down reach the same method of the app, but nothing here ends a session.
//
// It starts and ends only the app it is given. It empties the storage of
// `app.markdraw-e2e`.
import { chmodSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, DRAFT, EDITOR, READY_MS, until, type App } from "../session-end/app.ts";

/** Asks the process to end, as the Dock does. Resolves to "true" when it was sent.
 *  `justBefore` runs when only the request is left: `osascript` takes its time to
 *  start, and the autosave writes one second after a key. */
async function askToEnd(pid: number, justBefore?: () => Promise<void>): Promise<string> {
  const script = `ObjC.import("AppKit");
    $.NSFileHandle.fileHandleWithStandardInput.availableData;
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
    app.isNil() ? "unknown" : String(app.terminate);`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  if (justBefore) {
    await Bun.sleep(2_000);
    await justBefore();
  }
  child.stdin.write("now\n");
  await child.stdin.end();
  const said = (await new Response(child.stdout).text()).trim();
  await child.exited;
  return said;
}

async function ask(app: App, justBefore?: () => Promise<void>): Promise<void> {
  const said = await askToEnd(app.pid, justBefore);
  if (said !== "true") throw new Error(`The system did not send the request: ${said}`);
}

/** Clicks the close button of the window, as the person does. */
async function closeWindow(pid: number): Promise<void> {
  const script = `const se = Application("System Events");
    const proc = se.processes().filter((p) => p.pid() === ${pid})[0];
    if (!proc) throw new Error("no process for the pid");
    const win = proc.windows()[0];
    if (!win) throw new Error("no window");
    win.buttons()[0].click();`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "inherit" });
  await child.exited;
  if (child.exitCode !== 0) throw new Error(`closing the window failed with ${child.exitCode}`);
}

/** The page answers again, with its panes on the screen. */
async function pageBack(app: App): Promise<void> {
  await until("the page to come back", READY_MS, () => app.read("return document.querySelector('[data-pane-index]') !== null;"));
}

await check("darwin", "mac-quit", {
  async "clean-app"(app) {
    await app.open();
    await ask(app);
    return `ended after ${await app.ends()} ms`;
  },
  async "last-text"(app) {
    await app.open();
    await ask(app, async () => {
      await app.type("typed just now");
      if (readFileSync(app.file, "utf8") !== "old\n") throw new Error("the autosave came first: this proves nothing");
    });
    const ms = await app.ends();
    const text = readFileSync(app.file, "utf8");
    if (!text.includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(text)}`);
    return `ended after ${ms} ms, with the text on the disk`;
  },
  async "draft"(app) {
    await app.open();
    await app.openDraft();
    // Two in a row, and a third one with the question open.
    await Promise.all([ask(app), ask(app)]);
    await app.staysWithOneQuestion("draft");
    await ask(app);
    await app.staysWithOneQuestion("draft");
    await app.press("Cancel");
    await until("no question", 5_000, async () => (await app.questions()).length === 0);
    await Bun.sleep(3_000);
    if (!app.isRunning) throw new Error("the process ended after Cancel");
    if (await app.read(`return ${EDITOR}.textContent;`) !== DRAFT) throw new Error("the draft is gone after Cancel");
    await ask(app);
    await app.staysWithOneQuestion("draft");
    await app.press("Quit");
    return `asked once each time; ended ${await app.ends()} ms after "Quit"`;
  },
  async "file-not-saved"(app) {
    await app.open();
    const folder = resolve(app.file, "..");
    chmodSync(app.file, 0o444);
    chmodSync(folder, 0o555);
    try {
      await app.type("refused");
      await ask(app);
      await app.staysWithOneQuestion("notes.md");
    } finally {
      chmodSync(folder, 0o755);
      chmodSync(app.file, 0o644);
    }
    return "asked about the file";
  },
  async "hidden-window"(app) {
    await app.open();
    await app.openDraft();
    const isVisible = () => app.bridge.invoke("plugin:window|is_visible", { label: "main" });
    await app.bridge.invoke("hide_main_window");
    await until("the window to hide", 5_000, async () => (await isVisible()) === false);
    await ask(app);
    await app.staysWithOneQuestion("draft");
    if (await isVisible() !== true) throw new Error("the question is in a hidden window");
    return "the window came back with the question";
  },
  async "page-that-hangs"(app) {
    await app.open();
    await app.read("setTimeout(() => { for (;;); }, 100); return true;");
    await Bun.sleep(500);
    await ask(app);
    return `ended after ${await app.ends()} ms`;
  },
  // The page process ends: the window comes back with the unsaved text.
  async "page-dies-comes-back-with-text"(app) {
    await app.open();
    await app.type("typed just now");
    if (readFileSync(app.file, "utf8") !== "old\n") throw new Error("the autosave came first: this proves nothing");
    app.endWebContent();
    await pageBack(app);
    await until("the typed text to come back", 15_000, () => app.read(`return ${EDITOR}.textContent.includes("typed just now");`));
    return "the page came back with the unsaved text";
  },
  // After several ends the rule waits before loading again: close during
  // that wait, with nothing kept, and the app ends in time.
  async "page-dies-waits-close-ends"(app) {
    await app.open();
    for (let end = 1; end <= 3; end += 1) {
      app.endWebContent();
      await pageBack(app);
    }
    app.endWebContent();
    await closeWindow(app.pid);
    return `ended after ${await app.ends()} ms`;
  },
  // As early as the system knows the app: its page may not listen yet.
  async "still-starting"(app) {
    await until("the system to know the app", READY_MS, async () => (await askToEnd(app.pid)) === "true");
    return `ended after ${await app.ends()} ms`;
  },
});
