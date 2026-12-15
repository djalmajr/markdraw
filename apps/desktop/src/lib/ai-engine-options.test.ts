import { describe, expect, it } from "bun:test";
import { providerHttpFetch } from "./ai-engine-options.ts";
import { streamingFetch } from "./ai-sse-fetch.ts";

describe("settings-connect-provider: provider HTTP transport", () => {
  it("settings-connect-provider: uses the Rust transport when streaming is off", () => {
    expect(providerHttpFetch(false)).toBe(streamingFetch);
  });

  it("settings-connect-provider: uses the Rust transport when streaming is on", () => {
    expect(providerHttpFetch(true)).toBe(streamingFetch);
  });
});
