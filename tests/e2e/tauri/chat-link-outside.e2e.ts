// MRK-342: a link of a reply that leaves the open folder asks before it opens.
// Only the real app has the disk that decides where a link leads, and the layout
// that shows the whole path. Unit proof: apps/desktop/src-tauri/src/reply_link.rs
// and packages/ui/src/components/desktop-reply-link.vtest.tsx.
import { cpSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test as baseTest } from "e2e";
import type { Screen, TestAPI, TestFixtures, WorkerFixtures } from "e2e";
import type { TauriFixtures } from "e2e-tauri";
import { settled } from "./support/settled.ts";

type TauriTestFixtures = TestFixtures & TauriFixtures;
type Tauri = TauriFixtures["tauri"];
const base = baseTest as unknown as TestAPI<TauriTestFixtures, WorkerFixtures>;

const PROJECT_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const SAMPLE = join(PROJECT_ROOT, "apps/desktop/e2e/fixtures/sample-workspace");
/** Longer than the question is wide, and than half of the window is high. */
const LONG = Array.from({ length: 12 }, (_, i) => `${i}-${"long-name-".repeat(15)}`);

interface Places {
  vault: string;
  outside: string;
}
const test = base.extend<{ places: Places }>({
  places: async ({ app, screen, tauri }, use) => {
    const parent = join(PROJECT_ROOT, ".tmp", "e2e", `reply-link-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    try {
      cpSync(SAMPLE, join(parent, "vault"), { recursive: true });
      mkdirSync(join(parent, "outside", "more"), { recursive: true });
      writeFileSync(join(parent, "outside", "plan.md"), "# The plan outside\n");
      writeFileSync(join(parent, "outside", "more", "deep.md"), "# Deep\n");
      symlinkSync(join(parent, "outside", "plan.md"), join(parent, "vault", "by-link.md"));
      const places = { vault: join(realpathSync(parent), "vault"), outside: join(realpathSync(parent), "outside") };
      await app.clearState();
      await tauri.evalJs(
        `(async () => { await window.__DEV__.openFolder(${JSON.stringify(places.vault)}); return 'opened'; })()`,
      );
      await expect(screen.getByRole("navigation").getByText("notes.md")).toBeVisible();
      await use(places);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
});

/** The mock answers with the name of the tool that it did not find: a link. */
async function replyWithLinks(screen: Screen, links: string[]): Promise<void> {
  const field = screen.getByPlaceholder(/ask about|ask anything/i);
  await field.fill(links.map((link, i) => `#mock-tool [link-${i}](${link}) {}`).join("\n"));
  await field.press("Enter");
  await expect(screen.getByRole("link", `link-${links.length - 1}`)).toBeVisible();
  await expect(screen.getByRole("button", "Send")).toBeVisible();
}

/** What the person sees outside the question. */
async function seen(tauri: Tauri) {
  return JSON.parse(
    String(
      await tauri.evalJs(`(() => {
        const texts = (selector) => Array.from(document.querySelectorAll(selector), (el) => el.textContent.trim());
        return JSON.stringify({ tabs: texts('.tab-bar-item-name'), folders: texts('.workspace-root-name') });
      })()`),
    ),
  ) as { tabs: string[]; folders: string[] };
}
const focused = async (tauri: Tauri) =>
  String(await tauri.evalJs(`(() => document.activeElement.textContent.trim())()`));

describe("MRK-342 a link of a reply that leaves the open folder", () => {
  test(
    "ai-send-and-reply: inside opens at once; outside asks, Cancel and Escape change nothing, Open opens that file",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      await replyWithLinks(screen, ["../outside/plan.md", "by-link.md", "../outside/none.md", "guide.adoc:3"]);
      const question = screen.getByRole("alertdialog");
      const before = await settled(() => seen(tauri));

      // By `..`, and by a link in the disk: the real path, whole.
      for (const link of ["link-0", "link-1"]) {
        await screen.getByRole("link", link).tap();
        await expect(question.getByText("Open a file outside your folders?")).toBeVisible();
        await expect(question.getByText(join(places.outside, "plan.md"), { exact: false })).toBeVisible();
        expect(await focused(tauri)).toBe("Cancel");
        await question.getByRole("button", "Cancel").tap();
        await expect(question).toBeHidden();
      }
      await screen.getByRole("link", "link-0").press("Enter");
      await expect(question).toBeVisible();
      await tauri.press("Escape");
      await expect(question).toBeHidden();
      expect(await settled(() => seen(tauri))).toEqual(before);

      // Nothing there: the same question, and only then the answer.
      await screen.getByRole("link", "link-2").tap();
      await expect(question.getByText(join(places.outside, "none.md"), { exact: false })).toBeVisible();
      await question.getByRole("button", "Open").tap();
      await expect(screen.getByText("File not found")).toBeVisible();

      await screen.getByRole("link", "link-0").tap();
      await question.getByRole("button", "Open").tap();
      await expect(screen.getByRole("heading", "The plan outside")).toBeVisible();
      expect((await settled(() => seen(tauri))).folders).toEqual(before.folders);

      await screen.getByRole("link", "link-3").tap();
      await expect.poll(async () => (await seen(tauri)).tabs.join()).toContain("guide.adoc");
      await expect(question).toHaveCount(0);
    },
  );

  test(
    "ai-send-and-reply: a folder outside joins the open ones only after Open, and a long path is read whole",
    { platforms: ["tauri"] },
    async ({ screen, tauri, places }) => {
      await replyWithLinks(screen, ["../outside/more", `../outside/${LONG.join("/")}/end.md`]);
      const question = screen.getByRole("alertdialog");
      const { folders } = await seen(tauri);

      await screen.getByRole("link", "link-0").tap();
      await expect(question.getByText("Open a folder outside your folders?")).toBeVisible();
      await expect(question.getByText(/It joins your open folders, and the assistant can then read everything in it\./)).toBeVisible();
      await question.getByRole("button", "Cancel").tap();
      await expect(question).toBeHidden();
      expect((await settled(() => seen(tauri))).folders).toEqual(folders);
      await screen.getByRole("link", "link-0").tap();
      await question.getByRole("button", "Open").tap();
      await expect.poll(async () => (await seen(tauri)).folders).toEqual([...folders, "more"]);

      await screen.getByRole("link", "link-1").tap();
      await expect(question).toBeVisible();
      const layout = JSON.parse(
        String(
          await tauri.evalJs(`(() => {
            const box = document.querySelector('[role="alertdialog"]');
            const text = box.querySelector('p');
            const inWindow = (el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; };
            return JSON.stringify({
              whole: text.textContent.includes(${JSON.stringify(`${LONG.join("/")}/end.md`)}),
              cutAtTheSide: text.scrollWidth > text.clientWidth,
              scrolls: text.scrollHeight > text.clientHeight,
              fromTheStart: text.scrollTop === 0,
              inWindow: [box, ...box.querySelectorAll('button')].every(inWindow),
            });
          })()`),
        ),
      ) as Record<string, boolean>;
      expect(layout).toEqual({ whole: true, cutAtTheSide: false, scrolls: true, fromTheStart: true, inWindow: true });
      await question.getByRole("button", "Cancel").tap();
      void places;
    },
  );
});
