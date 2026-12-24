// Runs in a measured page, and in its conversion worker. It tells page-collector.mjs
// what ran: the counters that changed since the last answer, and the app commands.
// Values are the present count of the page, not a difference, so a message that
// arrives twice, or late, changes nothing.
const ADDRESS = "/__coverage"
const EVERY_MS = 500
/** What the browsers let a page send while it goes away is 64 KiB. */
const PART = 50_000
const LEFT = "__coverage_left"
/** The server that gave this page. A worker has none, and leaves nothing. */
const SERVER = globalThis.document?.querySelector('meta[name="coverage-server"]')?.content

const id = crypto.randomUUID()
const kind = typeof document === "undefined" ? "worker" : "page"
const request = fetch.bind(globalThis)
const known = new Map() // file -> { s, f, b } that the collector already has
let uses = []
let lastUse = 0
let sending = false

/** An app command ended: its name and how, and nothing of what it carried. */
export function used(command, outcome) {
  uses.push([(lastUse += 1), command, outcome])
}

function changed() {
  const files = {}
  for (const [path, { s, f, b }] of Object.entries(globalThis.__coverage__ ?? {})) {
    const old = known.get(path)
    const diff = { s: {}, f: {}, b: {} }
    let some = false
    for (const [name, now] of [["s", s], ["f", f]]) {
      for (const key in now) if (now[key] !== (old?.[name][key] ?? 0)) (diff[name][key] = now[key]), (some = true)
    }
    for (const key in b) if (b[key].some((count, way) => count !== (old?.b[key]?.[way] ?? 0))) (diff.b[key] = [...b[key]]), (some = true)
    if (some) files[path] = diff
  }
  return files
}

function accepted(files, last) {
  for (const [path, diff] of Object.entries(files)) {
    const old = known.get(path) ?? { s: {}, f: {}, b: {} }
    for (const name of ["s", "f", "b"]) Object.assign(old[name], diff[name])
    known.set(path, old)
  }
  uses = uses.filter(([n]) => n > last)
}

async function tell() {
  if (sending) return
  sending = true
  try {
    const files = changed()
    const last = lastUse
    // Sent also when nothing changed: it says that the page is alive.
    const { ok } = await request(ADDRESS, { method: "POST", body: JSON.stringify({ id, kind, files, uses }) })
    if (ok) accepted(files, last)
  } catch {
    // Not accepted: the next message has it again.
  } finally {
    sending = false
  }
}

/** The page goes away: everything the collector has not confirmed, now. */
function close() {
  const parts = [{ files: {}, uses }]
  let size = 0
  for (const [path, diff] of Object.entries(changed())) {
    const more = path.length + JSON.stringify(diff).length
    if (size + more > PART) parts.push({ files: {}, uses: [] }), (size = 0)
    parts.at(-1).files[path] = diff
    size += more
  }
  const texts = parts.map((part, i) => JSON.stringify({ id, kind, ...part, part: i + 1, parts: parts.length }))
  // What the browser does not take, the next page of this window sends.
  const left = texts.filter((text) => !navigator.sendBeacon(ADDRESS, text))
  if (left.length > 0) localStorage.setItem(LEFT, JSON.stringify({ server: SERVER, texts: [...takeLeft(), ...left] }))
}

/** What pages before this one could not send. Gone before the app looks at its storage.
 *  A server that is not the one of this page would add all of it again. */
function takeLeft() {
  const { server, texts } = JSON.parse(localStorage.getItem(LEFT) ?? "{}")
  localStorage.removeItem(LEFT)
  return server === SERVER ? (texts ?? []) : []
}

if (kind === "page") for (const body of takeLeft()) void request(ADDRESS, { method: "POST", body })
setInterval(tell, EVERY_MS)
void tell()
if (kind === "page") addEventListener("pagehide", close)
// A worker is ended without notice: it tells right after each piece of work.
else addEventListener("message", () => { for (const ms of [0, 50]) setTimeout(tell, ms) })
