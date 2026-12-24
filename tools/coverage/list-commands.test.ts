import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commands } from "./list-commands.mjs";

const APP = `
  tauri::Builder::default()
    .invoke_handler(file_queue::in_order(tauri::generate_handler![
      mcp_set_roots, // a comment, with one_more
      #[cfg(any(target_os = "linux", debug_assertions))]
      ai::ai_read_config,
      /* gone, */ open_file,
    ]))
    .run(context());
`;
const PLUGIN = `
  plugin.invoke_handler(move |invoke| {
    let open: fn(Invoke<R>) -> bool = tauri::generate_handler![open_url];
    return open(invoke);
  });
`;
const LIST = ["mcp_set_roots", "ai_read_config", "open_file"];

describe("the commands of the app", () => {
  test.each([
    ["alone", APP],
    ["after the one of a plugin", PLUGIN + APP],
    ["before the one of a plugin", APP + PLUGIN],
    ["after one in a comment", `// .invoke_handler(tauri::generate_handler![old])\n${APP}`],
    ["given without a function around it", APP.replace("file_queue::in_order(", "").replace("]))", "])")],
  ])("the list of the app, %s", (_where, source) => {
    expect(commands(source)).toEqual(LIST);
  });

  test("none, or two for the app, is an error and never a guess", () => {
    expect(() => commands(PLUGIN)).toThrow("there are 0");
    expect(() => commands(APP + APP)).toThrow("there are 2");
  });

  // The app has 68 now. The floor leaves room to remove some, and not to read another list.
  test("the real lib.rs", () => {
    const real = commands(readFileSync(join(import.meta.dir, "../../apps/desktop/src-tauri/src/lib.rs"), "utf8"));
    expect(real.length).toBeGreaterThan(55);
    expect(new Set(real).size).toBe(real.length);
    for (const command of real) expect(command).toMatch(/^[a-z][a-z0-9_]*$/);
    for (const command of ["mcp_set_roots", "ai_read_config", "ai_http_stream", "write_file"]) expect(real).toContain(command);
  });
});
