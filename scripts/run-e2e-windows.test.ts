import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchPlan, tauriCli } from "./run-e2e-windows.ts";

// The launcher itself, in a folder of its own, with a `tauri` and a ready check
// that only write down what they get.

const REPOSITORY = join(import.meta.dir, "..");

/** `node` can be a shim of a version manager, which does not work with the few
 *  variables a test gives: its real folder comes first. */
const NODE = Bun.spawnSync(["node", "-p", "process.execPath"]).stdout.toString().trim();
const PATH = `${dirname(NODE)}:${process.env.PATH}`;

/** Opens the bridge port as the app does, unless told otherwise. */
const TAURI = `
const { writeFileSync, existsSync, renameSync } = require("node:fs");
const { createServer } = require("node:net");
const fake = (name) => process.env.FAKE + "/" + name;
const variables = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(TAURI|MARKDRAW)_/.test(name)));
writeFileSync(fake("app.part"), JSON.stringify({ pid: process.pid, parent: process.ppid, cwd: process.cwd(), args: process.argv.slice(2), variables }));
renameSync(fake("app.part"), fake("app.json"));
if (existsSync(fake("broken"))) process.exit(3);
if (!existsSync(fake("no-bridge"))) createServer().listen(Number(process.env.TAURI_MCP_BRIDGE_PORT), "127.0.0.1");
setInterval(() => { if (existsSync(fake("quit"))) process.exit(0); }, 20);
`;

const READY_CHECK = `
import { existsSync, writeFileSync } from "node:fs";
const fake = (name: string) => process.env.FAKE + "/" + name;
writeFileSync(fake("checking"), process.env.TAURI_MCP_BRIDGE_HOST + ":" + process.env.TAURI_MCP_BRIDGE_PORT);
while (!existsSync(fake("answer"))) await Bun.sleep(20);
process.exit(existsSync(fake("not-ready")) ? 1 : 0);
`;

let folder: string;
let servers: Server[];
const fake = (name: string) => join(folder, "fake", name);
const say = (...names: string[]) => names.forEach((name) => writeFileSync(fake(name), ""));

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function listen(port = 0): Promise<number> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

async function freePorts(): Promise<[number, number]> {
  const ports: [number, number] = [await listen(), await listen()];
  await closeServers();
  return ports;
}

async function closeServers() {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  servers = [];
}

async function until(what: string, done: () => boolean) {
  for (const deadline = Date.now() + 4_000; !done(); await Bun.sleep(10)) {
    if (Date.now() > deadline) throw new Error(`waited too long for ${what}`);
  }
}

const app = () => JSON.parse(readFileSync(fake("app.json"), "utf8")) as {
  pid: number; parent: number; cwd: string; args: string[]; variables: Record<string, string>;
};

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let launcher: Bun.Subprocess<"ignore", "pipe", "pipe"> | null;

beforeEach(() => {
  // The app sees the real path, also when the temporary folder is a link (macOS).
  folder = realpathSync(mkdtempSync(join(tmpdir(), "markdraw-run-e2e-windows-")));
  servers = [];
  launcher = null;
  mkdirSync(join(folder, "fake"));
  mkdirSync(join(folder, "scripts"));
  write(join(folder, "apps/desktop/node_modules/@tauri-apps/cli/package.json"), '{ "name": "@tauri-apps/cli" }');
  write(join(folder, "apps/desktop/node_modules/@tauri-apps/cli/tauri.js"), TAURI);
  write(join(folder, "scripts/wait-app-ready.ts"), READY_CHECK);
  copyFileSync(join(import.meta.dir, "run-e2e-windows.ts"), join(folder, "scripts/run-e2e-windows.ts"));
});

afterEach(async () => {
  await closeServers();
  launcher?.kill("SIGKILL");
  await launcher?.exited;
  // The fake app ends by itself once it is told to.
  if (existsSync(fake("app.json"))) {
    say("quit");
    const { pid } = app();
    await until("the fake app to end", () => !alive(pid));
  }
  rmSync(folder, { recursive: true, force: true });
});

