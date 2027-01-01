// MRK-274: the plan of the assistant goes to `.markdraw/plans` of the open folder, and
// never through a link to another place. The replies come from the scripted mock.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const TMP_BASE = join(fileURLToPath(new URL(".", import.meta.url)), "../../../.tmp/plan-in-the-folder");

const test = base.extend<{ place: { open: string; outside: string } }>({
  place: async ({ app, screen, tauri }, use) => {
    mkdirSync(TMP_BASE, { recursive: true });
    const root = mkdtempSync(join(TMP_BASE, "run-"));
    const [open, outside] = [join(root, "open"), join(root, "outside")];
    for (const folder of [open, outside]) mkdirSync(folder);
    writeFileSync(join(open, "notes.md"), "# Notes\n");
    try {
      await app.clearState();
      await tauri.evalJs(
        `const __dev = window.__DEV__; if (!__dev || typeof __dev.openFolder !== 'function') throw new Error('__DEV__.openFolder not exposed'); await __dev.openFolder(${JSON.stringify(open)}); 'opened'`,
      );
      await expect(screen.getByText("notes.md")).toBeVisible();
      await use({ open, outside });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
});

async function askForAPlan(screen: Screen, tauri: Tauri, task = "plan the work"): Promise<void> {
  await tauri.evalJs(`(() => { document.querySelector('.ai-composer-bar .ai-mp-trigger').click(); return "opened"; })()`);
  await expect.poll(() => tauri.evalJs(
    `(() => { const row = [...document.querySelectorAll('.ai-mp-popover-compact .ai-mp-row')].find((el) => el.textContent.trim() === "Plan"); row?.click(); return String(!!row); })()`,
  )).toBe("true");
  const composer = screen.getByPlaceholder(/ask about|ask anything/i);
  await composer.fill(task);
  await composer.press("Enter");
}

describe("MRK-274 the plan stays in the open folder", () => {
  test("ai-plan-mode: a plan is a file of the open folder", { platforms: ["tauri"] }, async ({ screen, tauri, place }) => {
    await askForAPlan(screen, tauri);
    const plans = join(place.open, ".markdraw/plans");
    await expect.poll(() => (existsSync(plans) ? readdirSync(plans).length : 0), { timeout: 20_000 }).toBe(1);
    await expect.poll(() => readFileSync(join(plans, readdirSync(plans)[0]!), "utf8").length).toBeGreaterThan(0);
  });

  for (const [what, marker, says] of [
    ["failed (MRK-424)", "#mock-error", "Response failed."],
    ["was cut by the size limit (MRK-426)", "#mock-cut", "The response reached the size limit of the model and was cut."],
  ] as const) test(`ai-plan-mode: a reply that ${what} is no plan, and the next whole one is`, { platforms: ["tauri"] }, async ({ screen, tauri, place }) => {
    const plans = join(place.open, ".markdraw/plans");
    const saved = () => (existsSync(plans) ? readdirSync(plans) : []);
    await askForAPlan(screen, tauri, `plan the work ${marker}`);
    await expect(screen.getByText(says)).toBeVisible();
    const composer = screen.getByPlaceholder(/ask about|ask anything/i);
    await composer.fill("plan the other work");
    await composer.press("Enter");
    await expect.poll(() => saved().length, { timeout: 20_000 }).toBe(1);
    expect(readFileSync(join(plans, saved()[0]!), "utf8")).toContain("plan the other work");
  });

  test("ai-plan-mode: a link in the place of the folder gets no plan, and the app says it", { platforms: ["tauri"] }, async ({ screen, tauri, place }) => {
    symlinkSync(place.outside, join(place.open, ".markdraw"));
    await askForAPlan(screen, tauri);
    await expect(screen.getByText("That folder leads outside this workspace. The plan is still in the chat.")).toBeVisible();
    expect(readdirSync(place.outside)).toEqual([]);
  });
});
