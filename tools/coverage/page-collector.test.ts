// The numbers of a measured page: every call counted once, and a warning when
// something is known to be lost. The real plugin runs here; only the window is
// a double.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { measurePage } from "./page-collector.mjs"
import { ROOT } from "./product.mjs"

const FILE = join(ROOT, "packages/core/src/measured-page-probe.ts")
const SOURCE = "export const probe = (on: boolean) => (on ? 1 : 2)\n"
const saved = process.env.COVERAGE_DIR
let dir: string
let post: (url: string, body?: unknown) => Promise<number>

const texts = (start: string) =>
  readdirSync(dir).filter((name) => name.startsWith(start)).map((name) => readFileSync(join(dir, name), "utf8"))
const calls = () => Object.values(JSON.parse(texts("page-")[0]!)[FILE].f as Record<string, number>)[0]
const uses = () => texts("surface-page-").join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
/** A page, or a part of it, that called the function `n` times since it opened. */
const page = (id: string, n: number, more: object = {}) =>
  ({ id, kind: "page", files: { [FILE]: { s: {}, f: { 0: n }, b: {} } }, uses: [], ...more })
const LAST = { part: 1, parts: 1 }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "measured-page-"))
  process.env.COVERAGE_DIR = dir
  const plugin = measurePage()[0] as any
  await plugin.transform(SOURCE, FILE)
  plugin.configureServer({
    config: { logger: { error() {} } },
    middlewares: {
      use(_address: string, handle: (request: unknown, response: { statusCode: number; end(): void }) => Promise<void>) {
        post = async (url, body) => {
          const response = { statusCode: 200, end() {} }
          const request = { method: "POST", url, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body ?? {})) } }
          await handle(request, response)
          return response.statusCode
        }
      },
    },
  })
})

afterEach(() => {
  if (saved === undefined) delete process.env.COVERAGE_DIR
  else process.env.COVERAGE_DIR = saved
  rmSync(dir, { recursive: true, force: true })
})

describe("counters of a measured page", () => {
  test("a message has the present count: repeated, late or after the last one, it adds nothing", async () => {
    await post("/", page("one", 3))
    await post("/", page("one", 3))
    await post("/", page("one", 7))
    await post("/", page("one", 5))
    await post("/", page("one", 9, LAST))
    await post("/", page("one", 9, LAST))
    await post("/", page("two", 4, LAST))
    expect(await post("/flush")).toBe(204)
    expect(calls()).toBe(13)
    expect(texts("warning-page-")).toEqual([])
  })

  test("a command is counted once, with how it ended", async () => {
    await post("/", page("one", 1, { uses: [[1, "read_file", "ok"]] }))
    await post("/", page("one", 1, { ...LAST, uses: [[1, "read_file", "ok"], [2, "read_file", "error"]] }))
    await post("/flush")
    expect(uses()).toEqual([
      { surface: "command", id: "read_file", outcome: "ok" },
      { surface: "command", id: "read_file", outcome: "error" },
    ])
  })

  test("a message that could not be added leaves a warning, without its text", async () => {
    const wrong = { [FILE]: { s: {}, f: {}, b: { "secret-text": [1] } } }
    expect(await post("/", { ...page("one", 0), files: wrong })).toBe(500)
    await post("/", page("one", 2, LAST))
    await post("/flush")
    expect(calls()).toBe(2)
    expect(texts("warning-page-")).toEqual(["a message of a page was refused: the numbers can be lower than what ran\n"])
  })

  test("without the last flush, the warning of a lost end stays", async () => {
    await post("/", page("one", 2))
    expect(texts("warning-page-").join("")).toContain("the app ended before its last counters were read")
  })
})

describe("what a page could not send", () => {
  const names = ["document", "localStorage", "fetch", "addEventListener", "setInterval"] as const
  const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  afterEach(() => {
    for (const [name, was] of before) {
      if (was) Object.defineProperty(globalThis, name, was)
      else delete (globalThis as any)[name]
    }
  })

  /** Opens a page of the server `now` that finds a text left under the server `left`. */
  async function open(left: string) {
    const storage = new Map([["__coverage_left", JSON.stringify({ server: left, texts: ["left over"] })]])
    const sent: string[] = []
    const doubles = {
      document: { querySelector: () => ({ content: "now" }) },
      localStorage: { getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => storage.delete(key), setItem() {} },
      fetch: async (_url: string, { body }: { body: string }) => { sent.push(body); return { ok: true } },
      addEventListener() {},
      setInterval() {},
    }
    for (const name of names) Object.defineProperty(globalThis, name, { value: doubles[name], configurable: true, writable: true })
    await import(`./page-client.mjs?left=${left}`)
    return { sent: sent.filter((body) => body === "left over"), kept: storage.size }
  }

  test("the next page of the same server sends it once", async () => {
    expect(await open("now")).toEqual({ sent: ["left over"], kept: 0 })
  })
  test("a page of another server drops it: that run already has the rest", async () => {
    expect(await open("earlier")).toEqual({ sent: [], kept: 0 })
  })
})
