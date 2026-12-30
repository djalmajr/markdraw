// MRK-335, on Windows: the two messages of the end of a session go to every top-level
// window of the built app, and this reads the answers, what is on the disk and how it
// ends. tao ends the process in a window of its own, so the cases that end the session
// run twice: with the main window as the first one to hear it, and as the last one.
// The job `session-end` of `windows-app.yml` runs it.
//
//   bun tests/e2e/session-end/windows.ts <program> [cases]
//
// What <program> is: app.ts. The messages are sent by a program, not by Windows:
// this does not prove what the screen of Windows shows, that a shut down goes on once
// the app is gone, nor the time that Windows gives. Nor the order in which Windows
// asks the processes: that the app hears it while its page is still alive is proved
// only by a real shut down. Here the page is ended first, by hand, for the case in
// which it is gone all the same. No session ends here.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, DRAFT, EDITOR, END_MS, PORT, READY_MS, until, type App } from "./app.ts";

const FORCED = { closeApp: 0x1, critical: 0x4000_0000 };
/** The answer must not wait for the page. */
const ANSWER_MS = 500;
/** Two seconds for the page, and the end of the process. */
const LIMIT_MS = 3_000;
/** A page with nothing to write answers at once: far from the two seconds of a silent
 *  one, and enough for the end of the process. */
const CLEAN_MS = 1_500;
/** The window in which tao ends the process. */
const TAO_WINDOW = "Tao Thread Event Target";

/** Which place the main window has among those that hear a message. */
type Order = "first" | "last";
const REASON = "There is text or a drawing that is not saved.";

const textOf = (app: App) => readFileSync(app.file, "utf8");

/** Talks to Windows for the check: the messages, the reason, and a file that is taken. */
class Windows {
  private rest = "";
  private readonly reader;
  private constructor(private readonly child: Bun.Subprocess<"pipe", "pipe", "inherit">, private readonly order: Order) {
    this.reader = child.stdout.getReader();
  }

  static async start(pid: number, order: Order): Promise<Windows> {
    const script = join(import.meta.dir, "windows-messages.ps1");
    const windows = new Windows(Bun.spawn(
      ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, String(pid)],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    ), order);
    const said = await windows.line();
    if (said !== "ready") throw new Error(`PowerShell said ${said}`);
    const classes = (await windows.tell("classes")).split("|");
    if (!classes.includes(TAO_WINDOW)) throw new Error(`no window of tao: this proves nothing (${classes.join(", ")})`);
    return windows;
  }

  private async line(): Promise<string> {
    while (!this.rest.includes("\n")) {
      const { value, done } = await this.reader.read();
      if (done) throw new Error("PowerShell ended");
      this.rest += new TextDecoder().decode(value);
    }
    const end = this.rest.indexOf("\n");
    const line = this.rest.slice(0, end).trim();
    this.rest = this.rest.slice(end + 1);
    return line;
  }

  async tell(command: string): Promise<string> {
    this.child.stdin.write(`${command}\n`);
    await this.child.stdin.flush();
    const said = await this.line();
    if (said.startsWith("error")) throw new Error(`${command}: ${said}`);
    return said;
  }

  /** Whether the main window was on the screen when it gave its last answer. */
  wasShown?: boolean;

  /** `WM_QUERYENDSESSION`: whether the app lets the session end. */
  async mayEnd(flags = 0, limit = ANSWER_MS): Promise<boolean> {
    const [answer, ms, shown] = (await this.tell(`query ${this.order} ${flags}`)).split(" ").map(Number);
    this.wasShown = shown === 1;
    if (ms! > limit) throw new Error(`the answer took ${ms} ms`);
    return answer !== 0;
  }

  /** `WM_ENDSESSION`. */
  end = (isEnding: boolean, flags = 0) => this.tell(`end ${this.order} ${isEnding ? 1 : 0} ${flags}`);

  reason = async () => (await this.tell("reason")).replace(/^=/, "");

  async stop(): Promise<void> {
    await this.child.stdin.end();
    await this.child.exited;
  }
}

