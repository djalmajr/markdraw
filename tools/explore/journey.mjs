// What the header of a journey (docs/ux/flows/**) says about its exploration:
// how the app starts, what the explorer may do besides the default, what proves
// that its steps happened, and what no exploration can do. The fields are
// described in docs/ux/README.md.
import { readFileSync, readdirSync } from "node:fs"
import { join, sep } from "node:path"
import { readHeader } from "../coverage/journeys.mjs"

export const ROOT = join(import.meta.dirname, "../..")
export const FLOWS = "docs/ux/flows"
/** Names the journey to `e2e.explore.config.ts`. */
export const JOURNEY_ENV = "MARKDRAW_E2E_EXPLORE_JOURNEY"

export const STARTS = ["workspace", "recents", "empty"]
export const ALLOWS = ["ai-mock", "settings", "mcp-local"]
export const PERSONAS = ["novice", "power-user", "rushed", "skeptical"]

/** Every field a journey has. A wrong name would be read as the default of the right one. */
const FIELDS = ["id", "name", "persona", "entry", "preconditions", "walkable", "coverage", "files", "surfaces", "no_surfaces", "start", "allows", "steps", "skip", "blocked"]

/** A wrong header, or a journey that cannot be explored. */
export class JourneyError extends Error {}

const isId = (id) => typeof id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
const asList = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value])
const plain = (text) => text.replace(/[*`]/g, "").replace(/\s+/g, " ").trim()

function files(root) {
  return readdirSync(join(root, FLOWS), { recursive: true })
    .filter((path) => path.endsWith(".md"))
    .map((path) => `${FLOWS}/${path.split(sep).join("/")}`)
    .sort()
}

export function journeyIds(root = ROOT) {
  return files(root).flatMap((file) => readHeader(readFileSync(join(root, file), "utf8")).id ?? [])
}

/** The text of a section, up to the next one. */
function section(body, title) {
  const parts = body.split(/^## /m).slice(1)
  const found = parts.find((part) => part.startsWith(title))
  return found === undefined ? "" : found.slice(found.indexOf("\n") + 1)
}

/** `{ number, text }` for each item of a numbered list. */
function numbered(text) {
  return text.split(/^(?=\d+\. )/m).flatMap((item) => {
    const [, number, rest] = item.match(/^(\d+)\. ([\s\S]*)$/) ?? []
    return number === undefined ? [] : [{ number: Number(number), text: plain(rest) }]
  })
}

/** The journey `id`, with every default filled in. Says everything that is wrong at once. */
export function readJourney(id, root = ROOT) {
  if (!isId(id)) throw new JourneyError(`${JSON.stringify(id)} is not the id of a journey`)
  const found = files(root).map((file) => ({ file, text: readFileSync(join(root, file), "utf8") })).filter(({ text }) => readHeader(text).id === id)
  if (found.length === 0) throw new JourneyError(`there is no journey ${id} in ${FLOWS}`)
  if (found.length > 1) throw new JourneyError(`${id} is the id of ${found.map(({ file }) => file).join(" and ")}`)
  const [{ file, text }] = found
  const header = readHeader(text)
  const body = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  const problems = []
  const bad = (field, message) => problems.push(`${file}: ${field} ${message}`)

  for (const field of Object.keys(header)) if (!FIELDS.includes(field)) bad(field, `is not a field of a journey; use one of ${FIELDS.join(", ")}`)

  const start = header.start === undefined ? "workspace" : header.start
  if (!STARTS.includes(start)) bad("start", `is ${JSON.stringify(start)}; use one of ${STARTS.join(", ")}`)

  const allows = asList(header.allows)
  for (const value of allows) if (!ALLOWS.includes(value)) bad("allows", `has ${JSON.stringify(value)}; use one of ${ALLOWS.join(", ")}`)

  if (!PERSONAS.includes(header.persona)) bad("persona", `is ${JSON.stringify(header.persona)}; an exploration needs one of ${PERSONAS.join(", ")}`)

  const goal = plain(section(body, "Objetivo"))
  const actions = numbered(section(body, "Passos"))
  if (goal === "") bad("(text)", 'has no "## Objetivo"')
  if (actions.length === 0) bad("(text)", 'has no numbered step in "## Passos"')
  const exists = (field, entry, step) => {
    if (!actions.some(({ number }) => number === step)) bad(field, `${JSON.stringify(entry)} names a step that the text does not have`)
  }

  const steps = asList(header.steps).flatMap((entry) => {
    const [, step, source, code] = entry.match(/^(\d+) ([\w./-]+\.tsx?)#(\S.*)$/) ?? []
    if (step === undefined) {
      bad("steps", `${JSON.stringify(entry)} must be "<step> <file>#<function or code>"`)
      return []
    }
    exists("steps", entry, Number(step))
    return [{ step: Number(step), file: source, code }]
  })
  const skip = asList(header.skip).flatMap((entry) => {
    const [, step, reason] = entry.match(/^(\d+) (\S.*)$/) ?? []
    if (step === undefined) {
      bad("skip", `${JSON.stringify(entry)} must be "<step> <reason>"`)
      return []
    }
    exists("skip", entry, Number(step))
    return [{ step: Number(step), reason }]
  })
  const blocked = header.blocked ?? null
  if (blocked !== null && (typeof blocked !== "string" || blocked === "")) bad("blocked", "must say the reason")

  if (problems.length > 0) throw new JourneyError(problems.join("\n"))
  return { id, file, persona: header.persona, start, allows, steps, skip, blocked, goal, actions, expected: plain(section(body, "Resultado esperado")) }
}

/** The journey, when an exploration can walk it. */
export function explorable(id, root = ROOT) {
  const journey = readJourney(id, root)
  if (journey.blocked !== null) throw new JourneyError(`${id} cannot be explored: ${journey.blocked}`)
  return journey
}
