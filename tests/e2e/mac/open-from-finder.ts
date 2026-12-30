// MRK-307, on a real Mac: a file that the Finder opens shows up, also when that is what
// starts the app. `open -a` sends the same event as a double click there.
//
//   bun tests/e2e/mac/open-from-finder.ts <app bundle>
//
// <app bundle> is a debug build with `tauri.e2e.conf.json`: the bridge exists only in
// debug builds. It ends every program called `markdraw`, so it runs only on GitHub.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectBridge, type Bridge } from "../../../apps/desktop/e2e/bridge.ts";
import { PORT, READY_MS, until } from "../session-end/app.ts";

const bundle = resolve(process.argv[2] ?? "");
if (process.platform !== "darwin" || process.env.CI !== "true") throw new Error("This check is only for a Mac of GitHub.");

mkdirSync(".tmp/mac-quit", { recursive: true });
const root = mkdtempSync(resolve(".tmp/mac-quit/finder-"));
let files = 0;
/** A file with a name and a word that no other one has. */
function made(extension = "md") {
  files += 1;
  const word = `word${files}of${Date.now()}`;
  const path = join(root, `finder-${files}.${extension}`);
  writeFileSync(path, extension === "html" ? `<!doctype html><title>${word}</title><p>${word}</p>` : `# ${word}\n`);
  return { path, word, name: `finder-${files}.${extension}` };
}
type Made = ReturnType<typeof made>;

const pids = () => new TextDecoder().decode(Bun.spawnSync(["pgrep", "-x", "markdraw"]).stdout).split("\n").filter(Boolean).map(Number);

async function open(...paths: string[]): Promise<void> {
  const env = { TAURI_MCP_BRIDGE_PORT: PORT, MARKDRAW_BACKGROUND: 0, MARKDRAW_KEYRING_SERVICE: "app.markdraw-e2e", MARKDRAW_KEYRING_STORE: "memory" };
  const child = Bun.spawn(["open", "-a", bundle, ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]), ...paths], { stderr: "pipe" });
  if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
}

/** The tab of the file is there. A document also shows its text; a page is in a frame. */
async function shows(bridge: Bridge, { name, word }: Made): Promise<void> {
  const what = name.endsWith(".html")
    ? "[...document.querySelectorAll('iframe')].some((el) => el.getClientRects().length > 0)"
    : `document.body.innerText.includes(${JSON.stringify(word)})`;
  await until(`${name} on the screen`, 15_000, () => bridge.evalJs(`document.querySelector('[data-tab-id$="::${name}"]') !== null && ${what}`));
}

async function withApp(first: Made[], then?: (bridge: Bridge) => Promise<void>): Promise<string> {
  if (pids().length > 0) throw new Error("the app runs already: this proves nothing");
  const start = Date.now();
  await open(...first.map(({ path }) => path));
  let bridge: Bridge | undefined;
  try {
    bridge = await until("the bridge", READY_MS, () => connectBridge({ port: PORT, handshakeTimeoutMs: 5_000 }));
    // The last one is in front; the tabs of the others are there too.
    await shows(bridge, first.at(-1)!);
    for (const { name } of first) await until(`the tab of ${name}`, 5_000, () => bridge!.evalJs(`document.querySelector('[data-tab-id$="::${name}"]') !== null`));
    await then?.(bridge);
    return `after ${Date.now() - start} ms`;
  } catch (error) {
    const seen = await bridge?.evalJs("JSON.stringify([[...document.querySelectorAll('[data-tab-id]')].map((el) => el.dataset.tabId), document.body.innerText.slice(0, 300)])").catch(String);
    throw new Error(`${(error as Error).message}; the app has ${seen}`);
  } finally {
    try { bridge?.close(); } catch { /* it ended first */ }
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    await until("the end of the app", 10_000, () => pids().length === 0);
  }
}

const cases: Record<string, () => Promise<string>> = {
  ...Object.fromEntries(Array.from({ length: 6 }, (_, at) => [`starts-the-app-${at + 1}`, () => withApp([made()])])),
  "starts-the-app-with-two": () => withApp([made(), made()]),
  "starts-the-app-with-a-page": () => withApp([made("html")]),
  "app-is-open": () => withApp([made()], async (bridge) => {
    for (const file of [made(), made("html")]) {
      await open(file.path);
      await shows(bridge, file);
    }
  }),
};
let failures = 0;
for (const [name, run] of Object.entries(cases)) {
  try {
    console.log(`PASS ${name}: the file was on the screen ${await run()}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
  }
}
console.log(`${Object.keys(cases).length - failures} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
