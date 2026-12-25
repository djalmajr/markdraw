import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "./explore.mjs";
import { JOURNEY_ENV, ROOT, readJourney } from "./journey.mjs";
import { charterOf } from "./prompts.mjs";

/**
 * The real once.mjs under the real `coverage.mjs run` and `record`, in a small
 * project of its own. Only `e2e explore` is fake: it runs functions of the app,
 * counted by the instrumenter of the page, and writes the report.
 */
const APP = "apps/desktop/src/app.ts";
const SOURCE = `export function boot() { return "ready"; }
export function openPanel() { return "panel"; }
export const buttons = {
  close: () => { closed("panel"); },
};
function closed(what) { return what; }
export const table = {
${Array.from({ length: 14 }, (_, i) => `  row${i}: "value ${i}",`).join("\n")}
};
`;
const FAKE = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countProduct } from ${JSON.stringify(join(ROOT, "tools/coverage/product.mjs"))};
const { does, ended, exit, errors = [], uses = ["ai_read_config"] } = JSON.parse(process.env.FAKE_RUN);
const dir = process.env.COVERAGE_DIR;
const app = join(process.cwd(), ${JSON.stringify(APP)});
const { code } = await countProduct().transform(${JSON.stringify(SOURCE)}, join(${JSON.stringify(ROOT)}, ${JSON.stringify(APP)}));
writeFileSync(join(dir, "counted.mjs"), code);
const page = await import(join(dir, "counted.mjs"));
page.boot();
if (does.includes("open")) page.openPanel();
if (does.includes("close")) page.buttons.close();
const [data] = Object.values(globalThis.__coverage__);
writeFileSync(join(dir, "page-1.json"), JSON.stringify({ [app]: { ...data, path: app } }));
for (const id of uses) appendFileSync(join(dir, "surface-page-1.jsonl"), JSON.stringify({ surface: "command", id, outcome: "ok" }) + "\\n");
writeFileSync("seen.json", JSON.stringify({ args: process.argv.slice(2), journey: process.env.${JOURNEY_ENV} }));
mkdirSync(".e2e/explore", { recursive: true });
if (ended) writeFileSync(".e2e/explore/report.json", JSON.stringify({ run: { explore: { ended, findings: [] }, errors } }));
process.exit(exit);
`;
const CONFIG = {
  version: 1,
  roots: { app: { path: "." } },
  platforms: { app: { title: "app", format: "istanbul", files: ["apps/desktop/src/**/*.ts"] } },
  surfaces: { command: { title: "commands", list: { command: ["node", "commands.mjs"] }, outcomes: ["ok", "error"], files: ["apps/desktop/src/**/*.ts"] } },
  sources: { explore: { title: "exploration", manual: "by hand", inputs: [{ platform: "app", files: "page-*.json" }], surfaces: ["command"], machine: "any", built: false } },
  journeys: { path: "docs/ux/flows", personas: "docs/ux/personas" },
};
const STEPS = `steps:\n  - 1 ${APP}#openPanel\n  - 2 ${APP}#closed("panel");\n`;

// Each case starts several processes, on a machine that can be busy.
setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(header = STEPS, rest = "3. Variar.\n4. Sair."): string {
  mkdirSync(join(ROOT, ".tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, ".tmp", "explore-test-"));
  roots.push(root);
  const files: Record<string, string> = {
    [APP]: SOURCE,
    "fake.mjs": FAKE,
    "other/a.ts": "export function x() {}\n",
    "commands.mjs": 'console.log(JSON.stringify(["ai_read_config", "ai_http_stream", "cli_chat_stream", "cli_probe_subscription", "ai_set_api_key"]))',
    "package.json": JSON.stringify({ scripts: { "e2e:explore": "node fake.mjs explore --max-steps 20" } }),
    "coverage.config.json": JSON.stringify(CONFIG),
    "docs/ux/personas/rushed.md": "---\nid: rushed\n---\n",
    "docs/ux/flows/a/a-journey.md": `---\nid: a-journey\nname: Uma\npersona: rushed\nfiles:\n  - ${APP}\n${header}---\n\n## Objetivo\nAbrir; $(touch pwned) "x" \`touch pwned\`\n\n## Passos\n1. Abrir.\n2. Fechar.\n${rest}\n`,
    ".gitignore": "/.coverage-runs\n/.e2e\n/seen.json\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env: cleanEnv(), stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "test");
  return root;
}

/** Without what a hook of Git, or a measured run of this repository, would leave. */
function cleanEnv(more: Record<string, string> = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !["COVERAGE_DIR", "BUN_OPTIONS", JOURNEY_ENV].includes(key)));
  return { ...env, ...more };
}

interface FakeRun {
  does: string[];
  ended?: string;
  exit: number;
  errors?: string[];
  uses?: string[];
}

function explore(root: string, run: FakeRun) {
  const tool = join(ROOT, "tools/coverage/coverage.mjs");
  const once = `const { runOnce } = await import(${JSON.stringify(join(ROOT, "tools/explore/once.mjs"))}); process.exitCode = await runOnce("a-journey", { root: process.cwd() });`;
  const node = (...args: string[]) => spawnSync("node", args, { cwd: root, encoding: "utf8", env: cleanEnv({ FAKE_RUN: JSON.stringify(run) }) });
  const ran = node(tool, "run", "--only", "explore", "--journey", "a-journey", "--persona", "rushed", "--", "node", "--input-type=module", "-e", once);
  const recorded = node(tool, "record", "--journey", "a-journey", "--persona", "rushed");
  const file = join(root, "coverage-records/journeys/a-journey.json");
  const entry = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).explorations[0] : null;
  return { output: ran.stdout + ran.stderr, recorded: recorded.stdout + recorded.stderr, ended: entry?.ended as string | undefined, status: entry?.runs[0].status as number | undefined };
}

