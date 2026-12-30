// The real ai-mcp.ts, over a manager with the rules of src-tauri/src/ai_mcp.rs: a new
// connection of an id ends its server at once, and stops the connection still being made.
import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import type { MCPServerConfig } from "@markdraw/ai/config-schema.ts";

/** How long the manager takes for a connection. */
const CONNECTS_IN = 300;
/** Longer than the first wait of a reconnection. */
const AFTER_THE_WAIT = 900;

const live = new Map<string, string>();
const stops = new Map<string, () => void>();
/** The command of each connection that the manager was asked for. */
let asked: string[] = [];
let refused = new Set<string>();
let readSecret = async (): Promise<string> => "secret";
let consent = Promise.resolve();
/** The `callId` of each `ai_mcp_call_tool` the manager was asked for. */
let toolCalls: { server: string; callId?: string }[] = [];

function connect({ id, command = "" }: MCPServerConfig) {
  asked.push(command);
  stops.get(id)?.();
  live.delete(id);
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      if (refused.has(command)) return fail(`cannot start ${command}`);
      live.set(id, command);
      done({ id, connected: true, toolCount: 1 });
    }, CONNECTS_IN);
    stops.set(id, () => {
      clearTimeout(timer);
      fail(`MCP connect stopped: ${id}`);
    });
  });
}

mock.module("./chaos-invoke.ts", () => ({
  invoke: async (name: string, args: { id: string; server: string; config: MCPServerConfig; callId?: string }) => {
    switch (name) {
      case "ai_read_env": return readSecret();
      case "ai_mcp_connect": return connect(args.config);
      case "ai_mcp_authorize":
        await consent;
        return connect(args.config);
      case "ai_mcp_disconnect":
        stops.get(args.id)?.();
        live.delete(args.id);
        return;
      case "ai_mcp_list_servers":
        return [...live.keys()].map((id) => ({ id, connected: true, toolCount: 1 }));
      case "ai_mcp_call_tool":
        toolCalls.push({ server: args.server, callId: args.callId });
        if (!live.has(args.server)) throw `MCP server not connected: ${args.server}`;
        return `from ${live.get(args.server)}`;
    }
  },
}));

const { authorizeMcpServer, connectMcpServer, createMcpBridge, disconnectMcpServer, listMcpServers, onMcpListChange } =
  await import("./ai-mcp.ts");

/** Time goes by, and everything that waits for it goes on. */
async function wait(ms: number) {
  for (let gone = 0; gone <= ms; gone += 10) {
    if (gone > 0) jest.advanceTimersByTime(10);
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  }
}
/** What a promise gives, with the time that it needs. */
async function end<T>(work: Promise<T>): Promise<T> {
  let isOver = false;
  const over = () => { isOver = true; };
  work.then(over, over);
  for (let gone = 0; !isOver && gone < 20_000; gone += 10) await wait(10);
  if (!isOver) throw new Error("it never ends");
  return work;
}
/** Each test has a server of its own, as the attempts of one are counted. */
let id = "";
let count = 0;
/** What the page shows: it reads the list when it is told to. */
let shown: string[] = [];
const server = (command: string): MCPServerConfig => ({ id, transport: "stdio", command, enabled: true });
const call = (signal?: AbortSignal) =>
  createMcpBridge().callTool(id, "tool", {}, signal ? { signal } : undefined).then(String, (e) => `failed: ${e}`);
/** As the page does it, which only logs an error. */
const save = (command: string) => connectMcpServer(server(command)).then(() => "connected", String);
const crash = () => live.delete(id);

beforeEach(() => {
  jest.useFakeTimers();
  id = `server-${++count}`;
  live.clear();
  stops.clear();
  refused = new Set();
  readSecret = async () => "secret";
  consent = Promise.resolve();
  toolCalls = [];
  shown = [];
  onMcpListChange(() => void listMcpServers().then((list) => { shown = list.map((it) => it.id); }));
});
afterEach(() => {
  onMcpListChange(() => {});
  jest.useRealTimers();
});

