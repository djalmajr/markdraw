// Prints, as JSON, the Tauri commands that the app registers: the paths inside
// `generate_handler![...]`, without comments and attributes. A bracket of a
// `#[cfg(...)]` in the list must not end it.
import { readFileSync } from "node:fs"

export function commands(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
  const start = code.indexOf("generate_handler![")
  if (start < 0) throw new Error("generate_handler![ was not found")
  let depth = 0
  let list = ""
  for (const char of code.slice(start + "generate_handler!".length)) {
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
