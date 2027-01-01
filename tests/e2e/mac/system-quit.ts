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
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

/** Connects a server that ends by nothing. The file has the numbers of it and of its program. */
async function stubbornServer(app: App): Promise<string> {
  await app.open();
  const file = join(app.file, "..", "server");
  const config = { id: "stubborn", transport: "stdio", command: process.execPath, args: [join(import.meta.dir, "../session-end/stubborn-server.mjs"), file] };
  const start = Date.now();
  await app.read(`window.__connected = ""; window.__TAURI_INTERNALS__.invoke("ai_mcp_connect", ${JSON.stringify({ config })}).then((status) => { window.__connected = JSON.stringify(status); }, (error) => { window.__connected = "refused: " + error; }); return true;`);
  const answer = String(await until("the answer about the server", 60_000, () => app.read("return window.__connected;")));
  if (!answer.includes('"connected":true')) throw new Error(`the server after ${Date.now() - start} ms: ${answer}`);
  await until("the program of the server", 20_000, () => existsSync(file));
  return file;
}

/** Runs `request` when the window is on the screen, and waits until it left. */
async function windowLeaves(app: App, request: () => Promise<unknown>): Promise<void> {
  const script = `ObjC.import("AppKit");
    ObjC.import("CoreGraphics");
    const isShown = () => ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)))
      .some((each) => each.kCGWindowOwnerPID === ${app.pid} && each.kCGWindowLayer === 0);
    const until = (done) => { const end = Date.now() + 10000; while (Date.now() < end) { if (done()) return true; delay(0.02); } return false; };
    const seen = until(isShown);
    console.log("ready");
    [seen, until(() => !isShown())].join(" ");`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  // `console.log` of a script writes to the error output.
  let told = "";
  const reading = (async () => {
    for await (const chunk of child.stderr) told += new TextDecoder().decode(chunk);
  })();
  await until("the look at the screen", 15_000, () => {
    if (child.exitCode !== null) throw new Error(told);
    return told.includes("ready");
  });
  await request();
  const said = (await new Response(child.stdout).text()).trim();
  await child.exited;
  await reading;
  if (said !== "true true") throw new Error(`The window was seen, and it left: ${said} ${told}`);
}

/** The window goes away at once, and a server that ends by nothing does not hold it. */
async function hiddenWhileServerLives(app: App, request: () => Promise<unknown>): Promise<string> {
  const file = await stubbornServer(app);
  const pids = readFileSync(file, "utf8").split(" ").map(Number);
  const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (pids.filter(isRunning).length !== 2) throw new Error(`no server: ${pids.join()}`);
  await windowLeaves(app, request);
  // The app waits for them: a window that goes away with it does so when they are gone.
  if (pids.filter(isRunning).length !== 2) throw new Error("the window stayed until the servers ended");
  const ms = await app.ends();
  await until(`the end of the server and its program (the app ended ${ms} ms after its window left)`, 5_000, () => !pids.some(isRunning));
  return `the window left first, and the app ${ms} ms later with code 0; the server and its program ended too`;
}

/** Clicks the close button of the window, as the person does. `justBefore` runs when only
 *  the click is left, for the same reason as in `askToEnd`. */
async function closeWindow(pid: number, justBefore: () => void): Promise<void> {
  const script = `ObjC.import("Foundation");
    const button = Application("System Events").processes.whose({ unixId: ${pid} })[0].windows[0].buttons.whose({ subrole: "AXCloseButton" })[0];
    if (!button.exists()) throw new Error("no close button");
    console.log("ready");
    $.NSFileHandle.fileHandleWithStandardInput.availableData;
    button.click();`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  // `console.log` of a script writes to the error output.
  let said = "";
  const reading = (async () => {
    for await (const chunk of child.stderr) said += new TextDecoder().decode(chunk);
  })();
  await until("the close button", 15_000, () => {
    if (child.exitCode !== null) throw new Error(said);
    return said.includes("ready");
  });
  justBefore();
  child.stdin.write("now\n");
  await child.stdin.end();
  await child.exited;
  await reading;
  if (child.exitCode !== 0) throw new Error(`closing the window failed with ${child.exitCode}: ${said}`);
}

/** Ends the page until the next load waits for four seconds (`page_rule.rs`), and leaves
 *  the last end to the caller: what it does in that wait finds no page. */
async function untilLoadsWait(app: App): Promise<void> {
  for (let end = 1; end <= 5; end += 1) {
    app.endWebContent();
    await pageBack(app);
  }
}

/** The page answers again, with its panes on the screen. */
async function pageBack(app: App, limit = READY_MS): Promise<void> {
  await until("the page to come back", limit, () => app.read("return document.querySelector('[data-pane-index]') !== null;"));
}

/** The first request found no page, and none comes back for longer than the app waits for
 *  it (`COMING_BACK` in `page_rule.rs`): each new page is ended before it asks for its
 *  text. The next request then finds a question of the system. `run` gets a function that
 *  presses one of its buttons, and one that ends the page one last time: the next load of
 *  the app by itself is then sixteen seconds away or more, so a page that is there before
 *  that comes from the button. */
