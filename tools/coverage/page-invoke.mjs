// Stands for `@tauri-apps/api/core` in the product code of a measured page, and
// says which app command was used and whether the app refused it. The arguments,
// the answer and the error can hold keys and texts of the user: never kept.
import { invoke as invokeCore } from "@tauri-apps/api/core"
import { used } from "./page-client.mjs"

export * from "@tauri-apps/api/core"

export async function invoke(command, args, options) {
  // The commands of the plugins are not commands of the app.
  if (command.startsWith("plugin:")) return invokeCore(command, args, options)
  try {
    const answer = await invokeCore(command, args, options)
    used(command, "ok")
    return answer
  } catch (err) {
    used(command, "error")
    throw err
  }
}