function launch([bridge, vite]: [number, number], variables: Record<string, string> = {}) {
  const started = Bun.spawn([process.execPath, "scripts/run-e2e-windows.ts"], {
    cwd: folder,
    env: {
      PATH,
      FAKE: join(folder, "fake"),
      TAURI_MCP_BRIDGE_PORT: String(bridge),
      MARKDRAW_VITE_PORT: String(vite),
      ...variables,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  launcher = started;
  let output = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of started.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  const errors = new Response(started.stderr).text();
  return {
    pid: started.pid,
    output: () => output,
    end: async () => {
      const code = await started.exited;
      await reading;
      return { code, output, errors: await errors };
    },
  };
}

/** The text the engine waits for (`readyMarker` in support/markdraw-app.ts). */
const READY = "E2E_HOLD=1:";

describe("the launcher of the e2e app on Windows (MRK-179)", () => {
  test("says the app is ready only after the ready check, and ends when the app ends", async () => {
    const ports = await freePorts();
    const run = launch(ports);
    await until("the ready check", () => existsSync(fake("checking")));
    await Bun.sleep(150);
    expect(run.output()).not.toContain(READY);
    expect(readFileSync(fake("checking"), "utf8")).toBe(`127.0.0.1:${ports[0]}`);

    say("answer");
    await until("the ready line", () => run.output().includes(READY));
    await Bun.sleep(150);
    expect(alive(run.pid)).toBe(true);

    say("quit");
    const { code, errors } = await run.end();
    expect(code).toBe(0);
    expect(errors).toBe("");
  });

  test("the app is its direct child, in the folder and with the variables and arguments of the plan", async () => {
    const [bridge, vite] = await freePorts();
    // What the person has set never wins: this one is their real keyring.
    const run = launch([bridge, vite], { MARKDRAW_KEYRING_STORE: "system" });
    await until("the app", () => existsSync(fake("app.json")));

    const { parent, cwd, args, variables } = app();
    expect(parent).toBe(run.pid);
    expect(cwd).toBe(join(folder, "apps/desktop"));
    const plan = launchPlan({ TAURI_MCP_BRIDGE_PORT: String(bridge), MARKDRAW_VITE_PORT: String(vite) });
    expect(args).toEqual(plan.args);
    expect(variables).toEqual(plan.variables);
  });

  test.each([[0, "Bridge"], [1, "Vite"]] as const)("with port %d taken, it says so and starts nothing", async (taken, name) => {
    const ports = await freePorts();
    await listen(ports[taken]);
    // An app started by mistake would end the run too.
    say("answer", "quit");
    const { code, output, errors } = await launch(ports).end();

    expect(code).toBe(1);
    expect(errors).toContain(`✖ ${name} port 127.0.0.1:${ports[taken]} is already bound`);
    expect(output).not.toContain(READY);
    expect(existsSync(fake("app.json"))).toBe(false);
  });

  test("an app that ends early fails the launcher, with its exit code", async () => {
    say("broken");
    const { code, output, errors } = await launch(await freePorts()).end();

    expect(code).toBe(1);
    expect(errors).toContain("✖ tauri dev ended before the app was ready (exit code 3). Vite may still be running on 127.0.0.1:");
    expect(output).not.toContain(READY);
  });

  test("an app that ends during the ready check fails the launcher", async () => {
    const run = launch(await freePorts());
    await until("the ready check", () => existsSync(fake("checking")));
    say("quit");
    const { code, errors } = await run.end();
    say("answer");

    expect(code).toBe(1);
    expect(errors).toContain("✖ tauri dev ended before the app was ready");
  });

  test.each([
    ["the ready check fails", ["answer", "not-ready"], "✖ the app opened but did not get ready."],
    ["the bridge never opens", ["no-bridge"], "✖ the bridge did not open in 0.5s."],
  ])("when %s, it says so and ends the app", async (_, answers, message) => {
    say(...answers);
    const { code, output, errors } = await launch(await freePorts(), { E2E_BRIDGE_TIMEOUT_S: "0.5" }).end();

    expect(code).toBe(1);
    expect(errors).toContain(message);
    expect(output).not.toContain(READY);
    expect(alive(app().pid)).toBe(false);
  });
});

test("node runs the tauri CLI that is installed", () => {
  const { stdout, exitCode } = Bun.spawnSync(["node", tauriCli(), "--version"]);
  expect(stdout.toString()).toMatch(/^tauri-cli \d+\.\d+\.\d+\s*$/);
  expect(exitCode).toBe(0);
});

/** One piece of a shell script; the test fails when it is not there. */
function piece(file: string, pattern: RegExp): string {
  const found = readFileSync(join(REPOSITORY, file), "utf8").match(pattern);
  if (!found) throw new Error(`${file} no longer has ${pattern}`);
  return found[1]!;
}

/** The variables a script exports, one per line. */
function exportsOf(file: string): string[] {
  const lines = [...readFileSync(join(REPOSITORY, file), "utf8").matchAll(/^\s*export (.*)$/gm)].map(([, line]) => line!);
  return lines
    // dev.sh signs the app on macOS.
    .filter((line) => !line.startsWith('"CARGO_TARGET_${triple}_RUNNER='))
    // A GTK module, on Linux only.
    .filter((line) => !line.startsWith("GTK_MODULES="))
    .map((line) => {
      const name = line.match(/^(\w+)=(?:"[^"]*"|\S*)$/)?.[1];
      if (!name) throw new Error(`${file}: the comparison cannot read "export ${line}"`);
      return name;
    });
}

/** The arguments and the variables run-e2e.sh gives to `tauri`: its own lines,
 *  run by bash up to the point where the app would start. */
function planOfTheScript(env: Record<string, string>) {
  const script = "scripts/run-e2e.sh";
  const settings = piece(script, /^cd "\$\(dirname "\$0"\)\/\.\."\n([\s\S]*?)^mkdir -p \.tmp$/m);
  const extra = piece(script, /^(EXTRA_CONFIG=\(\)\n[\s\S]*?^fi)$/m);
  const toDev = piece(script, /^\(cd apps\/desktop && PATH=\S+ bash scripts\/dev\.sh (.*) >"\$DEV_LOG" 2>&1 9>&-\) &$/m);
  const toTauri = piece("apps/desktop/scripts/dev.sh", /^exec tauri (.*)$/m);
  const names = [...exportsOf(script), ...exportsOf("apps/desktop/scripts/dev.sh")];
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    ["bash", "-euo", "pipefail", "-c", `LOG_DIR="$1"\n${settings}\n${extra}\nset -- ${toDev}\nprintf '%s\\0' ${toTauri}\nprintf '\\0'\nfor name in ${names.join(" ")}; do printf '%s\\0' "$name" "$(printenv "$name")"; done`, "bash", folder],
    { env: { PATH: process.env.PATH, ...env } },
  );
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  // An empty value also gives two zeros in a row: only the first pair divides.
  const text = stdout.toString();
  const end = text.indexOf("\0\0");
  const variables = text.slice(end + 2).split("\0");
  return {
    args: text.slice(0, end).split("\0"),
    variables: Object.fromEntries(names.map((name, index) => [name, variables[index * 2 + 1]!])),
  };
}

/** The same configuration can be a file or the JSON itself. */
const content = (args: string[]) =>
  args.map((arg) => (arg.startsWith("{") ? JSON.parse(arg) : arg.startsWith(folder) ? JSON.parse(readFileSync(arg, "utf8")) : arg));

describe("run-e2e.sh and the launcher start the same app (MRK-179)", () => {
  test.each([
    ["by default", {}],
    ["with empty variables", { TAURI_MCP_BRIDGE_HOST: "", TAURI_MCP_BRIDGE_PORT: "", MARKDRAW_VITE_PORT: "" }],
    ["with other ports", { TAURI_MCP_BRIDGE_HOST: "localhost", TAURI_MCP_BRIDGE_PORT: "9400", MARKDRAW_VITE_PORT: "2500" }],
    ["with another keyring asked for", { MARKDRAW_KEYRING_STORE: "system", MARKDRAW_KEYRING_SERVICE: "other" }],
  ] as [string, Record<string, string>][])("%s", (_, env) => {
    const script = planOfTheScript(env);
    const plan = launchPlan(env);

    expect(content(plan.args)).toEqual(content(script.args));
    expect(plan.variables).toEqual(script.variables as typeof plan.variables);
    expect(plan.bridge).toEqual({ host: script.variables.TAURI_MCP_BRIDGE_HOST!, port: Number(script.variables.TAURI_MCP_BRIDGE_PORT) });
    expect(plan.vite.port).toBe(Number(script.variables.MARKDRAW_VITE_PORT));
  });
});
