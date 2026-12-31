import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MermaidStyleRegistry, prefixCssText, prepareMermaidSvg, svgWithMermaidStyles } from "./mermaid-svg-css.ts";

// happy-dom exposes a constructible CSSStyleSheet, but its
// CSSStyleRule.selectorText has no setter, so the real CSSOM path throws.
// This injects the smallest mutable CSSOM needed to exercise the browser path.
class MutableRule {
  selectorText: string | undefined;
  readonly cssRules: MutableRule[];
  constructor(
    readonly prelude: string,
    readonly body: string,
    nested: MutableRule[],
  ) {
    this.selectorText = prelude.startsWith("@") ? undefined : prelude;
    this.cssRules = nested;
  }
  get cssText(): string {
    return this.selectorText !== undefined
      ? `${this.selectorText} { ${this.body} }`
      : `${this.prelude} {\n${this.cssRules.map((rule) => `  ${rule.cssText}`).join("\n")}\n}`;
  }
}

function parseRules(css: string): MutableRule[] {
  const rules: MutableRule[] = [];
  let i = 0;
  while (i < css.length) {
    const brace = css.indexOf("{", i);
    if (brace < 0) break;
    const prelude = css.slice(i, brace).trim();
    let depth = 1;
    let j = brace + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
      j++;
    }
    const body = css.slice(brace + 1, j - 1);
    rules.push(prelude.startsWith("@")
      ? new MutableRule(prelude, "", parseRules(body))
      : new MutableRule(prelude, body.trim(), []));
    i = j;
  }
  return rules;
}

class InjectableCSSStyleSheet {
  cssRules: MutableRule[] = [];
  replaceSync(css: string): void { this.cssRules = parseRules(css); }
}

beforeEach(() => { vi.stubGlobal("CSSStyleSheet", InjectableCSSStyleSheet); });
afterEach(() => { vi.unstubAllGlobals(); });

// Trecho verbatim da folha gerada por mermaid 12.3.0 (`getStyles` em
// `dist/chunks/mermaid.core/chunk-BG4553SI.mjs`, o mesmo caminho usado por
// `createUserStyles` dentro de `mermaid.render`), com o escopo `#mermaid-1`.
// O `mermaid.render` em happy-dom devolve um SVG vazio, então a fixture é da
// folha real do tema, capturada com `styles_default` + as variáveis do tema.
const REAL_CSS = `#mermaid-1 {
    font-family: inherit;
    font-size: 16px;
    fill: #333
  }
  @keyframes edge-animation-frame {
    from {
      stroke-dashoffset: 0;
    }
  }
  #mermaid-1 .edge-animation-slow {
    stroke-dasharray: 9,5 !important;
    stroke-dashoffset: 900;
    animation: dash 50s linear infinite;
    stroke-linecap: round;
  }
  #mermaid-1 .marker {
    fill: #333333;
    stroke: #333333;
  }
  #mermaid-1 svg {
    font-family: inherit;
    font-size: 16px;
  }
   #mermaid-1 p {
    margin: 0
   }
  .edge-pattern-dotted {
    stroke-dasharray: 2;
  }
  :root { --mermaid-font-family: inherit }`;

function svgWithCss(id: string, css: string): string {
  return `<svg id="${id}" viewBox="0 0 10 20"><style>${css.replaceAll("#mermaid-1", `#${id}`)}</style><text>diagram</text></svg>`;
}

