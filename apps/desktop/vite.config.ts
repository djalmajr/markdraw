import path from "path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import solidPlugin from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import Icons from "unplugin-icons/vite";
import { measurePage } from "../../tools/coverage/page-collector.mjs";

const host = process.env.TAURI_DEV_HOST;
// Dev server port: 2444 for a manual `bun run dev:app`. The isolated e2e
// instance (scripts/run-e2e.sh) exports MARKDRAW_VITE_PORT so its Vite never
// collides with (strictPort) or replaces a hand-run dev server on 2444.
const vitePort = Number(process.env.MARKDRAW_VITE_PORT ?? 2444);

/** MRK-89: short SHA of the commit being built, injected into the bundle as
 *  `import.meta.env.__MARKDRAW_BUILD_COMMIT__` (declared in
 *  src/vite-env.d.ts). Returns `undefined` — the About surfaces then hide the
 *  commit row — when git is missing, the tree is not a checkout (source
 *  archive, no `.git`) or the command fails for any other reason: shipping a
 *  build must never fail over build metadata. */
function buildCommitSha(): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: __dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
    // Sanity-check the output so a surprising git wrapper cannot inject
    // arbitrary text into the bundle through `define`.
    return /^[0-9a-f]{4,64}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

const buildCommit = buildCommitSha();

// Tauri puts the content policy on the pages of a build only. In development the
// window opens this server, so the server sends it (MRK-290).
const { devCsp } = JSON.parse(readFileSync(path.resolve(__dirname, "src-tauri/tauri.conf.json"), "utf8")).app.security;
const windowPolicy = Object.entries(devCsp as Record<string, string[]>)
  // `'self'` has the socket of Vite, except with a host of its own: then the port is the next one.
  .map(([directive, sources]) => [directive, ...sources, ...(host && directive === "connect-src" ? [`ws://${host}:${vitePort + 1}`] : [])].join(" "))
  .join("; ");

export default defineConfig({
  // Only define the key when a SHA was found: with no SHA the expression stays
  // undefined at runtime (the env object has no such key) and the commit row
  // is not rendered.
  define: {
    ...(buildCommit
      ? { "import.meta.env.__MARKDRAW_BUILD_COMMIT__": JSON.stringify(buildCommit) }
      : {}),
  },
  plugins: [
    // Counters of a measured run (tools/coverage), first so that they are of the
    // original source. Empty without COVERAGE_DIR, and in every build.
    ...measurePage(),
    solidPlugin(),
    tailwindcss(),
    Icons({
      compiler: "solid",
      autoInstall: false,
    }),
  ],
  resolve: {
    alias: {
      "~": path.resolve(__dirname, "./src"),
      "@markdraw/ai": path.resolve(__dirname, "../../packages/ai/src"),
      "@markdraw/core": path.resolve(__dirname, "../../packages/core/src"),
      "@markdraw/ui": path.resolve(__dirname, "../../packages/ui/src"),
    },
  },
  clearScreen: false,
  optimizeDeps: {
    // ui-sdk: keep @ui-sdk/core out of pre-bundling, otherwise a core entry the
    // app imports (e.g. @ui-sdk/core/tabs) is bundled apart from the copy
    // @ui-sdk/solid loads and the components throw in development.
    exclude: ["@ui-sdk/core"],
    // The dep optimizer crawls every `**/*.html` under the project root as a scan
    // entry by default. `src-tauri/target/doc/` holds 24k+ rustdoc HTML files
    // (`cargo doc` output), so on Windows the scan never finishes — the optimizer
    // hangs, `.vite/deps` stays empty, the dev server can't serve, and the WebView2
    // window is left stuck at about:blank. Pin the crawl to the real app entry.
    entries: ["index.html"],
  },
  server: {
    port: vitePort,
    strictPort: true,
    host: host || "127.0.0.1",
    headers: { "Content-Security-Policy": windowPolicy },
    hmr: host ? { protocol: "ws", host, port: vitePort + 1 } : undefined,
    watch: {
      // Don't let the dev server full-reload the webview when a document opened
      // from inside the repo changes. `e2e/fixtures/**` holds sample workspaces
      // (guide.adoc, notes.md, …) opened by the app at runtime via Rust file
      // reads — they're data, not frontend modules, so watching them only causes
      // spurious reloads-to-home when you edit a doc there. (Prefer opening docs
      // OUTSIDE the repo in dev.) `target/` is build output.
      // `paraglide/` is GENERATED i18n output, rewritten in bulk by the
      // lefthook typecheck (git commits) while dev runs. The triggered page
      // reload races the write and the module graph caches a half-written
      // runtime.js ("does not provide an export named 'baseLocale'") that only
      // a dev-server restart evicts — so don't watch it; after regenerating
      // i18n on purpose, reload the app manually (Ctrl+R).
      ignored: ["**/src-tauri/**", "**/e2e/**", "**/target/**", "**/src/paraglide/**"],
    },
  },
  build: {
    outDir: "dist",
    target: "esnext",
  },
});