describe("an exploration, run and recorded", () => {
  test("finished, when the explorer finished and every step happened", () => {
    const { output, ended, status } = explore(project(), { does: ["open", "close"], ended: "finished", exit: 0 });
    expect(output).toContain("the exploration finished, and the steps with a proof happened; not checked: 3, 4");
    expect([ended, status]).toEqual(["finished", 0]);
  });

  test("a step left out is not one that was not checked", () => {
    const { output } = explore(project(`${STEPS}skip:\n  - 3 it is a dialog of the system\n`), { does: ["open", "close"], ended: "finished", exit: 0 });
    expect(output).toContain("not checked: 4\n");
  });

  test("finished with findings is finished: the exit 1 was for them", () => {
    const { ended, status } = explore(project(), { does: ["open", "close"], ended: "finished", exit: 1 });
    expect([ended, status]).toEqual(["finished", 0]);
  });

  test.each([
    ["the function", ["close"], `step 1: ${APP}#openPanel`, `step 2: ${APP}`],
    ["the code", ["open"], `step 2: ${APP}#closed("panel");`, `step 1: ${APP}`],
  ])("partial, with the step that is missing, though the explorer said finished: %s", (_what, does, missing, happened) => {
    const root = project();
    const { output, ended, status } = explore(root, { does, ended: "finished", exit: 0 });
    expect(output).toContain("the run is partial, 1 of 2 proofs of its steps are missing:");
    expect(output).toContain(`did not happen: ${missing}`);
    expect(output).not.toContain(happened);
    expect([ended, status]).toEqual(["partial", 3]);
  });

  const VARIATIONS = "3. **Variação:** de novo.\n4. Variações: outras.";
  test.each([1, 0])("finished, when every step happened and the explorer went on with variations until the step limit (exit %i)", (exit) => {
    const { output, ended, status } = explore(project(STEPS, VARIATIONS), { does: ["open", "close"], ended: "step-limit", exit });
    expect(output).toContain("the exploration reached its step limit, and the steps with a proof happened; not checked: 3, 4");
    expect([ended, status]).toEqual(["finished", 0]);
  });

  test("partial at the step limit, while a step that is not a variation has no proof", () => {
    const { output, ended, status } = explore(project(STEPS, "3. Alternar.\n4. Variação: outra."), { does: ["open", "close"], ended: "step-limit", exit: 0 });
    expect(output).toContain("nothing says that these steps happened: 3\n");
    expect([ended, status]).toEqual(["partial", 1]);
  });

  test("partial at the step limit, when the journey has no proof of its steps", () => {
    const { ended, status } = explore(project("", VARIATIONS), { does: ["open", "close"], ended: "step-limit", exit: 0 });
    expect([ended, status]).toEqual(["partial", 1]);
  });

  test("a journey that names no step ends as the explorer says", () => {
    const { output, ended } = explore(project(""), { does: [], ended: "finished", exit: 0 });
    expect(output).toContain("its steps are not checked: the journey names none in its header");
    expect(ended).toBe("finished");
  });

  test.each([
    ["reached the step limit without a step of the journey", { does: ["open"], ended: "step-limit", exit: 1 }, 1],
    ["reached the step limit with an error", { does: ["open", "close"], ended: "step-limit", errors: ["x"], exit: 1 }, 1],
    ["ran out of time", { does: ["open", "close"], ended: "time", exit: 0 }, 1],
    ["was stuck", { does: ["open", "close"], ended: "stuck", exit: 0 }, 1],
    ["was aborted", { does: ["open", "close"], ended: "aborted", exit: 0 }, 1],
    ["had an error", { does: ["open", "close"], ended: "finished", errors: ["x"], exit: 0 }, 1],
    ["left no report", { does: ["open", "close"], exit: 0 }, 1],
    ["failed", { does: ["open", "close"], ended: "finished", exit: 5 }, 5],
  ] as [string, FakeRun, number][])("partial, when the explorer %s", (_what, run, code) => {
    const { ended, status } = explore(project(STEPS, VARIATIONS), run);
    expect([ended, status]).toEqual(["partial", code]);
  });

  test("the report of an older run does not count", () => {
    const root = project();
    mkdirSync(join(root, ".e2e/explore"), { recursive: true });
    writeFileSync(join(root, ".e2e/explore/report.json"), '{"run":{"explore":{"ended":"finished"},"errors":[]}}');
    expect(explore(root, { does: ["open", "close"], exit: 1 }).ended).toBe("partial");
  });

  test.each(["ai_http_stream", "cli_chat_stream", "cli_probe_subscription", "ai_set_api_key"])("partial, and said aloud, when the app used %s", (command) => {
    const { output, ended, status } = explore(project(), { does: ["open", "close"], ended: "finished", exit: 0, uses: ["ai_read_config", command] });
    expect(output).toContain(`STOP: the run used ${command}`);
    expect([ended, status]).toEqual(["partial", 4]);
  });

  test("the explorer gets the journey, and the goal as one argument that no shell read", () => {
    const root = project();
    explore(root, { does: [], ended: "finished", exit: 0 });
    const seen = JSON.parse(readFileSync(join(root, "seen.json"), "utf8"));
    const charter = charterOf(readJourney("a-journey", root));
    expect(charter).toContain('$(touch pwned) "x"');
    expect(seen).toEqual({ args: ["explore", "--max-steps", "20", charter], journey: "a-journey" });
    expect(existsSync(join(root, "pwned"))).toBe(false);
  });

  test.each([
    ["is blocked", 'blocked: "it needs a key"\n', "a-journey cannot be explored: it needs a key"],
    ["names no code of the app", `steps:\n  - 1 ${APP}#gone\n`, "must be one function of the file, and there are 0"],
    ["names code that is there twice", `steps:\n  - 1 ${APP}#"panel"\n`, "must be in the file once, and is there 2 times"],
    ["names code that only a long statement holds", `steps:\n  - 1 ${APP}#row7: "value 7"\n`, "is not in a statement of its own"],
    ["names a file that is not there", "steps:\n  - 1 apps/desktop/src/gone.ts#x\n", "is in a file that does not exist"],
    ["names a file with no counters", "steps:\n  - 1 other/a.ts#x\n", "is in a file that is not measured"],
  ])("nothing starts when the journey %s", (_what, header, says) => {
    const root = project(header);
    const { output } = explore(root, { does: ["open", "close"], ended: "finished", exit: 0 });
    expect(output).toContain(says);
    expect(existsSync(join(root, "seen.json"))).toBe(false);
  });
});

