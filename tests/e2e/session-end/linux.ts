// MRK-336, on Linux: a signal ends the built app, as the end of the session does,
// and this reads what is on the disk, how long it took and the exit code.
//
//   bun tests/e2e/session-end/linux.ts <program> [cases]
//
// What <program> is: app.ts. Nothing here ends a session, and no signal goes to a
// process that this check did not start.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { check, DRAFT, READY_MS, until, type App } from "./app.ts";

/** What the app has to end, with a page that answers. */
const LIMIT_MS = 2_000;
/** A page that hangs has all of it, and then the app ends. */
const HANG_LIMIT_MS = LIMIT_MS + 1_000;
/** The page process that lost the app. WebKit gives up on a page that hangs after ten
 *  seconds. */
const ORPHAN_MS = 15_000;
/** An MCP server that ignores everything has this at the end of a session, and more when
 *  the person quits (`mcp_programs.rs`). */
const SERVER_MS = { session: 1_000, quit: 2_500 };
/** SIGHUP, SIGINT and SIGTERM in the masks of `/proc/<pid>/status`: bit 0 is signal 1. */
const END_SIGNALS = 0x4003n;

// The app finds this program first when it opens a link: it writes its own signals, and
// no browser opens.
mkdirSync(".tmp", { recursive: true });
const programs = mkdtempSync(resolve(".tmp/session-end-bin-"));
const opened = join(programs, "opened");
writeFileSync(join(programs, "xdg-open"), `#!/bin/sh\ngrep Sig /proc/self/status > "${opened}.part" && mv "${opened}.part" "${opened}"\n`);
chmodSync(join(programs, "xdg-open"), 0o755);
process.env.PATH = `${programs}${delimiter}${process.env.PATH}`;

/** The two ends of a new terminal, as the window of one has: what is written to `inside`
 *  comes out of `outside`. */
