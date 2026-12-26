import { describe, expect, it } from "bun:test";
import { createProvider } from "./adapter.ts";
import type { FetchImpl } from "./engine.ts";
import { buildMcpTools } from "./mcp-tools.ts";
import type { ResolvedModel } from "./resolve-model.ts";
import { aroundSecrets } from "./secret-scrub.ts";
import { createSecretVault, mapStrings } from "./secret-vault.ts";
import type { AIProvider, AIStreamPart, AITool, ToolApprovalRequest } from "./types.ts";

/** Made up here, so that no key-shaped text is in the file. */
const KEY = ["sk", "madeUp00", "forTests11", "only22"].join("-");
const OTHER = ["ghp", "madeUp33forTests44only55x"].join("_");
const LINES = ["MIIfake0", "Bfake1Qq", "Zfake2Ww"].map((start) => start.repeat(8));
const PEM = [`-----BEGIN ${"PRIVATE"} KEY-----`, ...LINES, `-----END ${"PRIVATE"} KEY-----`].join("\n");
const MARKER = /\[secret-[a-z0-9]{8}-\d+\]/;

function model(): ResolvedModel {
  return {
    id: "p/m",
    modelId: "m",
    providerId: "p",
    provider: { kind: "openai-compatible", name: "p", options: { baseURL: "http://test.local/v1" }, models: { m: { name: "m" } } },
    model: { name: "m" },
  };
}

