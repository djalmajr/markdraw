import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Runs run-e2e.sh itself in hold mode, in a folder of its own. The app is a
// process with a child; what Windows gives (`uname`, `ps`, `taskkill`) is
// replaced. The replacements read /proc, so this runs on Linux only.

// The teardown waits up to five seconds for what it ends.
setDefaultTimeout(30_000);

/** Far from any real id, so a Git Bash id given to `taskkill` is noticed. */
const WINDOWS_ID_OFFSET = 10_000_000;

const FAKES: Record<string, string> = {
  uname: `cat "$FAKE/uname"`,
  // Answers once the app is up, as the bridge does.
  nc: `[ -f "$FAKE/up" ]`,
  bun: `exit 0`,
  hyprctl: `echo "[]"`,
  // The columns of the \`ps\` of Git Bash.
  ps: `[ "$1" = -p ] || exit 2
echo "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND"
read -r _ _ state parent _ < "/proc/$2/stat" || exit 1
[ "$state" != Z ] || exit 1
[ ! -f "$FAKE/reused" ] || parent=1
echo "$(cat "$FAKE/letter" 2>/dev/null)     $2    $parent    $2    $(($2 + ${WINDOWS_ID_OFFSET}))  ?    197609 12:00:00 /d/a/tauri"`,
  taskkill: `echo "$MSYS2_ARG_CONV_EXCL $*" >> "$FAKE/taskkill.txt"
[ ! -f "$FAKE/refused" ] || { echo "ERROR: Access is denied." >&2; exit 1; }
[ ! -f "$FAKE/ignored" ] || exit 0
kill -KILL $(($2 - ${WINDOWS_ID_OFFSET})) "$(cat "$FAKE/child")"`,
};

const TAURI = `#!/usr/bin/env bash
echo "$*" > "$FAKE/tauri.txt"
sleep 300 &
echo $! > "$FAKE/child"
echo $$ > "$FAKE/root"
touch "$FAKE/up"
wait
`;

let folder: string;
const fake = (name: string) => join(folder, "fake", name);
const read = (name: string) => (existsSync(fake(name)) ? readFileSync(fake(name), "utf8").trim() : "");

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o755 });
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "markdraw-run-e2e-"));
  for (const [name, script] of Object.entries(FAKES)) write(join(folder, "bin", name), `#!/usr/bin/env bash\n${script}\n`);
  write(join(folder, "apps/desktop/node_modules/.bin/tauri"), TAURI);
  mkdirSync(join(folder, "apps/desktop/scripts"), { recursive: true });
  mkdirSync(join(folder, "scripts"));
  copyFileSync(join(import.meta.dir, "run-e2e.sh"), join(folder, "scripts/run-e2e.sh"));
  copyFileSync(join(import.meta.dir, "../apps/desktop/scripts/dev.sh"), join(folder, "apps/desktop/scripts/dev.sh"));
  write(fake("uname"), "MINGW64_NT-10.0-26100\n");
});

const alive = (pid: string) => {
  const stat = `/proc/${pid}/stat`;
  return pid !== "" && existsSync(stat) && !readFileSync(stat, "utf8").includes(") Z ");
};

afterEach(() => {
  for (const pid of [read("root"), read("child")]) if (alive(pid)) process.kill(Number(pid), "SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

/** Holds the app until it is up, then ends the script as a person does. */
async function holdAndStop() {
  const script = Bun.spawn(["bash", "scripts/run-e2e.sh"], {
    cwd: folder,
    env: { PATH: `${join(folder, "bin")}:${process.env.PATH}`, FAKE: join(folder, "fake"), E2E_HOLD: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const errors = new Response(script.stderr).text();
  let output = "";
  let stopped = false;
  const decoder = new TextDecoder();
  for await (const chunk of script.stdout) {
    output += decoder.decode(chunk, { stream: true });
    if (!stopped && output.includes("E2E_HOLD=1:")) {
      stopped = true;
      script.kill("SIGTERM");
    }
  }
  const code = await script.exited;
  return { code, held: stopped, errors: await errors, root: read("root"), child: read("child") };
}

const kills = () => read("taskkill.txt").split("\n").filter(Boolean);
const killOf = (root: string) => `* /PID ${Number(root) + WINDOWS_ID_OFFSET} /T /F`;

const onLinux = process.platform === "linux";

describe.skipIf(!onLinux)("closing the app on Windows (MRK-179)", () => {
  test.each(["", "S"])("ends the tree of the app it started, by its Windows id (status letter %p)", async (letter) => {
    write(fake("letter"), letter);
    const { held, errors, root, child } = await holdAndStop();

    expect(held).toBe(true);
    expect(kills()).toEqual([killOf(root)]);
    expect([alive(root), alive(child)]).toEqual([false, false]);
    expect(errors).not.toContain("✖");
    expect(errors).not.toContain("already gone");
  });

  test("a reused id is never ended", async () => {
    write(fake("reused"), "");
    const { held, errors, root } = await holdAndStop();

    expect(held).toBe(true);
    expect(kills()).toEqual([]);
    expect(alive(root)).toBe(true);
    expect(errors).toContain(`e2e root pid ${root} is already gone`);
  });

  test("a taskkill that fails fails the run, with what it said", async () => {
    write(fake("refused"), "");
    const { code, errors, root } = await holdAndStop();

    expect(code).toBe(1);
    expect(kills()[0]).toBe(killOf(root));
    expect(errors).toContain("✖ taskkill could not end the e2e tree");
    expect(errors).toContain("ERROR: Access is denied.");
  });

  test("an app still open after taskkill fails the run", async () => {
    write(fake("ignored"), "");
    const { code, errors } = await holdAndStop();

    expect(code).toBe(1);
    expect(errors).toContain("survived taskkill");
  });

  test("a port that is taken ends nothing", async () => {
    write(fake("up"), "");
    const { code, held, errors, root } = await holdAndStop();

    expect(code).toBe(1);
    expect(held).toBe(false);
    expect(errors).toContain("is already bound");
    expect([root, ...kills()]).toEqual([""]);
  });
});

test.skipIf(!onLinux).each(["MINGW64_NT-10.0-26100", "Linux"])("on %s the app starts with the same configuration", async (system) => {
  write(fake("uname"), system);
  await holdAndStop();

  expect(read("tauri.txt")).toBe(
    "dev --config src-tauri/tauri.dev.conf.json --config src-tauri/tauri.e2e.conf.json",
  );
});

test.skipIf(!onLinux)("on Linux the tree is ended by signals, without taskkill", async () => {
  write(fake("uname"), "Linux");
  const { held, errors, root, child } = await holdAndStop();

  expect(held).toBe(true);
  expect(kills()).toEqual([]);
  expect([alive(root), alive(child)]).toEqual([false, false]);
  expect(errors).not.toContain("✖");
});
