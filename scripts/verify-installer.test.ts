import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEMS } from "./release-manifest.mjs";

// Runs the real script as the workflow does. Only the machine is replaced: the
// programs of each system, GitHub, and the app inside the installers.

setDefaultTimeout(90_000);

const REPOSITORY = join(import.meta.dir, "..");

/** The app and its `mcp` client. What nobody closes ends by itself, and leaves
 *  the file `abandoned`. */
const APP = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const file = (name) => process.env.FAKE + "/" + name;
const mode = readFileSync(file("mode"), "utf8");
setTimeout(() => { writeFileSync(file("abandoned"), ""); process.exit(9); }, 25000);
appendFileSync(file("pids"), process.pid + "\\n");
if (process.argv[2] !== "mcp") {
  console.log("hello from the app");
  writeFileSync(file("session"), JSON.stringify([process.env.DISPLAY, process.env.XDG_RUNTIME_DIR]));
  if (mode === "closes at once") process.exit(7);
  // Like a page's process: a child that does not end when asked.
  const child = spawn("bash", ["-c", "trap '' TERM; echo ready; sleep 25"], { stdio: ["ignore", "pipe", "ignore"] });
  appendFileSync(file("pids"), child.pid + "\\n");
  child.stdout.once("data", () => writeFileSync(file("open"), ""));
  setInterval(() => { if (mode === "closes after the answer" && existsSync(file("answered"))) process.exit(3); }, 20);
} else if (!existsSync(file("open"))) {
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
    setTimeout(() => process.stdout.write(answer.subarray(cut), () => writeFileSync(file("answered"), "")), 50);
  });
}
`;

/** Every other program, by its name. `installed` holds the version the system lists. */
const PROGRAMS = `#!/usr/bin/env bash
name="$(basename "$0")"
[ "$name" = sudo ] || echo "$name $*" >> "$FAKE/calls"
put() { mkdir -p "$(dirname "$1")"; cp "$FAKE/app" "$1"; cp "$FAKE/version" "$FAKE/installed"; }
drop() { [ -f "$FAKE/stays" ] || rm -f "$1" "$FAKE/installed"; }
case "$name $*" in
  "sudo "*) exec "$@" ;;
  "gh release list"*) cat "$FAKE/newest" ;;
  "gh release download"*)
    while [ $# -gt 0 ]; do case "$1" in --pattern) file="$2" ;; --dir) dir="$2" ;; esac; shift; done
    cp "$FAKE/published/$file" "$dir/" ;;
  "Xvfb "*) echo $$ >> "$FAKE/pids"; echo 42; sleep 25; touch "$FAKE/abandoned" ;;
  "dbus-run-session -- "*) shift; "$@" ;;
  "scrot "*) echo picture > "$3" ;;
  "apt-get install"*.deb) put "$FAKE/usr/bin/markdraw" ;;
  "apt-get purge"*) drop "$FAKE/usr/bin/markdraw" ;;
  "dpkg-query -W"*) cat "$FAKE/installed" ;;
  "dpkg-query -L"*) printf '%s\\n' "$FAKE/usr" "$FAKE/usr/bin" "$FAKE/usr/bin/markdraw" "$FAKE/usr/lib/Markdraw" ;;
  "powershell.exe "*DisplayVersion*) cat "$FAKE/installed" 2>/dev/null || true ;;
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

let fake: string;
beforeEach(() => {
  fake = mkdtempSync(join(tmpdir(), "markdraw-verify-"));
  for (const name of ["bin", "published", "temp", "scripts", "apps/desktop/src-tauri"]) mkdirSync(join(fake, name), { recursive: true });
  for (const name of NAMES) writeFileSync(join(fake, "bin", name), PROGRAMS, { mode: 0o755 });
  for (const name of ["verify-installer.mjs", "release-manifest.mjs"]) copyFileSync(join(import.meta.dir, name), join(fake, "scripts", name));
  write("app", APP);
  chmodSync(join(fake, "app"), 0o755);
  write("mode", "normal");
  for (const name of ["Markdraw-linux-x64.deb", "Markdraw-windows-x64.msi", "Markdraw-macos-arm64.dmg", "Markdraw-macos-x64.dmg"]) {
    write(`published/${name}`, name);
  }
  writeFileSync(join(fake, "published/Markdraw-windows-x64.exe"), PROGRAMS, { mode: 0o755 });
  publishAppImage();
});
afterEach(() => rmSync(fake, { recursive: true, force: true }));

