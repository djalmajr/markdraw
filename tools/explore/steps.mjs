// Whether the steps of a journey happened, from the counters that a measured
// run already collects (tools/coverage/page-collector.mjs). A step names code of
// the app that runs only when a person does it:
//   <file>#<name>   a function with that name, once in the file
//   <file>#<code>   any other text, once in the file: the statement around it, or
//                   the one it holds when only a long one is around it
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { join, relative, sep } from "node:path"
import { ROOT as MEASURED, countProduct } from "../coverage/product.mjs"
import { JourneyError, ROOT } from "./journey.mjs"

/** A longer statement holds other code too, and would run without the step. */
const MAX_LINES = 12

const say = ({ step, file, code }) => `step ${step}: ${file}#${code}`

/** The counter of a step in the Istanbul data of its file: `["f" | "s", id]`. */
function counterOf(entry, source, step) {
  const refuse = (message) => new JourneyError(`${say(step)} ${message}`)
  if (/^[A-Za-z_$][\w$]*$/.test(step.code)) {
    const ids = Object.keys(entry.fnMap).filter((id) => entry.fnMap[id].name === step.code)
    if (ids.length !== 1) throw refuse(`must be one function of the file, and there are ${ids.length}`)
    return ["f", ids[0]]
  }
  const times = source.split(step.code).length - 1
  if (times !== 1) throw refuse(`must be in the file once, and is there ${times} times`)
  const starts = [0]
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1)
  const offset = ({ line, column }) => starts[line - 1] + column
  const from = source.indexOf(step.code)
  const to = from + step.code.length
  const statements = Object.entries(entry.statementMap).map(([id, { start, end }]) => ({ id, from: offset(start), to: offset(end), lines: end.line - start.line + 1 }))
  const bySize = (a, b) => a.to - a.from - (b.to - b.from)
  const around = statements.filter((s) => s.from <= from && s.to >= to && s.lines <= MAX_LINES).sort(bySize)[0]
  const own = around ?? statements.filter((s) => s.from >= from && s.to <= to).sort(bySize).at(-1)
  if (!own) throw refuse("is not in a statement of its own")
  return ["s", own.id]
}

/** Refuses a journey with a step that names code the app does not have. */
export async function checkSteps(journey, root = ROOT) {
  const { readInitialCoverage } = createRequire(import.meta.url)("istanbul-lib-instrument")
  const counters = countProduct()
  const maps = new Map()
  for (const step of journey.steps) {
    const path = join(root, step.file)
    if (!existsSync(path)) throw new JourneyError(`${say(step)} is in a file that does not exist`)
    const source = readFileSync(path, "utf8")
    if (!maps.has(step.file)) {
      const counted = await counters.transform(source, join(MEASURED, step.file))
      if (!counted) throw new JourneyError(`${say(step)} is in a file that is not measured`)
      // Only the function with the map is plain JavaScript in the instrumented code.
      const map = counted.code.match(/^function cov_\w+\(\) \{$[\s\S]*?^\}$/m)?.[0]
      maps.set(step.file, readInitialCoverage(map).coverageData)
    }
    counterOf(maps.get(step.file), source, step)
  }
}

/** The steps that did not run, as texts. `dir` is the COVERAGE_DIR of the run, after the app closed. */
export function missingSteps(journey, dir, root = ROOT) {
  const pages = readdirSync(dir).filter((name) => /^page-.*\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
  return journey.steps
    .filter((step) => {
      const source = readFileSync(join(root, step.file), "utf8")
      return !pages.some((page) => {
        const entry = Object.entries(page).find(([path]) => relative(root, path).split(sep).join("/") === step.file)?.[1]
        if (!entry) return false
        const [kind, id] = counterOf(entry, source, step)
        return entry[kind][id] > 0
      })
    })
    .map(say)
}

/** App commands that talk to a real provider, or store its key. No exploration may use them. */
const PROVIDER_COMMANDS = ["ai_http_stream", "cli_chat_stream", "cli_probe_subscription", "ai_set_api_key"]

/** The provider commands the run used, whatever their outcome. */
export function providerUses(dir) {
  const used = readdirSync(dir)
    .filter((name) => /^surface-.*\.jsonl$/.test(name))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).id))
  return PROVIDER_COMMANDS.filter((command) => used.includes(command))
}
