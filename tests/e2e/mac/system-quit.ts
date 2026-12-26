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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { installLocalStorageMock } from "../../../packages/core/src/test-utils.ts";
import { setOpenRoots, setTabSession } from "../../../packages/core/src/tabs.ts";
import { connectBridge, type Bridge } from "../../../apps/desktop/e2e/bridge.ts";

const PORT = 9323;
/** The app answers within two seconds; the rest is for a slow runner. */
const END_MS = 8_000;
const READY_MS = 60_000;
const DRAFT = "only in memory";

const program = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin") throw new Error("This check is for macOS only.");
if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);

mkdirSync(".tmp/mac-quit", { recursive: true });
const root = mkdtempSync(resolve(".tmp/mac-quit/run-"));
const storage = installLocalStorageMock();

async function until<T>(what: string, limit: number, read: () => Promise<T> | T): Promise<NonNullable<T>> {
  const end = Date.now() + limit;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(50);
  }
  throw new Error(`${what}: not within ${limit} ms (last: ${String(last)})`);
}

const portIsOpen = () => new Promise<boolean>((done) => {
  const socket = connect({ host: "127.0.0.1", port: PORT });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", () => done(false));
});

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

class App {
  bridge!: Bridge;
  private constructor(readonly process: Bun.Subprocess, readonly file: string) {}

  static async start(name: string): Promise<App> {
    if (await portIsOpen()) throw new Error(`Port ${PORT} is taken by a program this check did not start.`);
    const folder = join(root, name);
    mkdirSync(folder);
    const file = join(folder, "notes.md");
    writeFileSync(file, "old\n");
    const log = openSync(join(root, `${name}.log`), "w");
    const child = Bun.spawn([program], {
      cwd: folder,
      env: {
        ...process.env,
        TAURI_MCP_BRIDGE_PORT: String(PORT),
        MARKDRAW_BACKGROUND: "0",
        MARKDRAW_KEYRING_SERVICE: "app.markdraw-e2e",
        MARKDRAW_KEYRING_STORE: "memory",
      },
      stdio: ["ignore", log, log],
    });
    return new App(child, file);
  }

