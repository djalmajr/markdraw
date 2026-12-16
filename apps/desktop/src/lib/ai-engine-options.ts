// Fetch choice for provider HTTP calls (chat engine + model listing).
//
// Always the Rust transport (`streamingFetch`, ai-sse-fetch.ts → ai_http.rs):
// the Tauri HTTP plugin fetch (`tauriFetch`) only reaches the capability
// allow list in src-tauri/capabilities/default.json (anthropic, openai,
// openrouter, opencode, models.dev, localhost:11434), so a custom provider
// — or a built-in whose host is not listed (xAI, LM Studio on :1234, …) —
// fails every request with "url not allowed on the configured scope" when
// streaming is off. The Rust path has no allow list (a user-typed base URL
// cannot be known at build time) and also serves a buffered non-SSE JSON
// body: Rust forwards the lines and the final unterminated tail, and the
// shim rebuilds a Response from them.
//
// The streaming toggle therefore no longer picks the transport; it only
// picks streamed vs buffered generation (the `streaming` engine option,
// set by the caller). Public JSON sources that are allow-listed
// (models.dev etc.) keep using `tauriFetch` at their own call sites.
import { streamingFetch } from "./ai-sse-fetch.ts";

/** The fetch every provider HTTP call must use, whatever the streaming
 *  toggle says. `streaming` is accepted (and ignored for the transport)
 *  so call sites pass the same flag they give the engine's `streaming`
 *  option. */
export function providerHttpFetch(_streaming: boolean): typeof streamingFetch {
  return streamingFetch;
}