/** Opens the file, and gives the helper to `run`. */
const withWindows = (run: (app: App, windows: Windows) => Promise<string>, order: Order = "first") => async (app: App) => {
  await app.open();
  const windows = await Windows.start(app.pid, order);
  try {
    return await run(app, windows);
  } finally {
    await windows.stop();
  }
};

function expect(what: string, found: unknown, wanted: unknown): void {
  if (found !== wanted) throw new Error(`${what}: ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`);
}

async function endsInTime(app: App, since: number, limit = LIMIT_MS): Promise<string> {
  await app.ends();
  const ms = Date.now() - since;
  if (ms > limit) throw new Error(`it took ${ms} ms to end`);
  return `ended after ${ms} ms with code 0`;
}

async function typeLast(app: App): Promise<void> {
  await app.type("typed just now");
  if (textOf(app) !== "old\n") throw new Error("the autosave came first: this proves nothing");
}

/** Ends only the render process of the page of this app, by its parent. */
async function endRender(app: App, windows: Windows): Promise<void> {
  const ended = Number(await windows.tell("end-render"));
  if (!(ended > 0)) throw new Error("no render process of the page: this proves nothing");
  expect("the app runs without its page", app.isRunning, true);
}

/** The buttons of a question of the system: `rfd` numbers its own from 1000 on. */
const QUIT = 1000;
const KEEP_WAITING = 1001;

/** A first close finds no page, and none comes back for longer than the app waits for it
 *  (`COMING_BACK` in `page_rule.rs`): each new page is ended before it asks for its text,
 *  by a helper of its own. The next closes then find one question of the system. `run` gets
 *  a function that ends the page one last time: the next load of the app by itself is then
 *  sixteen seconds away or more, so a page that is there before that comes from the button. */
async function withNoPage(app: App, windows: Windows, run: (endOnceMore: () => Promise<void>) => Promise<string>): Promise<string> {
  await app.openDraft();
  await app.textIsKept();
  const helper = await Windows.start(app.pid, "first");
  let isEnding = true;
  let ended = 0;
  let failure: unknown;
  const ending = (async () => {
    while (isEnding && app.isRunning) ended += Number(await helper.tell("end-render"));
  })().catch((error) => { failure = error; });
  const endOnceMore = async () => {
    const before = ended;
    await until("one more end of the page", 40_000, () => failure !== undefined || ended > before);
    isEnding = false;
    await ending;
    if (failure) throw failure;
  };
  try {
    await Bun.sleep(1_500);
    await windows.tell("close-window");
    await Bun.sleep(11_000);
    expect("the app runs while no page comes", app.isRunning, true);
    expect("the questions before the second close", await windows.tell("questions"), "0");
    await windows.tell("close-window");
    await until("the question of the system", 10_000, async () => (await windows.tell("questions")) === "1");
    await windows.tell("close-window");
    await Bun.sleep(1_000);
    expect("the questions after one more close", await windows.tell("questions"), "1");
    expect("the app runs with the question open", app.isRunning, true);
    return await run(endOnceMore);
  } finally {
    isEnding = false;
    await ending;
    await helper.stop();
  }
}

/** The page answers again, with its panes on the screen. */
async function pageBack(app: App, limit = READY_MS): Promise<void> {
  await until("the page to come back", limit, () => app.read("return document.querySelector('[data-pane-index]') !== null;"));
}

