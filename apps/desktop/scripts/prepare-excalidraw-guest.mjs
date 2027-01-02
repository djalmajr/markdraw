#!/usr/bin/env node
// Prepares the Excalidraw guest as a static asset bundled into the app.
//
// The guest (the real Excalidraw editor, `@zomme/app-excalidraw`) lives in the
// sibling `djalmajr/frame` repo, NOT in this one. In dev it used to run as a
// standalone vite server on :4204; in production there is no such server, so
// the `<z-frame>` iframe had nothing to load. This script makes the guest work
// in BOTH dev and prod with no server: it clones+builds the guest and copies
// its output into `public/excalidraw/`, which vite serves verbatim (dev) and
// Tauri ships in `frontendDist` (prod). The iframe then loads it same-origin
// from `/excalidraw/index.html`.
//
// The guest is one exact commit of that repo (`REPO_COMMIT`), so the same version
// of the app always has the same guest. To take a newer one, change the constant.
//
// Idempotent: skips when the output is already of that commit (fast `tauri dev`
// restarts); the commit is kept in `frame-commit.txt` next to the output. Force a
// refresh with `--force` or `FORCE_EXCALIDRAW_GUEST=1`.
//
// Local guest development: point `FRAME_LOCAL_DIR` at a checkout of the frame
// repo to build THAT instead of the pinned commit from GitHub. This is how a guest
// change (e.g. a new SDK RPC) is tested end-to-end in the app BEFORE it's pushed
// — implies `--force`, since the local tree is the whole point of using it. The next
// run without it builds the pinned commit again.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_URL = "https://github.com/djalmajr/frame.git";
const REPO_COMMIT = "40e6df2bb7c792cda2121a0fea4be2a6f81e5783";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const cacheRoot = join(desktopRoot, ".cache", "frame");
const outDir = join(desktopRoot, "public", "excalidraw");
const stampFile = join(outDir, "frame-commit.txt");

const localDir = process.env.FRAME_LOCAL_DIR ? resolve(process.env.FRAME_LOCAL_DIR) : null;
// A local checkout is the source of truth when set — always rebuild from it.
const force = !!localDir || process.argv.includes("--force") || process.env.FORCE_EXCALIDRAW_GUEST === "1";

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function log(msg) {
  console.log(`[excalidraw-guest] ${msg}`);
}

