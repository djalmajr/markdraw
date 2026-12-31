import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// The two scripts on a fake package. The programs in it are copies of bash, so
// the system's real loader is what decides and what tells where a library is.
const SCRIPT = join(import.meta.dir, "appimage-drop-wayland.sh");
const HOOK = join(import.meta.dir, "appimage-fallback-libs.sh");
// What the log of every release from v0.26.1-9 to -12 says is in the package:
// "[appimage] dropping bundled: libwayland-cursor.so.0 libwayland-egl.so.1 libwayland-server.so.0"
const WAYLAND = ["libwayland-cursor.so.0", "libwayland-egl.so.1", "libwayland-server.so.0"];
const SPARES = [...WAYLAND, "libGLESv2.so.2"];
// As linuxdeploy writes it.
const APPRUN = `#! /usr/bin/env bash

# make sure errors in sourced scripts will cause this script to stop
set -e

this_dir="$(readlink -f "$(dirname "$0")")"

source "$this_dir"/apprun-hooks/"linuxdeploy-plugin-gtk.sh"

exec "$this_dir"/AppRun.wrapped "$@"
`;

const linux = process.platform === "linux";
const root = linux ? realpathSync(mkdtempSync(join(tmpdir(), "appimage-libs-"))) : "";
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const BASH = linux ? realpathSync(Bun.which("bash") ?? "") : "";
let folders = 0;
const folder = () => {
  const path = join(root, `case ${++folders}`); // a space, as a person's folder can have
  mkdirSync(path);
  return path;
};
const write = (path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
};
const copyProgram = (path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(BASH, path);
  chmodSync(path, 0o755);
};
const run = (command: string[], env: Record<string, string>) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { env, stdin: "ignore" });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
};

/** The package as `tauri build` leaves it. */
function makeAppDir(appdir: string) {
  write(join(appdir, "AppRun"), APPRUN, 0o755);
  write(join(appdir, "apprun-hooks/linuxdeploy-plugin-gtk.sh"), ":\n");
  for (const program of ["AppRun.wrapped", "usr/bin/markdraw", "usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess"]) {
    copyProgram(join(appdir, program));
  }
  for (const lib of WAYLAND) write(join(appdir, "usr/lib", lib), `ours: ${lib}`);
  write(join(appdir, "usr/lib/gstreamer-1.0/libgstautodetect.so"), "a plugin");
}