function savedLast(app: App): void {
  if (!textOf(app).includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(textOf(app))}`);
}

/** The system ends the app whatever it says: yes at once, and the text is written. */
const forced = (flags: number, order: Order) => withWindows(async (app, windows) => {
  await typeLast(app);
  expect("the session may end", await windows.mayEnd(flags), true);
  expect("the reason", await windows.reason(), "");
  const since = Date.now();
  await windows.end(true, flags);
  const said = await endsInTime(app, since);
  savedLast(app);
  return `${said}, with the text on the disk`;
}, order);

const cleanApp = (order: Order) => withWindows(async (app, windows) => {
  expect("the session may end", await windows.mayEnd(), true);
  expect("the reason", await windows.reason(), "");
  // Another program cancelled it.
  await windows.end(false);
  await Bun.sleep(1_000);
  expect("the app runs", app.isRunning, true);
  expect("the session may end", await windows.mayEnd(), true);
  const since = Date.now();
  await windows.end(true);
  // The page is asked here too, and has nothing to write.
  return endsInTime(app, since, CLEAN_MS);
}, order);

/** A draft holds the session, and the person ends it all the same. */
const shutDownAnyway = (order: Order) => withWindows(async (app, windows) => {
  await app.openDraft();
  expect("the session may end", await windows.mayEnd(), false);
  await app.staysWithOneQuestion("draft");
  const since = Date.now();
  await windows.end(true);
  return endsInTime(app, since);
}, order);

const criticalWithPageThatHangs = (order: Order) => withWindows(async (app, windows) => {
  await app.read("setTimeout(() => { for (;;); }, 100); return true;");
  await Bun.sleep(500);
  expect("the session may end", await windows.mayEnd(FORCED.critical), true);
  const since = Date.now();
  await windows.end(true, FORCED.critical);
  return endsInTime(app, since);
}, order);

/** The page that told of a draft says nothing more: the app stays, with the reason, for
 *  as long as the person does not choose. Then it ends in time. */
async function staysUntilThePersonEndsIt(app: App, windows: Windows): Promise<string> {
  expect("the session may end", await windows.mayEnd(), false);
  expect("the reason", await windows.reason(), REASON);
  await Bun.sleep(5_000);
  expect("the app runs after 5 s", app.isRunning, true);
  expect("the reason after 5 s", await windows.reason(), REASON);
  // The person cancelled, and shuts down again later.
  await windows.end(false);
  expect("the session may end, later", await windows.mayEnd(), false);
  expect("the reason, later", await windows.reason(), REASON);
  const since = Date.now();
  await windows.end(true);
  return `stayed for 5 s, and ${await endsInTime(app, since)}`;
}

/** Ends the processes of the page: in a real shut down, Windows ended half of them after
 *  the app of the same level had said no. */
async function endPage(app: App, windows: Windows): Promise<void> {
  // What the page told last is on its way for a moment.
  await Bun.sleep(500);
  const ended = Number(await windows.tell("end-page"));
  if (!(ended > 0)) throw new Error("no process of the page: this proves nothing");
  expect("the app runs without its page", app.isRunning, true);
}

/** The process ends, and one more of the app shows its window. A second end of its page
 *  in the same minute ends that one, with no other in its place. */
async function startsAgain(app: App, windows: Windows): Promise<string> {
  await app.ends();
  let pid = 0;
  await until("the app that starts again", READY_MS, async () => (pid = Number(await windows.tell("copy"))) > 0);
  const isRunning = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    await app.connect(PORT + 1);
    await pageBack(app);
    const copy = await Windows.start(pid, "first");
    try {
      if (!(Number(await copy.tell("end-page")) > 0)) throw new Error("no process of the page: this proves nothing");
      await until("the end of the second one", END_MS, () => !isRunning());
      await Bun.sleep(2_000);
      expect("the copy of the second one", await copy.tell("copy"), "0");
    } finally {
      await copy.stop();
    }
    return "the app started again, and only once";
  } finally {
    if (isRunning()) process.kill(pid);
  }
}

const stillStarting = (order: Order) => async (app: App) => {
  const windows = await Windows.start(app.pid, order);
  try {
    // The thread of the window is still making the app.
    expect("the session may end", await windows.mayEnd(0, 10_000), true);
    const since = Date.now();
    await windows.end(true);
    return await endsInTime(app, since);
  } finally {
    await windows.stop();
  }
};

await check("win32", "session-end", {
  "clean-app": cleanApp("first"),
  "clean-app-main-last": cleanApp("last"),
  // It holds the session for as long as the write takes, and then goes by itself.
  "last-text": withWindows(async (app, windows) => {
    await typeLast(app);
    const since = Date.now();
    expect("the session may end", await windows.mayEnd(), false);
    const said = await endsInTime(app, since);
    savedLast(app);
    return `${said}, with the text on the disk`;
  }),
  "last-text-installer": forced(FORCED.closeApp, "first"),
  "last-text-installer-main-last": forced(FORCED.closeApp, "last"),
  "last-text-critical": forced(FORCED.critical, "first"),
  "last-text-critical-main-last": forced(FORCED.critical, "last"),
  // The job ends it, whatever it does (`process_tree.rs`).
  "stubborn-server": withWindows(async (app, windows) => {
    const file = join(app.file, "..", "server");
    const config = { id: "stubborn", transport: "stdio", command: process.execPath, args: [join(import.meta.dir, "stubborn-server.mjs"), file] };
    // The bridge waits five seconds for a command. The first program of a cold runner
    // can take more, and the answer of the app tells a slow start from an error.
    const start = Date.now();
    await app.read(`window.__connected = ""; window.__TAURI_INTERNALS__.invoke("ai_mcp_connect", ${JSON.stringify({ config })}).then((status) => { window.__connected = JSON.stringify(status); }, (error) => { window.__connected = "refused: " + error; }); return true;`);
    const answer = String(await until("the answer about the server", 60_000, () => app.read("return window.__connected;")));
    if (!answer.includes('"connected":true')) throw new Error(`the server after ${Date.now() - start} ms: ${answer}`);
    console.log(`the server is connected after ${Date.now() - start} ms`);
    await until("the program of the server", 20_000, () => existsSync(file));
    const pids = readFileSync(file, "utf8").split(" ").map(Number);
    const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect("the programs that run", pids.filter(isRunning).length, 2);
    await typeLast(app);
    const since = Date.now();
    await windows.end(true);
    const said = await endsInTime(app, since, LIMIT_MS + 1_000);
    savedLast(app);
    await until("the end of the server and its program", 2_000, () => !pids.some(isRunning));
    return `${said}, with the text on the disk; the server and its program ended too`;
  }),
  // Nobody sees the window while the app waits for a server that does not end.
  "stubborn-server-hidden": withWindows(async (app, windows) => {
    const file = join(app.file, "..", "server");
    const config = { id: "stubborn", transport: "stdio", command: process.execPath, args: [join(import.meta.dir, "stubborn-server.mjs"), file] };
    const start = Date.now();
    await app.read(`window.__connected = ""; window.__TAURI_INTERNALS__.invoke("ai_mcp_connect", ${JSON.stringify({ config })}).then((status) => { window.__connected = JSON.stringify(status); }, (error) => { window.__connected = "refused: " + error; }); return true;`);
    const answer = String(await until("the answer about the server", 60_000, () => app.read("return window.__connected;")));
    if (!answer.includes('"connected":true')) throw new Error(`the server after ${Date.now() - start} ms: ${answer}`);
    await until("the program of the server", 20_000, () => existsSync(file));
    const pids = readFileSync(file, "utf8").split(" ").map(Number);
    const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect("the programs that run", pids.filter(isRunning).length, 2);
    await typeLast(app);
    // The first helper waits for the answer of the app, which comes after the servers ended.
    const watcher = await Windows.start(app.pid, "first");
    const since = Date.now();
    const ending = windows.end(true);
    await until("the window to go away", 5_000, async () => (await watcher.tell("visible")) === "0");
    // A window that goes away with the app does it when they are gone already.
    expect("the programs that run when the window is gone", pids.filter(isRunning).length, 2);
    await watcher.stop();
    await ending;
    const said = await endsInTime(app, since, LIMIT_MS + 1_000);
    savedLast(app);
    await until("the end of the server and its program", 2_000, () => !pids.some(isRunning));
    return `${said}, with the text on the disk; the window was gone while the server still lived`;
  }),
  "draft": withWindows(async (app, windows) => {
    await app.openDraft();
    expect("the session may end", await windows.mayEnd(), false);
    expect("the reason", await windows.reason(), REASON);
    expect("the session may end, asked twice", await windows.mayEnd(), false);
    await windows.end(false);
    await app.staysWithOneQuestion("draft");
    expect("the reason with the question open", await windows.reason(), REASON);
    await app.press("Cancel");
    await until("the reason to go away", 5_000, async () => (await windows.reason()) === "");
    if (await app.read(`return ${EDITOR}.textContent;`) !== DRAFT) throw new Error("the draft is gone after Cancel");
    // A second shut down, later.
    expect("the session may end, later", await windows.mayEnd(), false);
    expect("the reason, later", await windows.reason(), REASON);
    await app.staysWithOneQuestion("draft");
    const since = Date.now();
    await app.press("Quit");
    return endsInTime(app, since);
  }),
  "shut-down-anyway": shutDownAnyway("first"),
  "shut-down-anyway-main-last": shutDownAnyway("last"),
  "file-not-saved": withWindows(async (app, windows) => {
    await windows.tell(`take ${app.file}`);
    await app.type("refused");
    expect("the session may end", await windows.mayEnd(), false);
    await app.staysWithOneQuestion("notes.md");
    expect("the reason", await windows.reason(), REASON);
    return "asked about the file";
  }),
  "hidden-window": withWindows(async (app, windows) => {
    await app.openDraft();
    const isVisible = () => app.bridge.invoke("plugin:window|is_visible", { label: "main" });
    await app.bridge.invoke("hide_main_window");
    await until("the window to hide", 5_000, async () => (await isVisible()) === false);
    expect("the session may end", await windows.mayEnd(), false);
    // Windows does not wait for an app that shows no window.
    expect("a window on the screen with the answer", windows.wasShown, true);
    await app.staysWithOneQuestion("draft");
    expect("a window on the screen with the question", await windows.tell("visible"), "1");
    return "the window came back with the question";
  }),
  "page-that-hangs": withWindows(async (app, windows) => {
    await app.openDraft();
    await app.read("setTimeout(() => { for (;;); }, 100); return true;");
    await Bun.sleep(500);
    return staysUntilThePersonEndsIt(app, windows);
  }),
  // Windows ends the page while the app holds the shut down: the app holds it still.
  "page-that-is-gone": withWindows(async (app, windows) => {
    await app.openDraft();
    expect("the session may end", await windows.mayEnd(), false);
    await endPage(app, windows);
    await Bun.sleep(5_000);
    expect("the app runs after 5 s", app.isRunning, true);
    expect("the reason after 5 s", await windows.reason(), REASON);
    expect("the copy of the app", await windows.tell("copy"), "0");
    const since = Date.now();
    await windows.end(true);
    return `stayed for 5 s, and ${await endsInTime(app, since)}`;
  }),
  // Nothing to lose holds nothing.
  "page-that-is-gone-clean": withWindows(async (app, windows) => {
    expect("the session may end", await windows.mayEnd(), true);
    expect("the reason", await windows.reason(), "");
    await endPage(app, windows);
    const since = Date.now();
    await windows.end(true);
    return endsInTime(app, since);
  }),
  "page-that-is-gone-then-cancel": withWindows(async (app, windows) => {
    await app.openDraft();
    expect("the session may end", await windows.mayEnd(), false);
    await endPage(app, windows);
    await windows.end(false);
    return startsAgain(app, windows);
  }),
  // The app starts again by itself, and a second end of that kind at once ends it for good.
  "browser-dies": withWindows(async (app, windows) => {
    if (!(Number(await windows.tell("end-page")) > 0)) throw new Error("no process of the page: this proves nothing");
    return startsAgain(app, windows);
  }),
  // The render process ends: the window comes back with the unsaved text.
  "page-dies-comes-back": withWindows(async (app, windows) => {
    await app.openDraft();
    await app.textIsKept();
    await endRender(app, windows);
    await pageBack(app);
    await until("the draft to come back", 10_000, () => app.read(`return ${EDITOR}?.textContent === ${JSON.stringify(DRAFT)};`));
    return "the page came back with the unsaved text";
  }),
  // Four ends in a row: the rule opens the last one without the tabs, and
  // the page still comes back each time, with no loop.
  "page-dies-four-times": withWindows(async (app, windows) => {
    for (let end = 1; end <= 4; end += 1) {
      await endRender(app, windows);
      await pageBack(app);
      expect(`the app runs after ${end} ends`, app.isRunning, true);
    }
    return "the page came back four times";
  }),
  // After several ends the rule waits before loading again: close during
  // that wait, with nothing kept, and the app ends in time.
  "page-dies-then-close": withWindows(async (app, windows) => {
    for (let end = 1; end <= 3; end += 1) {
      await endRender(app, windows);
      await pageBack(app);
    }
    // The fourth end opens the page again after a wait: close inside it.
    await endRender(app, windows);
    await windows.tell("close-window");
    return await endsInTime(app, Date.now());
  }),
  // With kept text, the first close brings the page back with the text in its tab, also
  // after several ends: only a text in a tab makes the app ask before it ends.
  "page-dies-then-close-keeps": withWindows(async (app, windows) => {
    await app.openDraft();
    await app.textIsKept();
    for (let end = 1; end <= 3; end += 1) {
      await endRender(app, windows);
      await pageBack(app);
    }
    await endRender(app, windows);
    // A double click: the second one must not end the app before the page is there.
    await windows.tell("close-window");
    await windows.tell("close-window");
    await pageBack(app);
    expect("the app runs after the close", app.isRunning, true);
    await app.draftIsBack();
    // The close button now hides the window, as on any page. The end of the session asks.
    expect("the session may end", await windows.mayEnd(), false);
    await windows.end(false);
    await app.staysWithOneQuestion("draft");
    return "the close brought the page back with the unsaved text, and the end of the session asked";
  }),
  // The page does not come back in time, with kept text: the system asks, once, and the
  // page comes back with the text when the person waits.
  "page-never-comes-then-waits": withWindows((app, windows) => withNoPage(app, windows, async (endOnceMore) => {
    await endOnceMore();
    await windows.tell(`press ${KEEP_WAITING}`);
    await pageBack(app, 12_000);
    await app.draftIsBack();
    return "the system asked, and the page came back with the draft";
  })),
  "page-never-comes-then-quits": withWindows((app, windows) => withNoPage(app, windows, async () => {
    await windows.tell(`press ${QUIT}`);
    return `the system asked, and it ended after ${await app.ends()} ms`;
  })),
  // The page was stuck past the two seconds, the person canceled the shut
  // down, and the page comes back, writes, and answers the old request: the
  // app stays open. A second shut down then ends it.
  "cancel-page-writes-stays-open": withWindows(async (app, windows) => {
    await typeLast(app);
    await app.read("setTimeout(() => { const started = Date.now(); while (Date.now() - started < 5000); }, 100); return true;");
    // It is stuck by now: before that, it writes at once and the app goes.
    await Bun.sleep(500);
    expect("the session may end", await windows.mayEnd(), false);
    await Bun.sleep(2_500);
    await windows.end(false);
    await Bun.sleep(5_000);
    expect("the app runs after the cancel", app.isRunning, true);
    savedLast(app);
    const since = Date.now();
    await windows.end(true);
    return await endsInTime(app, since);
  }),
  // The question was already on the screen, and a click on Quit after the
  // cancel still ends the app.
  "cancel-then-quit-ends": withWindows(async (app, windows) => {
    await app.openDraft();
    expect("the session may end", await windows.mayEnd(), false);
    await windows.end(false);
    await app.staysWithOneQuestion("draft");
    const since = Date.now();
    await app.press("Quit");
    return await endsInTime(app, since);
  }),
  // The page says nothing, and the windows share one limit.
  "page-that-hangs-critical": criticalWithPageThatHangs("first"),
  "page-that-hangs-critical-main-last": criticalWithPageThatHangs("last"),
  "still-starting": stillStarting("first"),
  "still-starting-main-last": stillStarting("last"),
});