/** A server that works, as `old`. */
async function connected() {
  await end(save("old"));
  expect(live.get(id)).toBe("old");
  asked = [];
}

test("a call waits for the connection of the person, and does not open another", async () => {
  await connected();
  const saving = save("new");
  await wait(20);
  expect(await end(call())).toBe("from new");
  expect(await end(saving)).toBe("connected");
  await wait(AFTER_THE_WAIT);
  expect(asked).toEqual(["new"]);
  expect(shown).toEqual([id]);
});

test("a call waits for the connection of the person while its secrets are read", async () => {
  await connected();
  crash();
  let read = (_: string) => {};
  readSecret = () => new Promise((done) => { read = done; });
  const saving = connectMcpServer({ ...server("new"), env: { KEY: "{env:KEY}" } });
  const calling = call();
  await wait(AFTER_THE_WAIT);
  expect(asked).toEqual([]);
  read("x");
  await end(saving);
  expect(await end(calling)).toBe("from new");
  expect(asked).toEqual(["new"]);
});

test("two calls that find no server share one connection", async () => {
  await connected();
  crash();
  expect(await end(Promise.all([call(), call()]))).toEqual(["from old", "from old"]);
  await wait(AFTER_THE_WAIT);
  expect(asked).toEqual(["old"]);
});

test("many calls that find no server count as one attempt", async () => {
  await connected();
  crash();
  const calls = Array.from({ length: 12 }, () => call());
  expect(await end(Promise.all(calls))).toEqual(calls.map(() => "from old"));
  expect(asked).toEqual(["old"]);
});

test("the page reads the list again after an automatic connection", async () => {
  await connected();
  crash();
  shown = [];
  await end(call());
  await wait(0);
  expect(shown).toEqual([id]);
});

test("the page reads the list again after an automatic connection that failed", async () => {
  await connected();
  crash();
  refused.add("old");
  expect(shown).toEqual([id]);
  expect(await end(call())).toBe(`failed: MCP server not connected: ${id}`);
  await wait(0);
  expect(shown).toEqual([]);
});

test("the person replaces an automatic connection, and the call gets the new server", async () => {
  await connected();
  crash();
  const calling = call();
  await wait(600);
  expect(asked).toEqual(["old"]);
  expect(await end(save("new"))).toBe("connected");
  expect(await end(calling)).toBe("from new");
  expect(asked).toEqual(["old", "new"]);
});

test("a second gesture of the person replaces the first one", async () => {
  const first = save("first");
  await wait(20);
  expect(await end(save("second"))).toBe("connected");
  expect(await end(first)).toBe(`MCP connect stopped: ${id}`);
  expect(live.get(id)).toBe("second");
});

test("an edit that is saved during the wait is the one used, and it is not started twice", async () => {
  await connected();
  crash();
  const calling = call();
  await wait(50);
  expect(await end(save("new"))).toBe("connected");
  expect(await end(calling)).toBe("from new");
  expect(asked).toEqual(["new"]);
});

test("a server that is switched off or removed during the wait does not come back", async () => {
  await connected();
  crash();
  const calling = call();
  await wait(50);
  await end(disconnectMcpServer(id));
  expect(await end(calling)).toBe(`failed: MCP server not connected: ${id}`);
  await wait(AFTER_THE_WAIT);
  expect(asked).toEqual([]);
  expect(shown).toEqual([id]); // The page itself reads the list after a disconnect.
  expect(live.has(id)).toBe(false);
});

test("a server that is switched off while its secrets are read is not started", async () => {
  asked = [];
  let read = (_: string) => {};
  readSecret = () => new Promise((done) => { read = done; });
  const saving = connectMcpServer({ ...server("new"), env: { KEY: "{env:KEY}" } }).then(() => "connected", (e) => e.message);
  await wait(20);
  await end(disconnectMcpServer(id));
  read("x");
  expect(await end(saving)).toBe(`MCP connect stopped: ${id}`);
  expect(asked).toEqual([]);
});