async function withNoPage(app: App, request: () => Promise<void>, run: (press: (label: string) => Promise<void>, endOnceMore: () => Promise<void>) => Promise<string>): Promise<string> {
  let isEnding = true;
  let ended = 0;
  let failure: unknown;
  const ending = (async () => {
    while (isEnding && app.isRunning) {
      ended += app.endNewWebContent();
      await Bun.sleep(30);
    }
  })().catch((error) => { failure = error; });
  const endOnceMore = async () => {
    const before = ended;
    await until("one more end of the page", 40_000, () => failure !== undefined || ended > before);
    isEnding = false;
    await ending;
    if (failure) throw failure;
  };
  try {
    if (await question("Keep waiting", false)) throw new Error("a question is there from before: this proves nothing");
    await request();
    await Bun.sleep(11_000);
    if (!app.isRunning) throw new Error("the process ended with a text that is only in memory");
    await request();
    try {
      await until("the question of the system", 15_000, () => question("Keep waiting", false));
    } catch (error) {
      const png = resolve(app.file, "..", "..", "question.png");
      await Bun.spawn(["screencapture", "-x", png]).exited;
      throw new Error(`${(error as Error).message}; the questions of the system have ${await buttonsOnScreen()}`);
    }
    if (!app.isRunning) throw new Error("the process ended with the question open");
    return await run(async (label) => { await question(label, true); }, endOnceMore);
  } finally {
    isEnding = false;
    await ending;
  }
}

/** With no window of the app to belong to, a program of the system draws the question
 *  (`CFUserNotificationDisplayAlert`, in `user_alert.rs` of `rfd`). It is not there before
 *  the first one. */
const BUTTONS = `const windows = Application("System Events").processes.whose({ name: "UserNotificationCenter" })().flatMap((each) => each.windows());
    const buttons = windows.flatMap((each) => each.buttons());`;

/** The names of the buttons, for the log of a failure. */
async function buttonsOnScreen(): Promise<string> {
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", `${BUTTONS}
    JSON.stringify([windows.length, buttons.map((each) => each.title())]);`], { stdout: "pipe", stderr: "inherit" });
  return (await new Response(child.stdout).text()).trim();
}

/** Whether a question of the system has the button `label`, which this presses when asked to. */
async function question(label: string, press: boolean): Promise<boolean> {
  const script = `${BUTTONS}
    const button = buttons.find((each) => each.title() === ${JSON.stringify(label)});
    if (button && ${press}) button.click();
    button !== undefined;`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [said, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  if (child.exitCode !== 0) throw new Error(`reading the question failed with ${child.exitCode}: ${error}`);
  if (press && said.trim() !== "true") throw new Error(`The question has no "${label}" button`);
  return said.trim() === "true";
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
    // The autosave never writes a draft: it is in the memory of the app alone.
    await app.openDraft();
    await app.textIsKept();
    app.endWebContent();
    await pageBack(app);
    await app.draftIsBack();
    return "the page came back with the draft";
  },
  // After several ends the rule waits before loading again: close during
  // that wait, with nothing kept, and the app ends in time.
  async "page-dies-waits-close-ends"(app) {
    await app.open();
    await untilLoadsWait(app);
    await closeWindow(app.pid, () => app.endWebContent());
    return `ended after ${await app.ends()} ms`;
  },
  // The same with "Quit" of the Dock, which has a way of its own (`mac_quit.rs`).
  async "page-dies-waits-quit-ends"(app) {
    await app.open();
    await untilLoadsWait(app);
    await ask(app, async () => app.endWebContent());
    return `ended after ${await app.ends()} ms`;
  },
  // With kept text, that "Quit" brings the page back with it, and the next one asks. The
  // page opens without the tabs, as the one that waited: one may be what ends it.
  async "page-dies-waits-quit-keeps"(app) {
    await app.open();
    await app.openDraft();
    await app.textIsKept();
    await untilLoadsWait(app);
    await ask(app, async () => app.endWebContent());
    await pageBack(app);
    if (!app.isRunning) throw new Error("the process ended with a text that is only in memory");
    await until("the page without its tabs", 10_000, () => app.read(`return document.querySelector("[data-tab-id]") === null
      && [...document.querySelectorAll("button")].some((el) => el.textContent.trim() === "Open the unsaved text");`));
    await app.draftIsBack();
    await ask(app);
    await app.staysWithOneQuestion("draft");
    return "the page came back with the draft, and the next one asked";
  },
  // The page does not come back in time, with kept text: the system asks. "Keep waiting"
  // brings the page back with the text.
  "page-never-comes-quit-then-waits": async (app) => {
    await app.open();
    await app.openDraft();
    await app.textIsKept();
    return withNoPage(app, () => ask(app), async (press, endOnceMore) => {
      await endOnceMore();
      await press("Keep waiting");
      await pageBack(app, 12_000);
      await app.draftIsBack();
      return "the system asked, and the page came back with the draft";
    });
  },
  // The same with the close button of the window, and the person quits all the same.
  "page-never-comes-close-then-quits": async (app) => {
    await app.open();
    await app.openDraft();
    await app.textIsKept();
    return withNoPage(app, () => closeWindow(app.pid, () => {}), async (press) => {
      await press("Quit");
      return `the system asked, and it ended after ${await app.ends()} ms`;
    });
  },
  // As early as the system knows the app: its page may not listen yet.
  async "still-starting"(app) {
    await until("the system to know the app", READY_MS, async () => (await askToEnd(app.pid)) === "true");
    return `ended after ${await app.ends()} ms`;
  },
  "stubborn-server-hidden": (app) => hiddenWhileServerLives(app, () => ask(app)),
  // "Quit" of the app itself, which does not come through the system.
  "stubborn-server-hidden-quit": (app) => hiddenWhileServerLives(app, () => app.bridge.emit("system-quit", 0)),
});