describe.skipIf(!linux)("the script that prepares the package", () => {
  /** `repack` is shell that changes the package while the fake tool packs it. */
  function prepare({ repack = "", signed = true, key = "a key", cc = "" } = {}) {
    const bundle = folder();
    const appdir = join(bundle, "Markdraw.AppDir");
    const appimage = join(bundle, "Markdraw_1.0.0_amd64.AppImage");
    const tools = folder();
    makeAppDir(appdir);
    write(appimage, "as built", 0o755);
    if (signed) write(`${appimage}.sig`, "signature of the file as built");
    // Packs into a program that only knows how to unpack itself.
    write(join(tools, "linuxdeploy-plugin-appimage.AppImage"), `#!/bin/bash
set -e
cp -a "$2" "${tools}/packed"
cd "${tools}/packed"
${repack}
printf '#!/bin/bash\\n[ "$1" = --appimage-extract ] && cp -a "%s" squashfs-root\\n' "${tools}/packed" > "$LDAI_OUTPUT"
`, 0o755);
    // Notes how it was called, in the file that it was asked to make.
    write(join(tools, "bin/cc"), `#!/bin/bash
${cc}
all="$*"
while [ "$1" != -o ]; do shift; done
printf '%s' "$all" > "$2"
`, 0o755);
    write(join(tools, "bin/bunx"), `#!/bin/bash
[ "$1 $2 $3" = "tauri signer sign" ] && sha256sum < "$4" > "$4.sig"
`, 0o755);
    const env = {
      HOME: tools,
      PATH: `${join(tools, "bin")}:${process.env.PATH}`,
      TAURI_TOOLS_DIR: tools,
      TMPDIR: tools,
      ...(key && { TAURI_SIGNING_PRIVATE_KEY: key }),
    };
    return {
      appdir,
      appimage,
      packed: join(tools, "packed"),
      start: () => run([BASH, SCRIPT, bundle], env),
    };
  }

  test("every library leaves the loader's way and stays as a spare of its own", () => {
    const { packed, start } = prepare();
    expect(start()).toMatchObject({ exitCode: 0, stderr: "" });
    for (const lib of WAYLAND) {
      expect(existsSync(join(packed, "usr/lib", lib))).toBe(false);
      expect(readFileSync(join(packed, "usr/markdraw-fallback", lib, lib), "utf8")).toBe(`ours: ${lib}`);
    }
    expect(readdirSync(join(packed, "usr/markdraw-fallback")).sort()).toEqual([...SPARES].sort());
  });

  test("a libwayland-client that a future build brings leaves the package", () => {
    const { appdir, packed, start } = prepare();
    write(join(appdir, "usr/lib/libwayland-client.so.0"), "ours: client");
    expect(start()).toMatchObject({ exitCode: 0, stderr: "" });
    expect(existsSync(join(packed, "usr/lib/libwayland-client.so.0"))).toBe(false);
    expect(readdirSync(join(packed, "usr/markdraw-fallback")).sort()).toEqual([...SPARES].sort());
  });

  test("the spare libGLESv2 is an empty library that depends on the system's libGL", () => {
    const { packed, start } = prepare();
    expect(start().exitCode).toBe(0);
    const call = readFileSync(join(packed, "usr/markdraw-fallback/libGLESv2.so.2/libGLESv2.so.2"), "utf8");
    expect(call).toContain("-Wl,-soname,libGLESv2.so.2 -Wl,--no-as-needed ");
    expect(call).toEndWith(" -x c /dev/null -l:libGL.so.1");
  });

  test("the packed AppRun runs the hook and then the app", () => {
    const { packed, start } = prepare();
    expect(start().exitCode).toBe(0);
    expect(readFileSync(join(packed, "apprun-hooks", basename(HOOK)), "utf8")).toBe(readFileSync(HOOK, "utf8"));
    const lines = readFileSync(join(packed, "AppRun"), "utf8").split("\n").filter((line) => /^(source|exec) /.test(line));
    expect(lines).toEqual([
      'source "$this_dir"/apprun-hooks/"linuxdeploy-plugin-gtk.sh"',
      'source "$this_dir"/apprun-hooks/"appimage-fallback-libs.sh"',
      'exec "$this_dir"/AppRun.wrapped "$@"',
    ]);
    const app = run([join(packed, "AppRun"), "-c", 'echo "started $1"', "app", "a file.md"], { PATH: process.env.PATH! });
    expect(app).toMatchObject({ exitCode: 0, stdout: "started a file.md\n" });
  });

  test("the signature is of the file after the last change", () => {
    const { appimage, start } = prepare();
    expect(start().exitCode).toBe(0);
    expect(readFileSync(appimage, "utf8")).not.toBe("as built");
    const digest = new Bun.CryptoHasher("sha256").update(readFileSync(appimage)).digest("hex");
    expect(readFileSync(`${appimage}.sig`, "utf8")).toBe(`${digest}  -\n`);
  });

  test("a signed package without a key stops before any change", () => {
    const { appdir, appimage, start } = prepare({ key: "" });
    const { exitCode, stderr } = start();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("no signing key is set");
    expect(readFileSync(appimage, "utf8")).toBe("as built");
    expect(existsSync(join(appdir, "usr/lib/libwayland-server.so.0"))).toBe(true);
  });

  test("an unsigned package stays unsigned", () => {
    const { appimage, start } = prepare({ signed: false, key: "" });
    expect(start().exitCode).toBe(0);
    expect(existsSync(`${appimage}.sig`)).toBe(false);
  });

  const missing: [string, (appdir: string) => void, string][] = [
    ...WAYLAND.map((lib): [string, (appdir: string) => void, string] => [
      lib, (appdir) => rmSync(join(appdir, "usr/lib", lib)), `has no usr/lib/${lib} to keep as a spare`,
    ]),
    ["the line that starts the app", (appdir) => write(join(appdir, "AppRun"), "#!/bin/sh\nexec something else\n", 0o755),
      "AppRun does not start the app as expected"],
  ];
  test.each(missing)("without %s in the package it stops before any change", (_name, breakIt, message) => {
    const { appdir, appimage, start } = prepare();
    breakIt(appdir);
    const { exitCode, stderr } = start();
    expect(exitCode).toBe(1);
    expect(stderr).toContain(message);
    expect(readFileSync(appimage, "utf8")).toBe("as built");
    expect(readFileSync(`${appimage}.sig`, "utf8")).toBe("signature of the file as built");
    expect(existsSync(join(appdir, "usr/markdraw-fallback"))).toBe(false);
  });

  test("it stops when the spare libGLESv2 cannot be made", () => {
    const { appimage, start } = prepare({ cc: "echo no libGL here >&2; exit 1" });
    expect(start()).toMatchObject({ exitCode: 1, stderr: "no libGL here\n" });
    expect(readFileSync(appimage, "utf8")).toBe("as built");
  });

  const badPackages: [string, string, string][] = [
    ["a libwayland in front", "touch usr/lib/libwayland-egl.so.1", "in front of the system's"],
    ["a libGLESv2 in front", "touch usr/lib/libGLESv2.so.2", "in front of the system's"],
    ["a spare missing", "rm -r usr/markdraw-fallback/libGLESv2.so.2", "has no spare libGLESv2.so.2"],
    ["no media", "rm usr/lib/gstreamer-1.0/libgstautodetect.so", "has no GStreamer plugins"],
    ["an AppRun without the hook", "sed -i /fallback/d AppRun", "does not run appimage-fallback-libs.sh"],
  ];
  test.each(badPackages)("a packed file with %s is not signed", (_name, repack, message) => {
    const { appimage, start } = prepare({ repack });
    const { exitCode, stderr } = start();
    expect(exitCode).toBe(1);
    expect(stderr).toContain(message);
    expect(readFileSync(`${appimage}.sig`, "utf8")).toBe("signature of the file as built");
  });
});

