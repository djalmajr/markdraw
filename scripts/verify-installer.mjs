#!/usr/bin/env node
// Installs a published installer on this machine, opens the app and proves that
// its page loaded (.github/workflows/verify-release.yml; that header says what
// this does not prove). It installs and REMOVES Markdraw, so it stops where
// Markdraw is already installed. It is for a clean CI machine.
//
// usage: verify-installer.mjs plan       the jobs for a release, to GITHUB_OUTPUT
//        verify-installer.mjs <file>     one installer, e.g. Markdraw-linux-x64.deb
//   env  REPO            owner/name
//        TAG             the version; in `plan`, empty means the newest published
//        SKIP            `plan` only: systems to leave out, comma-separated
//        RUNNER_TEMP     where files go; what a failure needs is in its evidence/
//        WAIT_SECONDS    how long the page may take to load (120)
//        ALIVE_SECONDS   how long the app must stay open after that (10)
//        COMMAND_SECONDS how long one command, such as an installer, may take (300)
//        APPLICATIONS    macOS folder to install into (/Applications)

import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { SYSTEMS } from "./release-manifest.mjs";

const RUNNERS = {
  "linux-x64": { runner: "ubuntu-24.04", files: ["Markdraw-linux-x64.deb", "Markdraw-linux-x64.AppImage"] },
  "windows-x64": { runner: "windows-latest", files: ["Markdraw-windows-x64.exe", "Markdraw-windows-x64.msi"] },
  "macos-arm64": { runner: "macos-latest", files: ["Markdraw-macos-arm64.dmg"] },
  "macos-x64": { runner: "macos-26-intel", files: ["Markdraw-macos-x64.dmg"] },
};

const WINDOWS = process.platform === "win32";
const ANSWER_TIMEOUT = 20_000;
const STOP_TIMEOUT = 5_000;

// ── Commands that end by themselves ──────────────────────────────────────────

/** Runs a command, prints what it said, and returns how it ended. */
function show(command, args, limit = commandLimit()) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: limit,
    killSignal: "SIGKILL", // a command can ignore the default signal
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (output) console.log(output);
  const failure = result.error?.message ?? (result.status === 0 ? null : `ended with ${result.signal ?? result.status}`);
  if (failure) console.log(`(${failure})`);
  return { failure, output, status: result.status, stdout: (result.stdout ?? "").trim() };
}

function run(...command) {
  const { failure } = show(...command);
  if (failure) throw new Error(`${command[0]} failed: ${failure}`);
}

/** What a query prints. `nothing` is the exit code that means "not found". */
function read(command, args, { nothing } = {}) {
  const { failure, output, status, stdout } = show(command, args);
  if (nothing !== undefined && status === nothing) return "";
  if (failure) throw new Error(`${command} failed: ${failure}\n${output}`);
  return stdout;
}

/** The arguments of `show` and `run` for apt-get. It runs as root, so only root
 *  can end it: `timeout` does, before the limit of this script. */
function aptGet(...args) {
  const limit = commandLimit();
  return [
    "sudo",
    ["timeout", "--signal=KILL", String(limit / 1000), "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", ...args],
    limit + 30_000,
  ];
}

// ── Processes that stay open ─────────────────────────────────────────────────

/** Starts a program as the head of its own group. `child.end` says how it ended. */
function start(command, args, { env = {}, stdio }) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio, detached: !WINDOWS });
  child.ended = new Promise((resolve) => {
    const end = (how) => {
      child.end = String(how);
      resolve();
    };
    child.once("exit", (code, signal) => end(signal ?? `exit code ${code}`));
    child.once("error", (error) => end(error.message));
  });
  return child;
}

/** Ends a process this script started, and its children. Never by name. */
async function stop(child) {
  if (child?.pid === undefined) return;
  const within = () => Promise.race([child.ended, sleep(STOP_TIMEOUT, undefined, { ref: false })]);
  if (WINDOWS) {
    if (child.end === undefined) show("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    await within();
  } else {
    // The second signal is for a child that outlives the head of the group.
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") console.log(`(${signal} to ${child.pid}: ${error.message})`);
      }
      await within();
    }
  }
  if (child.end === undefined) throw new Error(`process ${child.pid} did not close`);
}

// ── The question only a loaded page answers ──────────────────────────────────

/** The panes in an answer to `list_open_tabs`. Any other answer is an error. */
function panesOf({ error, result }) {
  if (error) throw new Error(`MCP error: ${error.message}`);
  if (result?.isError) throw new Error(`MCP error: ${result.content?.[0]?.text}`);
  const panes = result?.structuredContent?.panes;
  if (!Array.isArray(panes)) throw new Error(`unexpected answer: ${JSON.stringify(result)}`);
  return panes;
}

