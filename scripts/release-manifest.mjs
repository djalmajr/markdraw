#!/usr/bin/env node
// Decides whether a release can leave the draft, and writes the updater's
// latest.json (.github/workflows/build-desktop.yml, job finalize-release).
//
// Every system must have all its files. A release with one missing would drop
// that system from the updater feed and break its download link on the site.
//
// usage: release-manifest.mjs <release.json> <signatures dir> <out.json>
//   release.json  `gh release view <tag> --json assets,body`
//   env           TAG, REPO, BUILD_RESULT (result of the build job), and
//                 PUBLISH_WITHOUT (systems to leave out on purpose,
//                 comma-separated, e.g. "macos-x64"; that run builds nothing)

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** `update` is the file the updater downloads; its signature is `<update>.sig`. */
export const SYSTEMS = {
  "macos-arm64": {
    updater: "darwin-aarch64",
    update: "Markdraw-macos-arm64.app.tar.gz",
    installers: ["Markdraw-macos-arm64.dmg"],
  },
  "macos-x64": {
    updater: "darwin-x86_64",
    update: "Markdraw-macos-x64.app.tar.gz",
    installers: ["Markdraw-macos-x64.dmg"],
  },
  "linux-x64": {
    updater: "linux-x86_64",
    update: "Markdraw-linux-x64.AppImage",
    installers: ["Markdraw-linux-x64.deb"],
  },
  "windows-x64": {
    updater: "windows-x86_64",
    update: "Markdraw-windows-x64.exe",
    installers: ["Markdraw-windows-x64.msi"],
  },
};

/** The files each system still misses; an empty object means a full release. */
export function missingFiles(assets, without = []) {
  const known = Object.keys(SYSTEMS);
  for (const name of without) {
    if (!known.includes(name)) throw new Error(`unknown system "${name}"; use one of: ${known.join(", ")}`);
  }
  const published = new Set(assets);
  const missing = {};
  for (const [name, { update, installers }] of Object.entries(SYSTEMS)) {
    if (without.includes(name)) continue;
    const files = [update, `${update}.sig`, ...installers].filter((file) => !published.has(file));
    if (files.length > 0) missing[name] = files;
  }
  return missing;
}

/** The updater feed. `signatureOf` reads the text of a signature file. */
export function createManifest({ tag, repo, notes, date, without = [], signatureOf }) {
  const platforms = {};
  for (const [name, { updater, update }] of Object.entries(SYSTEMS)) {
    if (without.includes(name)) continue;
    const signature = signatureOf(`${update}.sig`).trim();
    if (!signature) throw new Error(`empty signature: ${update}.sig`);
    platforms[updater] = {
      signature,
      url: `https://github.com/${repo}/releases/download/${tag}/${update}`,
    };
  }
  if (Object.keys(platforms).length === 0) throw new Error("no system left to publish");
  return { version: tag.replace(/^v/, ""), notes, pub_date: date, platforms };
}

function main([releaseFile, signatures, out]) {
  const { TAG: tag, REPO: repo, BUILD_RESULT, PUBLISH_WITHOUT = "" } = process.env;
  if (!releaseFile || !signatures || !out || !tag || !repo) {
    throw new Error("usage: TAG=… REPO=… release-manifest.mjs <release.json> <signatures dir> <out.json>");
  }
  const { assets, body: notes } = JSON.parse(readFileSync(releaseFile, "utf8"));
  const without = PUBLISH_WITHOUT.split(",").map((name) => name.trim()).filter(Boolean);
  // An upload cut short can leave its name behind, in another state.
  const uploaded = assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name);
  const missing = missingFiles(uploaded, without);
  for (const [name, files] of Object.entries(missing)) console.log(`::error::${name} is missing ${files.join(", ")}`);
  const finish = `Re-run the failed jobs of the run that built ${tag} to finish it`;
  if (Object.keys(missing).length > 0) {
    throw new Error(
      `${tag} was not published. ${finish}, or publish without a system on purpose: `
        + `gh workflow run build-desktop.yml --ref ${tag} -f publish_without=${[...without, ...Object.keys(missing)].join(",")}`,
    );
  }
  // Every file is there, but one may come from an earlier attempt.
  if (without.length === 0 && BUILD_RESULT !== "success") {
    throw new Error(`${tag} was not published: the builds ended as "${BUILD_RESULT}". ${finish}.`);
  }
  if (without.length > 0) console.log(`::warning::${tag} goes out without ${without.join(", ")}, as asked`);
  const manifest = createManifest({
    tag,
    repo,
    notes,
    without,
    date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    signatureOf: (file) => readFileSync(join(signatures, file), "utf8"),
  });
  writeFileSync(out, JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  }
}
