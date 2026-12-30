// On a real Mac: the system asks the built app to end while the app answers the page.
//
//   bun tests/e2e/mac/quit-while-answering.ts <program>
//
// <program> is the same debug build as for system-quit.ts. On a Mac, a worker of the async
// runtime that gives an answer to the page waits for the main thread. If the end of the
// app makes the main thread wait for the runtime, with every worker there, the app stays
// for ever (`exit_wait.rs`). The first second of the app has the most answers, and one
// worker alone is easily held: with the defect, 23 of 60 starts never ended, after each of
// these waits. They go up to 700 ms for a slow computer, whose page asks later.
//
// It starts and ends only the app it is given. It empties the storage of
// `app.markdraw-e2e`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, until, type App } from "../session-end/app.ts";

process.env.TOKIO_WORKER_THREADS = "1";

/** Asks the app to end, as the Dock does, `wait` ms after the system knows it. The system
 *  refuses a request that comes too early: then it is sent again. */
async function askWhileStarting(pid: number, wait: number): Promise<void> {
  const script = `ObjC.import("AppKit");
    const find = () => $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
    const end = Date.now() + 20000;
    let app = find();
    while (app.isNil() && Date.now() < end) { delay(0.005); app = find(); }
    delay(${wait / 1_000});
    let sent = app.terminate;
    while (!sent && Date.now() < end) { delay(0.02); sent = app.terminate; }
    String(sent);`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "inherit" });
  const said = (await new Response(child.stdout).text()).trim();
  await child.exited;
  if (said !== "true") throw new Error(`The system did not send the request: ${said}`);
}

const endsAfter = (wait: number) => async (app: App) => {
  await askWhileStarting(app.pid, wait);
  return `ended after ${await app.ends()} ms`;
};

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

/** Asks the app to end, as the Dock does, and waits until its window left the screen. */
async function windowLeaves(pid: number): Promise<void> {
  const script = `ObjC.import("AppKit");
    ObjC.import("CoreGraphics");
    const isShown = () => ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)))
      .some((each) => each.kCGWindowOwnerPID === ${pid} && each.kCGWindowLayer === 0);
    const until = (done) => { const end = Date.now() + 10000; while (Date.now() < end) { if (done()) return true; delay(0.02); } return false; };
    const seen = until(isShown);
    const sent = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).terminate;
    [seen, sent, until(() => !isShown())].join(" ");`;
  const child = Bun.spawn(["osascript", "-l", "JavaScript", "-e", script], { stdout: "pipe", stderr: "inherit" });
  const said = (await new Response(child.stdout).text()).trim();
  await child.exited;
  if (said !== "true true true") throw new Error(`The window was seen, the request was sent, the window left: ${said}`);
}

const waits = [150, 200, 250, 300, 350, 400, 500, 700, 150, 200, 250, 300, 350, 400, 500, 700];
await check("darwin", "mac-quit", {
  ...Object.fromEntries(waits.map((wait, at) => [`start-${at + 1}-after-${wait}-ms`, endsAfter(wait)])),
  async "stubborn-server-hidden"(app) {
    const file = await stubbornServer(app);
    const pids = readFileSync(file, "utf8").split(" ").map(Number);
    const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (pids.filter(isRunning).length !== 2) throw new Error(`no server: ${pids.join()}`);
    await windowLeaves(app.pid);
    // The app waits for them: a window that goes away with it does so when they are gone.
    if (pids.filter(isRunning).length !== 2) throw new Error("the window stayed until the servers ended");
    const ms = await app.ends();
    await until("the end of the server and its program", 5_000, () => !pids.some(isRunning));
    return `the window left first, and the app ${ms} ms later with code 0; the server and its program ended too`;
  },
});
