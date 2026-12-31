// MRK-299 — what is measured before the paper, and what is left on the screen.
// happy-dom has no layout: the numbers come from the browser in the print probes.
// Here the synthetic layout checks the reads, the writes, the limits and the
// hostile values.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { measurePaperWidths, PAPER_FONT, SHEETS, sharesOf } from "./paper-width.ts";

const restore = () => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  document.head.querySelectorAll("style[data-paper-measuring]").forEach((el) => el.remove());
};

afterEach(restore);

/** A pane of 800px, with the article inset by 40px on each side. */
function article(html: string): { pane: HTMLElement; doc: HTMLElement } {
  const pane = document.createElement("div");
  pane.className = "pane-view";
  const doc = document.createElement("article");
  doc.className = "doc-body";
  doc.innerHTML = html;
  pane.append(doc);
  document.body.append(pane);
  box(pane, 0, 800);
  for (const el of [doc, ...doc.querySelectorAll("*")]) box(el, 40, 760);
  return { pane, doc };
}

/** Gives an element the box a browser would lay out for it. */
function box(el: Element, left: number, right: number, height = 20) {
  const width = Math.max(0, right - left);
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: left, y: 0, top: 0, left, right, bottom: height, width, height, toJSON: () => ({}),
  } as DOMRect);
}

function fontSize(size: number) {
  vi.spyOn(window, "getComputedStyle").mockReturnValue({ fontSize: `${size}px` } as CSSStyleDeclaration);
}

