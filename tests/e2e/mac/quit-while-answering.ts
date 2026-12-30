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
import { check, type App } from "../session-end/app.ts";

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

const waits = [150, 200, 250, 300, 350, 400, 500, 700, 150, 200, 250, 300, 350, 400, 500, 700];
await check("darwin", "mac-quit", Object.fromEntries(waits.map((wait, at) => [`start-${at + 1}-after-${wait}-ms`, endsAfter(wait)])));
