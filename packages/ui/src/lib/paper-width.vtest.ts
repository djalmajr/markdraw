// MRK-299 — what is measured before the paper, and what is left on the screen.
// happy-dom has no layout: the numbers come from the browser in the print probes.
// Here the synthetic layout checks the reads, the writes, the limits and the
// hostile values.
import { afterEach, describe, expect, it, vi } from "vitest";
import { measurePaperWidths, sharesOf } from "./paper-width.ts";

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
    box(doc.querySelector("#tag")!, 0, 5000);
    fontSize(20);

    measurePaperWidths([doc]);

    // 600px / 20px = 30em; 2000px and the tag are not unbreakable parts.
    expect(katex.style.getPropertyValue("--paper-em")).toBe("30");
    expect(katex.style.getPropertyValue("--paper-around")).toBe("80px");
    expect(katex.style.getPropertyValue("--paper-share")).toBe("1");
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

    // blockquote p: 100px on each side. li: 120px on the left + 120px on the right.
    expect(doc.querySelector<HTMLElement>("#q")!.style.getPropertyValue("--paper-around")).toBe("200px");
    expect(doc.querySelector<HTMLElement>("#l")!.style.getPropertyValue("--paper-around")).toBe("240px");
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
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-around")).toBe("320px");
    expect(doc.querySelector<HTMLElement>("#f")!.style.getPropertyValue("--paper-share")).toBe("1");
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
    // Column 0: Group 10em. Column 1: max(one 4em, two 5em) = 5em. Column 2: three 6em.
    expect(doc.querySelector<HTMLElement>("#g")!.style.getPropertyValue("--paper-word")).toBe("10em");
    expect(doc.querySelector<HTMLElement>("#two")!.style.getPropertyValue("--paper-word")).toBe("5em");
    expect(doc.querySelector<HTMLElement>("#three")!.style.getPropertyValue("--paper-word")).toBe("6em");
    expect(doc.querySelector<HTMLElement>("#three")!.style.getPropertyValue("--paper-share")).toBe("0.2857");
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
    box(doc.querySelector(".table-wrapper")!, 40, 760);
    for (const td of doc.querySelectorAll("td")) box(td, 0, 10);
    box(doc.querySelector("#short")!, 0, 50);
    box(doc.querySelector("#path")!, 0, 900);
    box(doc.querySelector("#other")!, 0, 50);
    fontSize(10);

    measurePaperWidths([doc]);

    const read = (id: string) => ["--paper-word", "--paper-share", "--paper-table-around"].map((name) => doc.querySelector<HTMLElement>(`#${id}`)!.style.getPropertyValue(name));
    // Of 40em, 5 for each short one: the 30 that are left are for the path.
    expect(read("short")).toEqual(["5em", "0.125", "80px"]);
    expect(read("path")).toEqual(["90em", "0.75", "80px"]);
    expect(read("other")).toEqual(["5em", "0.125", "80px"]);
    expect(read("both")).toEqual(["95em", "0.875", "80px"]);
  });

  it("two documents side by side have half of the sheet each", () => {
    const table = '<div class="table-wrapper"><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></div>';
    const panes = [article(table), article(table)];
    for (const { doc } of panes) {
      box(doc.querySelectorAll("td")[0]!, 0, 150);
      box(doc.querySelectorAll("td")[1]!, 0, 300);
    }
    fontSize(10);
    const shares = () => [...panes[0]!.doc.querySelectorAll("td")].map((td) => td.style.getPropertyValue("--paper-share"));
    measurePaperWidths([panes[0]!.doc]);
    expect(shares()).toEqual(["0.375", "0.625"]);
    measurePaperWidths(panes.map(({ doc }) => doc));
    expect(shares()).toEqual(["0.5", "0.5"]);
  });

  it("a formula in a cell has the room of its column, without the padding, and asks for its own width", () => {
    const { doc } = article(
      `<div class="table-wrapper"><table id="t"><tbody><tr>
        <td id="c1">label</td>
        <td id="c2"><span class="katex" id="f"><span class="katex-html"><span class="katex-base" id="fb">wide</span></span></span></td>
      </tr></tbody></table></div>`,
    );
    box(doc.querySelector(".table-wrapper")!, 40, 760);
    box(doc.querySelector("#fb")!, 0, 980);
    box(doc.querySelector("#c1")!, 0, 100);
    box(doc.querySelector("#c2")!, 0, 20);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => (
      { fontSize: "20px", ...(el.id === "c2" ? { paddingLeft: "8px", paddingRight: "10px", borderLeftWidth: "1px", borderRightWidth: "1px" } : {}) } as CSSStyleDeclaration
    ));

    measurePaperWidths([doc]);

    const read = (id: string, name: string) => doc.querySelector<HTMLElement>(`#${id}`)!.style.getPropertyValue(name);
    expect([read("c1", "--paper-word"), read("c1", "--paper-share")]).toEqual(["5em", "0.125"]);
    expect([read("c2", "--paper-word"), read("c2", "--paper-share")]).toEqual(["50em", "0.875"]);
    expect([read("f", "--paper-em"), read("f", "--paper-share")]).toEqual(["49", "0.875"]);
    // Its part of what is around the table (80px), the 20px of the cell, and 1px.
    expect(read("f", "--paper-around")).toBe("91px");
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
