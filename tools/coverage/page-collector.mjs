// Vite plugin of the development server that a measured Tauri window opens. The
// page is counted as in Vitest, and page-client.mjs sends what ran to this
// server, which outlives every reload. Without COVERAGE_DIR, and in every build,
// there is no plugin. It writes, for the source:
//   page-*.json             { "platform": "app", "files": "page-*.json" }
//   surface-page-*.jsonl    the app commands
//   warning-page-*.txt      what is known to be lost
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, relative, resolve, sep } from "node:path"
import { FILES, IGNORE, ROOT, countProduct } from "./product.mjs"

const ADDRESS = "/__coverage"
const CLIENT = join(import.meta.dirname, "page-client.mjs")
const INVOKE = join(import.meta.dirname, "page-invoke.mjs")
const CORE = "@tauri-apps/api/core"
/** The only worker with code of the platform that a test can wait for. */
const WORKER = /\/packages\/core\/src\/convert-worker\.ts\?(?:.*&)?worker_file\b/
/** How long the last flush waits for a page: its timers are slow when it is hidden. */
const LAST_MS = 4_000
const WRITE_MS = 1_000

const REFUSED = "a message of a page was refused: the numbers can be lower than what ran"
const NOT_READ = "the app ended before its last counters were read: the numbers can be lower than what ran"

/** The plugin, or nothing in a normal run. */
export function measurePage() {
  return process.env.COVERAGE_DIR ? [pageCollector(resolve(process.env.COVERAGE_DIR))] : []
}

async function whole(request) {
  const parts = []
  try {
    for await (const part of request) parts.push(part)
  } catch {
    return null
  }
  return Buffer.concat(parts).toString("utf8")
}

function pageCollector(dir) {
  const counters = countProduct()
  const totals = new Totals(dir)
  const isProduct = (id) => {
    const path = relative(ROOT, id.replace(/\?.*$/, "")).split(sep).join("/")
    return FILES.test(path) && !IGNORE.test(path)
  }
  return {
    ...counters,
    name: "measure-page",
    apply: "serve",
    // A normal run keeps its own prebuilt dependencies.
    config: () => ({ cacheDir: "node_modules/.vite-measured" }),
    async resolveId(source, importer, options) {
      if (source !== CORE || !importer) return null
      if (importer.replace(/\?.*$/, "") === INVOKE) return this.resolve(CORE, join(ROOT, "apps/desktop/src/main.tsx"), { ...options, skipSelf: true })
      return isProduct(importer) ? INVOKE : null
    },
    async transform(code, id) {
      const worker = WORKER.test(id.split(sep).join("/"))
      const file = id.replace(/\?.*$/, "")
      const counted = await counters.transform(code, worker ? file : id)
      if (!counted) return null
      totals.learn(file, counted.code)
      return worker ? { ...counted, code: `${counted.code};import ${JSON.stringify(CLIENT)}` } : counted
    },
    transformIndexHtml: () => [{ tag: "script", attrs: { type: "module", src: `/@fs${CLIENT.startsWith("/") ? "" : "/"}${CLIENT.split(sep).join("/")}` }, injectTo: "head-prepend" }, { tag: "meta", attrs: { name: "coverage-server", content: totals.id }, injectTo: "head-prepend" }],
    configureServer(server) {
      totals.start()
      server.middlewares.use(ADDRESS, async (request, response) => {
        try {
          if (request.method !== "POST") response.statusCode = 405
          else if (request.url === "/flush") {
            await totals.flush()
            response.statusCode = 204
          } else {
            const text = await whole(request)
            // Cut short by a reload: the last message of that page has it all.
            if (text !== null) totals.take(JSON.parse(text))
            response.statusCode = 204
          }
        } catch (err) {
          totals.refused()
          server.config.logger.error(`coverage: ${err.message}`)
          response.statusCode = 500
        }
        response.end()
      })
    },
  }
}

/** What every page of this server ran, added up. */
export class Totals {
  /** Names this server to its pages: what a page of another one left is not of this run. */
  id = randomUUID()
  #code = new Map() // file -> the function of the instrumenter that has its map
  #files = new Map() // file -> Istanbul data
  #pages = new Map()
  #losses = new Set()
  #timer = null
  #name