describe("measurePaperWidths", () => {
  it("sizes a formula from its widest unbreakable part, not from the first to the last piece", () => {
    const { doc } = article(
      `<p class="katex-block"><span class="katex-display"><span class="katex" id="f">
        <span class="katex-mathml"><math></math></span>
        <span class="katex-html" id="fh">
          <span class="katex-base" id="b1">a</span><span class="katex-base" id="b2">fraction</span><span class="katex-base" id="b3">b</span>
          <span class="katex-tag" id="tag">99</span>
        </span></span></span></p>`,
    );
    const katex = doc.querySelector<HTMLElement>("#f")!;
    box(katex.querySelector(".katex-mathml")!, 0, 10_000);
    box(doc.querySelector("#fh")!, 0, 2000); // first-to-last span
    box(doc.querySelector("#b1")!, 0, 100);
    box(doc.querySelector("#b2")!, 0, 600);
    box(doc.querySelector("#b3")!, 0, 50);
    box(doc.querySelector("#tag")!, 0, 40);
    fontSize(20);

    measurePaperWidths([doc]);

    // 600px / 20px = 30em; 2000px and the tag are not unbreakable parts.
    // 30em for the fraction, and the 2em of the number, with a space, at each side.
    expect(katex.style.getPropertyValue("--paper-em")).toBe("35");
    expect(katex.style.getPropertyValue("--paper-tag")).toBe("2.5em");
    expect(katex.style.getPropertyValue("--paper-around")).toBe("0px");
    expect(katex.style.getPropertyValue("--paper-cell")).toBe("");
    expect(doc.querySelector("p")!.classList.contains("paper-container")).toBe(false);
    expect(doc.querySelector("style[data-paper-measuring]")).toBeNull();
  });

  it("subtracts the room around a formula in a list, quote or admonition as a length of its own", () => {
    const { doc } = article(
      `<blockquote><p><span class="katex" id="q"><span class="katex-html"><span class="katex-base" id="qb">wide</span></span></span></p></blockquote>
       <ul><li><span class="katex" id="l"><span class="katex-html"><span class="katex-base" id="lb">wide</span></span></span></li></ul>`,
    );
    box(doc.querySelector("#qb")!, 100, 500);
    box(doc.querySelector("#lb")!, 120, 520);
    box(doc.querySelector("blockquote p")!, 100, 700);
    box(doc.querySelector("li")!, 120, 680);
    fontSize(20);

    measurePaperWidths([doc]);

    // From the 720px of the article, and not from the 800px of the pane.
    expect(doc.querySelector<HTMLElement>("#q")!.style.getPropertyValue("--paper-around")).toBe("120px");
    expect(doc.querySelector<HTMLElement>("#l")!.style.getPropertyValue("--paper-around")).toBe("160px");
  });

  it("the margins and the padding of the document on the screen are not taken from the sheet", () => {
    const { pane, doc } = article(
      `<span class="katex" id="f"><span class="katex-html"><span class="katex-base" id="fb">wide</span></span></span>
       <div class="table-wrapper"><table><tbody><tr><td>a</td></tr></tbody></table></div>`,
    );
    box(pane, 0, 1600);
    box(doc, 320, 1280);
    box(doc.querySelector(".table-wrapper")!, 368, 1232);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => (
      { fontSize: "10px", ...(el === doc ? { paddingLeft: "48px", paddingRight: "48px" } : {}) } as CSSStyleDeclaration
    ));
    measurePaperWidths([pane]);
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-around")).toBe("0px");
    expect(doc.querySelector<HTMLElement>("td")!.style.getPropertyValue("--paper-table-around")).toBe("0px");
  });

  it("gives a formula inside an admonition's table its surrounding room, not a column share", () => {
    const { doc } = article(
      `<div class="admonitionblock note"><table><tbody><tr><td class="icon">i</td><td class="content">
        <span class="katex-display"><span class="katex" id="f"><span class="katex-html"><span class="katex-base" id="fb">wide</span></span></span></span>
      </td></tr></tbody></table></div>`,
    );
    box(doc.querySelector("#fb")!, 160, 560);
    box(doc.querySelector(".katex-display")!, 160, 640);
    box(doc.querySelectorAll("td")[1]!, 120, 720);
    fontSize(20);

    measurePaperWidths([doc]);

    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-em")).toBe("20");
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-around")).toBe("240px");
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-cell")).toBe("");
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-tag")).toBe("");
  });

  it("measures only the longest word of each column and honours rowspan when assigning cells", () => {
    const { doc } = article(
      `<div class="table-wrapper"><table id="t"><tbody>
        <tr><td id="g" rowspan="2">Group with a long name</td><td id="one">one</td></tr>
        <tr><td id="two">two</td><td id="three">three</td></tr>
      </tbody></table></div>`,
    );
    const table = doc.querySelector<HTMLTableElement>("#t")!;
    // Widths the cells would have with a min-content layout (word + padding).
    for (const [id, width] of Object.entries({ g: 100, one: 40, two: 50, three: 60 })) box(doc.querySelector(`#${id}`)!, 0, width);
    fontSize(10);

    measurePaperWidths([doc]);

    expect(table.getAttribute("data-paper-measured")).toBe("");
    // The text is 10px on the screen and 16px on paper, and 1px more is for the round of the engine.
    expect(doc.querySelector<HTMLElement>("#g")!.style.getPropertyValue("--paper-word")).toBe("161px");
    expect(doc.querySelector<HTMLElement>("#two")!.style.getPropertyValue("--paper-word")).toBe("81px");
    expect(doc.querySelector<HTMLElement>("#three")!.style.getPropertyValue("--paper-word")).toBe("97px");
    expect(doc.querySelector<HTMLElement>("#three")!.style.getPropertyValue("--paper-share-wide")).toBe("0.2861");
    expect(table.style.getPropertyValue("--paper-width")).toBe("");
    expect(table.querySelector("colgroup")).toBeNull();
    expect(table.style.tableLayout).toBe("");
  });

  it("with no room for all, a long word does not take the room of the short ones", () => {
    const { doc } = article(
      `<div class="table-wrapper"><table id="t"><tbody>
        <tr><td id="short">short</td><td id="path">a/very/long/path</td><td id="other">other</td></tr>
        <tr><td id="both" colspan="2">x</td><td>y</td></tr>
      </tbody></table></div>`,
    );
    box(doc.querySelector(".table-wrapper")!, 100, 740);
    for (const td of doc.querySelectorAll("td")) box(td, 0, 10);
    box(doc.querySelector("#short")!, 0, 50);
    box(doc.querySelector("#path")!, 0, 900);
    box(doc.querySelector("#other")!, 0, 50);
    fontSize(10);

    measurePaperWidths([doc]);

    const read = (id: string) => ["--paper-word", "--paper-share-wide", "--paper-share-middle", "--paper-share-narrow", "--paper-share-third", "--paper-table-around"]
      .map((name) => doc.querySelector<HTMLElement>(`#${id}`)!.style.getPropertyValue(name));
    // 128px are around the table: 512, 312, 172 and 72px are left of each sheet. Each short
    // one has its 81px while a third of the room is more, and the path has the rest.
    expect(read("short")).toEqual(["81px", "0.1582", "0.2596", "0.3333", "0.3333", "128px"]);
    expect(read("path")).toEqual(["1441px", "0.6836", "0.4808", "0.3333", "0.3333", "128px"]);
    expect(read("other")).toEqual(["81px", "0.1582", "0.2596", "0.3333", "0.3333", "128px"]);
    expect(read("both")).toEqual(["1522px", "0.8418", "0.7404", "0.6667", "0.6667", "128px"]);
  });

  it("the style of the paper takes the parts of the widest sheet that fits", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/index.css"), "utf8");
    const takes = (name: string) => `.doc-body table[data-paper-measured] :is(th, td) { --paper-share: var(--paper-share-${name}); }`;
    expect(Object.keys(SHEETS)).toEqual(["third", "narrow", "middle", "wide"]);
    // The room that Chrome gives on paper to three documents beside each other, to two,
    // and to one on A5 and on A4. A width over the real one breaks the short words.
    expect(SHEETS.third).toBeLessThanOrEqual(211);
    expect(SHEETS.narrow).toBeLessThanOrEqual(328);
    expect(SHEETS.middle).toBeLessThanOrEqual(447);
    expect(SHEETS.wide).toBeLessThanOrEqual(681);
    // In this order, for the last one that applies is the one that counts.
    expect(css.replace(/\s+/g, " ")).toContain([
      takes("third"),
      `@container (min-width: ${SHEETS.narrow}px) { ${takes("narrow")} }`,
      `@container (min-width: ${SHEETS.middle}px) { ${takes("middle")} }`,
      `@container (min-width: ${SHEETS.wide}px) { ${takes("wide")} }`,
    ].join(" "));
  });

  it("a formula in a cell has the room of its column, without the padding, and asks for its own width", () => {
    const { doc } = article(
      `<div class="table-wrapper"><table id="t"><tbody><tr>
        <td id="c1">label</td>
        <td id="c2"><span class="katex" id="f"><span class="katex-html"><span class="katex-base" id="fb">wide</span></span></span></td>
      </tr></tbody></table></div>`,
    );
    box(doc.querySelector(".table-wrapper")!, 100, 740);
    box(doc.querySelector("#fb")!, 0, 980);
    box(doc.querySelector("#c1")!, 0, 100);
    box(doc.querySelector("#c2")!, 0, 20);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => (
      { fontSize: "20px", ...(el.id === "c2" ? { paddingLeft: "8px", paddingRight: "10px", borderLeftWidth: "1px", borderRightWidth: "1px" } : {}) } as CSSStyleDeclaration
    ));

    measurePaperWidths([doc]);

    const read = (id: string, name: string) => doc.querySelector<HTMLElement>(`#${id}`)!.style.getPropertyValue(name);
    // The text is 20px on the screen and 16px on paper; the padding is the same.
    expect([read("c1", "--paper-word"), read("c1", "--paper-share-wide")]).toEqual(["81px", "0.1446"]);
    expect([read("c2", "--paper-word"), read("c2", "--paper-share-wide")]).toEqual(["805px", "0.8554"]);
    // The 80px around the table, and the 20px of the cell with the 1px. Its part of the
    // sheet comes from the cell.
    expect(["--paper-em", "--paper-around", "--paper-cell"].map((name) => read("f", name))).toEqual(["49", "80px", "21px"]);
  });

  it("puts back the place where a table and the document were scrolled", () => {
    const { pane, doc } = article('<div class="table-wrapper" id="w"><table id="t"><tbody><tr><td>a</td></tr></tbody></table></div>');
    const wrapper = doc.querySelector<HTMLElement>("#w")!;
    wrapper.scrollLeft = 90;
    pane.scrollTop = 40;
    fontSize(10);
    // As a browser does when the table gets narrow and short.
    const list = Object.getPrototypeOf(wrapper.classList) as DOMTokenList;
    const add = list.add;
    vi.spyOn(list, "add").mockImplementation(function (this: DOMTokenList, ...names) {
      if (names.includes("paper-measuring")) { wrapper.scrollLeft = 0; pane.scrollTop = 0; }
      add.apply(this, names);
    });
    measurePaperWidths([doc]);
    expect([wrapper.scrollLeft, pane.scrollTop]).toEqual([90, 40]);
    expect(doc.querySelector("#t")!.className).toBe("");
  });

  it("the indent of a list is counted in the size of the text of the paper, and never less than on the screen", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/asciidoc.css"), "utf8");
    expect(css.slice(css.indexOf("@media print"))).toMatch(new RegExp(`^@media print \\{\\s*\\.doc-body \\{[^}]*font-size: ${PAPER_FONT * 0.75}pt;`));
    for (const [font, around] of [[12, "106.6667px"], [16, "80px"], [24, "80px"]] as const) {
      const { doc } = article('<ul><li><span class="katex" id="f"><span class="katex-html"><span class="katex-base" id="fb">wide</span></span></span></li></ul>');
      box(doc.querySelector("li")!, 120, 760);
      fontSize(font);
      measurePaperWidths([doc]);
      expect([font, doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-around")]).toEqual([font, around]);
      restore();
    }
  });

  it('with "Wrap tables" on, a word is measured whole, also in what the cell has inside', () => {
    const style = document.createElement("style");
    style.textContent = ".doc-tables-wrap td, .doc-tables-wrap code { overflow-wrap: anywhere; word-break: break-word; white-space: nowrap; min-width: 90px }";
    document.head.append(style);
    const { doc } = article('<div class="table-wrapper"><table><tbody><tr><td>word</td><td><code>other</code></td></tr></tbody></table></div>');
    doc.classList.add("doc-tables-wrap");
    const td = doc.querySelector("td")!;
    const read = () => [td, doc.querySelector("code")!].map((el) => {
      const { overflowWrap, wordBreak } = getComputedStyle(el);
      return [overflowWrap, wordBreak].join(" ");
    });
    const seen: string[][] = [];
    vi.spyOn(td, "getBoundingClientRect").mockImplementation(() => {
      const { whiteSpace, minWidth } = getComputedStyle(td);
      seen.push([...read(), whiteSpace, minWidth]);
      return { left: 0, right: 40, width: 40 } as DOMRect;
    });
    measurePaperWidths([doc]);
    style.remove();
    expect(seen.length).toBeGreaterThan(0);
    for (const one of seen) expect(one).toEqual(["normal normal", "normal normal", "normal", "0"]);
  });

  it("a name with a hyphen asks for all of it, with the padding of its code, and a sentence with no spaces does not", () => {
    const { doc } = article(
      `<div class="table-wrapper"><table><tbody>
        <tr><td id="name"><code>connection-timeout</code> and <code>x</code></td></tr>
      </tbody></table><table><tbody><tr><td id="plain">connection timeout</td></tr></tbody></table></div>
      <div class="table-wrapper"><table><tbody><tr><td id="chinese">中文-中文中文中文中文</td></tr></tbody></table></div>
      <div class="table-wrapper"><table><tbody><tr><td id="formula"><span class="katex">a-b</span></td></tr></tbody></table></div>`,
    );
    for (const td of doc.querySelectorAll("td")) box(td, 0, 60);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => (
      { fontSize: "16px", ...(el.localName === "code" ? { paddingLeft: "3px", paddingRight: "4px", borderLeftWidth: "1px", borderRightWidth: "1px" } : {}) } as CSSStyleDeclaration
    ));
    const asked: string[] = [];
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      asked.push(this.toString());
      const widths = this.startContainer.parentElement!.closest(".katex") ? [] : [64, 41];
      return widths.map((width) => ({ width })) as unknown as DOMRectList;
    });

    measurePaperWidths([doc]);

    const word = (id: string) => doc.querySelector<HTMLElement>(`#${id}`)!.style.getPropertyValue("--paper-word");
    // Its two lines, 105px, and the 9px of the code; 1px more for the round of the engine.
    expect(word("name")).toBe("115px");
    expect(word("plain")).toBe("61px");
    expect(word("chinese")).toBe("61px");
    expect(word("formula")).toBe("61px");
    expect(asked).toEqual(["connection-timeout", "a-b"]);
  });

  it("a name with a part in bold is one name, and the ones of two lines of text are two", () => {
    const { doc } = article(["<code>connection-<b>timeout</b></code>", "<div>one-</div><div>two</div>", "one-<br>two", "<b>a</b> b-<i>c</i>"]
      .map((cell) => `<div class="table-wrapper"><table><tbody><tr><td>${cell}</td></tr></tbody></table></div>`).join(""));
    for (const td of doc.querySelectorAll("td")) box(td, 0, 10);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => (
      { fontSize: "16px", display: el.localName === "div" ? "block" : "inline", ...(el.localName === "code" ? { paddingLeft: "3px", paddingRight: "4px" } : {}) } as CSSStyleDeclaration
    ));
    // Each letter has 10px.
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      return [{ width: 10 * (this.endOffset - this.startOffset) }] as unknown as DOMRectList;
    });

    measurePaperWidths([doc]);

    // 18 letters and the 7px of the code; "one-"; "one-"; "b-c". 1px more for the engine.
    expect([...doc.querySelectorAll("td")].map((td) => td.style.getPropertyValue("--paper-word"))).toEqual(["188px", "41px", "41px", "31px"]);
  });

  it("sharesOf gives all that is asked while there is room, and never more than the sheet", () => {
    expect(sharesOf([5, 15], 40)).toEqual([0.25, 0.75]);
    expect(sharesOf([100, 5, 100], 45)).toEqual([20 / 45, 5 / 45, 20 / 45]);
    expect(sharesOf([0, 0], 40)).toEqual([0, 0]);
    for (const asks of [[1], [30, 30, 30], [2, 90, 7, 14, 500], [0, 3, 400]]) {
      const shares = sharesOf(asks, 40);
      expect(shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1);
      // Who gets less than it asks for has no less than any other.
      const width = shares.map((share) => share * Math.min(40, asks.reduce((sum, ask) => sum + ask, 0)));
      width.forEach((one, i) => { if (one < asks[i]! - 0.001) expect(one).toBeCloseTo(Math.max(...width)); });
    }
  });

  it("refuses a table with more than 100 columns, a colspan beyond it, or more than 20,000 cells", () => {
    const wide = Array.from({ length: 101 }, () => "<td>x</td>").join("");
    const { doc } = article(`<div class="table-wrapper"><table id="many"><tbody><tr>${wide}</tr></tbody></table></div>`);
    const colspan = Array.from({ length: 300 }, () => '<tr><td colspan="1000">x</td></tr>').join("");
    doc.insertAdjacentHTML("beforeend", `<div class="table-wrapper"><table id="span"><tbody>${colspan}</tbody></table></div>`);
    const long = "<tr><td>x</td></tr>".repeat(20_001);
    doc.insertAdjacentHTML("beforeend", `<div class="table-wrapper"><table id="cells"><tbody>${long}</tbody></table></div>`);
    const high = `<tr>${'<td rowspan="65000">x</td>'.repeat(99)}</tr>${"<tr></tr>".repeat(3000)}`;
    doc.insertAdjacentHTML("beforeend", `<div class="table-wrapper"><table id="high"><tbody>${high}</tbody></table></div>`);
    fontSize(10);
    for (const table of doc.querySelectorAll("table")) box(table.querySelector("td")!, 0, 20);

    measurePaperWidths([doc]);

    for (const id of ["many", "span", "cells", "high"]) {
      expect(doc.querySelector(`#${id}`)!.hasAttribute("data-paper-measured")).toBe(false);
      expect(doc.querySelector<HTMLElement>(`#${id} td`)!.style.getPropertyValue("--paper-word")).toBe("");
    }
    expect(doc.querySelector("style[data-paper-measuring]")).toBeNull();
  });

  it("gives a viewBox to a Kroki drawing that has none, from finite width and height", () => {
    const { doc } = article(
      `<div class="kroki"><svg id="no-vb" width="2400" height="300"></svg><svg id="has-vb" width="10" height="10" viewBox="0 0 20 20"></svg><svg id="bad" width="Infinity" height="NaN"></svg></div>`,
    );
    measurePaperWidths([doc]);
    expect(doc.querySelector("#no-vb")!.getAttribute("viewBox")).toBe("0 0 2400 300");
    expect(doc.querySelector("#has-vb")!.getAttribute("viewBox")).toBe("0 0 20 20");
    expect(doc.querySelector("#bad")!.hasAttribute("viewBox")).toBe(false);
  });

  it("writes nothing for a document with no formula, table or drawing, and refuses non-finite widths", () => {
    const { doc } = article("<p>plain text</p><span class='katex'><span class='katex-html'><span class='katex-base' id='bad'></span></span></span>");
    box(doc.querySelector("#bad")!, Number.NaN, Number.NaN);
    measurePaperWidths([doc]);
    expect(doc.querySelector(".katex")!.style.getPropertyValue("--paper-em")).toBe("");
    expect(doc.querySelector("colgroup")).toBeNull();
    expect(doc.querySelector("style[data-paper-measuring]")).toBeNull();
  });
});
