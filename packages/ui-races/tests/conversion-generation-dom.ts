/**
 * DOM globals for the conversion-generation tear test, registered before
 * `@markdraw/ui/composables/create-app-state.ts` (and the @markdraw/core
 * modules it imports) load: createAppState reads `document.documentElement`
 * and `window.matchMedia`, and the core preference modules read
 * `localStorage`.
 *
 * happy-dom is a devDependency of @markdraw/ui (the vtest suite runs under
 * it); this package must not add dependencies (its package.json is not
 * owned by this slice), so the module is resolved by relative path into
 * packages/ui/node_modules.
 *
 * Deliberately NOT copied: any timer (`setTimeout`, `setInterval`,
 * `requestAnimationFrame`, `queueMicrotask`) and `Date`/`Math.random`.
 * The test runs with `clock: "virtual"`, so tear owns the app's time and
 * randomness; copying happy-dom's own timer globals would shadow the
 * wrappers tear installs.
 */
import { Window } from "../../ui/node_modules/happy-dom/lib/index.js";

const win = new Window({ url: "http://localhost/", width: 1280, height: 800 });

const g = globalThis as Record<string, unknown>;
// DOM surface the app-state graph touches (document/body styles, code
// theme attribute, localStorage-backed preferences, the theme listener).
for (const key of [
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "matchMedia",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "HTMLElement",
  "HTMLStyleElement",
  "Element",
  "Node",
  "Event",
  "CustomEvent",
  "EventTarget",
  "DOMParser",
  "MutationObserver",
  "ResizeObserver",
  "CSS",
  "history",
  "screen",
] as const) {
  const value = (win as unknown as Record<string, unknown>)[key];
  if (value !== undefined) g[key] = value;
}
// The app reads window.matchMedia / window.addEventListener / window.innerWidth.
g["window"] = win;
// Window dimensions as plain globals (some modules read window.innerWidth
// directly off the global object in browsers' place).
Object.defineProperty(g, "innerWidth", { value: 1280, configurable: true });
Object.defineProperty(g, "innerHeight", { value: 800, configurable: true });

export {};