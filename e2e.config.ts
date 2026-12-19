import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { web } from "@e2e-dev/web";
import { defineConfig } from "e2e";
import { ConfigurationError } from "e2e/engine";
import { tauri } from "./tools/e2e-engine-tauri/src/index.ts";

// Hybrid migration (see MIGRATION.md): the e2e CLI drives what it can on
// this Linux machine — the marketing site and the desktop frontend in
// Chromium with Tauri IPC mocked. The bun suite in apps/desktop/e2e/specs
// stays the faithful layer (real Tauri webview via scripts/run-e2e.sh).
//
// Non-applicable targets, recorded here and in MIGRATION.md:
// - desktop (@e2e-dev/desktop): macOS-only engine; does not read web views.
// - electron (@e2e-dev/electron): this is not an Electron app.
// - mobile (@e2e-dev/mobile): no mobile app in this repo.
// - API HTTP (request-only target): no HTTP server to test.

const modelApiKey = process.env.MARKDRAW_E2E_MODEL_API_KEY;
// The model gateway: ai-eveo serves qwen4-35b-a3b. MARKDRAW_E2E_MODEL_BASE_URL
// points the run at another gateway that serves the same model id.
const modelBaseUrl =
  process.env.MARKDRAW_E2E_MODEL_BASE_URL ?? "https://lb-vllm-node-01.centralit.com.br/v1";

const tauriMode = process.env.MARKDRAW_E2E_TAURI;
if (
  tauriMode !== undefined &&
  tauriMode !== "spawn" &&
  tauriMode !== "attach"
) {
  throw new ConfigurationError(
    "INVALID_CONFIG",
    `MARKDRAW_E2E_TAURI must be "spawn", "attach", or unset, got ${JSON.stringify(tauriMode)}`,
  );
}

export default defineConfig({
  // Model-free tests must run with the variable unset, so the agent model
  // is declared only when the key is present. No literal key, no default.
  ...(modelApiKey
    ? {
        agents: {
          default: {
            model: createOpenAICompatible({
              name: "markdraw-e2e",
              baseURL: modelBaseUrl,
              apiKey: modelApiKey,
            }).chatModel("qwen4-35b-a3b"),
          },
        },
      }
    : {}),
  targets: [
    {
      name: "site",
      engine: web(),
      app: {
        url: "http://127.0.0.1:4321",
        command: {
          executable: "bun",
          args: ["run", "dev", "--", "--port", "4321", "--host", "127.0.0.1"],
          cwd: "apps/site",
          log: ".e2e/logs/site.log",
          startupTimeout: 180_000,
        },
      },
    },
    {
      // Desktop frontend in Chromium (Vite mode e2e-web, IPC mocked).
      // Port 2457: ours, never 2444/2446/9223/9323 (owner dev app + bun harness).
      name: "desktop-web",
      engine: web({ viewport: { width: 1440, height: 900 } }),
      app: {
        url: "http://127.0.0.1:2457",
        command: {
          executable: "bun",
          args: ["run", "dev:e2e-web"],
          cwd: "apps/desktop",
          log: ".e2e/logs/desktop-web.log",
          startupTimeout: 240_000,
        },
      },
    },
    // Tauri target (stage B2): only declared when MARKDRAW_E2E_TAURI
    // is "spawn" or "attach", so a bare `bunx e2e run` keeps working
    // with no Tauri instance up. Spawn mode starts the isolated
    // instance itself (E2E_HOLD=1 bash scripts/run-e2e.sh in prepare,
    // torn down in finish); attach mode expects an externally held
    // instance and never touches processes.
    ...(tauriMode !== undefined
      ? [
          {
            name: "tauri",
            engine: tauri({
              mode: tauriMode,
              bridgeHost: "127.0.0.1",
              bridgePort: 9323,
              windowLabel: "main",
            }),
          } as const,
        ]
      : []),
  ],
});
