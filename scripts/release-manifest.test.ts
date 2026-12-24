import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the script as the release workflow does: a list of the published
// assets, a folder with the signatures, and the release in the environment.

const SCRIPT = join(import.meta.dir, "release-manifest.mjs");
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

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "markdraw-release-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function finalize(assets: string[], publishWithout = "") {
  const signatures = join(folder, "sigs");
  mkdirSync(signatures, { recursive: true });
  for (const name of assets.filter((asset) => asset.endsWith(".sig"))) {
    writeFileSync(join(signatures, name), `signature of ${name}\n`);
  }
  writeFileSync(join(folder, "assets.txt"), `${assets.join("\n")}\n`);
  const out = join(folder, "latest.json");
  const run = Bun.spawnSync(["node", SCRIPT, join(folder, "assets.txt"), signatures, out], {
    env: {
      PATH: process.env.PATH ?? "",
      TAG: "v0.26.1",
      REPO: "djalmajr/markdraw",
      NOTES: "## Fixes\n- \"quoted\"",
      PUBLISH_WITHOUT: publishWithout,
    },
  });
  return {
    code: run.exitCode,
    output: `${run.stdout}${run.stderr}`,
    manifest: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null,
  };
}

describe("a release leaves the draft only when it is complete (MRK-192)", () => {
  test("with the four systems, the updater feed has all of them", () => {
    const { code, manifest } = finalize(COMPLETE);

    expect(code).toBe(0);
    expect(manifest.version).toBe("0.26.1");
    expect(manifest.notes).toBe("## Fixes\n- \"quoted\"");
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

  test("with a system missing, as in v0.26.1-11, it fails and names the files", () => {
    const { code, output, manifest } = finalize(withoutMacosIntel);

    expect(code).toBe(1);
    expect(manifest).toBeNull();
    expect(output).toContain(`::error::macos-x64 is missing ${[
      "Markdraw-macos-x64.app.tar.gz",
      "Markdraw-macos-x64.app.tar.gz.sig",
      "Markdraw-macos-x64.dmg",
    ].join(", ")}`);
    expect(output).toContain("gh workflow run build-desktop.yml --ref v0.26.1 -f publish_without=macos-x64");
  });

  test.each(COMPLETE)("without %s alone, it fails and names it", (file) => {
    const { code, output, manifest } = finalize(COMPLETE.filter((name) => name !== file));

    expect(code).toBe(1);
    expect(manifest).toBeNull();
    expect(output).toContain(` is missing ${file}\n`);
  });

  test("a release with no file fails", () => {
    expect(finalize([]).code).toBe(1);
  });

  test("a system left out on purpose is not in the feed, and the others are", () => {
    const { code, output, manifest } = finalize(withoutMacosIntel, "macos-x64");

    expect(code).toBe(0);
    expect(Object.keys(manifest.platforms).sort()).toEqual(["darwin-aarch64", "linux-x86_64", "windows-x86_64"]);
    expect(output).toContain("::warning::v0.26.1 goes out without macos-x64");
  });

  test("leaving one system out does not excuse another", () => {
    const { code, output } = finalize(
      withoutMacosIntel.filter((name) => name !== "Markdraw-windows-x64.msi"),
      "macos-x64",
    );

    expect(code).toBe(1);
    expect(output).toContain("::error::windows-x64 is missing Markdraw-windows-x64.msi");
  });

  test("a mistyped system stops the release", () => {
    const { code, output } = finalize(withoutMacosIntel, "macos-intel");

    expect(code).toBe(1);
    expect(output).toContain('unknown system "macos-intel"');
  });

  test("leaving every system out publishes nothing", () => {
    expect(finalize(COMPLETE, "macos-arm64, macos-x64, linux-x64, windows-x64").code).toBe(1);
  });
});

describe("the release workflow", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<string, {
      if?: string;
      steps: { name?: string; run?: string }[];
      strategy?: { matrix: { include: { asset_prefix: string }[] } };
    }>;
  };

  test("builds every system the check asks for", async () => {
    const { SYSTEMS } = await import("./release-manifest.mjs");
    const built = jobs.build!.strategy!.matrix.include.map((entry) => entry.asset_prefix.replace("Markdraw-", ""));

    expect(built.sort()).toEqual(Object.keys(SYSTEMS).sort());
  });

  test("checks the files before it publishes, also when a build failed", () => {
    const { if: condition, steps } = jobs["finalize-release"]!;
    const check = steps.findIndex((step) => step.run?.includes("node scripts/release-manifest.mjs"));
    const publish = steps.findIndex((step) => step.run?.includes("--draft=false"));

    expect(condition).toContain("always()");
    expect(check).toBeGreaterThanOrEqual(0);
    expect(publish).toBeGreaterThan(check);
  });

  test("publishing without a system builds nothing and does not touch the draft's notes", () => {
    expect(jobs["create-release"]!.if).toContain("!inputs.publish_without");
  });
});