  constructor(dir) {
    const name = randomUUID()
    this.#name = { counters: join(dir, `page-${name}.json`), uses: join(dir, `surface-page-${name}.jsonl`), warning: join(dir, `warning-page-${name}.txt`) }
    this.dir = dir
  }

  /** Until a flush says otherwise, the last counters are lost. */
  start() {
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(this.#name.warning, `${NOT_READ}\n`)
  }

  learn(file, code) {
    const map = code.match(/^function cov_\w+\(\) \{$[\s\S]*?^\}$/m)?.[0]
    if (!map) throw new Error(`the counters of ${file} have no map`)
    this.#code.set(file, map)
  }

  /** A message could not be added. Its text is not kept: only that it happened. */
  refused() {
    this.#losses.add(REFUSED)
  }

  #data(file) {
    if (!this.#files.has(file)) {
      if (!this.#code.has(file)) return null
      const { readInitialCoverage } = createRequire(import.meta.url)("istanbul-lib-instrument")
      this.#files.set(file, readInitialCoverage(this.#code.get(file)).coverageData)
    }
    return this.#files.get(file)
  }

  take({ id, kind, files, uses, part, parts }) {
    if (!this.#pages.has(id)) this.#pages.set(id, { kind, files: new Map(), lastUse: 0, parts: new Set(), closed: false, asked: 0, seen: 0 })
    const page = this.#pages.get(id)
    page.seen = Date.now()
    page.asked -= 1
    // Its last message has everything: one that was still on its way adds nothing.
    if (page.closed) return
    for (const [file, counts] of Object.entries(files)) this.#add(page, file, counts)
    for (const [n, command, outcome] of uses) {
      if (n <= page.lastUse) continue
      page.lastUse = n
      appendFileSync(this.#name.uses, `${JSON.stringify({ surface: "command", id: command, outcome })}\n`)
    }
    if (parts !== undefined) {
      page.parts.add(part)
      page.closed = page.parts.size === parts
      if (page.closed) page.files.clear()
    }
    this.#timer ??= setTimeout(() => this.#write(), WRITE_MS)
  }

  #add(page, file, counts) {
    const total = this.#data(file)
    if (total === null) {
      this.#losses.add("a page ran a file that this server did not count: it is left out")
      return
    }
    if (!page.files.has(file)) page.files.set(file, { s: {}, f: {}, b: {} })
    const old = page.files.get(file)
    const raise = (into, before, key, now) => {
      into[key] += Math.max(0, now - (before[key] ?? 0))
      before[key] = Math.max(now, before[key] ?? 0)
    }
    for (const name of ["s", "f"]) for (const [key, now] of Object.entries(counts[name])) raise(total[name], old[name], key, now)
    for (const [key, ways] of Object.entries(counts.b)) ways.forEach((now, way) => raise(total.b[key], (old.b[key] ??= []), way, now))
  }

  #write() {
    clearTimeout(this.#timer)
    this.#timer = null
    if (this.#files.size === 0) return
    const whole = `${this.#name.counters}.tmp`
    writeFileSync(whole, JSON.stringify(Object.fromEntries(this.#files)))
    renameSync(whole, this.#name.counters)
  }

  /** Before the app is closed: waits until each open page told everything it ran. */
  async flush() {
    const until = Date.now() + LAST_MS
    // A worker that ended says nothing: only one heard just now is waited for.
    const open = [...this.#pages.values()].filter((page) => !page.closed && (page.kind === "page" || Date.now() - page.seen < 1_500))
    // The first message may have been written before this call. The second was not.
    for (const page of open) page.asked = 2
    const waiting = () => open.filter((page) => !page.closed && page.asked > 0)
    while (waiting().length > 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 50))
    const silent = waiting().filter((page) => page.kind === "page").length
    const losses = [...this.#losses]
    if (silent > 0) losses.push(`${silent} page(s) ended without telling their last counters: the numbers can be lower than what ran`)
    this.#write()
    if (losses.length > 0) writeFileSync(this.#name.warning, `${losses.join("\n")}\n`)
    else rmSync(this.#name.warning, { force: true })
  }
}
