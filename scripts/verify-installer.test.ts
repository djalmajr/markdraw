import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEMS } from "./release-manifest.mjs";

// Runs the real script as the workflow does. Only the machine is replaced: the
// programs of each system, GitHub, and the app inside the installers.
//
// Tests run at the same time, each on its own machine, because most of their
// time is waiting. A stand-in leaves its mark BEFORE it does what lets the
// script go on, or the script could end first.

setDefaultTimeout(90_000);

const REPOSITORY = join(import.meta.dir, "..");

/** The app and its `mcp` client. What nobody closes ends by itself, and leaves
 *  the file `abandoned`. */
const APP = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const file = (name) => process.env.FAKE + "/" + name;
const mode = readFileSync(file("mode"), "utf8");
const session = JSON.stringify([process.env.DISPLAY, process.env.XDG_RUNTIME_DIR]);
setTimeout(() => { writeFileSync(file("abandoned"), ""); process.exit(9); }, 40000);
appendFileSync(file("pids"), process.pid + "\\n");
if (process.argv[2] !== "mcp") {
  console.log("hello from the app");
  writeFileSync(file("app.pid"), String(process.pid));
  writeFileSync(file("session"), session);
  if (mode === "closes at once") process.exit(7);
  // Like a page's process: a child that does not end when asked.
  const child = spawn("bash", ["-c", "trap '' TERM; echo ready; exec sleep 40"], { stdio: ["ignore", "pipe", "ignore"] });
  appendFileSync(file("pids"), child.pid + "\\n");
  child.stdout.once("data", () => writeFileSync(file("open"), ""));
  setInterval(() => { if (mode === "closes after the answer" && existsSync(file("answered"))) process.exit(3); }, 20);
} else if (!existsSync(file("open")) || readFileSync(file("session"), "utf8") !== session) {
  // The client finds the app through the folder of the session.
  console.error("Markdraw is not running; open it and try again");
  process.exit(1);
} else {
  const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  let ready = false;
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") say({ id, result: { protocolVersion: params.protocolVersion, capabilities: {} } });
    if (method === "notifications/initialized") ready = true;
    if (method !== "tools/call" || !ready || params.name !== "list_open_tabs") return;
    if (mode === "silent") return;
    if (mode === "tool error") return say({ id, result: { isError: true, content: [{ type: "text", text: "unavailable" }] } });
    if (mode === "protocol error") return say({ id, error: { code: -32603, message: "Markdraw request timed out" } });
    if (mode === "no panes") return say({ id, result: { structuredContent: { roots: [] } } });
    const answer = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" }) + "\\n"
      + JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { panes: [{ tabs: [{ title: "ação" }] }] } } }) + "\\n");
    // Cut inside a letter of two bytes.
    const cut = answer.indexOf(Buffer.from("ç")) + 1;
    process.stdout.write(answer.subarray(0, cut));
    setTimeout(() => {
      writeFileSync(file("answered"), "");
      process.stdout.write(answer.subarray(cut));
    }, 50);
  });
}
`;

/** Every other program, by its name. `installed` holds the version the system
 *  lists. The file `hangs` holds the start of a command that never ends. */
const PROGRAMS = `#!/usr/bin/env bash
name="$(basename "$0")"
[ "$name" = sudo ] || echo "$name $*" >> "$FAKE/calls"
put() { mkdir -p "$(dirname "$1")"; cp "$FAKE/app" "$1"; cp "$FAKE/version" "$FAKE/installed"; }
drop() {
  [ ! -f "$FAKE/query breaks after uninstall" ] || touch "$FAKE/query breaks"
  [ -f "$FAKE/stays on disk" ] || rm -f "$1"
  [ -f "$FAKE/stays listed" ] || rm -f "$FAKE/installed"
}
state() { if kill -0 "$(cat "$FAKE/$1.pid")" 2>/dev/null; then echo "$1 open"; else echo "$1 closed"; fi; }
if [ -f "$FAKE/hangs" ] && [[ "$name $*" == "$(cat "$FAKE/hangs")"* ]]; then
  echo $$ >> "$FAKE/pids"
  exec node -e 'process.on("SIGTERM", () => {}); setTimeout(() => fs.writeFileSync(process.env.FAKE + "/abandoned", ""), 40000)'