describe("prepareMermaidSvg", () => {
  it("reescreve cada regra com escopo de id para a classe e remove o <style> do SVG", () => {
    const original = svgWithCss("mermaid-1", REAL_CSS);
    const prepared = prepareMermaidSvg(original);
    expect(prepared).not.toBeNull();
    const { html, css, className } = prepared!;

    expect(html).not.toContain("<style");
    expect(html).toContain(`class="${className}"`);
    expect(html).toContain("<text>diagram</text>");

    const scoped = REAL_CSS.match(/#mermaid-1[^{]*\{/g) ?? [];
    expect(scoped.length).toBeGreaterThan(4);
    for (const rule of scoped) {
      const selector = rule.slice(0, -1).trim();
      expect(css).toContain(`.${className}${selector.slice("#mermaid-1".length).replace(/^(\s*)\.(\w[\w-]*)/, "$1.mdraw-$2")} {`);
    }
    expect(css).toContain(".mdraw-edge-pattern-dotted");
    expect(css).toContain("stroke-dasharray: 2;");
    expect(css).toContain("@keyframes edge-animation-frame");
    expect(css).toContain(":root { --mermaid-font-family: inherit }");
    expect(css).not.toContain("#mermaid-1");
  });

  it("gera uma classe por CSS distinto e reusa a mesma para CSS idêntico", () => {
    const a = prepareMermaidSvg(svgWithCss("mermaid-1", REAL_CSS))!;
    const b = prepareMermaidSvg(svgWithCss("mermaid-2", REAL_CSS))!;
    const other = prepareMermaidSvg(svgWithCss("mermaid-3", REAL_CSS.replace("fill: #333", "fill: #444")))!;
    expect(a.className).toBe(b.className);
    expect(a.css).toBe(b.css);
    expect(other.className).not.toBe(a.className);

    const host = document.createElement("div");
    const registry = new MermaidStyleRegistry(host);
    registry.add(a.className, a.css);
    registry.add(b.className, b.css);
    registry.add(other.className, other.css);
    expect(host.querySelectorAll("style[data-mermaid-css]")).toHaveLength(2);
    expect(registry.cssFor(a.className)).toBe(a.css);
    registry.prune(new Set([a.className]));
    expect(host.querySelectorAll("style[data-mermaid-css]")).toHaveLength(1);
    registry.prune(new Set());
    expect(host.querySelectorAll("style[data-mermaid-css]")).toHaveLength(0);
    registry.add(a.className, a.css);
    registry.add(other.className, other.css);

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", a.className);
    const [style, copy] = svgWithMermaidStyles(svg, registry);
    expect(style!.outerHTML).toBe(`<style>${a.css}</style>`);
    expect(copy!.outerHTML).toBe(svg.outerHTML);
    expect(copy).not.toBe(svg);
    registry.dispose();
    expect(host.querySelectorAll("style")).toHaveLength(0);
  });

  it("F5: reescreve só seletores recursivamente e preserva declarações com #id", () => {
    const css = `#mermaid-1 { fill: #333 }
@media print {
  #mermaid-1 p::before { content: "#mermaid-1" }
  @supports (display: grid) {
    #mermaid-1 a[href="#mermaid-1"] { fill: url(#external-gradient) }
  }
}
@keyframes pulse { from { opacity: 0 } to { opacity: 1 } }`;
    const prepared = prepareMermaidSvg(
      `<svg id="mermaid-1" viewBox="0 0 10 20"><style>${css}</style><text>x</text></svg>`,
    )!;
    expect(prepared).not.toBeNull();
    expect(prepared.html).not.toContain("<style");
    expect(prepared.html).toContain(`class="${prepared.className}"`);
    expect(prepared.css).toContain(`.${prepared.className} { fill: #333 }`);
    expect(prepared.css).toContain("@media print");
    expect(prepared.css).toContain(`@supports (display: grid)`);
    expect(prepared.css).toContain(`.${prepared.className} p::before { content: "#mermaid-1" }`);
    expect(prepared.css).toContain(`[href="#mermaid-1"] { fill: url(#external-gradient) }`);
    expect(prepared.css).toContain("@keyframes pulse");
    expect(prepared.css).not.toContain("#mermaid-1 {");
    expect(prepared.css).not.toContain("#mermaid-1 p");
  });

  it("separa URL local com aspas de URL externa e literal", () => {
    const css = '#mermaid-1 text::before { content: "url(#shadow)"; filter: url("#external") }\n'
      + '#mermaid-1 text { filter: URL( "#shadow" ) }';
    const svg = (style: string) => `<svg id="mermaid-1"><style>${style}</style><defs><filter id="shadow"/></defs></svg>`;
    const prepared = prepareMermaidSvg(svg(css))!;
    expect(prepared?.css).toContain('content: "url(#shadow)"; filter: url("#external")');
    expect(prepared?.css).not.toContain('filter: URL( "#shadow" )');
    expect(prepared?.html).toContain(`<style>.${prepared.className}:where(#mermaid-1) text { filter: URL( "#shadow" ) }</style>`);
  });

  it("preserva o corte e a ordem da cascata entre regras dentro e fora de grupos", () => {
    const svg = `<svg id="mermaid-1"><style>
      @media print {
        @supports (display: grid) {
          #mermaid-1 rect { stroke: blue }
          #mermaid-1 rect { stroke: url(#gradient) }
          #mermaid-1 rect { stroke: green }
        }
        #mermaid-1 rect { stroke: purple }
      }
      #mermaid-1 rect { stroke: red }
      </style><defs><linearGradient id="gradient"/></defs></svg>`;
    const prepared = prepareMermaidSvg(svg)!;
    const sharedScope = `.${prepared.className}`;
    const localScope = `${sharedScope}:where(#mermaid-1)`;
    const host = document.createElement("div");
    const article = host.appendChild(document.createElement("article"));
    const registry = new MermaidStyleRegistry(host, article);
    registry.add(prepared.className, prepared.css);
    expect(host.firstElementChild?.getAttribute("data-mermaid-css")).toBe(prepared.className);
    expect(prepared.css).toContain("@media print");
    expect(prepared.css).toContain("@supports (display: grid)");
    expect(prepared.css).toContain(`${sharedScope} rect { stroke: blue }`);
    expect(prepared.css.match(/stroke:/g)).toHaveLength(1);

    const local = new DOMParser().parseFromString(prepared.html, "image/svg+xml")
      .querySelector("style")!.textContent!;
    expect(local).toContain("@media print");
    expect(local).toContain("@supports (display: grid)");
    expect(local.match(/stroke: ([^}]+)}/g)).toEqual([
      "stroke: url(#gradient) }", "stroke: green }", "stroke: purple }", "stroke: red }",
    ]);
    expect(local.match(/[^\n{}]+ rect\s*\{/g)?.map((selector) => selector.trim()))
      .toEqual(Array(4).fill(`${localScope} rect {`));
  });

  it("F5: sem CSSOM construível mantém o <style> dentro do SVG", () => {
    vi.stubGlobal("CSSStyleSheet", undefined);
    const original = svgWithCss("mermaid-1", REAL_CSS);
    expect(prepareMermaidSvg(original)).toBeNull();
    vi.stubGlobal("CSSStyleSheet", class {
      constructor() { throw new Error("no CSSOM"); }
    });
    expect(prepareMermaidSvg(original)).toBeNull();
  });
});

