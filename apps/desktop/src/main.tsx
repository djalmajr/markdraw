/* @refresh reload */
import { render } from "@solidjs/web";
import { App } from "./app.tsx";
import "@markdraw/ui/styles/index.css";
import { applyCodeTheme, getStoredCodeTheme } from "@markdraw/core/code-theme.ts";
import { applyFontPrefs, getStoredFontPrefs } from "@markdraw/core/font-prefs.ts";
import { isTopWindow } from "./lib/top-window.ts";
import { setChatStorage } from "@markdraw/core/ai-chat-sessions.ts";
import { createChatFileStorage, installChatFileStorage } from "./lib/chat-files.ts";

export type ThemeMode = "system" | "light" | "dark";

const STORAGE_KEY = "adoc-viewer-theme";

function getStoredTheme(): ThemeMode {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === "light" || stored === "dark" || stored === "system") return stored;
  return "system";
}

function applyTheme(mode: ThemeMode) {
  localStorage.setItem(STORAGE_KEY, mode);
  const isDark =
    mode === "dark" ||
    (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", isDark);
}

export { getStoredTheme, applyTheme, STORAGE_KEY };

if (!isTopWindow(window)) {
  console.warn("Markdraw: opened inside a frame, so nothing is drawn here.");
} else {
  applyTheme(getStoredTheme());
  applyCodeTheme(getStoredCodeTheme(), document.documentElement.classList.contains("dark"));
  applyFontPrefs(getStoredFontPrefs());

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (getStoredTheme() === "system") {
      applyTheme("system");
    }
  });

  // e2e-web mode only (Chromium + mocked Tauri IPC; see ../e2e-web/mock-ipc.ts).
  // Statically replaced by Vite in other modes, so production builds drop it.
  if (import.meta.env.MODE === "e2e-web") {
    await import("../e2e-web/mock-ipc.ts").then((m) => m.installE2eWebMock());
  }

  const root = document.getElementById("root");
  if (root) {
    // The chats are files: they are read before the first render, so the history
    // has what is on the disk. What cannot be read is told by `app.tsx`, once there
    // is a screen, and nothing that goes wrong here stops the render.
    const chatStorage = createChatFileStorage();
    installChatFileStorage(chatStorage);
    setChatStorage(chatStorage);
    await chatStorage.load().catch(() => {});
    render(() => <App />, root);
  }
}
