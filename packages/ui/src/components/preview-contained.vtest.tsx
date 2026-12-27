// MRK-316: what a document draws stays in the reading area, and nothing that it
// writes gets the look of the app.
//
// The real Preview with the real style sheets, asked what it computes. There is
// no layout here: the boxes and the clicks are measured in the real app, by
// tests/e2e/tauri/document-stays-in-its-area.e2e.ts.
import { readFileSync } from "node:fs";
import { flush } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Preview } from "./preview.tsx";
import { TocPanel } from "./toc-panel.tsx";
import { sanitizeDrawing } from "../lib/html-fragment.ts";

const device = (window as unknown as { happyDOM: { settings: { device: { mediaType: string } } } }).happyDOM.settings.device;
let sheet: HTMLStyleElement;

beforeEach(() => {
  sheet = document.createElement("style");
  // In the order of the app. The directives of Tailwind are not CSS, and
  // happy-dom drops a layer: without the box around it, its rules count.
  sheet.textContent = ["asciidoc.css", "index.css"].map((name) => readFileSync(`src/styles/${name}`, "utf8")).join("\n")
    .replace(/^@(import|source|custom-variant)\b[^;]*;/gm, "")
    .replace(/@layer base \{([\s\S]*?)\n\}/g, "$1");
  document.head.append(sheet);
});

afterEach(() => {
  cleanup();
  device.mediaType = "screen";
  sheet.remove();
  document.body.replaceChildren();
});

function onPaper() {
  device.mediaType = "print";
  sheet.remove();
  document.head.append(sheet);
}

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((done) => setTimeout(done, 0));
    flush();
  }
};

async function show(html: string, props: Partial<Parameters<typeof Preview>[0]> = {}) {
  const view = render(() => (
    <div class="content">
      <Preview
        findTrigger={0} html={html} frontmatter={null} loading={false} searchOpen={false}
        syncScrollActive={false} syncScrollTargetRatio={null} syncScrollTargetVersion={0}
        tocVisible wrapTables={false} currentFilePath="a.md" pendingFragment={null}
        onFragmentHandled={() => {}} onNavigate={() => {}} onScrollRatioChange={() => {}}
        onSearchOpenChange={() => {}} onTocChange={() => {}} {...props}
      />
    </div>
  ));
  await settle();
  return view.container.querySelector<HTMLElement>("article")!;
}
const styleOf = (el: Element, name: string) => getComputedStyle(el).getPropertyValue(name);

describe("the area of a document", () => {
  it("is the article: it cuts what is drawn, and holds what is fixed and what is above", async () => {
    const article = await show("<p>text</p>");
    expect(styleOf(article, "contain")).toBe("paint");
  });

  it("has the room of the margin, where the sign of a heading is", async () => {
    const article = await show('<h2 id="a"><a class="anchor" href="#a"></a>A</h2>');
    const room = parseFloat(styleOf(article, "padding-left"));
    expect(room).toBeGreaterThanOrEqual(-parseFloat(styleOf(article.querySelector(".anchor")!, "left")));
    // The text stays where it was.
    expect(parseFloat(styleOf(article, "margin-left"))).toBe(-room);
    expect(parseFloat(styleOf(article, "margin-right"))).toBe(-parseFloat(styleOf(article, "padding-right")));
  });

  it("on paper cuts nothing", async () => {
    const article = await show("<p>text</p>");
    onPaper();
    expect(styleOf(article, "contain")).toBe("none");
    expect(["margin-left", "padding-left", "margin-top", "padding-top"].map((name) => parseFloat(styleOf(article, name)))).toEqual([0, 0, 0, 0]);
  });

  it("in the outline is the box of the outline, which is of the app", () => {
    let tree!: HTMLElement;
    render(() => <TocPanel tocVisible hasRoot hasToc tocLevels={3} setTocLevels={() => {}} setTocExpanded={() => {}} contentRef={(el) => { tree = el; }} />);
    expect(tree.className).toBe("toc-panel-tree");
    expect(styleOf(tree, "contain")).toBe("paint");
  });
});

describe("a class that a document writes", () => {
  it.each([
    ["win-controls", "position", "fixed"],
    ["toolbar-center", "position", "absolute"],
    ["search-overlay-hidden", "display", "none"],
  ])("%s has no look of the app", async (name, property, ofTheApp) => {
    const control = document.body.appendChild(Object.assign(document.createElement("div"), { className: name }));
    expect(styleOf(control, property)).toBe(ofTheApp);
    const article = await show(`<div class="${name} note">text</div>`);
    const el = article.querySelector("div")!;
    expect(el.className).toBe("note");
    expect(styleOf(el, property)).not.toBe(ofTheApp);
  });

  it("is the one of the notice, when the app says that a document does not convert", async () => {
    const article = await show('<div class="error">Error converting file: reason</div>');
    expect(styleOf(article.querySelector("div")!, "background")).toBe("#fef2f2");
  });

  it("still gives a note, a table and a diagram their look", async () => {
    const article = await show('<div class="note">a</div><div class="admonitionblock tip"><table><tbody><tr><td class="icon"><i class="fa icon-tip"></i></td><td class="content">b</td></tr></tbody></table></div><table class="tableblock"><tbody><tr><td>c</td></tr></tbody></table>');
    expect(styleOf(article.querySelector(".note")!, "border-left-width")).toBe("4px");
    expect(styleOf(article.querySelector(".admonitionblock td.icon")!, "width")).toBe("72px");
    expect(article.querySelector(".table-wrapper > table.tableblock")).not.toBeNull();
  });
});

