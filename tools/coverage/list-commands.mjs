// Prints, as JSON, the Tauri commands that the app registers: the paths inside
// the `generate_handler![...]` that the app gives to `.invoke_handler(`, direct
// or through a function around it, without comments and attributes. A list with
// another use, as the one a plugin keeps for a command of its own, is not of the
// app. A bracket of a `#[cfg(...)]` in the list must not end it.
import { readFileSync } from "node:fs"

export function commands(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
  const lists = [...code.matchAll(/\.invoke_handler\(\s*(?:[\w:]+\(\s*)*(?:\w+::)*generate_handler!(?=\[)/g)]
  if (lists.length !== 1) throw new Error(`.invoke_handler( must get one generate_handler![, and there are ${lists.length}`)
  const start = lists[0].index + lists[0][0].length
  let depth = 0
  let list = ""
  for (const char of code.slice(start)) {
    if (char === "]") depth -= 1
    if (depth === 0 && list) break
    if (depth > 0) list += char
    if (char === "[") depth += 1
  }
  const paths = list.replace(/#\s*\[(?:[^[\]]|\[[^\]]*\])*\]/g, "").split(",").map((path) => path.trim()).filter(Boolean)
  return paths.map((path) => path.split("::").at(-1).trim())
}

if (import.meta.main) {
  console.log(JSON.stringify(commands(readFileSync(new URL("../../apps/desktop/src-tauri/src/lib.rs", import.meta.url), "utf8"))))
}
