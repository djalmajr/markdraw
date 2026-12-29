import { defineConfig } from "vitest/config";
import solid from "@solidjs/vite-plugin";
import Icons from "unplugin-icons/vite";
import { countProduct } from "../../tools/coverage/product.mjs";

// Set only by the coverage command (tools/coverage): the counters of the source
// exist in a measured run and in no other one.
const measured = Boolean(process.env.COVERAGE_DIR);

export default defineConfig({
  plugins: [
    // First, so that the counters are of the original source.
    ...(measured ? [countProduct()] : []),
    // refresh: false disables solid-refresh (HMR) — pointless in a test run.
    // (`hot` was renamed to `refresh` in @solidjs/vite-plugin 3; `hot` is now
    // a config error.)
    solid({ refresh: false }),
    // Mirrors the host apps' setup so `~icons/lucide/<name>` resolves to a
    // Solid component during tests. Without this, every component that
    // renders an icon would error during module evaluation.
    Icons({ compiler: "solid", autoInstall: false }),
  ],
  resolve: {
    conditions: ["development", "browser"],
  },
  test: {
    environment: "happy-dom",
    globals: false,
    // Without the first, the cleaning of a document keeps what it should take out.
    setupFiles: ["src/lib/happy-dom-nodes.ts", "src/lib/test-memory.ts", "src/lib/test-cleanup.ts", ...(measured ? ["../../tools/coverage/vitest.setup.mjs"] : [])],
    // .vtest.{ts,tsx} is the Vitest-only marker. Bun's test runner picks up
    // .test.* and .spec.* anywhere in the workspace, which would otherwise
    // try to evaluate JSX as React. Keeping a distinct extension avoids that
    // collision without disabling Bun's default discovery.
    include: ["src/**/*.vtest.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/components/**/*.{ts,tsx}"],
      exclude: ["src/**/*.vtest.{ts,tsx}"],
    },
  },
});