describe("explore.mjs", () => {
  async function run(...argv: string[]) {
    const lines: string[] = [];
    const exit = await main(argv, { say: (line: string) => lines.push(line) });
    return { exit, said: lines.join("\n") };
  }

  test("refuses by name the journeys that no exploration can walk", async () => {
    const { exit, said } = await run("--check", "reopen-recent-folder", "export-pdf", "open-folder-first-run", "settings-connect-provider", "mcp-external-client-approval", "nope");
    expect(exit).toBe(2);
    expect(said.split("\n")).toEqual([
      "refused: export-pdf cannot be explored: it needs the save dialog of the system",
      "refused: open-folder-first-run cannot be explored: it needs the folder dialog of the system",
      "refused: settings-connect-provider cannot be explored: it needs the key of a real provider",
      "refused: mcp-external-client-approval cannot be explored: no MCP tool asks for an approval yet, so the request never shows",
      "refused: there is no journey nope in docs/ux/flows",
    ]);
  });

  test("--check starts nothing, and accepts the others", async () => {
    expect(await run("--check", "reopen-recent-folder", "ai-send-and-reply")).toEqual({ exit: 0, said: "" });
  });

  test("a refused journey is not started", async () => {
    expect(await run("export-pdf")).toEqual({ exit: 2, said: "refused: export-pdf cannot be explored: it needs the save dialog of the system" });
  });

  test("takes one journey, and only an id", async () => {
    for (const argv of [[], ["--check"], ["a", "b"]]) expect((await run(...argv)).said).toStartWith("usage:");
  });
});