describe("a rule that looks for an element of the app", () => {
  /** A drawing keeps its classes, which its own style needs. */
  const drawing = (name: string) => {
    const box = document.createElement("div");
    box.append(document.importNode(sanitizeDrawing(`<svg><g class="${name}"><g class="${name.split(" ").at(-1)}"></g></g></svg>`), true));
    return box;
  };
  const app = (name: string) => Object.assign(document.createElement("div"), { className: name });

  /** The page of each rule and what is looked at. `put` gets the box of the
   *  element of the app, and the box of a document. */
  const rules: [string, string, (put: (ofApp: Element, ofDocument: Element) => void) => { el: Element; property: string; reacts: string }][] = [
    ["the page in a frame", "html-preview-frame", (put) => {
      const content = document.body.appendChild(app("content"));
      put(content, content);
      return { el: content, property: "overflow", reacts: "hidden" };
    }],
    ["the bar of the preview", "content-toolbar", (put) => {
      const panel = document.body.appendChild(app("preview-panel"));
      const find = panel.appendChild(app("search-overlay-preview"));
      put(panel, panel);
      return { el: find, property: "top", reacts: "40px" };
    }],
    ["the pane in use", "pane-view-active", (put) => {
      const panes = document.body.appendChild(app("panes-container"));
      const pane = panes.appendChild(app("pane-view"));
      put(panes, pane);
      return { el: pane, property: "opacity", reacts: "0.6" };
    }],
  ];
  it.each(rules)("%s does not react to a document", (_name, name, page) => {
    const ofApp = page((parent) => parent.append(app(name)));
    expect(styleOf(ofApp.el, ofApp.property)).toBe(ofApp.reacts);
    document.body.replaceChildren();
    const ofDocument = page((_, parent) => {
      const article = parent.appendChild(document.createElement("article"));
      article.className = "doc-body";
      article.append(drawing(name));
      expect(article.querySelector(`.${name}`)).not.toBeNull();
    });
    expect(styleOf(ofDocument.el, ofDocument.property)).not.toBe(ofDocument.reacts);
  });

  // happy-dom reads only a part of a longer path, so this reads the sheet.
  it("says each step to that element, or leaves a document out, in every rule of the sheet", () => {
    const css = readFileSync("src/styles/index.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const looks = Array.from(css.matchAll(/([^\s,{}]*):has\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g), ([, of, path]) => [of!, path!] as const);
    expect(looks.length).toBeGreaterThan(20);
    // A tab has no document in it.
    const anywhere = looks.filter(([of, path]) => of !== ".tab-bar-item" && !path.endsWith(":not(:where(.doc-body *))") && !(/^[>+] /.test(path) && path.slice(2).split(" ").every((step, i) => (step === ">") === (i % 2 === 1))));
    expect(anywhere).toEqual([]);
  });
});

describe("a title called Root", () => {
  it("looks as any other, and its link in the outline works", async () => {
    const root = document.body.appendChild(Object.assign(document.createElement("div"), { id: "root" }));
    expect([styleOf(root, "height"), styleOf(root, "overflow")]).toEqual(["100%", "hidden"]);
    const tocContainer = document.body.appendChild(document.createElement("div"));
    const article = await show('<div id="toc"><ul><li><a href="#root">Root</a></li><li><a href="#other">Other</a></li></ul></div><h2 id="root">Root</h2><h2 id="other">Other</h2>', { tocContainer });
    const [title, other] = article.querySelectorAll("h2");
    for (const name of ["height", "width", "overflow"]) expect([name, styleOf(title!, name)]).toEqual([name, styleOf(other!, name)]);
    const content = article.closest<HTMLElement>(".content")!;
    const scroll = vi.fn();
    content.scrollTo = scroll as never;
    title!.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
    tocContainer.querySelector<HTMLElement>('a[href="#root"]')!.click();
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 484 }));
    onPaper();
    expect([title, other].map((el) => styleOf(el!, "overflow"))).toEqual([styleOf(other!, "overflow"), styleOf(other!, "overflow")]);
  });
});

describe("the same document in two panes", () => {
  const text = '<input list="names" aria-describedby="help more"><datalist id="names"><option>a</option></datalist><p id="help">help</p><h2 id="more">More</h2><a href="#more">to more</a>';

  it("list and aria-* point inside their own pane", async () => {
    const articles = [await show(text), await show(text)];
    for (const article of articles) {
      const input = article.querySelector("input")!;
      // As the browser looks: the first one of the page.
      expect(document.getElementById(input.getAttribute("list")!)).toBe(article.querySelector("datalist"));
      expect(input.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id))).toEqual([article.querySelector("p"), article.querySelector("h2")]);
    }
  });

  it("a link to what has a new id works, of this document and of another", async () => {
    const onUnresolvedFragment = vi.fn();
    const onFragmentHandled = vi.fn();
    const onFragmentDiscarded = vi.fn();
    const article = await show(text, { onUnresolvedFragment, onFragmentHandled, onFragmentDiscarded, pendingFragment: "more" });
    expect(onFragmentHandled).toHaveBeenCalledTimes(1);
    expect(onFragmentDiscarded).not.toHaveBeenCalled();
    const content = article.closest<HTMLElement>(".content")!;
    const scroll = vi.fn();
    content.scrollTo = scroll as never;
    article.querySelector("a")!.click();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(onUnresolvedFragment).not.toHaveBeenCalled();
  });
});