test("a server that crashes again is connected again", async () => {
  await connected();
  for (const _ of [1, 2]) {
    crash();
    expect(await end(call())).toBe("from old");
  }
  expect(asked).toEqual(["old", "old"]);
});

test("a run that is stopped does not wait for the connection", async () => {
  await connected();
  const saving = save("new");
  await wait(20);
  const stop = new AbortController();
  const calling = call(stop.signal);
  await wait(20);
  const start = Date.now();
  stop.abort();
  expect(await end(calling)).toContain("AbortError");
  expect(Date.now() - start).toBeLessThan(CONNECTS_IN / 2);
  expect(live.has(id)).toBe(false);
  expect(await end(saving)).toBe("connected");
});

test("a server that is removed during its authorization does not stay connected", async () => {
  let agree = () => {};
  consent = new Promise((done) => { agree = done; });
  const authorizing = authorizeMcpServer(server("old"));
  await wait(20);
  await end(disconnectMcpServer(id));
  agree();
  await end(authorizing);
  expect(live.has(id)).toBe(false);
});

test("an edit that is saved during an authorization is the one that stays", async () => {
  let agree = () => {};
  consent = new Promise((done) => { agree = done; });
  const authorizing = authorizeMcpServer(server("old"));
  await wait(20);
  expect(await end(save("new"))).toBe("connected");
  agree();
  await end(authorizing);
  expect(live.get(id)).toBe("new");
  await wait(0);
  expect(shown).toEqual([id]);
});

/** An authorization as `old`, in which the person has not answered yet. */
async function authorizing() {
  let agree = () => {};
  consent = new Promise((done) => { agree = done; });
  const over = authorizeMcpServer(server("old")).then(() => "connected", String);
  await wait(20);
  return { agree, over };
}

test("a call that waits for an authorization gets the server that is saved meanwhile", async () => {
  await authorizing();
  const calling = call();
  await wait(20);
  expect(await end(save("new"))).toBe("connected");
  expect(await end(calling)).toBe("from new");
});

test("a call that waits for an authorization ends when the server is removed", async () => {
  await authorizing();
  const calling = call();
  await wait(20);
  await end(disconnectMcpServer(id));
  expect(await end(calling)).toBe(`failed: MCP server not connected: ${id}`);
});

test("an edit that is saved during an authorization stays when that connection fails", async () => {
  const { agree, over } = await authorizing();
  expect(await end(save("new"))).toBe("connected");
  refused.add("old");
  agree();
  expect(await end(over)).toBe("connected");
  expect(live.get(id)).toBe("new");
});

test("an authorization that fails says so", async () => {
  const { agree, over } = await authorizing();
  refused.add("old");
  agree();
  expect(await end(over)).toBe("cannot start old");
});

test("a server that always fails is started five times, and not for each call", async () => {
  await connected();
  refused.add("old");
  crash();
  for (let calls = 0; calls < 8; calls++) await end(call());
  expect(asked).toEqual(["old", "old", "old", "old", "old"]);
});

test("a server that could not start is tried again by the next call", async () => {
  await connected();
  refused.add("old");
  crash();
  await end(call());
  refused.clear();
  expect(await end(call())).toBe("from old");
});

test("a call without a signal still carries its own number, different from the next", async () => {
  await connected();
  expect(await end(call())).toBe("from old");
  expect(await end(call())).toBe("from old");
  expect(toolCalls).toHaveLength(2);
  const [first, second] = toolCalls;
  expect(first?.callId).toBeTruthy();
  expect(second?.callId).toBeTruthy();
  expect(first?.callId).not.toBe(second?.callId);
});

test("a server that starts again has all its attempts back", async () => {
  await connected();
  for (let crashes = 0; crashes < 7; crashes++) {
    crash();
    expect(await end(call())).toBe("from old");
  }
});