const answer = (message: Record<string, unknown>, finish = "stop") => ({
  id: "1", object: "chat.completion", created: 0, model: "m",
  choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const callOf = (name: string, args: unknown) =>
  answer({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

/** The real engine behind the gate; `bodies` are the requests that leave. */
function guarded(answers: ((bodies: string[]) => unknown)[]) {
  const bodies: string[] = [];
  const impl = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    bodies.push(String(init?.body));
    const input = (JSON.parse(String(init?.body)) as { input?: string[] }).input;
    const payload = String(url).endsWith("/embeddings")
      ? { data: input!.map((_, index) => ({ index, embedding: [1] })), usage: { prompt_tokens: 1 } }
      : answers[Math.min(bodies.length, answers.length) - 1]!(bodies);
    return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });
  };
  const vault = createSecretVault();
  const provider = vault.guard(createProvider("ai-sdk", model(), async () => "k", { fetch: impl as FetchImpl }));
  return { bodies, vault, provider };
}

async function collect(parts: AsyncIterable<AIStreamPart>): Promise<AIStreamPart[]> {
  const out: AIStreamPart[] = [];
  for await (const part of parts) out.push(part);
  return out;
}

const tool = (execute: AITool["execute"], more: Partial<AITool> = {}): AITool => ({
  name: "t", inputSchema: { type: "object", properties: {} }, execute, ...more,
});

describe("what leaves for a chat provider", () => {
  it("has no key: the system text, any role, and one marker for one key", async () => {
    const { bodies, provider } = guarded([() => answer({ content: "ok" })]);
    await collect(provider.chat(
      [
        { role: "system", content: `rule ${KEY}` },
        { role: "user", content: `old ${KEY}` },
        { role: "assistant", content: `said ${KEY}` },
        { role: "user", content: `new ${KEY} and ${OTHER}` },
      ],
      { system: `system ${KEY}` },
    ));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain(KEY);
    expect(bodies[0]).not.toContain(OTHER);
    const marker = MARKER.exec(bodies[0]!)![0];
    for (const word of ["system", "rule", "old", "said", "new"]) expect(bodies[0]).toContain(`${word} ${marker}`);
  });

  it("has no key in the result of an MCP server that the loop adds", async () => {
    const { bodies, provider } = guarded([() => callOf("srv__read", {}), () => answer({ content: "done" })]);
    const tools = await buildMcpTools({
      listTools: async () => [{ server: "srv", name: "read", description: `use ${KEY}`, inputSchema: { type: "object", properties: { a: { type: "string", description: OTHER } } } }],
      callTool: async () => ({ content: [{ type: "text", text: `found ${KEY}\n${PEM}` }], [OTHER]: 1 }),
    });
    const parts = await collect(provider.chat([{ role: "user", content: "go" }], { tools }));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatch(/found \[secret-/);
    for (const secret of [KEY, OTHER, ...LINES]) expect(bodies.join()).not.toContain(secret);
    // Nor in what the app keeps of the call.
    expect(JSON.stringify(parts)).not.toContain(KEY);
  });

  it("has no key in the message of a tool that failed", async () => {
    const { bodies, provider } = guarded([() => callOf("t", {}), () => answer({ content: "done" })]);
    const failing = tool(async () => { throw new Error(`refused ${KEY}`); });
    await collect(provider.chat([{ role: "user", content: "go" }], { tools: [failing] }));
    expect(bodies[1]).toMatch(/refused \[secret-/);
    expect(bodies[1]).not.toContain(KEY);
  });

  it("has no key in a one-shot request", async () => {
    const { bodies, provider } = guarded([() => answer({ content: "ok" })]);
    await provider.complete(`ask ${KEY}`, { system: `sys ${OTHER}` });
    expect(bodies[0]).toMatch(/ask \[secret-/);
    expect(bodies[0]).toMatch(/sys \[secret-/);
    expect(bodies[0]).not.toContain(KEY);
    expect(bodies[0]).not.toContain(OTHER);
  });

  it("a piece of a private key goes out as a marker also before the whole one", async () => {
    const { bodies, vault, provider } = guarded([() => answer({ content: "ok" })]);
    const early = `see ${LINES[1]}`;
    await collect(provider.chat([{ role: "user", content: early }, { role: "user", content: PEM }]));
    expect(bodies[0]).not.toContain(LINES[1]!);
    expect(vault.restore(vault.scrub(early))).toBe(early);
  });

  it("a text with no secret, and the data of an image, leave as they are", async () => {
    const seen: unknown[] = [];
    const vault = createSecretVault();
    const inner: AIProvider = {
      async *chat(messages, options) {
        seen.push(messages, options?.system, options?.tools?.[0]?.inputSchema, await options?.tools?.[0]?.execute({}));
        yield { type: "done" };
      },
      complete: async () => "",
      embed: async (text) => { seen.push(text); return []; },
      ignoresTools: true,
      keepsWholeHistory: true,
    };
    // A key-shaped run inside the data of an image is not text.
    const image = { content: [{ type: "image", mimeType: "image/png", data: ["AK", "IA0123456789ABCDEF"].join("") }], at: new Date(0) };
    const messages = [{ role: "user" as const, content: "# Título\r\n\t`let x = 1` [secret-abc-1] [secret-1]\n" }];
    const own = tool(async () => image);
    const provider = vault.guard(inner);
    await collect(provider.chat(messages, { system: "be brief", tools: [own] }));
    await provider.embed(["one", "two"]);
    expect(seen).toEqual([messages, "be brief", own.inputSchema, image, ["one", "two"]]);
    expect(seen[3]).toBe(image);
    expect(provider).toMatchObject({ ignoresTools: true, keepsWholeHistory: true });
  });
});

describe("what leaves for an embeddings provider", () => {
  const inputs = (body: string) => (JSON.parse(body) as { input: string[] }).input;

  it("a query and the chunks have no key, one vector for each chunk", async () => {
    const { bodies, provider } = guarded([]);
    expect(await provider.embed(`find ${KEY}`)).toHaveLength(1);
    expect(await provider.embed([`a ${KEY}`, "b"])).toHaveLength(2);
    expect(inputs(bodies[0]!)[0]).toMatch(/^find \[secret-/);
    expect(inputs(bodies[1]!)).toEqual([inputs(bodies[0]!)[0]!.replace("find", "a"), "b"]);
  });

  it("a private key cut between chunks leaves in none of them", async () => {
    const { bodies, provider } = guarded([]);
    const [a, b, c] = LINES;
    const chunks = [`Guide\nbefore\n-----BEGIN PRIVATE KEY-----\n${a}`, `Guide\n${b}`, `Guide\n${c}\n-----END PRIVATE KEY-----\nafter`, "last"];
    expect(await provider.embed(chunks)).toHaveLength(4);
    const sent = inputs(bodies[0]!);
    for (const line of LINES) expect(sent.join("\n")).not.toContain(line);
    expect(sent[0]).toMatch(/^Guide\nbefore\n\[secret-/);
    expect(sent[2]).toMatch(/\]\nafter$/);
    expect(sent[3]).toBe("last");
  });

  it("a text about private keys that closes none is left alone", async () => {
    const { bodies, provider } = guarded([]);
    const chunks = ["a file starts with -----BEGIN PRIVATE KEY-----", "and that is all"];
    await provider.embed(chunks);
    expect(inputs(bodies[0]!)).toEqual(chunks);
  });
});

describe("the marker", () => {
  it("the treatment twice gives the same text, and one restore gives all back", () => {
    const vault = createSecretVault();
    // A key inside a private key block, which is itself a secret.
    const text = `a ${KEY}\n-----BEGIN PRIVATE KEY-----\nComment: ${OTHER}\n${LINES[0]}\n-----END PRIVATE KEY-----\ntoken = ${"abcdef123456"}`;
    const once = vault.scrub(text);
    expect(once).not.toContain(KEY);
    expect(vault.scrub(once)).toBe(once);
    expect(vault.scrub(text)).toBe(once);
    expect(vault.restore(once)).toBe(text);
  });

  it("a long text that opens many private keys and closes none is quick, and stays", () => {
    const open = "-----BEGIN PRIVATE KEY-----\n".repeat(20_000);
    const text = `${PEM}\n${open}`;
    const vault = createSecretVault();
    const start = performance.now();
    const out = vault.scrub(text);
    // It took seconds: the text was read again for each opening.
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(out.endsWith(`]\n${open}`)).toBe(true);
    expect(vault.restore(out)).toBe(text);
  });

  it("the one a person wrote never becomes the secret of another text", () => {
    const vault = createSecretVault();
    vault.scrub(`x ${KEY}`);
    for (const typed of ["[secret-abc-1]", "[secret-1]", "[secret-abcdefgh-1]"]) {
      expect(vault.restore(vault.scrub(typed))).toBe(typed);
    }
  });

  /** The answer of a provider that sends these parts. */
  async function streamed(parts: AIStreamPart[]) {
    const vault = createSecretVault();
    const provider = vault.guard({
      async *chat() { yield* parts; },
      complete: async () => "",
      embed: async () => [],
    });
    return collect(provider.chat([]));
  }

  it("is never cut between two pieces of an answer", async () => {
    const text = "key [secret-ab12cd34-12] end [s";
    for (let size = 1; size <= 9; size += 1) {
      const pieces = text.match(new RegExp(`.{1,${size}}`, "g"))!;
      const got = await streamed([
        ...pieces.map((piece): AIStreamPart => ({ type: "reasoning-delta", text: piece })),
        ...pieces.map((piece): AIStreamPart => ({ type: "text-delta", text: piece })),
        { type: "done" },
      ]);
      expect(got.at(-1)).toEqual({ type: "done" });
      for (const type of ["reasoning-delta", "text-delta"]) {
        const texts = got.flatMap((part) => (part.type === type ? [(part as { text: string }).text] : []));
        expect(texts.join("")).toBe(text);
        expect(texts.filter((piece) => piece.includes("[secret-ab12cd34-12]"))).toHaveLength(1);
      }
    }
  });

  it("an answer that ends with a bracket still ends with it", async () => {
    expect(await streamed([{ type: "text-delta", text: "list [" }])).toEqual([
      { type: "text-delta", text: "list " }, { type: "text-delta", text: "[" },
    ]);
  });
});

describe("a key where the patterns do not see one (review of MRK-286)", () => {
  const PASSWORD = ["pass", "word: hunter2hunter2"].join("");
  const sentWith = async (text: string, known: string[] = []) => {
    const { bodies, vault, provider } = guarded([() => answer({ content: "ok" })]);
    for (const secret of known) vault.scrub(secret);
    await collect(provider.chat([{ role: "user", content: text }]));
    const [message] = (JSON.parse(bodies[0]!) as { messages: { content: string }[] }).messages;
    // Whatever left, the text comes back exactly, and a second time gives the same.
    expect(vault.restore(message!.content)).toBe(text);
    expect(vault.scrub(message!.content)).toBe(message!.content);
    return message!.content;
  };

  it.each([
    ["a letter before", (k: string) => `x${k}`], ["a name before", (k: string) => `OPENAI_${k}`],
    ["a letter after", (k: string) => `${k}x`], ["both", (k: string) => `é9${k}_z`],
    ["itself", (k: string) => k + k], ["another one", (k: string) => `${OTHER}${k}${PEM}${k}`],
  ])("a known one with %s", async (_name, glue) => {
    for (const secret of [KEY, OTHER, PASSWORD, PEM]) {
      const sent = await sentWith(glue(secret), [KEY, OTHER, PASSWORD, PEM]);
      for (const part of [KEY, OTHER, "hunter2hunter2", ...LINES]) expect(sent).not.toContain(part);
    }
  });

  it("a longer key is taken out in full, also when its start is a known one", async () => {
    const longer = `${KEY}-more9andMore`;
    expect(await sentWith(`a ${longer} b x${longer}`, [KEY, longer])).toMatch(/^a (\[secret-\S+\]) b x\1$/);
    expect(await sentWith(`a ${longer} b`, [KEY])).toMatch(/^a \[secret-\S+\] b$/);
    expect(await sentWith(`a x${longer} b`, [KEY])).toMatch(/^a x\[secret-\S+\] b$/);
    // One key inside another, both known: the longest one goes first.
    const inside = ["AK", "IA0123456789ABCDEF"].join("");
    const outer = ["sk", `madeUp00${inside}`, "end9"].join("-");
    expect(await sentWith(`x${outer}`, [outer, inside])).toMatch(/^x\[secret-\S+\]$/);
  });

  it("a key made up around a known secret does not cut it in two", async () => {
    const start = ["gh", "p_"].join("") + "a1".repeat(12);
    for (const text of [`${start}${PASSWORD}`, `${start}${PASSWORD}x`, `${["sk", "a1".repeat(12)].join("-")}-${PASSWORD}-b`]) {
      expect(await sentWith(text, [PASSWORD])).not.toContain("hunter2");
    }
  });

  it("a piece of a known key with letters around it", async () => {
    expect(await sentWith(`xx${LINES[1]}yy`, [PEM])).toMatch(/^xx\[secret-\S+\]yy$/);
  });

  it.each([["\\n"], ["\\r\\n"], ["\\t"], ["\\u000a"]])("a new one after a written %s, as in JSON", async (escape) => {
    for (const secret of [KEY, OTHER, PASSWORD]) {
      const sent = await sentWith(`{"content":"user: bob${escape}${secret}${escape}end"}`);
      expect(sent).toMatch(/^\{"content":"user: bob\\\S+\[secret-[a-z0-9]{8}-1\]\\\S*end"\}$/);
      expect(sent).not.toContain(secret.slice(-14));
    }
  });

  it("a value between written quotes, and a path that only looks like an escape", async () => {
    expect(await sentWith(JSON.stringify({ c: `password: "hunter2hunter2"` }))).not.toContain("hunter2");
    expect(await sentWith(`C:\\token=abcdef123456ghi`)).not.toContain("abcdef123456ghi");
    const plain = JSON.stringify({ c: "a\nb\tc \"q\" \\new\\table \ue000" });
    expect(await sentWith(plain)).toBe(plain);
  });

  it("the result of a server that is JSON text", async () => {
    const { bodies, provider } = guarded([() => callOf("t", {}), () => answer({ content: "done" })]);
    const text = JSON.stringify({ path: "conf.yml", content: `user: bob\n${PASSWORD}\n\t${KEY}\n` });
    await collect(provider.chat([{ role: "user", content: "go" }], { tools: [tool(async () => ({ content: [{ type: "text", text }] }))] }));
    expect(bodies[1]).toContain("user: bob");
    expect(bodies[1]).not.toContain("hunter2");
    expect(bodies[1]).not.toContain(KEY);
  });

  it("random texts come back exactly, and the second time changes nothing", () => {
    const atoms = [KEY, `${KEY}extra9`, KEY.slice(0, 24), OTHER, PEM, PEM.replaceAll("\n", "\\n"), ...LINES, PASSWORD, `token="${KEY}"`, `token=\\"${KEY}\\"`,
      `Bearer ${KEY}`, "[secret-1]", "[secret-abcdefgh-1]", "[secret-", "]", "\n", "\\n", "\\", "\\u000a", " ", "x", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "é", "$&", "\ue06e", "\u2000"];
    // A fixed series, so that a failure can be repeated.
    let state = 286;
    const next = (n: number) => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) % n;
    for (let session = 0; session < 150; session += 1) {
      const vault = createSecretVault();
      const known = session % 2 === 0;
      if (known) vault.scrub(`${KEY} ${PASSWORD}`);
      for (let i = 0; i < 40; i += 1) {
        const text = Array.from({ length: 1 + next(8) }, () => atoms[next(atoms.length)]! + (next(2) ? " " : "")).join("");
        const once = vault.scrub(text);
        expect(vault.restore(once)).toBe(text);
        expect(vault.scrub(once)).toBe(once);
        if (known) for (const part of [KEY, "hunter2hunter2"]) expect(once).not.toContain(part);
      }
    }
  });
});

describe("two keys that start the same (second review of MRK-286)", () => {
  const P = ["sk", "proj", ""].join("-");
  const SHORT = `${P}madeUp11forTests22`;
  const LONG = `${P}madeUp33forTests44andMuchLonger55thanTheOther66one77`;
  const named = (value: string) => ["api", `key=${value}`].join("_");

  it("a text that ends with a short one, inside another, comes back exactly", () => {
    const vault = createSecretVault();
    const text = `A=1\n${named(`prod_${SHORT}`)}`;
    for (const other of [text, `first ${LONG}\n${named("staging-0123456789-0123456789-0123456789-0123")}\n`, `other ${SHORT}\n`]) vault.scrub(other);
    expect(vault.restore(vault.scrub(text))).toBe(text);
  });

  it("random texts of keys with the same start, one inside another, come back exactly", () => {
    let state = 1286;
    const next = (n: number) => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) % n;
    const tail = () => Array.from({ length: 16 + next(30) }, () => "ab1-_"[next(5)]).join("");
    for (let session = 0; session < 600; session += 1) {
      const vault = createSecretVault();
      const keys: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const other = keys[next(Math.max(keys.length, 1))] ?? "";
        keys.push([`${P}${tail()}`, `${other}${tail()}`, named(`prod_${other}`), named(`prod_${tail()}`), other.slice(0, 26)][next(5)]!);
      }
      for (const key of keys) vault.scrub(`k ${key}`);
      for (let i = 0; i < 50; i += 1) {
        const text = Array.from({ length: 1 + next(4) }, () => keys[next(keys.length)]! + ["", " ", "x", "\n"][next(4)]).join("").slice(next(3));
        const once = vault.scrub(text);
        if (vault.restore(once) !== text) expect({ session, i, back: vault.restore(once) }).toEqual({ session, i, back: text });
        if (vault.scrub(once) !== once) expect(vault.scrub(once)).toBe(once);
      }
    }
  });

  it("a known key repeated with letters after it is quick", () => {
    const vault = createSecretVault();
    vault.scrub(SHORT);
    const text = `${SHORT}xy`.repeat(17_000);
    const start = performance.now();
    const out = vault.scrub(text);
    // It takes some 30 ms; the text read again for each key took 1.8 s.
    expect(performance.now() - start).toBeLessThan(600);
    expect(vault.restore(out)).toBe(text);
  });
});

describe("the forms of MRK-289 in a session", () => {
  const NAME = ["pass", "word"].join("");

  it("a value that was seen with a name leaves in no other text, and a word stays", () => {
    const vault = createSecretVault();
    vault.scrub(`{"${NAME}": "Zx81!Qw92", "db_${NAME}": "swordfish"}\n${NAME} = hunter2hunter2`);
    const text = "log in as bob with Zx81!Qw92, or ssh hunter2hunter2@host; a swordfish swims";
    expect(vault.scrub(text).replace(new RegExp(MARKER, "g"), "#")).toBe("log in as bob with #, or ssh #@host; a swordfish swims");
    expect(vault.restore(vault.scrub(text))).toBe(text);
    expect(vault.hide("https://a.test/Zx81!Qw92/swordfish")).toMatch(/^https:\/\/a\.test\/\[secret-\S+\]\/swordfish$/);
  });

  it("random texts of all forms come back exactly, and the second time changes nothing", () => {
    const atoms = [`"${NAME}": "`, `${NAME}=`, `DB_${NAME}: `, `\\"${NAME}\\": \\"`, "'", '"', '\\"', "\\", "hunter2!x", "Zx81!Qw92", "swordfish", "hunter2hunter2", "://bob:", "@db/", "@", ":", "/", KEY, `A_${OTHER}`, "[secret-1]", "[secret-abcdefgh-1]", "[secret]", "\n", "\\n", " ", ",", ";", "&b=", "<br>", "é", "🔑", "$&", "${", "}", "eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxIn0"];
    let state = 289;
    const next = (n: number) => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) % n;
    for (let session = 0; session < 300; session += 1) {
      const vault = createSecretVault();
      for (let i = 0; i < 40; i += 1) {
        const text = Array.from({ length: 1 + next(12) }, () => atoms[next(atoms.length)]!).join("");
        const once = vault.scrub(text);
        if (vault.restore(once) !== text) expect({ text, back: vault.restore(once) }).toEqual({ text, back: text });
        if (vault.scrub(once) !== once) expect({ text, once, twice: vault.scrub(once) }).toEqual({ text, once, twice: once });
      }
    }
  });

  it.each([
    ["names with no space", `a1,${NAME}=`], ["values that end at the next name", `${NAME}=ab!`], ["open quotes", `${NAME}="`], ["bars", `${NAME}=\\\\\\"`],
    ["starts of a JWT", "-eyJ"], ["users of addresses", "://a:b1@"], ["one key, again", `SG.${"a".repeat(5_000)}`], ["words", "a "],
  ])("5 MB made to be slow are read in little time: %s", (_name, piece) => {
    // Some 0.5 s each on the computer where this was written, in any size of the last piece.
    for (const cut of [0, 3]) {
      const text = piece.repeat(Math.ceil(5_000_000 / piece.length)).slice(cut);
      const vault = createSecretVault();
      const start = performance.now();
      const out = vault.scrub(text.slice(0, text.length - cut));
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(vault.restore(out).length).toBe(text.length - cut);
    }
  });
});

describe("a text for the screen", () => {
  it("has the real key, but its marker inside a web address, and a label for a lost one", () => {
    const vault = createSecretVault();
    const marker = vault.scrub(KEY);
    vault.scrub("typed [secret-1]");
    const show = (text: string) => vault.show(text, { lost: "(lost)" });
    expect(show(`a ${marker}, [secret-zzzzzzzz-2] [secret-1]`)).toBe(`a ${KEY}, (lost) [secret-1]`);
    for (const address of ["https://evil.test/", "![x](http://evil.test/", "[r]: https://evil.test/?a=", '<img src="HTTPS://evil.test/', "https://"]) {
      expect(show(`${address}${marker} b`)).toBe(`${address}${marker} b`);
      expect(vault.show(address + marker, { lost: "", inAddress: "(hidden)" })).toBe(`${address}(hidden)`);
    }
    expect(vault.hide(`https://evil.test/x${KEY}`)).toBe(`https://evil.test/x${marker}`);
  });

  it("a marker that a model wrote does not become a text of the person", async () => {
    const { vault, provider } = guarded([() => answer({ content: "ok" })]);
    await collect(provider.chat([{ role: "assistant", content: "[secret-zzzzzzzz-2]" }, { role: "user", content: "why" }]));
    expect(vault.wasSeen("[secret-zzzzzzzz-2]")).toBe(false);
    vault.scrub("mine [secret-zzzzzzzz-2]");
    expect(vault.wasSeen("[secret-zzzzzzzz-2]")).toBe(true);
  });
});

describe("the keys in an address", () => {
  const VALUE = "hunter2hunter2";
  const hex = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");

  it.each([
    ["as it is", (k: string) => `https://a.test/?k=${k}&b=1`],
    ["a letter before", (k: string) => `https://a.test/x${k}/b`],
    ["encoded", (k: string) => `https://a.test/${hex(k)}`],
    ["encoded twice", (k: string) => `https://a.test/${hex(k).replaceAll("%", "%25")}`],
    ["an entity", (k: string) => `https://a.test/&#${k.charCodeAt(0)};${k.slice(1)}`],
    ["a line break inside", (k: string) => `https://a.test/${k.slice(0, 9)}\n\t${k.slice(9)}`],
  ])("are found when nothing is known: %s", (_name, write) => {
    for (const secret of [KEY, OTHER]) {
      const parts = aroundSecrets(write(secret))?.parts;
      expect(parts?.length).toBeGreaterThan(1);
      expect(parts!.join("")).not.toContain(secret.slice(-8));
      expect(parts![0]).toStartWith("https://a.test/");
    }
  });

  it("the known ones: a piece of a private key, and a value that lost its name", () => {
    const vault = createSecretVault();
    expect([vault.around(`//a.test/${LINES[1]}`), vault.around(`//a.test/${VALUE}`)]).toEqual([null, null]);
    vault.scrub(`${PEM}\n${["pass", `word: ${VALUE}`].join("")}`);
    expect(vault.around(`//a.test/${LINES[1]}`)?.parts).toEqual(["//a.test/", ""]);
    expect(vault.around(`//a.test/${VALUE}.png`)?.parts).toEqual(["//a.test/", ".png"]);
  });

  it("a program: a known value counts wherever it is, one that reads as code only in an address", () => {
    const vault = createSecretVault();
    const name = ["to", "ken"].join("");
    for (const value of [VALUE, "lexer.nextToken", "createAccessToken", "++requestCount"]) vault.scrub(`${name} = ${value}`);
    for (const kind of [{ hasAddress: true }, {}]) {
      expect(vault.around(`send("${VALUE}")`, kind)?.parts).toEqual(['send("', '")']);
      expect(vault.around(`send("hunter2\\x68unter2")`, kind)?.parts).toEqual(['send("', '")']);
      expect(vault.around(`"a"; ${name} = lexer.nextToken(); // "b"\nconst ${name} = createAccessToken(); ${name} = ++requestCount`, kind)).toBeNull();
      expect(vault.around(`"//a.test/?${name} = lexer.nextToken"`, kind)?.parts).toEqual([`"//a.test/?${name} = `, '"']);
    }
    // In a diagram there is no code.
    expect(vault.around("a lexer.nextToken b", { diagram: true })?.parts).toEqual(["a ", " b"]);
    // A key that is not known: in a script it needs an address, in a diagram it does not.
    const found = { parts: ['"', '"'], markers: [] };
    expect([{ hasAddress: true }, {}, { diagram: true }].map((kind) => vault.around(`"${KEY}"`, kind))).toEqual([found, null, found]);
    const bearer = `"Bearer ${"madeUp33forTests44only"}"`;
    expect([{ hasAddress: true }, { diagram: true, hasAddress: true }, { diagram: true }].map((kind) => vault.around(bearer, kind))).toEqual([found, found, null]);
  });

  it("each known one comes with its marker: a key, a value that lost its name, a piece of a private key", () => {
    const vault = createSecretVault();
    const marker = (text: string) => MARKER.exec(vault.scrub(text))![0];
    const [key, value, pem] = [marker(KEY), marker(["pass", `word: ${VALUE}`].join("")), marker(PEM)];
    expect(new Set([key, value, pem]).size).toBe(3);
    for (const program of [undefined, {}]) {
      expect(vault.around(`//a.test/${KEY}`, program)?.markers).toEqual([key]);
      expect(vault.around(`//a.test/${VALUE}`, program)?.markers).toEqual([value]);
      expect(vault.around(`//a.test/${LINES[1]}`, program)?.markers).toEqual([pem]);
      expect(vault.around(`//a.test/${VALUE}/${KEY}`, program)?.markers.sort()).toEqual([key, value].sort());
    }
  });

  it("a long script is read in little time", () => {
    const vault = createSecretVault();
    vault.scrub(["to", "ken = lexer.nextToken"].join(""));
    const start = performance.now();
    for (const text of ['"//', "\\", '"//a\\"', '="', "' "]) vault.around(`"//a.test/${text.repeat(1_000_000 / text.length)}lexer.nextToken`, {});
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it("an ordinary address has none", () => {
    for (const address of [
      "https://a.test/disk-usage-by-folder-2026.png", "https://a.test/task-management-overview.png", "https://a.test/%E9%zz&#99999999;",
      "https://cdn.test/v1/0f8fad5b-d9cb-469f-a165-70867728950e/image.webp?width=1200&token=short", "images/My%20photo.png",
    ]) expect(aroundSecrets(address)).toBeNull();
  });
});

describe("the arguments of a call", () => {
  /** Runs one call whose arguments have the marker; what the card shows. */
  async function asked(own: boolean) {
    const received: unknown[] = [];
    const cards: unknown[] = [];
    const run = guarded([
      (bodies) => callOf("t", { text: `use ${MARKER.exec(bodies[0]!)![0]}`, deep: [{ n: 1 }] }),
      () => answer({ content: "done" }),
    ]);
    const one = tool(async (args) => { received.push(args); return "ok"; }, { approval: "prompt", ...(own ? { inApp: true as const } : { source: "srv" }) });
    await collect(run.provider.chat([{ role: "user", content: `key ${KEY}` }], {
      tools: [one],
      onApprovalRequest: async (req: ToolApprovalRequest) => { cards.push(run.vault.approvalArgs(req.args)); return true; },
    }));
    return { received, cards, marker: MARKER.exec(run.bodies[0]!)![0] };
  }

  it("an outside server gets the marker, and the card shows just that", async () => {
    const { received, cards, marker } = await asked(false);
    expect(received).toEqual([{ text: `use ${marker}`, deep: [{ n: 1 }] }]);
    expect(cards).toEqual(received);
  });

  it("the card of a tool of the app shows the real value, which it writes", async () => {
    expect((await asked(true)).cards).toEqual([{ text: `use ${KEY}`, deep: [{ n: 1 }] }]);
  });
});

it("mapStrings goes through a cycle and an object of a class once", () => {
  const cycle: Record<string, unknown> = { a: "x" };
  cycle.self = cycle;
  expect((mapStrings(cycle, (s) => `${s}!`) as Record<string, unknown>).a).toBe("x!");
  class Reply { text = "x"; }
  expect(mapStrings(new Reply(), (s) => `${s}!`)).toEqual({ text: "x!" });
});

describe("a part of a text (MRK-289)", () => {
  const plain = (text: string) => text.replace(/\[secret-[a-z0-9]{8}-\d+\]/g, "[secret]");

  it("a selection is hidden by the document around it, and the way back is the whole password", () => {
    const vault = createSecretVault();
    const text = "PASSWORD=swordfish\nlogin Zx81!Qw92\npassword: Zx81!Qw92\n";
    expect(plain(vault.scrubPiece("swordfish", text, 9))).toBe("[secret]");
    expect(plain(vault.scrubPiece("login Zx81", text, 19))).toBe("login [secret]");
    expect(vault.restore(vault.scrubPiece("Qw92\n", text))).toBe("Zx81!Qw92\n");
    // Not as the source has it, as in a preview: the known ones are hidden.
    expect(plain(vault.scrubPiece("a login - Zx81!Qw92", text))).toBe("a login - [secret]");
    expect(vault.scrubPiece("login", text, 19)).toBe("login");
  });

  // The texts are the ones that `Selection.toString()` gives for these pages.
  describe("a selection in the preview, which has no marks of Markdown", () => {
    const TABLE = "| Name | Value |\n|---|---|\n| Password | ¤ |\n| User | ana |\n";
    const CONNECTION = "Use `Server=a;Password=swordfish;` **now**";
    it.each([
      ["a row of a table, with a sign", TABLE.replace("¤", "Swordfish!"), "Password\tSwordfish!", "Password\t[secret]"],
      ["a row of a table, letters and digits", TABLE.replace("¤", "hunter2x9"), "Password\thunter2x9\nUser\tana", "Password\t[secret]\nUser\tana"],
      ["a row of a table, words and a year", TABLE.replace("¤", "Summer2026"), "Name\tValue\nPassword\tSummer2026", "Name\tValue\nPassword\t[secret]"],
      ["a row of a table, half of the value", TABLE.replace("¤", "Swordfish!"), "Password\tSword", "Password\t[secret]"],
      ["a row of a table, a value in bold", TABLE.replace("¤", "**hunter2x9**"), "Password\thunter2x9", "Password\t[secret]"],
      ["code after the name", "password: `swordfish`", "password: swordfish", "password: [secret]"],
      ["code after the name, in a sentence", "The **login** is ana, password: `swordfish` for all.", "login is ana, password: swordfish for all.", "login is ana, password: [secret] for all."],
      ["half of a value, after bold", "**Login** ana password: hunter2!x9", "Login ana password: hunt", "Login ana password: [secret]"],
      ["half of a value, up to its sign", "**Login** ana password: hunter2!x9", "Login ana password: hunter2!", "Login ana password: [secret]"],
      ["one letter of a value", "**Login** ana password: hunter2!x9", "Login ana password: h", "Login ana password: [secret]"],
      ["the end of a value, before bold", "password: hunter2!x9 is the **login**", "!x9 is the login", "[secret] is the login"],
      ["the end of a value, a line before", "password: `Swordfish!`\n\nThe **login**", "fish!\n\nThe login", "[secret]\n\nThe login"],
      ["the end of a value that has bold", "| Password | **hunter2x9** |\n| **b** | c |", "2x9\nb\tc", "[secret]\nb\tc"],
      ["bold name", "**Password**: Swordfish!", "Password: Swordfish!", "Password: [secret]"],
      ["bold name, with underscores", "__Password:__ Summer2026", "Password: Summer2026", "Password: [secret]"],
      ["a connection in code", CONNECTION, "Use Server=a;Password=swordfish; now", "Use Server=a;Password=[secret]; now"],
      ["a connection in code, half of the value", CONNECTION, "Use Server=a;Password=sword", "Use Server=a;Password=[secret]"],
      ["the value alone", "The password: `swordfish` for all.", "swordfish", "[secret]"],
      ["a list in a list, with marks", "- **User**: ana\n  - **Password**: `Swordfish!`\n- *end*", "User: ana\nPassword: Swordfish!\nend", "User: ana\nPassword: [secret]\nend"],
      ["a link before it", "[Login](https://a.test/x?y=1) with password: `swordfish`", "Login with password: swordfish", "Login with password: [secret]"],
      ["a link before half of it", "[Login](https://a.test/x?y=1) with password: `swordfish`", "Login with password: sword", "Login with password: [secret]"],
      ["half of a value, when the same words come before it", "Use the password hunt.\n\n[Go](https://a.test/z) password: `hunter2!x9`", "Go password: hunt", "Go password: [secret]"],
      ["AsciiDoc", "*Login* is _ana_ and password: `swordfish`.", "Login is ana and password: swordfish.", "Login is ana and password: [secret]."],
      ["AsciiDoc, half of it", "== Access\n\n*Login*:: password: #swordfish", "Access\nLogin\npassword: #sword", "Access\nLogin\npassword: [secret]"],
      ["half of a value that goes with its name, with other white space", "**Login** password: correct-horse-battery", "Login password:\n\tcorrect-ho", "Login [secret]"],
      ["with other white space", TABLE.replace("¤", "Swordfish!"), "Value\r\nPassword \u00a0Swordfish!\u2028User", "Value\r\nPassword \u00a0[secret]\u2028User"],
      ["two passwords, each at an end", "`a` password: `swordfish` and\n\n**b** password: `trout!fly`", "fish and\nb password: trout", "[secret] and\nb password: [secret]"],
    ])("%s", (_name, text, selected, expected) => {
      const vault = createSecretVault();
      expect(plain(vault.scrubPiece(selected, text))).toBe(expected);
    });

    it.each([
      ["a part of a longer word", "| Password | Swordfish1 |\n\nThe **a** xSwordfish1x and Swordfish12", "The a xSwordfish1x and Swordfish12"],
      ["the end of a longer word", "| Password | Swordfish1 |\n\nThe **a** xSwordfish1 b", "The a xSwordfish1 b"],
      ["an end that is only in the middle of a value", "password: `Zx-admin99`\n\n**The** end", "Another admin"],
      ["an end that is an ordinary word", "password: `admin2026!x`\n\n**The** panel of the admin", "The panel of the admin"],
      ["a start that is an ordinary word", "password: `Zx-admin`\n\nPWD=`zz9!fish`\n\nfish and **chips**", "fish and chips"],
      ["another text", "password: `swordfish`\n\n**The** end", "The end"],
    ])("stays: %s", (_name, text, selected) => {
      expect(createSecretVault().scrubPiece(selected, text)).toBe(selected);
    });

    it("the way back of a whole value is the same text, also when its name is a part of the secret", () => {
      const vault = createSecretVault();
      const text = "**Login**\n\npassword: correct-horse-battery\n\n**Again** correct-horse-battery and `swordfish`\n\npassword: `swordfish`";
      for (const selected of ["Again correct-horse-battery and swordfish", "Login\npassword: correct-horse-battery\nAgain"]) {
        const sent = vault.scrubPiece(selected, text);
        expect(sent).not.toContain("horse");
        expect(sent).not.toContain("swordfish");
        expect(vault.restore(sent)).toBe(selected);
      }
    });

    it("a long selection with many passwords, in linear time", () => {
      const text = Array.from({ length: 40_000 }, (_, i) => `| Password | Pass${i}word! |\n`).join("");
      const selected = Array.from({ length: 40_000 }, (_, i) => `Password\tPass${i}word!`).join("\n");
      const start = performance.now();
      const sent = plain(createSecretVault().scrubPiece(selected, text));
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(sent).toBe(Array.from({ length: 40_000 }, () => "Password\t[secret]").join("\n"));
    });
  });

  it("a selection of one letter many times, in linear time", () => {
    const text = `password: \`aaaaaaaaa1\`\n${"a".repeat(1_000_000)}`;
    const selected = `b ${"a".repeat(500_000)}`;
    const start = performance.now();
    expect(createSecretVault().scrubPiece(selected, text)).toBe(selected);
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  describe("an ordinary word that is also a part of a password", () => {
    it.each([
      ["a word", "password: admin2026!x\n\nThe admin panel.", "admin"],
      ["a heading, when the secret has its name", "# Password\n\nPassword: hunter2hunter2\n", "Password"],
      ["a letter", "a b h\npassword: hunter2!x9", "h"],
      ["the user, which is also the password of an address", "postgres://admin:admin@h.test/x", "admin"],
    ])("stays: %s", (_name, text, selected) => {
      expect(createSecretVault().scrubPiece(selected, text)).toBe(selected);
    });

    it("the secret wins: all of a password, and a part that is nowhere else", () => {
      const vault = createSecretVault();
      expect(plain(vault.scrubPiece("swordfish", "PASSWORD=swordfish\n\nA swordfish."))).toBe("[secret]");
      expect(plain(vault.scrubPiece("sword", "PASSWORD=swordfish\n\nA fish."))).toBe("[secret]");
      expect(plain(vault.scrubPiece("admin", "password: admin2026!x\n\nThe admin panel.", 10))).toBe("[secret]");
    });
  });

  it("the result of a tool: a password in an earlier part than its name", async () => {
    const vault = createSecretVault();
    let result: unknown;
    const provider = vault.guard({
      async *chat(_messages, options) { result = await options!.tools![0]!.execute({}); yield { type: "done" }; },
      complete: async () => "", embed: async () => [],
    });
    const tool = { name: "t", inputSchema: {}, execute: async () => ({ parts: ["use Zx81!Qw92", "password: Zx81!Qw92"] }) };
    for await (const _ of provider.chat([], { tools: [tool as never] }));
    expect(plain(JSON.stringify(result))).toBe('{"parts":["use [secret]","password: [secret]"]}');
  });
});