describe("as classes do desenho", () => {
  it("põe o mesmo prefixo nas classes do SVG e nos seletores da CSS", () => {
    const css = "#mermaid-1 .hidden>*{fill:rgb(255, 0, 0)!important;}"
      + "#mermaid-1 .hidden span{fill:rgb(255, 0, 0)!important;}";
    const original = `<svg id="mermaid-1" class="flowchart"><style>${css}</style><g class="node hidden"><rect/><span>text</span></g></svg>`;
    const prepared = prepareMermaidSvg(original)!;
    expect(prepared).not.toBeNull();
    expect(prepared.html).toContain(`class="mdraw-flowchart ${prepared.className}"`);
    expect(prepared.html).toContain('class="mdraw-node mdraw-hidden"');
    expect(prepared.html).not.toContain('class="hidden"');
    expect(prepared.css).toContain(`.${prepared.className} .mdraw-hidden>* { fill:rgb(255, 0, 0)!important; }`);
    expect(prepared.css).toContain(`.${prepared.className} .mdraw-hidden span { fill:rgb(255, 0, 0)!important; }`);
    expect(prepared.css).not.toContain(".hidden");
  });

  it("reescreve os seletores por atributo, negação, lista, escape e regras aninhadas", () => {
    const css = `#mermaid-1 [class="hidden"] { fill: red }
#mermaid-1 [class*="hid"] { stroke: blue }
#mermaid-1 [class$="den"] { stroke: blue }
#mermaid-1 [class^="hid"] { stroke: blue }
#mermaid-1 .-dash { fill: red }
#mermaid-1 [class~="fixed"] { opacity: 1 }
#mermaid-1 :not(.hidden) { display: block }
#mermaid-1 :is(.hidden, .fixed) { color: green }
#mermaid-1 .\\:colon, #mermaid-1 .\\31 number, #mermaid-1 .café { font-size: 9px }
#mermaid-1 [title=".hidden"] { stroke-width: 2 }
@media print { #mermaid-1 .btn { color: black } }
@keyframes edge-animation-frame { from { stroke-dashoffset: 0 } }
#mermaid-1 rect { filter: url(#shadow) }`;
    const original = `<svg id="mermaid-1"><style>${css}</style><defs><filter id="shadow"/></defs><g class=":colon 1number café hidden"><rect/></g></svg>`;
    const prepared = prepareMermaidSvg(original)!;
    const { css: out } = prepared;
    expect(out).toContain('[class="mdraw-hidden"]');
    // A part of a name is the same with the prefix before it.
    expect(out).toContain('[class*="hid"]');
    expect(out).toContain('[class$="den"]');
    expect(out).toContain('[class^="mdraw-hid"]');
    expect(out).toContain(".mdraw--dash");
    expect(out).toContain('[class~="mdraw-fixed"]');
    expect(out).toContain(":not(.mdraw-hidden)");
    expect(out).toContain(":is(.mdraw-hidden, .mdraw-fixed)");
    expect(out).toContain(".mdraw-\\:colon");
    expect(out).toContain(".mdraw-\\31 number");
    expect(out).toContain(".mdraw-café");
    expect(out).toContain('[title=".hidden"]');
    expect(out).toContain("@media print");
    expect(out).toContain(".mdraw-btn");
    expect(out).toContain("@keyframes edge-animation-frame");
    expect(prepared.html).toContain("url(#shadow)");
    expect(prepared.html).toContain('class="mdraw-:colon mdraw-1number mdraw-café mdraw-hidden"');
    expect(prepared.html).not.toContain('class=":colon');
  });

  it("deixa só as classes do KaTeX com o nome da folha da página", () => {
    const css = "#mermaid-1 .node .katex path { fill: #000 }"
      + "#mermaid-1 .node .hidden { fill: red }";
    const original = `<svg id="mermaid-1"><style>${css}</style><g class="node hidden"><foreignObject><span class="katex-display"><span class="katex"><span class="katex-html mord">x</span></span></span></foreignObject></g></svg>`;
    const prepared = prepareMermaidSvg(original)!;
    expect(prepared.html).toContain('class="mdraw-node mdraw-hidden"');
    expect(prepared.html).toContain('class="katex"');
    expect(prepared.html).toContain('class="katex-display"');
    expect(prepared.html).toContain('class="katex-html mord"');
    expect(prepared.css).toContain(".mdraw-node .katex path { fill: #000 }");
    expect(prepared.css).toContain(".mdraw-node .mdraw-hidden { fill: red }");
  });

  it("não põe o prefixo duas vezes e mantém o CSS local do SVG coerente", () => {
    const css = "#mermaid-1 .hidden { fill: red }"
      + "#mermaid-1 .hidden rect { filter: url(#shadow) }";
    const svg = `<svg id="mermaid-1"><style>${css}</style><defs><filter id="shadow"/></defs><g class="mdraw-hidden hidden"><rect/></g></svg>`;
    const prepared = prepareMermaidSvg(svg)!;
    expect(prepared.html).toContain('class="mdraw-hidden mdraw-hidden"');
    const local = new DOMParser().parseFromString(prepared.html, "image/svg+xml")
      .querySelector("style")!.textContent!;
    expect(local).toContain(`.${prepared.className}:where(#mermaid-1) .mdraw-hidden rect`);
    expect(local).not.toContain(".mdraw-mdraw-");
  });
});

describe("prefixCssText", () => {
  it("muda os nomes das classes e deixa os números e as regras com @ como estão", () => {
    expect(prefixCssText([
      "@keyframes pulse{0%{opacity:0}50.5%{opacity:.5}to{opacity:1}}",
      "@layer theme.base{.hidden text{fill:blue}}",
      "@media (min-width:.5px){.node.hidden>rect,.edge{stroke-width:1.5px}}",
    ].join(""))).toBe([
      "@keyframes pulse{0%{opacity:0}50.5%{opacity:.5}to{opacity:1}}",
      "@layer theme.base{.mdraw-hidden text{fill:blue}}",
      "@media (min-width:.5px){.mdraw-node.mdraw-hidden>rect,.mdraw-edge{stroke-width:1.5px}}",
    ].join(""));
  });
});
