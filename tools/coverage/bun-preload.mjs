// Preload of `bun test`: the counters of vite-istanbul.mjs, for the suites that
// Bun runs. coverage.config.json loads it with BUN_OPTIONS, so a `bun test` that
// a test starts is counted too. Without COVERAGE_DIR it does nothing.
// Code that a test runs in a Bun Worker is NOT counted: the worker has its own
// counters, and nothing writes them. No suite does it today.
// Input of the source: { "platform": "app", "files": "bun-*.json" }.
import { afterAll } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { FILES, IGNORE, ROOT, countProduct } from "./product.mjs"

const dir = process.env.COVERAGE_DIR

if (dir) {
  await import("./fixed-seed.mjs")
  const counters = countProduct()
  Bun.plugin({
    name: "count-coverage",
    setup(build) {
      build.onLoad({ filter: /\/src\/.*\.tsx?$/ }, async ({ path }) => {
        const text = readFileSync(path, "utf8")
        const file = relative(ROOT, path).split(sep).join("/")
        const counted = FILES.test(file) && !IGNORE.test(file) ? await counters.transform(text, path) : null
        return { contents: counted?.code ?? text, loader: path.endsWith("x") ? "tsx" : "ts" }
      })
    },
  })
  // `bun test` ends without the "exit" event. A hook of a preload runs once,
  // after the last file.
  afterAll(() => {
    if (globalThis.__coverage__) writeFileSync(join(dir, `bun-${randomUUID()}.json`), JSON.stringify(globalThis.__coverage__))
  })
}
