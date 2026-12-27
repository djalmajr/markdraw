// MRK-347 — the card of a server says whether it is connected, also when a call of the
// assistant arrives while the person connects it again.
//
// The real `App`, mounted. Only the system is simulated, with the rule of
// src-tauri/src/ai_mcp.rs: a new connection of an id stops the one still being made.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";

const TIMEOUT = 60_000;
/** Longer than the first wait of a reconnection. */
const CONNECTS_IN = 1_000;
const SERVER = { id: "one", transport: "stdio", command: "serve", enabled: true };

const invoke = vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>();
let live: Set<string>;
let stop: (() => void) | undefined;
/** The program does not start any more. */
let refuses: boolean;
let config: string;
let unmount: (() => void) | undefined;
/** Holds the answers to a command: each one says what was true when it was asked. */
let hold: { command: string; until: Promise<void> } | undefined;
let held: number;

function connect(id: string) {
  stop?.();
  live.delete(id);
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      if (refuses) return fail("no such program");
      live.add(id);
      done({ id, connected: true, toolCount: 1 });
    }, CONNECTS_IN);
    stop = () => {
      clearTimeout(timer);
      fail(`MCP connect stopped: ${id}`);
    };
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  live = new Set();
  stop = undefined;
  refuses = false;
  hold = undefined;
  held = 0;
  config = JSON.stringify({ mcp: [SERVER] });
  const system = async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case "ai_read_config": return config;
      case "ai_write_config": config = args.contents as string; return;
      case "ai_mcp_connect": return connect((args.config as { id: string }).id);
      case "ai_mcp_disconnect": stop?.(); live.delete(args.id as string); return;
      case "ai_mcp_list_servers": return [...live].map((id) => ({ id, connected: true, toolCount: 1 }));
      case "ai_mcp_list_tools": return [...live].map((server) => ({ server, name: "look", inputSchema: {} }));
      case "ai_mcp_call_tool":
        if (!live.has(args.server as string)) throw `MCP server not connected: ${args.server}`;
        return "done";
      case "get_startup_args":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  invoke.mockImplementation(async (command, args) => {
    const answer = system(command, args);
    if (hold?.command !== command) return answer;
    const { until } = hold;
    held++;
    const old = await answer;
    await until;
    return old;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    postMessage() {}
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    unmount?.();
    cleanup();
    await wait(0);
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    invoke.mockReset();
  }
});

async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(0);
    flush();
  }
}

const card = () => document.querySelector<HTMLElement>('.settings-mcp-card[aria-label="one"]')!;
const isShownConnected = () => !!card().querySelector(".settings-mcp-status-dot-connected");
const toolsShown = () => Array.from(card().querySelectorAll(".settings-mcp-tool-chip"), (chip) => chip.textContent);

/** The settings of the servers, with the one of the file connected. */
async function openServers() {
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await wait(CONNECTS_IN + 500);
  document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: ",", ctrlKey: true }));
  await wait(400);
  const section = Array.from(document.querySelectorAll<HTMLElement>(".settings-nav-item"))
    .find((item) => item.textContent?.includes("MCP servers"))!;
  fireEvent.click(section);
  await wait(50);
  expect(isShownConnected()).toBe(true);
}
const theSwitch = () => card().querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!;
/** As the assistant does it. */
async function call() {
  const { createMcpBridge } = await import("../../../../apps/desktop/src/lib/ai-mcp.ts");
  return createMcpBridge().callTool("one", "look", {}).then(String, (error) => `failed: ${error}`);
}

it("a call during the connection that the person asked for leaves the card right", async () => {
  await openServers();
  fireEvent.click(theSwitch());
  await wait(100);
  expect(isShownConnected()).toBe(false);
  fireEvent.click(theSwitch());
  await wait(100);
  invoke.mockClear();
  const calling = call();
  await wait(CONNECTS_IN + 2_000);
  expect(await calling).toBe("done");
  expect(invoke.mock.calls.filter(([command]) => command === "ai_mcp_connect")).toHaveLength(0);
  expect(isShownConnected()).toBe(true);
  expect(toolsShown()).toEqual(["look"]);
}, TIMEOUT);

it("the card says that a server which ended by itself could not be connected again", async () => {
  await openServers();
  live.clear();
  refuses = true;
  const calling = call();
  await wait(CONNECTS_IN + 1_000);
  expect(await calling).toBe("failed: MCP server not connected: one");
  expect(isShownConnected()).toBe(false);
}, TIMEOUT);

it.each(["ai_mcp_list_servers", "ai_mcp_list_tools"])("an old answer to %s that arrives late does not replace the new one", async (command) => {
  await openServers();
  let answer = () => {};
  fireEvent.click(theSwitch());
  await wait(100);
  // Asked while the server is off.
  hold = { command, until: new Promise((done) => { answer = done; }) };
  fireEvent.click(theSwitch());
  await wait(100);
  hold = undefined;
  expect(held).toBeGreaterThan(0);
  await wait(CONNECTS_IN);
  expect(isShownConnected()).toBe(true);
  answer();
  await wait(50);
  expect(isShownConnected()).toBe(true);
  expect(toolsShown()).toEqual(["look"]);
}, TIMEOUT);
