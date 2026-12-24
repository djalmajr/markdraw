// The property tests draw new values in every run, so a rare branch runs in one
// measure and not in the next. A measured run always draws the same ones: two
// measures of one content give the same numbers. Loaded only by a measured run;
// the normal suites keep their random seed.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

/** The module that `import "fast-check"` gives to the tests of this package, or null without one. */
async function loadFastCheck() {
  let manifest
  try {
    manifest = createRequire(join(process.cwd(), "package.json")).resolve("fast-check/package.json")
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") return null // the package has no property tests
    throw err
  }
  // `require` would give the CommonJS copy, which has settings of its own.
  const { module } = JSON.parse(readFileSync(manifest, "utf8"))
  return import(/* @vite-ignore */ pathToFileURL(join(manifest, "..", module)).href)
}

const fastCheck = await loadFastCheck()
fastCheck?.configureGlobal({ ...fastCheck.readConfigureGlobal(), seed: 158 })
