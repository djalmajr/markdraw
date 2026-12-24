import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the shell steps of the release workflow themselves, with the real
// release-manifest.mjs. Only GitHub is replaced.

const REPOSITORY = join(import.meta.dir, "..");
const WORKFLOW = join(REPOSITORY, ".github/workflows/build-desktop.yml");

/** Every file of v0.26.0, the last release with the four systems. */
const COMPLETE = [
  "Markdraw-linux-x64.AppImage",
  "Markdraw-linux-x64.AppImage.sig",
  "Markdraw-linux-x64.deb",
  "Markdraw-macos-arm64.app.tar.gz",
  "Markdraw-macos-arm64.app.tar.gz.sig",
  "Markdraw-macos-arm64.dmg",
  "Markdraw-macos-x64.app.tar.gz",
  "Markdraw-macos-x64.app.tar.gz.sig",
  "Markdraw-macos-x64.dmg",
  "Markdraw-windows-x64.exe",
  "Markdraw-windows-x64.exe.sig",
  "Markdraw-windows-x64.msi",
];
const MACOS_INTEL = COMPLETE.filter((name) => name.startsWith("Markdraw-macos-x64"));
const withoutMacosIntel = COMPLETE.filter((name) => !MACOS_INTEL.includes(name));

/** What GitHub gives the jobs of a run, for the expressions in their `env`. */
interface Context {
  build: string;
  publishWithout: string;
}

interface Job {
  if?: string;
  needs?: string;
  steps: { name?: string; run?: string; env?: Record<string, string> }[];
  strategy?: { matrix: { include: { asset_prefix: string }[] } };
}

const workflow = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
  concurrency: { group: string; "cancel-in-progress": boolean; queue: string };
  on: { workflow_dispatch: { inputs: Record<string, { type: string; default: string }> } };
  jobs: Record<string, Job>;
};

/** Stands in for GitHub: answers from `release.json` and records each call. */
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$GH_FOLDER/calls.txt"
case "$2" in
  repos/djalmajr/markdraw/commits/v*)
    [ ! -f "$GH_FOLDER/offline" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    cat "$GH_FOLDER/tag.txt" ;;
  view)
    [ ! -f "$GH_FOLDER/offline" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    [ -f "$GH_FOLDER/release.json" ] || { echo "release not found" >&2; exit 1; }
    case "$*" in
      *"--json isDraft --jq .isDraft"*) cat "$GH_FOLDER/draft.txt" ;;
      *"--json assets,body"*) cat "$GH_FOLDER/release.json" ;;
      *) echo "unexpected: $*" >&2; exit 1 ;;
    esac ;;
  download) cp "$GH_FOLDER"/published/*.sig sigs/ ;;
  upload) [ "$4" != latest.json ] || cp latest.json "$GH_FOLDER/uploaded.json" ;;
esac
`;

/** The commit of the run. The tag points to it, unless a test moves the tag. */
const COMMIT = "15c62fe0000000000000000000000000000000aa";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "markdraw-release-"));
  mkdirSync(join(folder, "bin"));
  writeFileSync(join(folder, "bin/gh"), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(folder, "tag.txt"), `${COMMIT}\n`);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function onGitHub(assets: (string | { name: string; state: string })[], { draft = true } = {}) {
  mkdirSync(join(folder, "published"), { recursive: true });
  const list = assets.map((asset) => (typeof asset === "string" ? { name: asset, state: "uploaded" } : asset));
  for (const { name } of list.filter((asset) => asset.name.endsWith(".sig"))) {
    writeFileSync(join(folder, "published", name), `signature of ${name}\n`);
  }
  writeFileSync(join(folder, "release.json"), JSON.stringify({ assets: list, body: "## Fixes\n- \"quoted\"" }));
  writeFileSync(join(folder, "draft.txt"), `${draft}\n`);
}

/** Runs the shell steps of a job as the runner does: in order, up to the first
 *  one that fails. Only GitHub (`gh`) is replaced. */