// The guest looks for its fonts from `./`, which Excalidraw reads as the root of
// the app. They are under /excalidraw/, so it took them from a CDN, and the policy
// of the window refuses that (MRK-290). Here they get the address they have.
function useOwnFonts() {
  const assets = join(outDir, "assets");
  let isDone = false;
  for (const name of existsSync(assets) ? readdirSync(assets) : []) {
    if (!name.endsWith(".js")) continue;
    const text = readFileSync(join(assets, name), "utf8");
    const own = text.replace(/(\bEXCALIDRAW_ASSET_PATH\s*=\s*)(["'`])\.\/\2/g, "$1$2/excalidraw/$2");
    if (own !== text) writeFileSync(join(assets, name), own);
    isDone ||= /\bEXCALIDRAW_ASSET_PATH\s*=\s*(["'`])\/excalidraw\/\1/.test(own);
  }
  if (!isDone) log("WARNING: the guest does not say where its fonts are, and its texts can have another font");
}

// The field of "Mermaid to Excalidraw" says "defintion": the word is of the library
// (MRK-99). Also in an output that is already there, as the fonts.
function useRightSpelling() {
  const assets = join(outDir, "assets");
  let isDone = false;
  for (const name of existsSync(assets) ? readdirSync(assets) : []) {
    if (!name.endsWith(".js")) continue;
    const text = readFileSync(join(assets, name), "utf8");
    const own = text.replaceAll("Mermaid diagram defintion", "Mermaid diagram definition");
    if (own !== text) writeFileSync(join(assets, name), own);
    isDone ||= own.includes("Mermaid diagram definition");
  }
  if (!isDone) log("WARNING: the guest has no text of the Mermaid field, and it can have a word with a wrong spelling");
}

const presentCommit = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : null;
if (existsSync(join(outDir, "index.html")) && presentCommit === REPO_COMMIT && !force) {
  useOwnFonts();
  useRightSpelling();
  log(`guest ${REPO_COMMIT.slice(0, 8)} already present in public/excalidraw — skipping (use --force to refresh)`);
  process.exit(0);
}

// The repo root we build the guest from: a local checkout when requested, else
// the git-ignored clone cache.
let repoRoot;
if (localDir) {
  if (!existsSync(join(localDir, "apps", "app-excalidraw", "package.json"))) {
    console.error(`[excalidraw-guest] FRAME_LOCAL_DIR=${localDir} is not a frame checkout — aborting`);
    process.exit(1);
  }
  log(`building from local checkout: ${localDir} (FRAME_LOCAL_DIR)`);
  repoRoot = localDir;
} else {
  repoRoot = cacheRoot;
  log(`building guest ${REPO_COMMIT.slice(0, 8)}…`);
  // 1) Bring the git-ignored cache of the sibling frame repo to the commit.
  if (!existsSync(join(cacheRoot, ".git"))) {
    rmSync(cacheRoot, { recursive: true, force: true });
    mkdirSync(cacheRoot, { recursive: true });
    run("git", ["init", "--quiet"], cacheRoot);
  }
  const has = (commit) => {
    try {
      execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: cacheRoot, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (!has(REPO_COMMIT)) {
    log(`fetching ${REPO_URL} (${REPO_COMMIT})`);
    run("git", ["fetch", "--depth", "1", REPO_URL, REPO_COMMIT], cacheRoot);
  }
  // Also undoes what `bun install` wrote into the lockfile.
  run("git", ["reset", "--hard", REPO_COMMIT], cacheRoot);
}

const guestDir = join(repoRoot, "apps", "app-excalidraw");

// 2) Install workspace deps, build the frame packages the guest depends on
//    (@zomme/frame-react → ./dist/index.js etc., which only exist once built),
//    then build the guest with a relative base so its asset URLs resolve under
//    the /excalidraw/ subpath.
log("installing frame deps (bun install)…");
run("bun", ["install"], repoRoot);

// Build only the two packages the guest actually needs. The repo-wide build
// also compiles frame-solid/-vue/-angular, whose unrelated d.ts emit can fail
// and would needlessly break us.
//
// Build them SEQUENTIALLY, frame first: frame-react's `tsc --emitDeclarationOnly`
// resolves `@zomme/frame/*` against frame's emitted .d.ts, which only exist once
// frame's own build finishes. A single multi-filter run builds them in parallel
// and races — it passed locally but failed in CI with TS7016 ("Could not find a
// declaration file for module '@zomme/frame/sdk'").
log("building @zomme/frame…");
run("bun", ["run", "--filter", "@zomme/frame", "build"], repoRoot);
log("building @zomme/frame-react…");
run("bun", ["run", "--filter", "@zomme/frame-react", "build"], repoRoot);

log("building guest (vite build --base=./)…");
run("bunx", ["vite", "build", "--base=./"], guestDir);

// 3) Copy the built guest into the app's public dir.
const builtDist = join(guestDir, "dist");
if (!existsSync(join(builtDist, "index.html"))) {
  console.error("[excalidraw-guest] build produced no dist/index.html — aborting");
  process.exit(1);
}
rmSync(outDir, { recursive: true, force: true });
mkdirSync(dirname(outDir), { recursive: true });
cpSync(builtDist, outDir, { recursive: true });
useOwnFonts();
useRightSpelling();
// Last: an output that was copied only in part has no commit, and is built again.
writeFileSync(stampFile, `${localDir ? "local" : REPO_COMMIT}\n`);

log(`done → ${outDir}`);