describe.skipIf(!linux)("the start hook", () => {
  const PRESENT = "libm.so.6"; // every glibc system has it, and bash does not load it
  const ABSENT = ["libmarkdraw-test-a.so.1", "libmarkdraw-test-b.so.1"] as const; // no system has them

  /** Where the system's loader finds each library for a program, and "" for nowhere. */
  function find(program: string, libs: readonly string[], libraryPath?: string) {
    const { stdout } = run([program], {
      LD_TRACE_LOADED_OBJECTS: "1",
      LD_PRELOAD: libs.join(" "),
      ...(libraryPath !== undefined && { LD_LIBRARY_PATH: libraryPath }),
    });
    return libs.map((lib) => {
      const line = stdout.split("\n").find((text) => text.trim().startsWith(`${lib} => /`));
      return line ? realpathSync(line.split(" => ")[1]!.replace(/ \(0x[0-9a-f]+\)$/, "")) : "";
    });
  }

  /** What AppRun and the hook need, and nothing else: no `ldconfig`. */
  const commands = linux ? join(folder(), "bin") : "";
  if (linux) {
    mkdirSync(commands);
    for (const name of ["bash", "dirname", "readlink"]) symlinkSync(Bun.which(name)!, join(commands, name));
  }

  /** The folders of LD_LIBRARY_PATH that a program searches, as the loader itself tells. */
  function searched(program: string, libraryPath: string) {
    const { stderr } = run([program, "-c", ":"], { LD_DEBUG: "libs", LD_LIBRARY_PATH: libraryPath });
    const paths = [...stderr.matchAll(/search path=(.*?)\t+\(LD_LIBRARY_PATH\)/g)].flatMap(([, path]) => path!.split(":"));
    expect(paths.length).toBeGreaterThan(0);
    return [...new Set(paths)];
  }

  /** A prepared package with these spares, each one a real library. */
  function prepared(spares: readonly string[], name = "app") {
    const appdir = join(folder(), name);
    makeAppDir(appdir);
    const [real] = find(BASH, [PRESENT]);
    for (const lib of spares) {
      mkdirSync(join(appdir, "usr/markdraw-fallback", lib), { recursive: true });
      copyFileSync(real!, join(appdir, "usr/markdraw-fallback", lib, lib));
    }
    copyFileSync(HOOK, join(appdir, "apprun-hooks", basename(HOOK)));
    write(join(appdir, "AppRun"), APPRUN.replace("exec ", `source "$this_dir"/apprun-hooks/"${basename(HOOK)}"\n\nexec `), 0o755);
    return {
      appdir,
      lib: join(appdir, "usr/lib"),
      app: join(appdir, "usr/bin/markdraw"),
      webkit: join(appdir, "usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess"),
      wrapped: join(appdir, "AppRun.wrapped"),
      spare: (lib: string) => join(appdir, "usr/markdraw-fallback", lib, lib),
      spareFolder: (lib: string) => join(appdir, "usr/markdraw-fallback", lib),
      /** Starts it. What the app gets as LD_LIBRARY_PATH, `undefined` for unset. */
      start(libraryPath?: string, more: Record<string, string> = {}) {
        const result = run([join(appdir, "AppRun"), "-c", 'echo "started ${LD_LIBRARY_PATH-unset}"'], {
          PATH: commands,
          ...more,
          ...(libraryPath !== undefined && { LD_LIBRARY_PATH: libraryPath }),
        });
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        const value = result.stdout.match(/^started (.*)\n$/)![1]!;
        return value === "unset" ? undefined : value;
      },
    };
  }

  /** A folder of the system with these libraries, outside of the usual ones. */
  function systemWith(libs: readonly string[]) {
    const path = join(folder(), "odd-layout");
    mkdirSync(path);
    for (const lib of libs) copyFileSync(find(BASH, [PRESENT])[0]!, join(path, lib));
    return path;
  }

  test("a system with every library gets no spare", () => {
    const system = systemWith(ABSENT);
    expect(prepared([PRESENT, ...ABSENT]).start(system)).toBe(system);
  });

  // An empty value must not reach AppRun.wrapped: it would add an empty entry,
  // which is the current folder. The first folder that it adds stands in.
  test.each([
    ["was not set", undefined, ""],
    ["was empty", "", ""],
    ["had a value", "/a/b:/c d", "/a/b:/c d"],
  ])("the exact value when LD_LIBRARY_PATH %s", (_name, before, kept) => {
    const every = prepared([PRESENT]);
    expect(every.start(before)).toBe(kept || every.lib);
    const lacking = prepared(ABSENT);
    expect(lacking.start(before)).toBe(
      `${kept || lacking.lib}:${lacking.spareFolder(ABSENT[0])}:${lacking.spareFolder(ABSENT[1])}`,
    );
  });

  test("no program that inherits the value searches a folder outside the package", () => {
    const { appdir, app, webkit, wrapped, start } = prepared(ABSENT);
    const outside = join(folder(), "tool");
    copyProgram(outside);
    const libraryPath = start()!;
    for (const program of [wrapped, app, webkit, outside]) {
      const folders = searched(program, libraryPath);
      expect(folders.filter((path) => !path.startsWith(`${appdir}/`) || path.includes("/.."))).toEqual([]);
      expect(folders).toContain(join(appdir, "usr/markdraw-fallback", ABSENT[0]));
    }
  });

  test("the spares of the package that started this one are not handed on", () => {
    const old = prepared(ABSENT);
    const { lib, spareFolder, start } = prepared(ABSENT);
    const spares = ABSENT.map(spareFolder).join(":");
    expect(start(old.start())).toBe(`${old.lib}:${spares}`);
    expect(start(ABSENT.map(old.spareFolder).join(":"))).toBe(`${lib}:${spares}`);
    expect(start(`/a:${old.spareFolder(ABSENT[0])}:/b`)).toBe(`/a:/b:${spares}`);
  });

  // Copied from what the app of v0.26.1-12 and of v0.26.0 really gets when the
  // person has no value, mounted at this folder. With a value, it comes after.
  const MOUNT = "/tmp/.mount_MarkdrAbCdEf";
  const PUBLISHED =
    "/tmp/.mount_MarkdrAbCdEf/usr/lib/:" +
    "/tmp/.mount_MarkdrAbCdEf/usr/lib/i386-linux-gnu/:" +
    "/tmp/.mount_MarkdrAbCdEf/usr/lib/x86_64-linux-gnu/:" +
    "/tmp/.mount_MarkdrAbCdEf/usr/lib32/:" +
    "/tmp/.mount_MarkdrAbCdEf/usr/lib64/:" +
    "/tmp/.mount_MarkdrAbCdEf/lib/:" +
    "/tmp/.mount_MarkdrAbCdEf/lib/i386-linux-gnu/:" +
    "/tmp/.mount_MarkdrAbCdEf/lib/x86_64-linux-gnu/:" +
    "/tmp/.mount_MarkdrAbCdEf/lib32/:" +
    "/tmp/.mount_MarkdrAbCdEf/lib64/:";
  /** What the app of a package gets, once its AppRun.wrapped has the value of its hook. */
  const inApp = (appdir: string, value: string) => PUBLISHED.replaceAll(MOUNT, appdir) + value;

  test.each([
    ["no value", "", ""],
    ["a value", "/a:/b c", "/a:/b c"],
    ["an empty entry at the end", "/a:", "/a:"],
    ["an empty entry at the start", ":/a", ":/a"],
    ["an empty entry in the middle", "/a::/b", "/a::/b"],
    ["only empty entries", ":", ":"],
    ["nine of its own that look like ours", PUBLISHED.split(":").slice(1, 10).join(":"), PUBLISHED.split(":").slice(1, 10).join(":")],
  ])("started by the published package, the person with %s: nothing of the old one stays", (_name, person, kept) => {
    const { lib, spareFolder, start } = prepared(ABSENT);
    const spares = ABSENT.map(spareFolder).join(":");
    expect(start(PUBLISHED + person)).toBe(`${kept || lib}:${spares}`);
    // The published one was itself started by a published one, from another folder.
    expect(start(PUBLISHED + inApp("/tmp/.mount_older", person))).toBe(`${kept || lib}:${spares}`);
    expect(start(`/before:${PUBLISHED}${person}`)).toBe(`/before:${kept ? `${kept}:` : ""}${spares}`);
  });

  test.each([["no value", undefined, ""], ["a value", "/a::/b:", "/a::/b:"]])(
    "started again by this package, twice, the person with %s: the same value",
    (_name, person, kept) => {
      let inherited = person;
      for (let time = 0; time < 3; time++) {
        const { appdir, lib, spareFolder, start } = prepared(ABSENT);
        const value = start(inherited)!;
        expect(value).toBe(`${kept || lib}:${ABSENT.map(spareFolder).join(":")}`);
        inherited = inApp(appdir, value);
      }
    },
  );

  test("after an update no program searches a folder outside the package", () => {
    const { appdir, wrapped, start } = prepared(ABSENT);
    const outside = join(folder(), "tool");
    copyProgram(outside);
    const value = start(PUBLISHED)!;
    for (const program of [wrapped, outside]) {
      expect(searched(program, value).filter((path) => !path.startsWith(`${appdir}/`))).toEqual([]);
    }
  });

  const ten = PUBLISHED.split(":").slice(0, 10);
  test.each([
    ...ten.map((path, index): [string, string[]] => [
      `nine folders, without ${path.slice(MOUNT.length)}`, ten.filter((_path, other) => other !== index),
    ]),
    ["another order", [...ten.slice(0, 8), ten[9]!, ten[8]!]],
    ["two starts", [...ten.slice(0, 9), ten[9]!.replace(MOUNT, "/opt/other")]],
  ])("a value that only looks like it stays the person's: %s", (_name, paths) => {
    const { spareFolder, start } = prepared(ABSENT);
    for (const value of [paths.join(":"), `${paths.join(":")}:`]) {
      expect(start(value)).toBe(`${value}:${ABSENT.map(spareFolder).join(":")}`);
    }
  });

  test("APPDIR of the person, or of another AppImage, does not choose the folder", () => {
    const other = prepared(ABSENT);
    const { lib, spareFolder, start } = prepared(ABSENT);
    expect(start(undefined, { APPDIR: other.appdir })).toBe(`${lib}:${ABSENT.map(spareFolder).join(":")}`);
  });

  test.each(["a:b", "a;b", "a$ORIGIN"])("a package in a folder that would split the value (%s) gets no change", (name) => {
    const { start } = prepared(ABSENT, name);
    expect(start()).toBeUndefined();
    expect(start("/a/b")).toBe("/a/b");
  });

  test("a missing library comes from its spare, in the app and in WebKit's processes", () => {
    const { app, webkit, spare, start } = prepared([PRESENT, ...ABSENT]);
    const libraryPath = start();
    const [system] = find(BASH, [PRESENT]);
    const expected = [system!, spare(ABSENT[0]), spare(ABSENT[1])];
    expect(find(app, [PRESENT, ...ABSENT], libraryPath)).toEqual(expected);
    expect(find(webkit, [PRESENT, ...ABSENT], libraryPath)).toEqual(expected);
  });

  test.each([[0, 1], [1, 0]] as const)("each library is decided alone (%i missing, %i present)", (gone, there) => {
    const system = systemWith([ABSENT[there]]);
    const { app, spare, spareFolder, start } = prepared(ABSENT);
    const libraryPath = start(system);
    expect(libraryPath).toBe(`${system}:${spareFolder(ABSENT[gone])}`);
    expect(find(app, [ABSENT[there], ABSENT[gone]], libraryPath)).toEqual([join(system, ABSENT[there]), spare(ABSENT[gone])]);
  });

  // Without a first line that names a program, bash itself runs the file, so
  // the loader is never asked: this is the program that gives no clear answer.
  test.each([
    ["fails half way", "echo 'libc.so.6 => /lib/libc.so.6'; exit 1"],
    ["says nothing", "exit 0"],
    ["says something else", "echo 'not a dynamic executable'; exit 0"],
  ])("when the check %s the app starts without a spare", (_name, answer) => {
    const { lib, wrapped, start } = prepared(ABSENT);
    write(wrapped, `[ -n "$LD_TRACE_LOADED_OBJECTS" ] && { ${answer}; }\necho "started \${LD_LIBRARY_PATH-unset}"\n`, 0o755);
    expect(start()).toBe(lib);
    expect(start("/a/b")).toBe("/a/b");
  });
});
