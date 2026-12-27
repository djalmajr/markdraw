// An MCP server that ends by nothing: not when its input closes, nor by a usual signal.
// It starts one more program like it, as `npx` and a shell do. The first argument is
// the file that gets the numbers of both. Both end by themselves after two minutes.
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});
// Nobody reads what it writes once the app is gone.
process.stdout.on("error", () => {});
setTimeout(() => process.exit(9), 120_000);

const [file, isChild] = process.argv.slice(2);
if (!isChild) {
  const child = spawn(process.execPath, [import.meta.filename, file, "child"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  // The child says when it no longer ends by a signal.
  child.stdout.once("data", () => {
    writeFileSync(`${file}.part`, `${process.pid} ${child.pid}`);
    renameSync(`${file}.part`, file);
  });
  const answers = {
    initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stubborn", version: "1.0.0" } }),
    "tools/list": () => ({ tools: [{ name: "one", inputSchema: { type: "object" } }] }),
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = answers[method]?.(params) ?? {};
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  });
} else {
  process.stdout.write("ready\n");
}