const write = (name: string, text: string) => writeFileSync(join(fake, name), text);
const has = (name: string) => existsSync(join(fake, name));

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

function script(what: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["node", join(fake, "scripts/verify-installer.mjs"), what], {
    timeout: 60_000,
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
      WAIT_SECONDS: "4",
      ALIVE_SECONDS: "1",
      ...env,
    },
  });
  return { code: result.exitCode, output: `${result.stdout}${result.stderr}` };
}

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

function check(file: File = "Markdraw-linux-x64.deb", version = LISTED[file]) {
  write("version", version);
  const result = script(file);
  const calls = has("calls") ? readFileSync(join(fake, "calls"), "utf8").trim().split("\n") : [];
  const pids = has("pids") ? readFileSync(join(fake, "pids"), "utf8").trim().split("\n").map(Number) : [];
  return { ...result, calls, opened: has("session"), leftOpen: has("abandoned") || pids.some(isRunning) };
}

/** A process that ended but was not collected yet is not running. */
function isRunning(pid: number) {
  try {
    return !/^State:\s*Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

describe("a good installer", () => {
  test.each(FILES)("%s is installed, opened, closed and removed", (file) => {
    const { code, output, calls, opened, leftOpen } = check(file);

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
  });

  test("on Linux the app gets the virtual display and a private folder", () => {
    check();

    const [display, folder] = JSON.parse(readFileSync(join(fake, "session"), "utf8"));
    expect(display).toBe(":42");
    expect(folder).toStartWith(join(fake, "temp/run-"));
  });

  test("on Windows nothing asks a question", () => {
    expect(check("Markdraw-windows-x64.exe").calls).toContain("Markdraw-windows-x64.exe /S");
    const { calls } = check("Markdraw-windows-x64.msi");
    expect(calls.filter((call) => call.startsWith("msiexec"))).toEqual([
      expect.stringMatching(/^msiexec\.exe \/i .*Markdraw-windows-x64\.msi \/qn \/norestart$/),
      expect.stringMatching(/^msiexec\.exe \/x .*Markdraw-windows-x64\.msi \/qn \/norestart$/),
    ]);
  });

  test("the signing state is shown and does not fail the check", () => {
    const windows = check("Markdraw-windows-x64.exe");
    expect(windows).toMatchObject({ code: 0 });
    expect(windows.output).toContain("Status : NotSigned");

    const mac = check("Markdraw-macos-arm64.dmg");
    expect(mac).toMatchObject({ code: 0 });
    expect(mac.output).toContain("rejected");
    expect(mac.calls.filter((call) => call.startsWith("codesign"))).toHaveLength(1);
  });
});

describe("a version that differs fails, before the app is opened", () => {
  test.each(FILES.filter((file) => !file.endsWith(".AppImage")))("%s", (file) => {
    const { code, output, opened } = check(file, "0.26.1-1");

    expect(code).toBe(1);
    expect(output).toContain(`::error title=${file}::the installed version is "0.26.1-1", not "${LISTED[file]}"`);
    expect(opened).toBe(false);
  });

  test("an AppImage signed with the name of another version", () => {
    publishAppImage("Markdraw_0.26.1-10_amd64.AppImage");
    const { code, output, opened } = check("Markdraw-linux-x64.AppImage");

    expect(code).toBe(1);
    expect(output).toContain('the installed version is "0.26.1-10", not "0.26.1-11"');
    expect(opened).toBe(false);
  });

  test("an AppImage whose signature is of other bytes", () => {
    publishAppImage(undefined, { signedBytes: "another file" });

    const { code, output } = check("Markdraw-linux-x64.AppImage");
    expect(code).toBe(1);
    expect(output).toContain("the signature is not of this file");
  });

  test("an AppImage whose signed name was changed", () => {
    publishAppImage("Markdraw_0.26.1-10_amd64.AppImage", { comment: "Markdraw_0.26.1-11_amd64.AppImage" });

    const { code, output } = check("Markdraw-linux-x64.AppImage");
    expect(code).toBe(1);
    expect(output).toContain("the signed file name was changed");
  });
});

describe("an app that does not work fails, and leaves nothing open", () => {
  test.each([
    ["silent", "the page did not load in 4 s: no answer in 4 s"],
    ["tool error", "the page did not load in 4 s: MCP error: unavailable"],
    ["protocol error", "the page did not load in 4 s: MCP error: Markdraw request timed out"],
    ["no panes", 'the page did not load in 4 s: unexpected answer: {"structuredContent":{"roots":[]}}'],
    ["closes at once", "the app closed before its page loaded (exit code 7)"],
    ["closes after the answer", "the app closed after its page loaded (exit code 3)"],
  ])("%s", (mode, message) => {
    write("mode", mode);
    const { code, output, leftOpen } = check();

    expect(output).toContain(`::error title=Markdraw-linux-x64.deb::${message}\n`);
    expect(code).toBe(1);
    expect(leftOpen).toBe(false);
    expect(readFileSync(join(fake, "temp/evidence/screen.png"), "utf8")).toBe("picture\n");
    expect(readFileSync(join(fake, "temp/evidence/app.log"), "utf8")).toContain("hello from the app");
  });

  test("the disk image is closed also when the copy fails", () => {
    write("disk full", "");
    const { code, output, calls } = check("Markdraw-macos-arm64.dmg");

    expect(code).toBe(1);
    expect(output).toContain("ditto failed: ended with 1");
    expect(calls.some((call) => call.startsWith("hdiutil attach"))).toBe(true);
    expect(has("mounted")).toBe(false);
  });
});

test("a program that stays after the uninstall fails", () => {
  write("stays", "");
  const { code, output } = check();

  expect(code).toBe(1);
  expect(output).toContain("Markdraw is still there after the uninstall");
});

test("a computer that already has Markdraw is not touched", () => {
  write("installed", "0.26.0");
  const { code, output, calls } = check();

  expect(code).toBe(1);
  expect(output).toContain("Markdraw is already installed here");
  expect(calls).toEqual(["dpkg-query -W -f=${Version} markdraw"]);
});

describe("the jobs of a version", () => {
  const plan = (env: Record<string, string> = {}) => {
    const out = join(fake, "output");
    rmSync(out, { force: true });
    const result = script("plan", { GITHUB_OUTPUT: out, ...env });
    const lines = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : [];
    const [tag, matrix] = [lines[0]?.replace("tag=", ""), lines[1]?.replace("matrix=", "")];
    return { ...result, tag, jobs: matrix ? (JSON.parse(matrix).include as Record<string, string>[]) : [] };
  };

  test("one per file that a person downloads, on its own system", () => {
    const { code, tag, jobs } = plan();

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
  });

  test("the systems left out on purpose have no job", () => {
    const { jobs, output } = plan({ SKIP: "macos-x64, windows-x64" });

    expect(jobs.map((job) => job.system)).toEqual(["linux-x64", "linux-x64", "macos-arm64"]);
    expect(output).toContain("::warning::v0.26.1-11: macos-x64, windows-x64 not verified, as asked");
  });

  test("without a tag, the newest published version", () => {
    write("newest", "v0.27.0\n");

    expect(plan({ TAG: "" }).tag).toBe("v0.27.0");
    expect(readFileSync(join(fake, "calls"), "utf8")).toContain("--repo djalmajr/markdraw --exclude-drafts --limit 1 ");
  });

  test.each([
    [{ SKIP: "macos-intel" }, 'unknown system "macos-intel"'],
    [{ SKIP: "linux-x64,windows-x64,macos-arm64,macos-x64" }, "no system left to verify"],
    [{ TAG: "main" }, '"main" is not the tag of a version'],
    [{ TAG: "" }, '"" is not the tag of a version'],
  ])("%o is refused", (env, message) => {
    const { code, output, jobs } = plan(env as Record<string, string>);

    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(jobs).toEqual([]);
  });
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

  test("it can be called, run by hand, and runs when the check changes", () => {
    expect(verify.on.workflow_call.inputs).toMatchObject({ tag: { required: true }, skip: { default: "" } });
    expect(verify.on.workflow_dispatch.inputs).toMatchObject({ tag: { default: "" }, skip: { default: "" } });
    expect(verify.on.pull_request.paths).toEqual([".github/workflows/verify-release.yml", "scripts/verify-installer.mjs"]);
  });
});
