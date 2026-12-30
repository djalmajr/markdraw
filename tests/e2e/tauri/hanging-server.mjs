// An MCP server that never answers: it records its own pid, then ignores
// its input forever. Used to prove a gesture (Take back) does not wait for
// a connection that never ends.
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => {}, 120_000);
