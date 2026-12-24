#!/usr/bin/env node
// usage: once.mjs <journey-id>   one exploration, inside `coverage.mjs run`.
// explore.mjs starts it. Its exit code is what the record says of the run:
//   0  the exploration finished, and every step of the journey happened. The
//      step limit counts as an end when the journey has proofs and all of them
//      are there: the explorer went on to variations until its last step
//   1  the explorer did not finish
//   2  the journey cannot be explored, or the run is not measured
//   3  a step did not happen, also when the explorer said "finished"
//   4  the app used a command of a real provider
//   other  the code of `e2e explore`
import { spawn } from "node:child_process"
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { JOURNEY_ENV, JourneyError, ROOT, explorable } from "./journey.mjs"
import { charterOf } from "./prompts.mjs"
import { checkSteps, missingSteps, providerUses } from "./steps.mjs"

const REPORT = ".e2e/explore/report.json"

/** Starts a command without a shell; resolves to its exit code. */
export function start(program, args, options) {
  return new Promise((done, fail) => {
    const child = spawn(program, args, { stdio: "inherit", ...options })
    const stop = () => child.kill("SIGTERM")
    process.on("SIGTERM", stop)
    child.on("error", fail)
    child.on("exit", (code) => {
      process.off("SIGTERM", stop)
      done(code ?? 143)
    })
  })
}

/** Why the explorer stopped. Its exit code does not say: 1 is for its findings, and 0 for a step limit without them. */
function endOf(root) {
  try {
    const { run } = JSON.parse(readFileSync(join(root, REPORT), "utf8"))
    return (run.errors ?? []).length > 0 ? "error" : run.explore.ended
  } catch {
    return "no report"
  }
}

export async function runOnce(id, { root = ROOT, dir = process.env.COVERAGE_DIR, say = console.log } = {}) {
  let journey
  try {
    journey = explorable(id, root)
    await checkSteps(journey, root)
  } catch (err) {
    if (!(err instanceof JourneyError)) throw err
    say(err.message)
    return 2
  }
  if (!dir || !existsSync(dir)) {
    say("this run is not measured, so nothing can tell whether the steps happened: use tools/explore/explore.mjs")
    return 2
  }
  rmSync(join(root, REPORT), { force: true })
  // The words of the script, and the goal as one argument: no shell reads it.
  const [program, ...args] = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["e2e:explore"].split(" ")
  const status = await start(program, [...args, charterOf(journey)], { cwd: root, env: { ...process.env, [JOURNEY_ENV]: id } })

  const used = providerUses(dir)
  if (used.length > 0) {
    say(`STOP: the run used ${used.join(", ")}: a real provider was reached or prepared`)
    return 4
  }
  const missing = missingSteps(journey, dir, root)
  if (missing.length > 0) {
    // The run keeps the lines of this file (`losses` in its run.json).
    writeFileSync(join(dir, "warning-steps.txt"), missing.map((step) => `did not happen: ${step}\n`).join(""))
    say(`the run is partial, ${missing.length} of ${journey.steps.length} proofs of its steps are missing:`)
    for (const step of missing) say(`  ${step}`)
  }
  if (status !== 0 && status !== 1) return status
  const ended = endOf(root)
  const reachedAll = ended === "step-limit" && journey.steps.length > 0 && missing.length === 0
  if (ended !== "finished" && !reachedAll) {
    say(`the run is partial: the exploration did not finish (${ended})`)
    return 1
  }
  if (missing.length > 0) return 3
  if (journey.steps.length === 0) say("the exploration finished; its steps are not checked: the journey names none in its header")
  else {
    const told = new Set([...journey.steps, ...journey.skip].map(({ step }) => step))
    const open = journey.actions.map(({ number }) => number).filter((number) => !told.has(number))
    say(`the exploration ${reachedAll ? "reached its step limit" : "finished"}, and the steps with a proof happened${open.length > 0 ? `; not checked: ${open.join(", ")}` : ""}`)
  }
  return 0
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await runOnce(process.argv[2])
