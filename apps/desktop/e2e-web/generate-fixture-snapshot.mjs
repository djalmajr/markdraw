// Generates fixture-snapshot.json from apps/desktop/e2e/fixtures/sample-workspace.
// Run from apps/desktop: node e2e-web/generate-fixture-snapshot.mjs
// Text files are embedded verbatim; binary files appear in the tree only.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "..", "e2e", "fixtures", "sample-workspace");
const TEXT_EXT = new Set([".md", ".adoc", ".txt", ".json", ".excalidraw", ".svg", ".csv"]);

const files = {};
function walk(dir) {
  const entries = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const abs = join(dir, name);
    const rel = relative(fixtureRoot, abs).split(sep).join("/");
    if (statSync(abs).isDirectory()) {
      entries.push({ name, kind: "directory", path: rel, children: walk(abs) });
    } else {
      entries.push({ name, kind: "file", path: rel });
      const ext = name.slice(name.lastIndexOf("."));
      if (TEXT_EXT.has(ext)) files[rel] = readFileSync(abs, "utf8");
    }
  }
  // Mirror the Rust read_dir ordering: directories first, then name.
  entries.sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1,
  );
  return entries;
}

const snapshot = { entries: walk(fixtureRoot), files };
writeFileSync(join(here, "fixture-snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
console.log(`fixture-snapshot.json: ${Object.keys(files).length} text files embedded`);