/**
 * Asks the open app for its tabs, through `<program> mcp`. The app passes the
 * question to its page, and the answer comes from there; reading asks for no
 * approval (apps/desktop/src-tauri/src/mcp_server/approval.rs). The client
 * stays alive after its input ends, so it is always stopped here.
 */
async function askForTabs(program, { env, log, timeout }) {
  const client = start(program, ["mcp"], { env, stdio: ["pipe", "pipe", log] });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${timeout / 1000} s`)), timeout);
      const send = (message) => client.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      const receive = (line) => {
        const message = JSON.parse(line);
        if (message.id === 1) {
          if (message.error) throw new Error(`MCP error: ${message.error.message}`);
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: { name: "list_open_tabs", arguments: {} } });
        } else if (message.id === 2) {
          resolve(panesOf(message));
        }
      };
      let pending = "";
      client.stdout.setEncoding("utf8").on("data", (piece) => {
        const lines = (pending + piece).split("\n");
        pending = lines.pop();
        try {
          for (const line of lines) if (line.trim()) receive(line);
        } catch (error) {
          reject(error);
        }
      });
      client.stdin.on("error", () => {}); // it ended; "close" says how
      client.once("error", reject);
      client.once("close", () => reject(new Error(`the MCP client ended without an answer (${client.end})`)));
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-installer", version: "1" } },
      });
    });
  } finally {
    clearTimeout(timer);
    await stop(client);
  }
}

async function waitForPage(app, program, { env, log, wait }) {
  const deadline = Date.now() + wait;
  for (;;) {
    let problem;
    try {
      return await askForTabs(program, { env, log, timeout: Math.min(ANSWER_TIMEOUT, wait) });
    } catch (error) {
      problem = error.message;
    }
    if (app.end !== undefined) throw new Error(`the app closed before its page loaded (${app.end})`);
    if (Date.now() >= deadline) throw new Error(`the page did not load in ${wait / 1000} s: ${problem}`);
    console.log(`waiting for the page: ${problem}`);
    await sleep(1000);
  }
}

// ── One entry per kind of installer ──────────────────────────────────────────

/**
 * The version of an AppImage. Nothing inside the file says it, so it comes from
 * the updater's signature (minisign), which covers both the bytes of the file
 * and the name the build gave it: "Markdraw_0.26.1-11_amd64.AppImage".
 */
function signedVersion(file) {
  const config = new URL("../apps/desktop/src-tauri/tauri.conf.json", import.meta.url);
  const { pubkey } = JSON.parse(readFileSync(config, "utf8")).plugins.updater;
  const decode = (text) => Buffer.from(text, "base64");
  // Both start with 2 bytes of algorithm and 8 of key id.
  const point = decode(decode(pubkey).toString().split("\n")[1]).subarray(10);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: point.toString("base64url") }, format: "jwk" });
  const [, first, trusted, second] = decode(readFileSync(`${file}.sig`, "utf8")).toString().split("\n");
  const signature = decode(first).subarray(10);
  const comment = trusted.replace("trusted comment: ", "");
  const digest = createHash("blake2b512").update(readFileSync(file)).digest();
  if (!verifySignature(null, digest, key, signature)) throw new Error("the signature is not of this file");
  if (!verifySignature(null, Buffer.concat([signature, Buffer.from(comment)]), key, decode(second))) {
    throw new Error("the signed file name was changed");
  }
  console.log(`signed: ${comment}`);
  return comment.match(/\tfile:Markdraw_(.+)_amd64\.AppImage$/)?.[1] ?? "";
}

const powershell = (script) => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]];

/** What Windows lists under "Installed apps", for one user or for all. A list
 *  that does not exist is empty; any other problem ends PowerShell with an error. */
const windowsVersion = () => read(...powershell(
  "$ErrorActionPreference = 'Stop';"
    + " foreach ($hive in 'HKCU:', 'HKLM:') {"
    + " $list = \"$hive\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\";"
    + " if (Test-Path $list) { Get-ChildItem $list"
    + " | Where-Object { $_.GetValue('DisplayName') -eq 'Markdraw' }"
    + " | ForEach-Object { $_.GetValue('DisplayVersion') } } };"
    + " exit 0",
));
const windowsSigning = (paths) => {
  for (const path of paths) {
    show(...powershell(`Get-AuthenticodeSignature '${path}' | Format-List Path,Status,StatusMessage,SignerCertificate`));
  }
};

/**
 * `version` is what the system says is installed, empty for nothing; `expected`
 * is how this kind writes the version of a tag, when it is not the same text.
 */
const KINDS = {
  deb: ({ file }) => ({
    program: "", // the package says it, once installed
    version: () => read("dpkg-query", ["-W", "-f=${Version}", "markdraw"], { nothing: 1 }),
    install() {
      run(...aptGet("update", "-qq"));
      run(...aptGet("install", "-y", file));
      this.program = read("dpkg-query", ["-L", "markdraw"]).split("\n").find((path) => path.endsWith("/bin/markdraw"));
      if (!this.program) throw new Error("the package has no bin/markdraw");
    },
    remove: () => run(...aptGet("purge", "-y", "markdraw")),
    signing: () => console.log("a .deb has no signature of its own"),
  }),

  // Not installed: the file is the program. It mounts itself, which needs FUSE.
  // libegl1 comes with every X server, and this machine has only a virtual one.
  // libwayland-server0 and libgles2 are left out on purpose: the package has a
  // spare of each (MRK-209). A version before 0.26.1-13 cannot pass here.
  AppImage: ({ file }) => ({
    program: file,
    version: () => (existsSync(file) ? signedVersion(file) : ""),
    install() {
      run(...aptGet("update", "-qq"));
      run(...aptGet("install", "-y", "libfuse2t64", "fuse3", "libegl1"));
      chmodSync(file, 0o755);
    },
    remove: () => rmSync(file),
    signing: () => console.log("the updater's signature was checked with the version"),
  }),

  exe: ({ file }) => {
    const target = join(process.env.LOCALAPPDATA ?? "", "Markdraw");
    const program = join(target, "markdraw.exe");
    return {
      program,
      version: windowsVersion,
      install: () => run(file, ["/S"]),
      remove: () => run(join(target, "uninstall.exe"), ["/S"]),
      signing: () => windowsSigning([file, program]),
    };
  },

  msi: ({ file }) => {
    const program = join(process.env.ProgramFiles ?? "", "Markdraw", "markdraw.exe");
    return {
      program,
      // Windows Installer takes only numbers: 0.30.0-rc.1 is 0.30.0.1 there
      // (build-desktop.yml), and Tauri writes 0.26.1-11 as 0.26.1.11.
      expected: (version) => version.replace(/-(rc\.)?/, "."),
      version: windowsVersion,
      install: () => run("msiexec.exe", ["/i", file, "/qn", "/norestart"]),
      remove: () => run("msiexec.exe", ["/x", file, "/qn", "/norestart"]),
      signing: () => windowsSigning([file, program]),
    };
  },

  dmg: ({ file, folder }) => {
    const app = join(process.env.APPLICATIONS || "/Applications", "Markdraw.app");
    return {
      program: join(app, "Contents/MacOS/markdraw"),
      version: () => (existsSync(app)
        ? read("plutil", ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents/Info.plist")])
        : ""),
      install() {
        const image = join(folder, "image");
        mkdirSync(image);
        run("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", image, file]);
        try {
          run("ditto", [join(image, "Markdraw.app"), app]);
        } finally {
          show("hdiutil", ["detach", "-force", image]);
        }
      },
      remove: () => rmSync(app, { recursive: true }),
      signing() {
        show("codesign", ["-dv", "--verbose=2", app]);
        show("spctl", ["-a", "-t", "exec", "-vv", app]);
      },
    };
  },
};

/** A virtual display. Xvfb picks a free number and prints it when it is ready. */
async function openDisplay(log) {
  const screen = start("Xvfb", ["-displayfd", "1", "-screen", "0", "1280x900x24", "-nolisten", "tcp"], {
    stdio: ["ignore", "pipe", log],
  });
  const number = new Promise((resolve) => {
    let text = "";
    screen.stdout.setEncoding("utf8").on("data", (piece) => {
      text += piece;
      if (text.includes("\n")) resolve(text.trim());
    });
  });
  const ready = await Promise.race([number, screen.ended, sleep(30_000, undefined, { ref: false })]);
  if (ready) return { screen, display: `:${ready}` };
  await stop(screen);
  throw new Error(`the virtual display did not open (${screen.end})`);
}

function takeScreenshot(out, display) {
  if (WINDOWS) {
    show(...powershell(
      "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;"
        + "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;"
        + "$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height;"
        + "[System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);"
        + `$i.Save('${out}')`,
    ));
  } else if (process.platform === "darwin") {
    show("screencapture", ["-x", out]);
  } else if (display) {
    show(...aptGet("install", "-y", "-qq", "scrot"));
    show("scrot", ["-D", display, out]);
  }
}

// ── The two commands ─────────────────────────────────────────────────────────

function milliseconds(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!(value > 0)) throw new Error(`${name} must be a number of seconds`);
  return value * 1000;
}
const commandLimit = () => milliseconds("COMMAND_SECONDS", 300);

async function verifyInstaller(name) {
  const { TAG: tag, REPO: repo } = process.env;
  const system = Object.keys(RUNNERS).find((key) => RUNNERS[key].files.includes(name));
  if (!system) throw new Error(`unknown installer "${name}"`);
  if (!tag || !repo) throw new Error("TAG and REPO are required");
  const wait = milliseconds("WAIT_SECONDS", 120);
  const alive = milliseconds("ALIVE_SECONDS", 10);

  const temp = process.env.RUNNER_TEMP || tmpdir();
  const folder = mkdtempSync(join(temp, "verify-"));
  const evidence = join(temp, "evidence");
  mkdirSync(evidence, { recursive: true });
  const kind = name.split(".").pop();
  const installer = KINDS[kind]({ file: join(folder, name), folder });
  const step = (text) => console.log(`\n── ${text}`);

  step("a machine without Markdraw");
  if (existsSync(installer.program) || installer.version()) {
    throw new Error("Markdraw is already installed here, and this check would remove it");
  }

  step(`download ${name} of ${tag}`);
  for (const file of kind === "AppImage" ? [name, `${name}.sig`] : [name]) {
    run("gh", ["release", "download", tag, "--repo", repo, "--pattern", file, "--dir", folder]);
  }

  step("install");
  installer.install();
  const version = tag.replace(/^v/, "");
  const expected = installer.expected?.(version) ?? version;
  const installed = installer.version();
  if (installed !== expected) throw new Error(`the installed version is "${installed}", not "${expected}"`);
  console.log(`installed version: ${installed}`);

  step("signing state (only shown)");
  installer.signing();

  step("open");
  const appLog = join(evidence, "app.log");
  const log = openSync(appLog, "a");
  let app, screen, display;
  try {
    let env = {};
    let command = [installer.program];
    if (system === "linux-x64") {
      ({ screen, display } = await openDisplay(log));
      // What a desktop session gives: a private folder and a session bus.
      env = { DISPLAY: display, XDG_RUNTIME_DIR: mkdtempSync(join(temp, "run-")) };
      command = ["dbus-run-session", "--", ...command];
    }
    app = start(command[0], command.slice(1), { env, stdio: ["ignore", log, log] });
    const panes = await waitForPage(app, installer.program, { env, log, wait });
    console.log(`the page answered: ${JSON.stringify({ panes })}`);

    await Promise.race([app.ended, sleep(alive, undefined, { ref: false })]);
    if (app.end !== undefined) throw new Error(`the app closed after its page loaded (${app.end})`);
    console.log(`still open ${alive / 1000} s later`);
  } catch (error) {
    console.log(`failed: ${error.message}`); // closing, below, can fail too
    takeScreenshot(join(evidence, "screen.png"), display);
    throw error;
  } finally {
    try {
      await stop(app);
    } finally {
      await stop(screen);
      console.log(`the app's output:\n${readFileSync(appLog, "utf8")}`);
    }
  }

  step("uninstall");
  installer.remove();
  // The NSIS uninstaller returns before it is done, and a query can fail while
  // it removes what the query reads.
  const deadline = Date.now() + wait;
  for (;;) {
    let left;
    try {
      left = existsSync(installer.program) ? installer.program : installer.version();
    } catch (error) {
      left = error.message;
    }
    if (!left) break;
    if (Date.now() >= deadline) throw new Error(`Markdraw is still there after the uninstall: ${left}`);
    await sleep(1000);
  }
  console.log("the program is gone");
}

