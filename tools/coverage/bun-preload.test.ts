// The preload outside of `bun test`: a real Bun process loads one product
// file and ends with process.exit(0); the counters of the function it called
// are written when the process ends. With no COVERAGE_DIR, nothing is written.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ROOT } from "./product.mjs"

const PRELOAD = join(ROOT, "tools/coverage/bun-preload.mjs")
const PRODUCT = join(ROOT, "packages/core/src/format-bytes.ts")
const SCRIPT = `import { formatBytes } from ${JSON.stringify(PRODUCT)}
formatBytes(2048)
process.exit(0)
`

const run = (dir: string | null) => {
  const work = mkdtempSync(join(tmpdir(), "bun-preload-"))
  const script = join(work, "probe.ts")
  writeFileSync(script, SCRIPT)
  const env = { ...process.env, BUN_OPTIONS: `"--preload=${PRELOAD}"` }
  if (dir === null) delete env.COVERAGE_DIR
  else env.COVERAGE_DIR = dir
  const out = spawnSync("bun", ["run", script], { env, encoding: "utf8", timeout: 60_000 })
  rmSync(work, { recursive: true, force: true })
  return out
}

describe("bun-preload outside bun test", () => {
  test("writes the counters of the called function on exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-preload-counters-"))
    try {
      const out = run(dir)
      expect(out.status).toBe(0)
      const files = readdirSync(dir).filter((name) => /^bun-.+\.json$/.test(name))
      expect(files).toHaveLength(1)
      const counters = JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as Record<
        string,
        { fnMap: Record<string, { name: string }>; f: Record<string, number> }
      >
      const file = Object.values(counters).find((entry) => Object.values(entry.fnMap).some(({ name }) => name === "formatBytes"))
      expect(file).toBeDefined()
      const hit = Object.entries(file!.fnMap).find(([, fn]) => fn.name === "formatBytes")![0]
      expect(file!.f[hit]).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("writes nothing without COVERAGE_DIR", () => {
    const work = mkdtempSync(join(tmpdir(), "bun-preload-empty-"))
    try {
      const script = join(work, "probe.ts")
      writeFileSync(script, SCRIPT)
      const env = { ...process.env, BUN_OPTIONS: `"--preload=${PRELOAD}"` }
      delete env.COVERAGE_DIR
      const out = spawnSync("bun", ["run", script], { env, cwd: work, encoding: "utf8", timeout: 60_000 })
      expect(out.status).toBe(0)
      expect(readdirSync(work)).toEqual(["probe.ts"])
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})
