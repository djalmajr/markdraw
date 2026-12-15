// Vite config for the tear component build (build: "vite" in the tear test).
// Mirrors apps/desktop/vite.config.ts where the panel is concerned: solid,
// tailwind (the ui styles/index.css entry) and lucide icons via ~icons.
// Kept in this package (packages/ui-races) so the tear build is
// self-contained and never touches the desktop app's own config or the
// @markdraw/ui package.json.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import Icons from "unplugin-icons/vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    solid(),
    tailwindcss(),
    Icons({ compiler: "solid", autoInstall: false }),
  ],
  resolve: {
    conditions: ["development", "browser"],
  },
  optimizeDeps: {
    exclude: ["@ui-sdk/core"],
  },
});