function runSteps(steps: Job["steps"], tag: string, context: Context) {
  const work = join(folder, "work");
  mkdirSync(work, { recursive: true });
  if (!existsSync(join(work, "scripts"))) symlinkSync(import.meta.dir, join(work, "scripts"));
  const values: Record<string, string> = {
    "${{ github.token }}": "token",
    "${{ needs.build.result }}": context.build,
    "${{ inputs.publish_without }}": context.publishWithout,
  };
  let code = 0;
  let output = "";
  for (const { run, env = {} } of steps) {
    if (!run) continue;
    const step = Bun.spawnSync(["bash", "-e", "-c", run], {
      cwd: work,
      env: {
        PATH: `${join(folder, "bin")}:${process.env.PATH}`,
        GH_FOLDER: folder,
        GITHUB_REF_NAME: tag,
        GITHUB_SHA: COMMIT,
        GITHUB_REPOSITORY: "djalmajr/markdraw",
        ...Object.fromEntries(Object.entries(env).map(([name, value]) => {
          if (value.includes("${{") && !(value in values)) throw new Error(`unknown expression: ${value}`);
          return [name, values[value] ?? value];
        })),
      },
    });
    output += `${step.stdout}${step.stderr}`;
    code = step.exitCode;
    if (code !== 0) break;
  }
  const calls = existsSync(join(folder, "calls.txt")) ? readFileSync(join(folder, "calls.txt"), "utf8").trim().split("\n") : [];
  const feed = join(folder, "uploaded.json");
  return { code, output, calls, manifest: existsSync(feed) ? JSON.parse(readFileSync(feed, "utf8")) : null };
}

/** The last job, on the files the release has. */
function finalize(
  assets: Parameters<typeof onGitHub>[0],
  { publishWithout = "", build = publishWithout ? "skipped" : "success", tag = "v0.26.1" } = {},
) {
  onGitHub(assets);
  const result = runSteps(workflow.jobs["finalize-release"]!.steps, tag, { build, publishWithout });
  return { ...result, published: result.calls.filter((call) => call.includes("--draft=false")) };
}

/** The last step of the Linux build, on the bundles Tauri leaves. */
function send() {
  const bundles = join(folder, "work/target/release/bundle");
  mkdirSync(bundles, { recursive: true });
  for (const name of ["Markdraw_0.26.1_amd64.AppImage", "Markdraw_0.26.1_amd64.AppImage.sig", "Markdraw_0.26.1_amd64.deb"]) {
    writeFileSync(join(bundles, name), name);
  }
  const step = workflow.jobs.build!.steps.filter(({ run }) => run?.includes("gh release upload"));
  expect(step).toHaveLength(1);
  const run = step[0]!.run!.replace("${{ matrix.asset_prefix }}", "Markdraw-linux-x64").replace("${{ matrix.kind }}", "linux");
  return runSteps([{ ...step[0], run }], "v0.26.1", { build: "", publishWithout: "" });
}

