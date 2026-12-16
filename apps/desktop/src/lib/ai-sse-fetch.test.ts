// The Rust-backed fetch shim (ai-sse-fetch.ts) now carries every provider HTTP
// call, including the model listing, which calls fetch with no method. These
// tests mock the IPC (`chaos-invoke.ts`) and the Channel class so no Tauri
// runtime is needed; what is proven is the request sent to Rust and that a
// buffered (non-SSE) body comes back intact.

import { beforeEach, describe, expect, it, mock } from "bun:test";

type Event =
  | { type: "status"; status: number; headers: Record<string, string>; statusText?: string }
  | { type: "line"; line: string }
  | { type: "done" };

let sent: { method?: string; url?: string } = {};
let script: Event[] = [];

mock.module("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (event: Event) => void = () => {};
  },
}));

mock.module("./chaos-invoke.ts", () => ({
  invoke: async (cmd: string, args: { request?: { method?: string; url?: string }; onEvent?: { onmessage: (e: Event) => void } }) => {
    if (cmd !== "ai_http_stream") return null;
    sent = { ...args.request };
    for (const event of script) args.onEvent?.onmessage(event);
    return null;
  },
}));

const { streamingFetch } = await import("./ai-sse-fetch.ts");

beforeEach(() => {
  sent = {};
  script = [
    { type: "status", status: 200, headers: { "content-type": "application/json" } },
    { type: "line", line: '{"data":[' },
    { type: "line", line: '{"id":"qwen3.8-flash-next"}]}' },
    { type: "done" },
  ];
});

describe("streamingFetch", () => {
  it("settings-connect-provider: a call with no method is a GET, like fetch", async () => {
    await streamingFetch("https://llm.example.test/v1/models", { headers: {} });
    expect(sent.method).toBe("GET");
    expect(sent.url).toBe("https://llm.example.test/v1/models");
  });

  it("settings-connect-provider: keeps the method the caller passes", async () => {
    await streamingFetch("https://llm.example.test/v1/chat/completions", {
      body: "{}",
      method: "POST",
    });
    expect(sent.method).toBe("POST");
  });

  it("settings-connect-provider: a 401 keeps its status, reason phrase and JSON error body", async () => {
    script = [
      {
        type: "status",
        status: 401,
        statusText: "Unauthorized",
        headers: { "content-type": "application/json" },
      },
      { type: "line", line: '{"error":{"message":"invalid api key"}}' },
      { type: "done" },
    ];
    const res = await streamingFetch("https://llm.example.test/v1/models");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(res.statusText).toBe("Unauthorized");
    expect(await res.json()).toEqual({ error: { message: "invalid api key" } });
  });

  it("settings-connect-provider: returns a buffered JSON body intact", async () => {
    const res = await streamingFetch("https://llm.example.test/v1/models");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ id: "qwen3.8-flash-next" }] });
  });
});
