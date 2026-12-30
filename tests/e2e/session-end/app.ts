// What the checks of the end of the app share: ../mac/system-quit.ts, linux.ts and
// windows.ts. It starts the built app, opens a file in it, types, makes a draft and
// reads what is asked, through the bridge that only debug builds have.
//
// <program> is a debug build with `tauri.e2e.conf.json` and the built frontend.
// Only the app that a check started is ended. The storage of `app.markdraw-e2e` is
// emptied.
import { existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { installLocalStorageMock } from "../../../packages/core/src/test-utils.ts";
import { setOpenRoots, setTabSession } from "../../../packages/core/src/tabs.ts";
import { connectBridge, type Bridge } from "../../../apps/desktop/e2e/bridge.ts";

export const PORT = 9323;
/** The app answers within two seconds; the rest is for a slow runner. */
export const END_MS = 8_000;
export const READY_MS = 60_000;
export const DRAFT = "only in memory";

const storage = installLocalStorageMock();

export async function until<T>(what: string, limit: number, read: () => Promise<T> | T): Promise<NonNullable<T>> {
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

/** The WebContent processes of this user on macOS: children of launchd, not of the app.
 *  `ps` tells the whole path of the program there. With no `-a`: the ones of another user
 *  are not of this app, and the system lets nobody else end them. */
function webContentPids(): number[] {
  const child = Bun.spawnSync(["ps", "-x", "-o", "pid=,comm="]);
  return new TextDecoder().decode(child.stdout)
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(?:.*\/)?com\.apple\.WebKit\.WebContent\s*$/.exec(line)?.[1])
    .filter((pid) => pid !== undefined)
    .map(Number);
}

export class App {
  bridge!: Bridge;
  /** The WebContent processes that were there before this app started. */
  webContentBefore: number[] | null = null;
  private constructor(readonly process: Bun.Subprocess, readonly file: string) {}

  /** The app writes to `output` when there is one, and to a file of its own if not. */
  static async start(program: string, root: string, name: string, output?: number): Promise<App> {
    if (await portIsOpen()) throw new Error(`Port ${PORT} is taken by a program this check did not start.`);
    // On a Mac, only on the GitHub runner: the page's process is a child of
    // launchd, so the one this app starts is found by what is new.
    const webContentBefore = process.platform === "darwin" && process.env.CI === "true" ? webContentPids() : null;
    const folder = join(root, name);
    mkdirSync(folder);
    const file = join(folder, "notes.md");
    writeFileSync(file, "old\n");
    const log = output ?? openSync(join(root, `${name}.log`), "w");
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
      // A group of its own, as a terminal gives to what it starts: a signal to all of
      // it (linux.ts) must not reach this check.
      detached: process.platform === "linux",
    });
    const app = new App(child, file);
    app.webContentBefore = webContentBefore;
    return app;
  }

  /** Ends the WebContent processes that are there since this app started: its page, and
   *  the one that WebKit may keep ready for the next page. The system starts them, not the
   *  app, so nothing tells whose they are: one of another program that started since would
   *  end too. That is why this is only for the GitHub runner, and refuses elsewhere. */
  endWebContent(): void {
    if (this.endNewWebContent() === 0) throw new Error("no WebContent process of the page: this proves nothing");
  }

  /** The same, with none to end allowed. Returns how many there were. */
  endNewWebContent(): number {
    if (process.platform !== "darwin" || process.env.CI !== "true" || !this.webContentBefore) {
      throw new Error("Ending the page process is only on the GitHub runner (CI=true).");
    }
    const fresh = webContentPids().filter((pid) => !this.webContentBefore!.includes(pid));
    for (const pid of fresh) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        // It ended between the list and the signal.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
        const line = Bun.spawnSync(["ps", "-o", "user=,pid=,ppid=,stat=,comm=", "-p", String(pid)]).stdout.toString().trim();
        throw new Error(`could not end a process of the page (${line || `${pid} is gone`}): ${error}`);
      }
    }
    return fresh.length;
  }

  get pid(): number {
    return this.process.pid;
  }

  get isRunning(): boolean {
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  /** The value of `body`, the inside of a function without `await`. */
  read = (body: string) => this.bridge.evalJs(`(() => { ${body} })()`);

  /** Talks to the page of the app. One that starts in the place of another takes the next
   *  port: the first one is still taken. */
  async connect(port = PORT): Promise<void> {
    this.bridge = await until("the bridge", READY_MS, () => connectBridge({ port, handshakeTimeoutMs: 5_000 }));
  }

  /** Opens `notes.md` in the editor, through the session that the app restores. */
  async open(): Promise<void> {
    await this.connect();
    await until("the page", READY_MS, () => this.read("return document.querySelector('[data-pane-index]') !== null;"));
    // The app keeps the path of a folder with these slashes on Windows too.
    const folder = resolve(this.file, "..").replaceAll("\\", "/");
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

  /** The app keeps an unsaved text for the next page half a second after it changes, and
   *  shows nothing when it did: a page that ends before that loses it. */
  textIsKept = () => Bun.sleep(2_000);

  /** Types at the end of the editor on the screen. */
  async type(text: string): Promise<void> {
    await this.read(`const editor = ${EDITOR}; editor.focus(); getSelection().selectAllChildren(editor); getSelection().collapseToEnd(); return document.execCommand("insertText", false, ${JSON.stringify(text)});`);
    await until(`"${text}" in the editor`, 5_000, () => this.read(`return ${EDITOR}.textContent.includes(${JSON.stringify(text)});`));
  }

  async openDraft(): Promise<void> {
    await this.read(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ${process.platform === "darwin" ? "metaKey" : "ctrlKey"}: true, shiftKey: true, bubbles: true, cancelable: true })); return true;`);
    await until("the command of a new draft", 5_000, () => this.read(`const option = [...document.querySelectorAll('[role="option"]')].find((el) => /new scratch.*markdown/i.test(el.textContent)); option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })); return option !== undefined;`));
    await until("an empty draft", 5_000, () => this.read(`return ${EDITOR}?.textContent === "";`));
    await this.type(DRAFT);
  }

  /** The draft has its text again, in its tab. The tab in front can be the one of the file:
   *  a page that ends while it still opens its tabs leaves that one as the last in use. */
  async draftIsBack(): Promise<void> {
    // After several ends the page opens without its tabs, and offers the text.
    await this.read(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Open the unsaved text")?.click(); return true;`);
    await until("the draft to come back", 15_000, () => this.read(`if (${EDITOR}?.textContent === ${JSON.stringify(DRAFT)}) return true; document.querySelector('[data-tab-id^="__scratch__::"] .tab-bar-item')?.click(); return false;`));
  }

  questions = async () => JSON.parse(String(await this.read(
    `return JSON.stringify([...document.querySelectorAll('[role="alertdialog"]')].map((el) => el.textContent));`))) as string[];

  async press(label: string): Promise<void> {
    const found = await this.read(`const button = [...document.querySelectorAll('[role="alertdialog"] button')].find((el) => el.textContent.trim() === ${JSON.stringify(label)}); button?.click(); return button !== undefined;`);
    if (found !== true) throw new Error(`The question has no "${label}" button`);
  }

  /** How long the process takes to end from now, by itself and with no error. */
  async ends(): Promise<number> {
    const before = Date.now();
    const { exitCode, signalCode } = await this.endsSomehow();
    if (exitCode !== 0) throw new Error(`the process did not end by itself: code ${exitCode}, signal ${signalCode}`);
    return Date.now() - before;
  }

  async endsSomehow() {
    await until("the end of the process", END_MS, () => !this.isRunning);
    const { exitCode, signalCode } = this.process;
    return { exitCode, signalCode };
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
export const EDITOR = `[...document.querySelectorAll(".cm-content")].find((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible")`;

/** `run` returns what it saw, for the log. */
export type Cases = Record<string, (app: App) => Promise<string>>;

/** Runs each case on an app of its own, with the output that `outputOf` gives to it,
 *  if any, and ends the program: with 1 when one failed.
 *  The program is the first argument; the names of cases after it, if any, are the
 *  only ones that run. The logs are in `.tmp/<name>`. */
export async function check(platform: NodeJS.Platform, name: string, cases: Cases, outputOf?: (each: string) => number | undefined): Promise<never> {
  const program = resolve(process.argv[2] ?? "");
  if (process.platform !== platform) throw new Error(`This check is for ${platform} only.`);
  if (!process.argv[2] || !existsSync(program)) throw new Error(`No program at ${program}`);
  const names = process.argv.length > 3 ? process.argv.slice(3) : Object.keys(cases);
  for (const each of names) if (!cases[each]) throw new Error(`No case "${each}": ${Object.keys(cases).join(", ")}`);

  mkdirSync(`.tmp/${name}`, { recursive: true });
  const root = mkdtempSync(resolve(`.tmp/${name}/run-`));
  let failures = 0;
  for (const each of names) {
    let app: App | undefined;
    try {
      app = await App.start(program, root, each, outputOf?.(each));
      console.log(`PASS ${each}: ${await cases[each]!(app)}`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL ${each}: ${(error as Error).message}`);
      if (app) console.log(`  ${await Promise.race([app.seen(), Bun.sleep(5_000).then(() => "the page says nothing")]).catch(String)}`);
    } finally {
      await app?.stop();
    }
  }
  if (failures === 0) rmSync(root, { recursive: true, force: true });
  console.log(`${names.length - failures} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}