describe("a release leaves the draft only when it is complete (MRK-192)", () => {
  test("with the four systems, it is published and the updater feed has all of them", () => {
    const { code, manifest, published } = finalize(COMPLETE);

    expect(code).toBe(0);
    expect(published).toEqual(["release edit v0.26.1 --repo djalmajr/markdraw --draft=false --latest"]);
    expect(manifest.version).toBe("0.26.1");
    expect(manifest.notes).toBe('## Fixes\n- "quoted"');
    expect(manifest.pub_date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const download = "https://github.com/djalmajr/markdraw/releases/download/v0.26.1";
    expect(manifest.platforms).toEqual({
      "darwin-aarch64": {
        signature: "signature of Markdraw-macos-arm64.app.tar.gz.sig",
        url: `${download}/Markdraw-macos-arm64.app.tar.gz`,
      },
      "darwin-x86_64": {
        signature: "signature of Markdraw-macos-x64.app.tar.gz.sig",
        url: `${download}/Markdraw-macos-x64.app.tar.gz`,
      },
      "linux-x86_64": {
        signature: "signature of Markdraw-linux-x64.AppImage.sig",
        url: `${download}/Markdraw-linux-x64.AppImage`,
      },
      "windows-x86_64": {
        signature: "signature of Markdraw-windows-x64.exe.sig",
        url: `${download}/Markdraw-windows-x64.exe`,
      },
    });
  });

  test("the feed is on the release before the release is public", () => {
    const { calls } = finalize(COMPLETE);

    const on = "v0.26.1 --repo djalmajr/markdraw";
    expect(calls).toEqual([
      "api repos/djalmajr/markdraw/commits/v0.26.1 --jq .sha",
      `release view ${on} --json assets,body`,
      `release download ${on} --pattern *.sig --dir sigs --clobber`,
      "release upload v0.26.1 latest.json --repo djalmajr/markdraw --clobber",
      `release edit ${on} --draft=false --latest`,
    ]);
  });

  test("a version with a suffix goes out as a prerelease", () => {
    expect(finalize(COMPLETE, { tag: "v0.26.1-12" }).published).toEqual([
      "release edit v0.26.1-12 --repo djalmajr/markdraw --draft=false --prerelease",
    ]);
  });

  test("with a system missing, as in v0.26.1-11, it stays a draft and the run names the files", () => {
    const { code, output, manifest, published } = finalize(withoutMacosIntel, { build: "failure" });

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(manifest).toBeNull();
    expect(output).toContain(`::error::macos-x64 is missing ${[
      "Markdraw-macos-x64.app.tar.gz",
      "Markdraw-macos-x64.app.tar.gz.sig",
      "Markdraw-macos-x64.dmg",
    ].join(", ")}`);
    expect(output).toContain("gh workflow run build-desktop.yml --ref v0.26.1 -f publish_without=macos-x64");
  });

  test.each(COMPLETE)("without %s alone, it stays a draft and the run names it", (file) => {
    const { code, output, published } = finalize(COMPLETE.filter((name) => name !== file));

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(output).toContain(` is missing ${file}\n`);
  });

  test("a file whose upload was cut short counts as missing", () => {
    const { code, output, published } = finalize(COMPLETE.map((name) =>
      name === "Markdraw-windows-x64.msi" ? { name, state: "starter" } : name));

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(output).toContain("::error::windows-x64 is missing Markdraw-windows-x64.msi");
  });

  test.each(["failure", "cancelled", "skipped"])("with every file there but builds that ended as %s, it stays a draft", (build) => {
    const { code, output, published } = finalize(COMPLETE, { build });

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(output).toContain(`the builds ended as "${build}"`);
  });

  test("a release with no file stays a draft", () => {
    const { code, published } = finalize([]);

    expect(code).toBe(1);
    expect(published).toEqual([]);
  });

  test("an empty signature stops the release", () => {
    onGitHub(COMPLETE);
    writeFileSync(join(folder, "published/Markdraw-linux-x64.AppImage.sig"), "\n");
    const { code, output } = runSteps(workflow.jobs["finalize-release"]!.steps, "v0.26.1", { build: "success", publishWithout: "" });

    expect(code).toBe(1);
    expect(output).toContain("empty signature: Markdraw-linux-x64.AppImage.sig");
  });
});

describe("a tag moved to another commit while its old run can still write (MRK-192)", () => {
  beforeEach(() => writeFileSync(join(folder, "tag.txt"), "85087ed0000000000000000000000000000000bb\n"));

  test("the old run publishes nothing", () => {
    const { code, output, manifest, published } = finalize(COMPLETE);

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(manifest).toBeNull();
    expect(output).toContain("::error::v0.26.1 is now another commit");
  });

  test("the old build sends no file", () => {
    const { code, calls } = send();

    expect(code).toBe(1);
    expect(calls.filter((call) => call.startsWith("release"))).toEqual([]);
  });
});

test("when GitHub does not answer, the build sends nothing and does not blame the tag", () => {
  writeFileSync(join(folder, "offline"), "");
  const { code, output, calls } = send();

  expect(code).toBe(1);
  expect(calls.filter((call) => call.startsWith("release"))).toEqual([]);
  expect(output).toContain("error connecting to api.github.com");
  expect(output).not.toContain("is now another commit");
});

test("a build sends its files to the release of its tag", () => {
  const { code, calls } = send();

  expect(code).toBe(0);
  expect(calls).toEqual([
    "api repos/djalmajr/markdraw/commits/v0.26.1 --jq .sha",
    "release upload v0.26.1 out/Markdraw-linux-x64.AppImage out/Markdraw-linux-x64.AppImage.sig out/Markdraw-linux-x64.deb "
      + "--repo djalmajr/markdraw --clobber",
  ]);
});

describe("publishing without a system on purpose (MRK-192)", () => {
  test("the system is not in the feed, and the others are", () => {
    const { code, output, manifest, published } = finalize(withoutMacosIntel, { publishWithout: "macos-x64" });

    expect(code).toBe(0);
    expect(published).toHaveLength(1);
    expect(Object.keys(manifest.platforms).sort()).toEqual(["darwin-aarch64", "linux-x86_64", "windows-x86_64"]);
    expect(output).toContain("::warning::v0.26.1 goes out without macos-x64");
  });

  test("leaving one system out does not excuse another, and the command shown covers both", () => {
    const { code, output, published } = finalize(
      withoutMacosIntel.filter((name) => name !== "Markdraw-windows-x64.msi"),
      { publishWithout: "macos-x64" },
    );

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(output).toContain("::error::windows-x64 is missing Markdraw-windows-x64.msi");
    expect(output).toContain("-f publish_without=macos-x64,windows-x64\n");
  });

  test("a mistyped system stops the release", () => {
    const { code, output, published } = finalize(withoutMacosIntel, { publishWithout: "macos-intel" });

    expect(code).toBe(1);
    expect(published).toEqual([]);
    expect(output).toContain('unknown system "macos-intel"');
  });

  test("leaving every system out publishes nothing", () => {
    const { code, published } = finalize(COMPLETE, { publishWithout: "macos-arm64, macos-x64, linux-x64, windows-x64" });

    expect(code).toBe(1);
    expect(published).toEqual([]);
  });
});

describe("the draft a tag starts from (MRK-192)", () => {
  const start = () => {
    const step = workflow.jobs["create-release"]!.steps.filter(({ run }) => run?.includes("gh release create"));
    expect(step).toHaveLength(1);
    const { code, calls, output } = runSteps(step, "v0.26.1", { build: "", publishWithout: "" });
    return { code, output, changes: calls.slice(1) };
  };
  const created = "release create v0.26.1 --repo djalmajr/markdraw --draft --title Markdraw v0.26.1 --notes-file release-notes.md";

  test("a new tag gets a draft", () => {
    expect(start()).toMatchObject({ code: 0, changes: [created] });
  });

  test("a draft of an earlier run is replaced, so no file of another commit stays", () => {
    onGitHub(COMPLETE);

    expect(start()).toMatchObject({ code: 0, changes: ["release delete v0.26.1 --repo djalmajr/markdraw --yes", created] });
  });

  test("a public release is never built again: the run stops and changes nothing", () => {
    onGitHub(COMPLETE, { draft: false });

    const { code, output, changes } = start();
    expect(code).toBe(1);
    expect(changes).toEqual([]);
    expect(output).toContain("::error::v0.26.1 is already public");
  });

  test("when GitHub does not answer, no second draft is made", () => {
    onGitHub(COMPLETE);
    writeFileSync(join(folder, "offline"), "");

    const { code, output, changes } = start();
    expect(code).toBe(1);
    expect(changes).toEqual([]);
    expect(output).toContain("error connecting to api.github.com");
  });
});

describe("the release workflow", () => {
  const { jobs, on } = workflow;

  test("builds every system the check asks for", async () => {
    const { SYSTEMS } = await import("./release-manifest.mjs");
    const built = jobs.build!.strategy!.matrix.include.map((entry) => entry.asset_prefix.replace("Markdraw-", ""));

    expect(built.sort()).toEqual(Object.keys(SYSTEMS).sort());
  });

  // GitHub evaluates these; the text is what can be checked here.
  test("one run at a time writes to the release of a tag", () => {
    expect(workflow.concurrency).toEqual({ group: "release-${{ github.ref }}", "cancel-in-progress": false, queue: "max" });
  });

  test("a tag creates the draft, except when publishing without a system", () => {
    expect(jobs["create-release"]!.if).toBe("startsWith(github.ref, 'refs/tags/v') && !inputs.publish_without");
    expect(on.workflow_dispatch.inputs.publish_without).toMatchObject({ type: "string", default: "" });
  });

  test("the last job runs after the builds, also when one failed, and not when a person cancels", () => {
    expect(jobs.build!.needs).toBe("create-release");
    expect(jobs["finalize-release"]!.needs).toBe("build");
    expect(jobs["finalize-release"]!.if).toBe("always() && startsWith(github.ref, 'refs/tags/v') && !cancelled()");
  });
});