function openTerminal(): { outside: number; inside: number } {
  const { symbols } = dlopen("libc.so.6", {
    openpty: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const ends = new Int32Array(2);
  if (symbols.openpty(ptr(ends), ptr(ends, 4), null, null, null) !== 0) throw new Error("no terminal");
  // F_SETFD, FD_CLOEXEC: the app would hold the terminal open by itself.
  for (const end of ends) symbols.fcntl(end, 2, 1);
  return { outside: ends[0]!, inside: ends[1]! };
}
let terminal: ReturnType<typeof openTerminal> | undefined;

const textOf = (app: App) => readFileSync(app.file, "utf8");

function endedWithin(ms: number, limit: number): string {
  if (ms > limit) throw new Error(`it took ${ms} ms to end, over ${limit}`);
  return `ended after ${ms} ms with code 0`;
}

type Send = (app: App, ...signals: NodeJS.Signals[]) => void;

const toApp: Send = (app, ...signals) => { for (const signal of signals) process.kill(app.pid, signal); };

/** As Ctrl+C and a terminal that closes: all the programs of the app get it. */
const toGroup: Send = (app, ...signals) => {
  const pages = webkitOf(app);
  for (const { pid } of [{ pid: app.pid }, ...pages]) {
    const group = Number(statOf(pid)![2]);
    if (group !== app.pid) throw new Error(`process ${pid} is in the group ${group}: this proves nothing`);
  }
  for (const signal of signals) process.kill(-app.pid, signal);
};

/** As systemd ends the scope of an app: one by one. The app is the last one here, so
 *  the page has the signal before anybody asks it to write. */
const toScope: Send = (app, ...signals) => {
  webkitOf(app);
  // Read once: the first signal can already end some of them.
  const everyone = [...descendantsOf(app.pid), { pid: app.pid }];
  for (const signal of signals) for (const { pid } of everyone) process.kill(pid, signal);
};

/** Types, and at once sends `signals`: the text must be on the disk. */
async function lastText(app: App, send: Send, ...signals: NodeJS.Signals[]): Promise<string> {
  await app.open();
  await app.type("typed just now");
  if (textOf(app) !== "old\n") throw new Error("the autosave came first: this proves nothing");
  const programs = descendantsOf(app.pid);
  send(app, ...signals);
  const said = endedWithin(await app.ends(), LIMIT_MS);
  if (!textOf(app).includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(textOf(app))}`);
  await allEnd(programs);
  return `${said}, with the text on the disk; its ${programs.length} programs ended too`;
}

const hang = async (app: App) => {
  await app.read("setTimeout(() => { for (;;); }, 100); return true;");
  await Bun.sleep(500);
};

interface Program { pid: number; name: string; started: string }

/** The fields of `/proc/<pid>/stat` after the name: the state, the parent, the group.
 *  None when the process ended. */
function statOf(pid: number): string[] | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? undefined : fields;
  } catch {
    return undefined;
  }
}

/** The processes that `parent` started and that have not ended. */
function childrenOf(parent: number): Program[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).flatMap((pid) => {
    const stat = statOf(pid);
    if (Number(stat?.[1]) !== parent) return [];
    try {
      return [{ pid, name: readFileSync(`/proc/${pid}/comm`, "utf8").trim(), started: stat![19]! }];
    } catch {
      return []; // It ended meanwhile.
    }
  });
}

const descendantsOf = (parent: number): Program[] =>
  childrenOf(parent).flatMap((child) => [child, ...descendantsOf(child.pid)]);

/** The page process and the network process. */
function webkitOf(app: App): Program[] {
  const found = descendantsOf(app.pid).filter(({ name }) => /^WebKit(Web|Network)Pr/.test(name));
  for (const kind of ["WebKitWeb", "WebKitNetwork"]) {
    if (!found.some(({ name }) => name.startsWith(kind))) throw new Error(`no ${kind} process: ${found.map(({ name }) => name).join()}`);
  }
  return found;
}

/** Until none of `programs` is there. A number that another process took does not count. */
async function allEnd(programs: Program[], limit = 5_000): Promise<number> {
  const before = Date.now();
  const left = () => programs.filter(({ pid, started }) => statOf(pid)?.[19] === started);
  await until("the end of its programs", limit, () => left().length === 0).catch((error: Error) => {
    throw new Error(`${error.message}; left: ${left().map(({ name }) => name).join(", ")}`);
  });
  return Date.now() - before;
}

/** The signals that `status` says are blocked, ignored or caught, of the three. */
function signalsIn(status: string): string {
  return ["SigBlk", "SigIgn", "SigCgt"].map((field) => {
    const mask = new RegExp(`^${field}:\\s*([0-9a-f]+)$`, "m").exec(status)?.[1];
    if (mask === undefined) throw new Error(`no ${field} in ${JSON.stringify(status)}`);
    return `${field} ${(BigInt(`0x${mask}`) & END_SIGNALS).toString(16)}`;
  }).join(", ");
}

/** Connects to an MCP server that ends by nothing, and gives it and its program. */
async function stubbornServer(app: App): Promise<Program[]> {
  const file = join(resolve(app.file, ".."), "server");
  const config = { id: "stubborn", transport: "stdio", command: process.execPath, args: [join(import.meta.dir, "stubborn-server.mjs"), file] };
  await app.bridge.invoke("ai_mcp_connect", { config });
  await until("the program of the server", 10_000, () => existsSync(file));
  const pids = readFileSync(file, "utf8").split(" ").map(Number);
  const found = descendantsOf(app.pid).filter(({ pid }) => pids.includes(pid));
  if (found.length !== 2) throw new Error(`${found.length} of the 2 programs run`);
  return found;
}

/** Whether the main window is on the screen, through the bridge of Rust: it
 *  does not need the page, which a session end may already have ended. */
async function mainWindowVisible(app: App): Promise<boolean> {
  const windows = await app.bridge.send("list_windows") as { label: string; visible: boolean }[];
  const main = windows.find(({ label }) => label === "main");
  if (!main) throw new Error(`no main window: ${JSON.stringify(windows)}`);
  return main.visible;
}

/** The window is gone while a server that ends at once is still there: the
 *  hide runs after the page answered and before the servers end. */
async function hiddenWhileServerLives(app: App, server: Program[]): Promise<string> {
  const stillThere = () => server.filter(({ pid, started }) => statOf(pid)?.[19] === started);
  await until("the window to go away with the server still there", 5_000, async () => {
    return !(await mainWindowVisible(app)) && stillThere().length === server.length;
  });
  return "the window was gone while the server still lived";
}

/** Types, `leave`s, and neither the text nor a program of the server may be left. */
async function leavesNoServer(app: App, limit: number, leave: () => Promise<unknown> | unknown): Promise<string> {
  await app.open();
  const server = await stubbornServer(app);
  await app.type("typed just now");
  await leave();
  const said = endedWithin(await app.ends(), limit);
  if (!textOf(app).includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(textOf(app))}`);
  // The app waited for them.
  await allEnd(server, 500);
  return `${said}, with the text on the disk; the server and its program ended too`;
}

const UNTOUCHED = "SigBlk 0, SigIgn 0, SigCgt 0";

/** A crash of the app: nothing of it may stay. */
async function killed(app: App, before: () => Promise<void>): Promise<string> {
  await app.open();
  await before();
  const programs = descendantsOf(app.pid);
  const pages = webkitOf(app);
  process.kill(app.pid, "SIGKILL");
  await app.endsSomehow();
  const ms = await allEnd(programs, ORPHAN_MS);
  return `${pages.map(({ name }) => name).join(" and ")} ended ${ms} ms after the app`;
}

await check("linux", "session-end", {
  async "clean-app"(app) {
    await app.open();
    process.kill(app.pid, "SIGTERM");
    return endedWithin(await app.ends(), LIMIT_MS);
  },
  "last-text": (app) => lastText(app, toApp, "SIGTERM"),
  "last-text-interrupt": (app) => lastText(app, toGroup, "SIGINT"),
  // The window of the terminal closes: nothing can be written there any more.
  "last-text-hangup": (app) => lastText(app, (...args) => {
    closeSync(terminal!.inside);
    closeSync(terminal!.outside);
    toGroup(...args);
  }, "SIGHUP"),
  "whole-scope": (app) => lastText(app, toScope, "SIGTERM"),
  // What systemd sends to all of a session (`SendSIGHUP=`).
  "last-text-session": (app) => lastText(app, toScope, "SIGTERM", "SIGHUP"),
  async "last-text-hidden"(app) {
    await app.open();
    await app.bridge.invoke("hide_main_window");
    await until("the window to hide", 5_000, async () => (await app.bridge.invoke("plugin:window|is_visible", { label: "main" })) === false);
    await app.type("typed just now");
    process.kill(app.pid, "SIGTERM");
    const said = endedWithin(await app.ends(), LIMIT_MS);
    if (!textOf(app).includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(textOf(app))}`);
    return said;
  },
  async "draft"(app) {
    await app.open();
    await app.openDraft();
    process.kill(app.pid, "SIGTERM");
    const said = endedWithin(await app.ends(), LIMIT_MS);
    const folder = resolve(app.file, "..");
    const files = readdirSync(folder);
    if (files.join() !== "notes.md" || textOf(app).includes(DRAFT)) throw new Error(`the draft is on the disk: ${files.join()}`);
    return `${said}; the draft is in no file of the folder`;
  },
  async "question-open"(app) {
    await app.open();
    await app.openDraft();
    // As another system asks: the number is of no request, so nobody waits.
    await app.bridge.emit("system-quit", 0);
    await app.staysWithOneQuestion("draft");
    process.kill(app.pid, "SIGTERM");
    return endedWithin(await app.ends(), LIMIT_MS);
  },
  async "page-that-hangs"(app) {
    await app.open();
    await hang(app);
    const programs = descendantsOf(app.pid);
    webkitOf(app);
    toGroup(app, "SIGTERM");
    const said = endedWithin(await app.ends(), HANG_LIMIT_MS);
    // By itself it would stay for ten seconds, and the session would wait for it.
    return `${said}; its programs ended ${await allEnd(programs, 2_000)} ms later`;
  },
  async "second-signal"(app) {
    await app.open();
    await hang(app);
    process.kill(app.pid, "SIGTERM");
    await Bun.sleep(300);
    if (!app.isRunning) throw new Error("the first one did not wait for the page");
    const before = Date.now();
    process.kill(app.pid, "SIGTERM");
    const { exitCode, signalCode } = await app.endsSomehow();
    if (signalCode !== "SIGTERM") throw new Error(`code ${exitCode}, signal ${signalCode}`);
    if (Date.now() - before > 1_000) throw new Error(`${Date.now() - before} ms after the second one`);
    return `ended by the second one after ${Date.now() - before} ms`;
  },
  async "child-programs"(app) {
    await app.open();
    // An MCP server that never answers. It ends because its input closes.
    await app.read(`void window.__TAURI_INTERNALS__.invoke("ai_mcp_connect", { config: { id: "silent", transport: "stdio", command: "cat" } }).catch(() => {}); return true;`);
    const [server] = await until("the MCP server", 10_000, () => {
      const found = childrenOf(app.pid).filter(({ name }) => name === "cat");
      return found.length > 0 ? found : undefined;
    });
    const signals = signalsIn(readFileSync(`/proc/${server!.pid}/status`, "utf8"));
    if (signals !== UNTOUCHED) throw new Error(`the server got ${signals}`);
    const started = descendantsOf(app.pid);
    process.kill(app.pid, "SIGTERM");
    const said = endedWithin(await app.ends(), LIMIT_MS);
    await allEnd(started);
    return `${said}; ${started.length} programs ended with it, the server ${server!.pid} too`;
  },
  // The app only, as `systemctl kill --kill-whom=main`: nobody else tells the server.
  "stubborn-server": (app) => leavesNoServer(app, LIMIT_MS + SERVER_MS.session, () => process.kill(app.pid, "SIGTERM")),
  // "Quit": the page saves and asks, and then calls the same exit. The number is of no
  // request, so nobody waits for its answer.
  "stubborn-server-quit": (app) => leavesNoServer(app, LIMIT_MS + SERVER_MS.quit, () => app.bridge.emit("system-quit", 0)),
  async "stubborn-server-hidden"(app) {
    await app.open();
    const server = await stubbornServer(app);
    await app.type("typed just now");
    process.kill(app.pid, "SIGTERM");
    const hiddenPromise = hiddenWhileServerLives(app, server);
    const said = endedWithin(await app.ends(), LIMIT_MS + SERVER_MS.session);
    if (!textOf(app).includes("typed just now")) throw new Error(`the disk has ${JSON.stringify(textOf(app))}`);
    await allEnd(server, 500);
    return `${said}, with the text on the disk; ${await hiddenPromise}`;
  },
  async "stubborn-server-page-that-hangs"(app) {
    await app.open();
    const server = await stubbornServer(app);
    await hang(app);
    process.kill(app.pid, "SIGTERM");
    const said = endedWithin(await app.ends(), HANG_LIMIT_MS + SERVER_MS.session);
    await allEnd(server, 500);
    return `${said}; the server and its program ended too`;
  },
  // Only the processes of WebKit get the signals blocked: a browser that the app opens
  // lives longer than it, and must end as usual.
  async "opened-link"(app) {
    await app.open();
    // The kernel lists the children of each thread; the main one has the number of the app.
    const ofMain = readFileSync(`/proc/${app.pid}/task/${app.pid}/children`, "utf8").trim().split(" ").map(Number);
    if (!webkitOf(app).every(({ pid }) => ofMain.includes(pid))) throw new Error("another thread started WebKit");
    const page = webkitOf(app).map(({ pid, name }) => `${name} ${signalsIn(readFileSync(`/proc/${pid}/status`, "utf8")).split(",")[0]}`);
    await app.bridge.invoke("plugin:opener|open_url", { url: "https://example.com/" });
    await until("the program that opens links", 10_000, () => existsSync(opened));
    const signals = signalsIn(readFileSync(opened, "utf8"));
    if (signals !== UNTOUCHED) throw new Error(`the browser would get ${signals}`);
    return `the browser gets ${signals}; ${page.join(", ")}`;
  },
  // Nobody tells the processes of WebKit to end: they see that the app is gone.
  "killed": (app) => killed(app, async () => {}),
  "killed-page-that-hangs": (app) => killed(app, () => hang(app)),
  // The page may not listen yet, and before that no signal is handled.
  async "still-starting"(app) {
    await until("the window", READY_MS, () => childrenOf(app.pid).some(({ name }) => name.startsWith("WebKitWebProces")));
    process.kill(app.pid, "SIGTERM");
    const before = Date.now();
    const { exitCode, signalCode } = await app.endsSomehow();
    if (exitCode !== 0 && signalCode !== "SIGTERM") throw new Error(`code ${exitCode}, signal ${signalCode}`);
    if (Date.now() - before > HANG_LIMIT_MS) throw new Error(`it took ${Date.now() - before} ms`);
    return `ended after ${Date.now() - before} ms: code ${exitCode}, signal ${signalCode}`;
  },
}, (each) => {
  if (each !== "last-text-hangup") return undefined;
  terminal = openTerminal();
  return terminal.inside;
});
