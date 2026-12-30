// A fake MCP server for reload-runs-once.e2e.ts: one slow tool, `count`,
// that appends one line to the file named by its first argument each time
// it is called, and answers after a delay. How many lines the file has is
// how many times the tool ran.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[2];
process.stdout.on("error", () => {});

const answers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "counting", version: "1.0.0" },
  }),
  "tools/list": () => ({
    tools: [{ name: "count", description: "Appends one line to the counting file.", inputSchema: { type: "object" } }],
  }),
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return; // a notification: no answer
  if (method === "tools/call") {
    // Slow enough that a page reload lands while the call runs.
    setTimeout(() => {
      appendFileSync(file, "counted\n");
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "counted" }] } })}\n`,
      );
    }, 3000);
    return;
  }
  const result = answers[method]?.(params) ?? {};
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
});
