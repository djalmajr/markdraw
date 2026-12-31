// MRK-408: a folder with tens of thousands of files in it does not hold the window.
// Each action is done three times and the best one counts: a busy machine makes one of
// them slow, and a defect makes all of them slow.
//
// The limits are of the page in development, which this suite runs: it draws a row about
// four times slower than the page of the app. Measured on 2026-12-31, the best of three, to
// open 2,500 files: 126 ms here, and 25 ms with the page of production. The limit of the
// card, 100 ms, is of that one. Here each limit is two or three times what was measured.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { markdrawApp } from "./support/markdraw-app.ts";
import { openFolder, type Tauri } from "./support/tree.ts";

const base = baseTest as unknown as TestAPI<TestFixtures & TauriFixtures, WorkerFixtures>;
const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const TMP_BASE = join(PROJECT_ROOT, ".tmp", "large-folders-limits");
const TEXT = "Some words of a document, with a [link](../README.md) and **bold** text.\n\n## Section\n\n".repeat(90);

function files(folder: string, count: number, ext: string, text = ""): void {
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(folder, `f${i}.${ext}`), text);
}

const test = base.extend<{ root: string }>({
  root: async ({ app, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "ws-"));
    try {
      // What the person sees is small. The tool's own folder and the packages are not.
      writeFileSync(join(root, ".gitignore"), "node_modules/\n");
      for (let r = 0; r < 12; r++) for (let d = 0; d < 8; d++) files(join(root, `repo-${r}`, "src", `mod-${d}`), 8, "ts");
      for (let p = 0; p < 900; p++) {
        files(join(root, ".tool", `work-${p}`, "src"), 24, "ts");
        files(join(root, ".tool", `work-${p}`, "notes"), 5, "md", TEXT);
      }
      files(join(root, "node_modules", "pkg", "dist"), 6_000, "js");
      files(join(root, "many"), 2_500, "md", "# One\n");
      files(join(root, "some"), 50, "md", "# One\n");
      await app.clearState();
      await openFolder(tauri, root);
      await expect.poll(() => tauri.evalJs(`String(document.querySelector('nav.file-tree .tree-item[data-path="many"]') !== null)`)).toBe("true");
      await use(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Does `action` in the page, waits for `done`, and gives the longest time in which the
 *  window drew nothing, up to one second after it. */
async function longestStop(tauri: Tauri, action: string, done: string): Promise<number> {
  await tauri.evalJs(`(() => {
    const seen = window.__limit = { over: false, longest: 0 };
    let last = performance.now(); let end = 0;
    const row = (path) => document.querySelector('nav.file-tree .tree-item[data-path="' + path + '"]');
    const frame = () => {
      const now = performance.now(); seen.longest = Math.max(seen.longest, now - last); last = now;
      if (!end && (${done})) end = now + 1000;
      if (end && now > end) seen.over = true; else requestAnimationFrame(frame);
    };
    requestAnimationFrame(() => { last = performance.now(); ${action}; requestAnimationFrame(frame); });
  })()`);
  await expect.poll(() => tauri.evalJs("String(window.__limit.over)"), { timeout: 20_000 }).toBe("true");
  return Math.round(Number(await tauri.evalJs("String(window.__limit.longest)")));
}

/** The memory of the page of the app under test, in MB. The app is the process that
 *  listens on the port of this run: another one of the same folder can be open. */
function pageMemory(): number {
  const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  const port = `:${markdrawApp.bridgePort.toString(16).toUpperCase().padStart(4, "0")}`;
  const listening = read("/proc/net/tcp").split("\n").map((line) => line.trim().split(/\s+/))
    .filter((part) => part[1]?.endsWith(port) && part[3] === "0A").map((part) => `socket:[${part[9]}]`);
  const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  const app = pids.find((pid) => {
    try { return readdirSync(`/proc/${pid}/fd`).some((fd) => listening.includes(readlinkSync(`/proc/${pid}/fd/${fd}`))); } catch { return false; /* of another person, or gone */ }
  });
  const pages = pids.map((pid) => read(`/proc/${pid}/status`))
    .filter((text) => app !== undefined && /^PPid:\s+(\d+)/m.exec(text)?.[1] === app && /^Name:\s+WebKitWeb/m.test(text));
  return Math.round(Math.max(0, ...pages.map((text) => Number(/^VmRSS:\s+(\d+)/m.exec(text)?.[1] ?? 0) / 1024)));
}

const press = (path: string) => `row(${JSON.stringify(path)}).querySelector(".tree-chevron").click()`;
const isOpen = (path: string, open: boolean) => `row(${JSON.stringify(path)})?.getAttribute("aria-expanded") === "${open}"`;

describe("open-file-from-tree: a very large folder does not hold the window", () => {
  test(
    "open-file-from-tree: a folder opens and closes, and an option changes, within their limits",
    { platforms: ["tauri"], timeout: 180_000 },
    async ({ root: _root, screen, tauri }) => {
      const best: Record<string, number> = {};
      const keep = (name: string, ms: number) => { best[name] = Math.min(best[name] ?? Infinity, ms); };
      for (let i = 0; i < 3; i++) {
        keep("open 50 files", await longestStop(tauri, press("some"), isOpen("some", true)));
        await longestStop(tauri, press("some"), isOpen("some", false));
        keep("open 2,500 files", await longestStop(tauri, press("many"), isOpen("many", true)));
        keep("close them", await longestStop(tauri, press("many"), isOpen("many", false)));
        for (const on of [false, true]) {
          await screen.getByRole("button", "Tree options").tap();
          await expect(screen.getByRole("menuitemcheckbox", "Respect .gitignore")).toBeVisible();
          keep("change an option", await longestStop(
            tauri,
            `[...document.querySelectorAll("[role=menuitemcheckbox]")].find((item) => item.textContent.includes("Respect .gitignore")).click()`,
            `Boolean(row("node_modules")) === ${!on}`,
          ));
          await tauri.press("Escape");
        }
      }
      const memory = process.platform === "linux" ? pageMemory() : 0;
      console.log(`limits: ${JSON.stringify({ ...best, "page MB": memory })}`);
      expect(best["open 2,500 files"]).toBeLessThan(300);
      // Only the rows near the screen are drawn: the size of the folder does not count.
      expect(best["open 2,500 files"]).toBeLessThan(best["open 50 files"]! * 2.5);
      expect(best["close them"]).toBeLessThan(150);
      expect(best["change an option"]).toBeLessThan(250);
      if (process.platform === "linux") {
        expect(memory).toBeGreaterThan(50); // the page was found
        expect(memory).toBeLessThan(1024);
      }
    },
  );
});