  get isRunning(): boolean {
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  /** The value of `body`, the inside of a function without `await`. */
  read = (body: string) => this.bridge.evalJs(`(() => { ${body} })()`);

  /** Opens `notes.md` in the editor, through the session that the app restores. */
  async open(): Promise<void> {
    this.bridge = await until("the bridge", READY_MS, () => connectBridge({ port: PORT, handshakeTimeoutMs: 5_000 }));
    await until("the page", READY_MS, () => this.read("return document.querySelector('[data-pane-index]') !== null;"));
    const folder = resolve(this.file, "..");
    storage.clear();
    setOpenRoots([{ id: folder, path: folder }]);
    const tab = { id: `${folder}::notes.md`, filePath: "notes.md", rootId: folder, fileName: "notes.md", isPinned: true, editorMode: "preview" as const };
    setTabSession({ tabs: [tab], activeTabId: tab.id }, "markdraw-tab-session-pane-0");
    const entries = Array.from({ length: storage.length }, (_, i) => storage.key(i)!).map((key) => [key, storage.getItem(key)]);
    // As the page leaves: until then its own start still writes "no folder open".
    await this.read(`addEventListener("pagehide", () => { localStorage.clear(); for (const [key, value] of ${JSON.stringify(entries)}) localStorage.setItem(key, value); }); window.__before = true; setTimeout(() => location.reload(), 0); return true;`);
    // A file comes back in Preview, whatever mode it was left in.
    await until("notes.md in the editor", READY_MS, () => this.read(`if (window.__before) return false; if (${EDITOR}?.textContent === "old") return true; [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.trim() === "Edit" && !el.disabled && el.getAttribute("aria-disabled") !== "true" && el.getAttribute("aria-selected") !== "true")?.click(); return false;`));
  }

  /** Types at the end of the editor on the screen. */
  async type(text: string): Promise<void> {
    await this.read(`const editor = ${EDITOR}; editor.focus(); getSelection().selectAllChildren(editor); getSelection().collapseToEnd(); return document.execCommand("insertText", false, ${JSON.stringify(text)});`);
    await until(`"${text}" in the editor`, 5_000, () => this.read(`return ${EDITOR}.textContent.includes(${JSON.stringify(text)});`));
  }

  async openDraft(): Promise<void> {
    await this.read(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", metaKey: true, shiftKey: true, bubbles: true, cancelable: true })); return true;`);
    await until("the command of a new draft", 5_000, () => this.read(`const option = [...document.querySelectorAll('[role="option"]')].find((el) => /new scratch.*markdown/i.test(el.textContent)); option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })); return option !== undefined;`));
    await until("an empty draft", 5_000, () => this.read(`return ${EDITOR}?.textContent === "";`));
    await this.type(DRAFT);
  }

  questions = async () => JSON.parse(String(await this.read(
    `return JSON.stringify([...document.querySelectorAll('[role="alertdialog"]')].map((el) => el.textContent));`))) as string[];

  async press(label: string): Promise<void> {
    const found = await this.read(`const button = [...document.querySelectorAll('[role="alertdialog"] button')].find((el) => el.textContent.trim() === ${JSON.stringify(label)}); button?.click(); return button !== undefined;`);
    if (found !== true) throw new Error(`The question has no "${label}" button`);
  }

  async ask(justBefore?: () => Promise<void>): Promise<void> {
    const said = await askToEnd(this.process.pid, justBefore);
    if (said !== "true") throw new Error(`The system did not send the request: ${said}`);
  }

  async ends(): Promise<number> {
    const before = Date.now();
    await until("the end of the process", END_MS, () => !this.isRunning);
    const { exitCode, signalCode } = this.process;
    if (exitCode !== 0) throw new Error(`the process did not end by itself: code ${exitCode}, signal ${signalCode}`);
    return Date.now() - before;
  }

  /** The process is there, with one question that has `text`, now and after the
   *  time in which it would have ended. */
  async staysWithOneQuestion(text: string): Promise<void> {
    await until("the question", END_MS, async () => {
      if (!this.isRunning) throw new Error("the process ended");
      return (await this.questions()).length > 0;
    });
    await Bun.sleep(3_000);
    if (!this.isRunning) throw new Error("the process ended with the question open");
    const questions = await this.questions();
    if (questions.length !== 1 || !questions[0]!.includes(text)) throw new Error(`questions: ${JSON.stringify(questions)}`);
  }

  /** What the page shows and keeps, for the log of a failure. */
  async seen(): Promise<string> {
    if (!this.isRunning) return `the process ended: code ${this.process.exitCode}, signal ${this.process.signalCode}`;
    return String(await this.read(`return JSON.stringify({ url: location.href, state: document.readyState, visibility: document.visibilityState, before: window.__before, storage: { ...localStorage }, editors: [...document.querySelectorAll(".cm-content")].map((el) => [el.textContent, el.getClientRects().length, getComputedStyle(el).visibility]), text: document.body.innerText.slice(0, 800) });`));
  }

  async stop(): Promise<void> {
    try { this.bridge?.close(); } catch { /* it ended first */ }
    if (this.isRunning) this.process.kill("SIGKILL");
    await this.process.exited;
    await until("the port to be free", 10_000, async () => !(await portIsOpen()));
  }
}

/** The editor that a person sees. */
const EDITOR = `[...document.querySelectorAll(".cm-content")].find((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible")`;

/** `run` returns what it saw, for the log. */
const cases: Record<string, (app: App) => Promise<string>> = {
  async "clean-app"(app) {
    await app.open();
    await app.ask();
    return `ended after ${await app.ends()} ms`;
  },
  async "last-text"(app) {
    await app.open();
    await app.ask(async () => {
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
    await Promise.all([app.ask(), app.ask()]);
    await app.staysWithOneQuestion("draft");
    await app.ask();
    await app.staysWithOneQuestion("draft");
    await app.press("Cancel");
    await until("no question", 5_000, async () => (await app.questions()).length === 0);
    await Bun.sleep(3_000);
    if (!app.isRunning) throw new Error("the process ended after Cancel");
    if (await app.read(`return ${EDITOR}.textContent;`) !== DRAFT) throw new Error("the draft is gone after Cancel");
    await app.ask();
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
      await app.ask();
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
    await app.ask();
    await app.staysWithOneQuestion("draft");
    if (await isVisible() !== true) throw new Error("the question is in a hidden window");
    return "the window came back with the question";
  },
  async "page-that-hangs"(app) {
    await app.open();
    await app.read("setTimeout(() => { for (;;); }, 100); return true;");
    await Bun.sleep(500);
    await app.ask();
    return `ended after ${await app.ends()} ms`;
  },
  // As early as the system knows the app: its page may not listen yet.
  async "still-starting"(app) {
    await until("the system to know the app", READY_MS, async () => (await askToEnd(app.process.pid)) === "true");
    return `ended after ${await app.ends()} ms`;
  },
};

let failures = 0;
for (const [name, run] of Object.entries(cases)) {
  let app: App | undefined;
  try {
    app = await App.start(name);
    console.log(`PASS ${name}: ${await run(app)}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
    if (app) console.log(`  ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
  } finally {
    await app?.stop();
  }
}
if (failures === 0) rmSync(root, { recursive: true, force: true });
console.log(`${Object.keys(cases).length - failures} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
