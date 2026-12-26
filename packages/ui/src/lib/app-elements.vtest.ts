import { afterEach, describe, expect, it } from "vitest";
import { closestInApp, findInApp } from "./app-elements.ts";

afterEach(() => document.body.replaceChildren());

describe("an element of the app", () => {
  it.each([
    ["an article", '<article class="doc-body"><div class="name" id="taken"><b id="in">a</b></div></article>'],
    ["an article in an article", '<article class="doc-body"><div class="doc-body name" id="taken"><b id="in">a</b></div></article>'],
    ["an outline", '<div><div id="toc"><div class="name"><b id="in">a</b></div></div></div>'],
    ["the outline itself", '<div><div id="toc" class="name"><b id="in">a</b></div></div>'],
    ["a diagram seen alone", '<div class="diagram-viewer-transform"><svg class="name"><g id="in"></g></svg></div>'],
  ])("is never one of %s", (_what, html) => {
    document.body.innerHTML = `<main class="name">${html}<p class="name" id="own"></p></main>`;
    const main = document.querySelector("main")!;
    expect(closestInApp(document.querySelector("#in"), ".name")).toBe(main);
    expect(findInApp(main, ".name")!.id).toBe("own");
    document.querySelector("#own")!.remove();
    expect(findInApp(main, ".name")).toBeNull();
    main.className = "";
    expect(closestInApp(document.querySelector("#in"), ".name")).toBeNull();
  });

  it("can hold a document, as its article does", () => {
    document.body.innerHTML = '<article class="doc-body"><b>a</b></article>';
    const article = document.querySelector("article");
    expect(closestInApp(document.querySelector("b"), ".doc-body")).toBe(article);
    expect(findInApp(document, ".doc-body")).toBe(article);
  });

  it("is not found from nothing", () => {
    expect(closestInApp(null, ".name")).toBeNull();
  });
});