fi
case "$name $*" in
  "sudo "*) exec "$@" ;;
  "gh release list"*) cat "$FAKE/newest" ;;
  "gh release download"*)
    while [ $# -gt 0 ]; do case "$1" in --pattern) file="$2" ;; --dir) dir="$2" ;; esac; shift; done
    cp "$FAKE/published/$file" "$dir/" ;;
  "Xvfb "*)
    sleep 40 & echo "$$ $!" | tr ' ' '\\n' >> "$FAKE/pids"; echo $$ > "$FAKE/display.pid"
    echo 42; wait; touch "$FAKE/abandoned" ;;
  "dbus-run-session -- "*) shift; exec "$@" ;;
  "scrot "*) (state display; state app) > "$3" ;;
  "apt-get install"*.deb) put "$FAKE/usr/bin/markdraw" ;;
  "apt-get purge"*) drop "$FAKE/usr/bin/markdraw" ;;
  "dpkg-query -W"*)
    [ ! -f "$FAKE/query breaks" ] || { echo "the database is locked" >&2; exit 2; }
    cat "$FAKE/installed" ;;
  "dpkg-query -L"*) printf '%s\\n' "$FAKE/usr" "$FAKE/usr/bin" "$FAKE/usr/bin/markdraw" "$FAKE/usr/lib/Markdraw" ;;
  "powershell.exe "*DisplayVersion*)
    [ ! -f "$FAKE/query breaks" ] || { echo "Requested registry access is not allowed." >&2; exit 1; }
    cat "$FAKE/installed" 2>/dev/null || true ;;
  "powershell.exe "*Authenticode*) echo "Status : NotSigned"; exit 1 ;;
  "Markdraw-windows-x64.exe /S")
    put "$LOCALAPPDATA/Markdraw/markdraw.exe"; cp "$0" "$LOCALAPPDATA/Markdraw/uninstall.exe" ;;
  "uninstall.exe /S") (sleep 1; drop "$LOCALAPPDATA/Markdraw/markdraw.exe") >/dev/null 2>&1 & ;;
  "msiexec.exe /i "*) put "$ProgramFiles/Markdraw/markdraw.exe" ;;
  "msiexec.exe /x "*) drop "$ProgramFiles/Markdraw/markdraw.exe" ;;
  "hdiutil attach"*) mkdir "$5/Markdraw.app"; touch "$FAKE/mounted" ;;
  "hdiutil detach"*) rm "$FAKE/mounted" ;;
  "ditto "*) [ ! -f "$FAKE/disk full" ] || exit 1; put "$2/Contents/MacOS/markdraw" ;;
  "plutil "*) cat "$FAKE/installed" ;;
  "spctl "*) echo "rejected"; exit 3 ;;
