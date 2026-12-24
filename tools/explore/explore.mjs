#!/usr/bin/env node
// usage: explore.mjs <journey-id>             explores one journey, measured
//        explore.mjs --check <journey-id>…    only says which ones cannot be explored
// What belongs to a machine (the lock of the window, the display, the model key)
// is of whoever calls it. Exit codes: 2 for a journey that is refused, before
// anything starts; otherwise the one of `coverage.mjs run`.
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { JourneyError, ROOT, explorable } from "./journey.mjs"
import { start } from "./once.mjs"
import { checkSteps } from "./steps.mjs"

/** The journeys of `ids`, or null when one is refused. Every refusal is said. */
async function accepted(ids, root, say) {
  const out = []
  for (const id of ids) {
    try {
      const journey = explorable(id, root)
      await checkSteps(journey, root)
      out.push(journey)
    } catch (err) {
      if (!(err instanceof JourneyError)) throw err
      say(`refused: ${err.message}`)
    }
  }
  return out.length === ids.length ? out : null
}

export async function main(argv, { root = ROOT, say = console.log } = {}) {
  const check = argv[0] === "--check"
  const ids = check ? argv.slice(1) : argv
  if (ids.length === 0 || (!check && ids.length > 1)) {
    say("usage: explore.mjs <journey-id> | explore.mjs --check <journey-id>…")
    return 2
  }
  const journeys = await accepted(ids, root, say)
  if (journeys === null) return 2
  if (check) return 0
  const [{ id, persona }] = journeys
  const tool = join(root, "tools/coverage/coverage.mjs")
  const status = await start(process.execPath, [tool, "run", "--only", "explore", "--journey", id, "--persona", persona, "--", process.execPath, join(root, "tools/explore/once.mjs"), id], { cwd: root })
  say(`to record it: node tools/coverage/coverage.mjs record --journey ${id} --persona ${persona}`)
  return status
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2))