/** The jobs of a release: one per installer, on the machine it is made for. */
function plan() {
  const { REPO: repo, SKIP = "", GITHUB_OUTPUT: output } = process.env;
  if (!repo || !output) throw new Error("REPO and GITHUB_OUTPUT are required");
  const tag = process.env.TAG || read("gh", [
    "release", "list", "--repo", repo, "--exclude-drafts", "--limit", "1", "--json", "tagName", "--jq", ".[0].tagName",
  ]);
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`"${tag}" is not the tag of a version`);
  const skip = SKIP.split(",").map((name) => name.trim()).filter(Boolean);
  const known = Object.keys(SYSTEMS);
  for (const name of skip) {
    if (!known.includes(name)) throw new Error(`unknown system "${name}"; use one of: ${known.join(", ")}`);
  }
  const include = Object.entries(RUNNERS)
    .filter(([system]) => !skip.includes(system))
    .flatMap(([system, { runner, files }]) => files.map((file) => ({ system, runner, file })));
  if (include.length === 0) throw new Error("no system left to verify");
  if (skip.length > 0) console.log(`::warning::${tag}: ${skip.join(", ")} not verified, as asked`);
  console.log(`${tag}: ${include.map(({ file }) => file).join(", ")}`);
  appendFileSync(output, `tag=${tag}\nmatrix=${JSON.stringify({ include })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const what = process.argv[2];
  try {
    if (!what) throw new Error("usage: verify-installer.mjs plan | <installer file>");
    if (what === "plan") plan();
    else await verifyInstaller(what);
  } catch (error) {
    const message = error.message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::error title=${what ?? "verify-installer"}::${message}`);
    process.exitCode = 1;
  }
}
