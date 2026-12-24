// Opens the isolated e2e app on Windows and keeps it open: what
// `E2E_HOLD=1 bash scripts/run-e2e.sh` does on Linux and macOS. That script
// holds the reasons for the ports, the identifier and the keyring variables;
// run-e2e-windows.test.ts fails when the two differ.
//
// `taskkill /T`, which the engine ends the run with, goes from parent to child
// and stops at a process that has ended. Under Git Bash the parent of a native
// program has ended, so there is no shell here. The chain is
//   engine > bun (this file) > node (the tauri CLI) > cargo > the app
//                                                   > cmd > bun > vite
// `@tauri-apps/cli` has no program of its own on any system: it is a library
// that `node` loads through `tauri.js`, which the shim in `.bin` runs too.
import { connect } from "node:net";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DESKTOP = join(ROOT, "apps/desktop");
const POLL_MS = 250;
const CLOSE_MS = 5_000;

type Variables = Record<string, string | undefined>;

/** What the app is started with, from the variables of this process. */
export function launchPlan(env: Variables) {
  const host = env.TAURI_MCP_BRIDGE_HOST || "127.0.0.1";
  const bridgePort = env.TAURI_MCP_BRIDGE_PORT || "9323";
  const vitePort = env.MARKDRAW_VITE_PORT || "2446";
  const args = ["dev", "--config", "src-tauri/tauri.dev.conf.json", "--config", "src-tauri/tauri.e2e.conf.json"];
  // tauri.e2e.conf.json has the default port. `--config` also takes JSON.
  if (vitePort !== "2446") {
    args.push("--config", JSON.stringify({ build: { devUrl: `http://127.0.0.1:${vitePort}` } }));
  }
  return {
    args,
    bridge: { host, port: Number(bridgePort) },
    vite: { host: "127.0.0.1", port: Number(vitePort) },
    variables: {
      TAURI_MCP_BRIDGE_HOST: host,
      TAURI_MCP_BRIDGE_PORT: bridgePort,
      MARKDRAW_VITE_PORT: vitePort,
      MARKDRAW_KEYRING_SERVICE: "app.markdraw-e2e",
      MARKDRAW_KEYRING_STORE: "memory",
    },
  };
}

/** The tauri CLI of the desktop app, for `node` to run. */
export const tauriCli = () => Bun.resolveSync("@tauri-apps/cli/tauri.js", DESKTOP);

type Address = { host: string; port: number };

function isOpen({ host, port }: Address): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => done(true));
    socket.on("error", () => done(false));
    socket.setTimeout(1_000, () => done(false));
  });
}

async function main() {
  const plan = launchPlan(process.env);
  for (const [name, address] of [["Bridge", plan.bridge], ["Vite", plan.vite]] as const) {
    if (await isOpen(address)) {
      throw new Error(`${name} port ${address.host}:${address.port} is already bound; refusing to use an app this launcher did not start.`);
    }
  }

  const env = { ...process.env, ...plan.variables };
  const app = Bun.spawn(["node", tauriCli(), ...plan.args], {
    cwd: DESKTOP,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  try {
    await untilReady(app, plan, env);
  } catch (error) {
    await close(app);
    throw error;
  }
  console.log(`▶ E2E_HOLD=1: instance held (bridge ${plan.bridge.host}:${plan.bridge.port}, vite ${plan.vite.host}:${plan.vite.port}).`);
  await app.exited;
  console.log("▶ e2e instance exited");
}

async function untilReady(app: Bun.Subprocess, { bridge, vite }: { bridge: Address; vite: Address }, env: Variables) {
  const ended = app.exited.then(() => "ended" as const);
  const seconds = Number(env.E2E_BRIDGE_TIMEOUT_S || 600);
  const deadline = Date.now() + seconds * 1_000;
  // Its frontend command can outlive it, and has no parent left to find it by.
  const early = () => new Error(`tauri dev ended before the app was ready (exit code ${app.exitCode}). Vite may still be running on ${vite.host}:${vite.port}.`);

  while (!(await isOpen(bridge))) {
    if (Date.now() > deadline) throw new Error(`the bridge did not open in ${seconds}s.`);
    if ((await Promise.race([ended, Bun.sleep(POLL_MS)])) === "ended") throw early();
  }
  const check = Bun.spawn([process.execPath, join(ROOT, "scripts/wait-app-ready.ts")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const result = await Promise.race([ended, check.exited]);
  if (result === "ended") {
    check.kill();
    throw early();
  }
  if (result !== 0) throw new Error("the app opened but did not get ready.");
}

/** Ends the app this launcher started, while it is still its child. */
async function close(app: Bun.Subprocess) {
  if (app.exitCode !== null || app.signalCode !== null) return;
  if (process.platform === "win32") {
    // It also fails when a part had just ended, so what counts is the exit.
    Bun.spawnSync(["taskkill", "/PID", String(app.pid), "/T", "/F"], { stdio: ["ignore", "inherit", "inherit"] });
  } else {
    app.kill();
  }
  const gone = await Promise.race([app.exited.then(() => true), Bun.sleep(CLOSE_MS).then(() => false)]);
  if (!gone) console.error(`✖ tauri dev (pid ${app.pid}) is still running.`);
}

if (import.meta.main) {
  try {
    await main();
    process.exit(0);
  } catch (error) {
    console.error(`✖ ${(error as Error).message}`);
    process.exit(1);
  }
}
