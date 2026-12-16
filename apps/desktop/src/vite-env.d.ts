/// <reference types="vite/client" />

// Ambient declarations for the desktop app's Vite globals. `vite/client`
// brings the standard `import.meta.env` keys (DEV, PROD, MODE, VITE_*);
// this file adds the build-time constants the app itself injects.

interface ImportMetaEnv {
  /** Short SHA of the git commit being built, injected by vite.config.ts
   *  (`define`) at build time. Absent when the build tree had no git metadata
   *  (source archive, git missing) — the About surfaces hide the commit row
   *  then (MRK-89). Read in app.tsx (aboutCommit) and, via the same key, in
   *  packages/ui's settings About section. */
  readonly __MARKDRAW_BUILD_COMMIT__?: string;
}