esac
`;
const NAMES = [
  "sudo", "gh", "Xvfb", "dbus-run-session", "scrot", "apt-get", "dpkg-query", "powershell.exe", "msiexec.exe",
  "hdiutil", "ditto", "plutil", "codesign", "spctl",
];

/** The version each system lists after it installs the file of v0.26.1-11. */
const LISTED = {
  "Markdraw-linux-x64.deb": "0.26.1-11",
  "Markdraw-linux-x64.AppImage": "",
  "Markdraw-windows-x64.exe": "0.26.1-11",
  "Markdraw-windows-x64.msi": "0.26.1.11",
  "Markdraw-macos-arm64.dmg": "0.26.1-11",
  "Markdraw-macos-x64.dmg": "0.26.1-11",
};
type File = keyof typeof LISTED;
const FILES = Object.keys(LISTED) as File[];

/** A process of this machine that did not end. The folder in its environment
 *  tells it from another program that got the same number. */
function isRunning(pid: number, fake: string) {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").includes(`FAKE=${fake}\0`);
  } catch {
    return false;
  }
}

/** A clean machine, in its own folder. */
function createMachine(fake: string) {
  const write = (name: string, text: string, mode = 0o644) => writeFileSync(join(fake, name), text, { mode });
  const has = (name: string) => existsSync(join(fake, name));
  const text = (name: string) => (has(name) ? readFileSync(join(fake, name), "utf8") : "");
  const lines = (name: string) => text(name).split("\n").filter(Boolean);
  const running = () => lines("pids").map(Number).filter((pid) => isRunning(pid, fake));

  /** Signs as `tauri signer sign` does (minisign, prehashed). */
  function publishAppImage(name = "Markdraw_0.26.1-11_amd64.AppImage", { signedBytes = APP, comment = name } = {}) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const base64 = (value: string | Buffer) => Buffer.from(value).toString("base64");
    const id = Buffer.from("12345678");
    const signature = sign(null, createHash("blake2b512").update(signedBytes).digest(), privateKey);
    const trusted = (file: string) => `timestamp:1798127999\tfile:${file}`;
    const second = sign(null, Buffer.concat([signature, Buffer.from(trusted(name))]), privateKey);
    const point = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
    const pubkey = base64(`untrusted comment: key\n${base64(Buffer.concat([Buffer.from("Ed"), id, point]))}\n`);
    write("apps/desktop/src-tauri/tauri.conf.json", JSON.stringify({ plugins: { updater: { pubkey } } }));
    write("published/Markdraw-linux-x64.AppImage", APP);
    write("published/Markdraw-linux-x64.AppImage.sig", base64(
      `untrusted comment: signature\n${base64(Buffer.concat([Buffer.from("ED"), id, signature]))}\n`
        + `trusted comment: ${trusted(comment)}\n${base64(second)}\n`,
    ));
  }

  async function script(what: string, env: Record<string, string> = {}) {
    const child = Bun.spawn(["node", join(fake, "scripts/verify-installer.mjs"), what], {
      timeout: 60_000,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: `${join(fake, "bin")}:${process.env.PATH}`,
        HOME: fake,
        FAKE: fake,
        RUNNER_TEMP: join(fake, "temp"),
        LOCALAPPDATA: join(fake, "local"),
        ProgramFiles: join(fake, "programs"),
        APPLICATIONS: join(fake, "applications"),
        REPO: "djalmajr/markdraw",
        TAG: "v0.26.1-11",
        WAIT_SECONDS: "8",
        ALIVE_SECONDS: "1",
        ...env,
      },
    });
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { code, output: out + err };
  }

  async function check(file: File = "Markdraw-linux-x64.deb", { version = LISTED[file], env = {} } = {}) {
    write("version", version);
    const result = await script(file, env);
    // A process that was told to end needs a moment on a busy machine.
    for (let tries = 0; tries < 30 && running().length > 0; tries++) await Bun.sleep(100);
    return { ...result, calls: lines("calls"), opened: has("session"), leftOpen: has("abandoned") || running().length > 0 };
  }

  for (const name of ["bin", "published", "temp", "scripts", "apps/desktop/src-tauri"]) mkdirSync(join(fake, name), { recursive: true });
  for (const name of NAMES) write(`bin/${name}`, PROGRAMS, 0o755);
  for (const name of ["verify-installer.mjs", "release-manifest.mjs"]) copyFileSync(join(import.meta.dir, name), join(fake, "scripts", name));
  write("app", APP, 0o755);
  write("mode", "normal");
  for (const name of ["Markdraw-linux-x64.deb", "Markdraw-windows-x64.msi", "Markdraw-macos-arm64.dmg", "Markdraw-macos-x64.dmg"]) {
    write(`published/${name}`, name);
  }
  write("published/Markdraw-windows-x64.exe", PROGRAMS, 0o755);
  publishAppImage();
  return { fake, write, has, text, publishAppImage, script, check, running };
}

/** More at once would slow each one down on a machine with two cores. */
const AT_ONCE = 12;
let busy = 0;
const waiting: (() => void)[] = [];

/** Runs a test on a machine of its own, and leaves nothing of it behind. */
async function onMachine(body: (machine: ReturnType<typeof createMachine>) => Promise<void>) {
  if (busy >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  else busy++;
  const fake = mkdtempSync(join(tmpdir(), "markdraw-verify-"));
  try {
    const machine = createMachine(fake);
    try {
      await body(machine);
    } finally {
      for (const pid of machine.running()) process.kill(pid, "SIGKILL");
    }
  } finally {
    rmSync(fake, { recursive: true, force: true });
    const next = waiting.shift();
    if (next) next();
    else busy--;
  }
}

describe.concurrent("a good installer", () => {
  test.each(FILES)("%s is installed, opened, closed and removed", (file) => onMachine(async ({ fake, check }) => {
    const { code, output, calls, opened, leftOpen } = await check(file);

    expect(output).toContain('the page answered: {"panes":[{"tabs":[{"title":"ação"}]}]}');
    expect(output).toContain("still open 1 s later");
    expect(output).toContain("hello from the app");
    expect(output).toContain("the program is gone");
    expect(code).toBe(0);
    expect(opened).toBe(true);
    expect(leftOpen).toBe(false);
    expect([...new Bun.Glob("{usr,local,programs,applications,temp}/**/*arkdraw{,.exe,.AppImage}").scanSync(fake)]).toEqual([]);
    const downloads = calls.filter((call) => call.startsWith("gh "));
    expect(downloads.map((call) => call.replace(/ --dir .*/, ""))).toEqual(
      (file.endsWith(".AppImage") ? [file, `${file}.sig`] : [file]).map((name) =>
        `gh release download v0.26.1-11 --repo djalmajr/markdraw --pattern ${name}`),
    );
  }));

  // Windows Installer lists 0.26.1-11 as 0.26.1.11, and a stable version as it is.
  test("the .msi of a stable version", () => onMachine(async ({ check }) => {
    const { code, output } = await check("Markdraw-windows-x64.msi", { version: "0.26.1", env: { TAG: "v0.26.1" } });

    expect(output).toContain("installed version: 0.26.1\n");
    expect(code).toBe(0);
  }));

  // build-desktop.yml gives this number to the .msi of a -rc.N tag.
  test("the .msi of a test version has its number, and the others its name", () => onMachine(async ({ check }) => {
    const env = { TAG: "v0.30.0-rc.1" };
    const msi = await check("Markdraw-windows-x64.msi", { version: "0.30.0.1", env });
    expect(msi.output).toContain("installed version: 0.30.0.1\n");
    expect(msi.code).toBe(0);

    const exe = await check("Markdraw-windows-x64.exe", { version: "0.30.0-rc.1", env });
    expect(exe.output).toContain("installed version: 0.30.0-rc.1\n");
    expect(exe.code).toBe(0);
  }));

  test("on Linux the app gets the virtual display and a private folder", () => onMachine(async ({ fake, text, check }) => {
    await check();

    const [display, folder] = JSON.parse(text("session"));
    expect(display).toBe(":42");
    expect(folder).toStartWith(join(fake, "temp/run-"));
  }));

  // The package has a spare of libwayland-server and libGLESv2 (MRK-209): with
  // either of them installed, the check would not see that the spare is gone.
  test("the AppImage opens on a machine with only what it asks for", () => onMachine(async ({ check }) => {
    const { calls } = await check("Markdraw-linux-x64.AppImage");
    expect(calls.filter((call) => call.startsWith("apt-get install"))).toEqual([
      "apt-get install -y libfuse2t64 fuse3 libegl1",
    ]);
  }));

  test("on Windows nothing asks a question", () => onMachine(async ({ check }) => {
    expect((await check("Markdraw-windows-x64.exe")).calls).toContain("Markdraw-windows-x64.exe /S");
    const { calls } = await check("Markdraw-windows-x64.msi");
    expect(calls.filter((call) => call.startsWith("msiexec"))).toEqual([
      expect.stringMatching(/^msiexec\.exe \/i .*Markdraw-windows-x64\.msi \/qn \/norestart$/),
      expect.stringMatching(/^msiexec\.exe \/x .*Markdraw-windows-x64\.msi \/qn \/norestart$/),
    ]);
  }));

  test("the signing state is shown and does not fail the check", () => onMachine(async ({ check }) => {
    const windows = await check("Markdraw-windows-x64.exe");
    expect(windows).toMatchObject({ code: 0 });
    expect(windows.output).toContain("Status : NotSigned");

    const mac = await check("Markdraw-macos-arm64.dmg");
    expect(mac).toMatchObject({ code: 0 });
    expect(mac.output).toContain("rejected");
    expect(mac.calls.filter((call) => call.startsWith("codesign"))).toHaveLength(1);
  }));
});

describe.concurrent("a version that differs fails, before the app is opened", () => {
  test.each(FILES.filter((file) => !file.endsWith(".AppImage")))("%s", (file) => onMachine(async ({ check }) => {
    const { code, output, opened } = await check(file, { version: "0.26.1-1" });

    expect(code).toBe(1);
    expect(output).toContain(`::error title=${file}::the installed version is "0.26.1-1", not "${LISTED[file]}"`);
    expect(opened).toBe(false);
  }));

  test("an AppImage signed with the name of another version", () => onMachine(async ({ publishAppImage, check }) => {
    publishAppImage("Markdraw_0.26.1-10_amd64.AppImage");
    const { code, output, opened } = await check("Markdraw-linux-x64.AppImage");

    expect(code).toBe(1);
    expect(output).toContain('the installed version is "0.26.1-10", not "0.26.1-11"');
    expect(opened).toBe(false);
  }));

  test("an AppImage whose signature is of other bytes", () => onMachine(async ({ publishAppImage, check }) => {
    publishAppImage(undefined, { signedBytes: "another file" });

    const { code, output } = await check("Markdraw-linux-x64.AppImage");
    expect(code).toBe(1);
    expect(output).toContain("the signature is not of this file");
  }));

  test("an AppImage whose signed name was changed", () => onMachine(async ({ publishAppImage, check }) => {
    publishAppImage("Markdraw_0.26.1-10_amd64.AppImage", { comment: "Markdraw_0.26.1-11_amd64.AppImage" });

    const { code, output } = await check("Markdraw-linux-x64.AppImage");
    expect(code).toBe(1);
    expect(output).toContain("the signed file name was changed");
  }));
});

describe.concurrent("an app that does not work fails, and leaves nothing open", () => {
  test.each([
    ["silent", "the page did not load in 8 s: no answer in 8 s", "open"],
    ["tool error", "the page did not load in 8 s: MCP error: unavailable", "open"],
    ["protocol error", "the page did not load in 8 s: MCP error: Markdraw request timed out", "open"],
    ["no panes", 'the page did not load in 8 s: unexpected answer: {"structuredContent":{"roots":[]}}', "open"],
    ["closes at once", "the app closed before its page loaded (exit code 7)", "closed"],
    ["closes after the answer", "the app closed after its page loaded (exit code 3)", "closed"],
  ])("%s", (mode, message, app) => onMachine(async ({ write, text, check }) => {
    write("mode", mode);
    // The wait ends when the app does, so a long one costs nothing.
    const { code, output, leftOpen } = await check(undefined, { env: { ALIVE_SECONDS: "90" } });

    expect(output).toContain(`::error title=Markdraw-linux-x64.deb::${message}\n`);
    expect(code).toBe(1);
    expect(leftOpen).toBe(false);
    // The picture is taken before anything is closed.
    expect(text("temp/evidence/screen.png")).toBe(`display open\napp ${app}\n`);
    expect(text("temp/evidence/app.log")).toContain("hello from the app");
  }));

  test("the disk image is closed also when the copy fails", () => onMachine(async ({ write, has, check }) => {
    write("disk full", "");
    const { code, output, calls } = await check("Markdraw-macos-arm64.dmg");

    expect(code).toBe(1);
    expect(output).toContain("ditto failed: ended with 1");
    expect(calls.some((call) => call.startsWith("hdiutil attach"))).toBe(true);
    expect(has("mounted")).toBe(false);
  }));
});

describe.concurrent("a command that never ends, and ignores the request to end, is stopped", () => {
  test("an installer", () => onMachine(async ({ write, check }) => {
    write("hangs", "msiexec.exe /i");
    const { code, output, leftOpen } = await check("Markdraw-windows-x64.msi", { env: { COMMAND_SECONDS: "3" } });

    expect(output).toContain("::error title=Markdraw-windows-x64.msi::msiexec.exe failed: spawnSync msiexec.exe ETIMEDOUT");
    expect(code).toBe(1);
    expect(leftOpen).toBe(false);
  }));

  // This script cannot signal a process of root: the limit must come from root.
  test("apt-get, by a limit inside sudo, and the app's output is kept", () => onMachine(async ({ write, text, check }) => {
    write("hangs", "apt-get purge");
    const { code, output, leftOpen } = await check(undefined, { env: { COMMAND_SECONDS: "3" } });

    expect(output).toContain("::error title=Markdraw-linux-x64.deb::sudo failed: ended with SIGKILL");
    expect(code).toBe(1);
    expect(leftOpen).toBe(false);
    expect(text("temp/evidence/app.log")).toContain("hello from the app");
  }));

  test("the one that gets the screenshot tool, and the first failure is the one shown", () => onMachine(async ({ write, text, check }) => {
    write("mode", "closes at once");
    write("hangs", "apt-get install -y -qq scrot");
    const { code, output, leftOpen } = await check(undefined, { env: { COMMAND_SECONDS: "3" } });

    expect(output).toContain("::error title=Markdraw-linux-x64.deb::the app closed before its page loaded (exit code 7)");
    expect(code).toBe(1);
    expect(leftOpen).toBe(false);
    expect(text("temp/evidence/app.log")).toContain("hello from the app");
  }));
});

describe.concurrent("a query that fails is not an empty answer", () => {
  const FAILS = {
    "Markdraw-linux-x64.deb": "dpkg-query failed: ended with 2%0Athe database is locked",
    "Markdraw-windows-x64.exe": "powershell.exe failed: ended with 1%0ARequested registry access is not allowed.",
  };
  const files = Object.keys(FAILS) as (keyof typeof FAILS)[];

  test.each(files)("before the install: %s", (file) => onMachine(async ({ write, check }) => {
    write("query breaks", "");
    const { code, output, calls } = await check(file);

    expect(output).toContain(`::error title=${file}::${FAILS[file]}`);
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
  }));

  test.each(files)("after the uninstall: %s", (file) => onMachine(async ({ write, check }) => {
    write("query breaks after uninstall", "");
    const { code, output } = await check(file, { env: { WAIT_SECONDS: "5" } });

    expect(output).toContain(`::error title=${file}::Markdraw is still there after the uninstall: ${FAILS[file]}`);
    expect(code).toBe(1);
  }));
});

describe.concurrent("what stays after the uninstall fails", () => {
  test.each([
    ["stays on disk", "/usr/bin/markdraw"],
    ["stays listed", "0.26.1-11"],
  ])("%s", (what, left) => onMachine(async ({ fake, write, check }) => {
    write(what, "");
    const { code, output } = await check(undefined, { env: { WAIT_SECONDS: "5" } });

    expect(output).toContain(`Markdraw is still there after the uninstall: ${left.startsWith("/") ? fake : ""}${left}\n`);
    expect(code).toBe(1);
  }));
});

test.concurrent("a computer that already has Markdraw is not touched", () => onMachine(async ({ write, check }) => {
  write("installed", "0.26.0");
  const { code, output, calls } = await check();

  expect(code).toBe(1);
  expect(output).toContain("Markdraw is already installed here");
  expect(calls).toEqual(["dpkg-query -W -f=${Version} markdraw"]);
}));

describe.concurrent("the jobs of a version", () => {
  type Machine = ReturnType<typeof createMachine>;
  const plan = async ({ fake, text, script }: Machine, env: Record<string, string> = {}) => {
    const result = await script("plan", { GITHUB_OUTPUT: join(fake, "output"), ...env });
    const [tag, matrix] = text("output").split("\n");
    return {
      ...result,
      tag: tag?.replace("tag=", ""),
      jobs: matrix ? (JSON.parse(matrix.replace("matrix=", "")).include as Record<string, string>[]) : [],
    };
  };

  test("one per file that a person downloads, on its own system", () => onMachine(async (machine) => {
    const { code, tag, jobs } = await plan(machine);

    expect(code).toBe(0);
    expect(tag).toBe("v0.26.1-11");
    expect(jobs).toEqual([
      { system: "linux-x64", runner: "ubuntu-24.04", file: "Markdraw-linux-x64.deb" },
      { system: "linux-x64", runner: "ubuntu-24.04", file: "Markdraw-linux-x64.AppImage" },
      { system: "windows-x64", runner: "windows-latest", file: "Markdraw-windows-x64.exe" },
      { system: "windows-x64", runner: "windows-latest", file: "Markdraw-windows-x64.msi" },
      { system: "macos-arm64", runner: "macos-latest", file: "Markdraw-macos-arm64.dmg" },
      { system: "macos-x64", runner: "macos-26-intel", file: "Markdraw-macos-x64.dmg" },
    ]);
    // The release rule names the same files, plus the macOS update archives.
    const published = Object.values(SYSTEMS).flatMap(({ update, installers }) => [update, ...installers]);
    expect(jobs.map((job) => job.file!).sort()).toEqual(published.filter((name) => !name.endsWith(".app.tar.gz")).sort());
  }));

  test("the systems left out on purpose have no job", () => onMachine(async (machine) => {
    const { jobs, output } = await plan(machine, { SKIP: "macos-x64, windows-x64" });

    expect(jobs.map((job) => job.system)).toEqual(["linux-x64", "linux-x64", "macos-arm64"]);
    expect(output).toContain("::warning::v0.26.1-11: macos-x64, windows-x64 not verified, as asked");
  }));

  test("without a tag, the newest published version", () => onMachine(async (machine) => {
    machine.write("newest", "v0.27.0\n");

    expect((await plan(machine, { TAG: "" })).tag).toBe("v0.27.0");
    expect(machine.text("calls")).toContain("--repo djalmajr/markdraw --exclude-drafts --limit 1 ");
  }));

  test.each([
    [{ SKIP: "macos-intel" }, 'unknown system "macos-intel"'],
    [{ SKIP: "linux-x64,windows-x64,macos-arm64,macos-x64" }, "no system left to verify"],
    [{ TAG: "main" }, '"main" is not the tag of a version'],
    [{ TAG: "" }, "gh failed: ended with 1"],
  ])("%o is refused", (env, message) => onMachine(async (machine) => {
    const { code, output, jobs } = await plan(machine, env as Record<string, string>);

    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(jobs).toEqual([]);
  }));

  test("a repository with no published version is refused", () => onMachine(async (machine) => {
    machine.write("newest", "");
    const { code, output, jobs } = await plan(machine, { TAG: "" });

    expect(code).toBe(1);
    expect(output).toContain('"" is not the tag of a version');
    expect(jobs).toEqual([]);
  }));
});

// GitHub evaluates these; the text is what can be checked here.
describe("the workflows", () => {
  const read = (name: string) => Bun.YAML.parse(readFileSync(join(REPOSITORY, ".github/workflows", name), "utf8")) as any;
  const verify = read("verify-release.yml");
  const release = read("build-desktop.yml");

  test("the check runs after the publication, only when it happened, and cannot write", () => {
    expect(release.jobs["verify-release"]).toEqual({
      needs: "finalize-release",
      if: "${{ !cancelled() && needs.finalize-release.result == 'success' }}",
      permissions: { contents: "read" },
      uses: "./.github/workflows/verify-release.yml",
      with: { tag: "${{ github.ref_name }}", skip: "${{ inputs.publish_without }}" },
    });
    expect(release.jobs["finalize-release"].steps.at(-1).name).toBe("Publish the release");
    expect(verify.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(verify)).not.toContain("secrets.");
  });

  test("each file has its job, named after the system and the file, and one failure does not stop the others", () => {
    const { plan, verify: job } = verify.jobs;
    expect(job.name).toBe("${{ matrix.system }}: ${{ matrix.file }}");
    expect(job.strategy).toEqual({ "fail-fast": false, matrix: "${{ fromJSON(needs.plan.outputs.matrix) }}" });
    expect(job["runs-on"]).toBe("${{ matrix.runner }}");
    expect([plan, job].map((each) => each["timeout-minutes"])).toEqual([5, 20]);
    // A version published without a system has skipped jobs behind it.
    expect([plan, job].map((each) => each.if)).toEqual([
      "${{ !cancelled() }}",
      "${{ !cancelled() && needs.plan.result == 'success' }}",
    ]);
  });

  test("a job that fails keeps what the script left", () => {
    const { steps } = verify.jobs.verify;
    expect(steps.at(-2).run).toBe('node scripts/verify-installer.mjs "$FILE"');
    expect(steps.at(-1)).toMatchObject({
      if: "failure()",
      uses: expect.stringMatching(/^actions\/upload-artifact@/),
      with: { path: "${{ runner.temp }}/evidence" },
    });
  });

  test("it can be called, run by hand, and runs when the check changes", () => {
    expect(verify.on.workflow_call.inputs).toMatchObject({ tag: { required: true }, skip: { default: "" } });
    expect(verify.on.workflow_dispatch.inputs).toMatchObject({ tag: { default: "" }, skip: { default: "" } });
    expect(verify.on.pull_request.paths).toEqual([
      ".github/workflows/verify-release.yml",
      "scripts/verify-installer.mjs",
      "scripts/release-manifest.mjs", // the check imports its list of systems
    ]);
  });
});
