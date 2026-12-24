// The plugin of the counters for the TypeScript of this repository. Vitest and
// `bun test` both take it from here, so both count the same files with the same
// instrumenter and options, and their data adds up. Keep the patterns equal to
// platforms.app of coverage.config.json.
import { join } from "node:path"
import { countCoverage } from "./vite-istanbul.mjs"

export const ROOT = join(import.meta.dirname, "../..")

export const FILES = /^(?:apps\/desktop|packages\/(?:core|diagram|ai|ui))\/src\/.*\.tsx?$/
export const IGNORE = /\.(?:test|vtest|bench)\.tsx?$|\.gen\.ts$|\.d\.ts$|\/__[^/]+__\/|\/test-utils\.ts$/

/**
 * The compiler of Solid takes a call inside JSX for something that can change,
 * and wraps the expression in a getter or a memo. The counter of a branch,
 * `cov_x().b[1][0]++`, has a call: with it, `a={on ? ref : undefined}` would
 * compile to another program than the one the app runs. `new` is not taken for
 * that, so in JSX files each branch counter becomes `new cov_x_branch(1, 0)`,
 * which adds to the same place. What is counted, and its names, do not change.
 */
function keepJsx(code) {
  const names = new Set()
  const out = code.replace(/\b(cov_\w+)\(\)\.b\[(\d+)\]\[(\d+)\]\+\+/g, (_, name, branch, way) => {
    names.add(name)
    return `new ${name}_branch(${branch}, ${way})`
  })
  // On the last line, so that no line moves.
  return out + [...names].map((name) => `;function ${name}_branch(branch, way) { ${name}().b[branch][way]++ }`).join("")
}

export function countProduct() {
  const counters = countCoverage({ root: ROOT, files: FILES, ignore: IGNORE })
  return {
    ...counters,
    async transform(code, id) {
      // `x.ts?worker` is a small module that Vite writes to start x.ts, not x.ts.
      if (/\?(?:.*&)?(?:worker|sharedworker|worker_file|raw|url)\b/.test(id)) return null
      const counted = await counters.transform(code, id)
      return counted && /\.tsx(?:\?|$)/.test(id) ? { ...counted, code: keepJsx(counted.code) } : counted
    },
  }
}
