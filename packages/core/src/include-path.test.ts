import { afterAll, describe, expect, it } from "bun:test";
import { convertAdoc, getIncludePaths } from "./asciidoc.ts";
import { createConverter } from "./converter.ts";
import { resolveIncludePath } from "./include-path.ts";
import { convertMarkdown, getMarkdownIncludePaths } from "./markdown.ts";

/** Written forms that leave the open folder, from a document in `docs`. */
const OUTSIDE = [
  "../../x.adoc",
  "./../../x.adoc",
  "part/../../../x.adoc",
  "..//..//x.adoc",
  // Out, and in again by the name of the folder.
  "../../ws/x.adoc",
  "/../x.adoc",
  "/part/../../x.adoc",
  "//x.adoc",
  "///x.adoc",
  "//server/share/x.adoc",
  "\\\\server\\share\\x.adoc",
  "/\\server/x.adoc",
];

describe("resolveIncludePath", () => {
  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "part/a.adoc"],
    ["Mozilla/5.0 (X11; Linux x86_64)", "docs/..\\part\\a.adoc"],
  ])("takes the system from the page: %s", (userAgent, path) => {
    const before = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    try {
      expect(resolveIncludePath("docs", "..\\part\\a.adoc")).toBe(path);
    } finally {
      if (before) Object.defineProperty(navigator, "userAgent", before);
      else delete (navigator as { userAgent?: string }).userAgent;
    }
  });

  it.each([true, false])("a path that leaves the open folder is refused (Windows: %p)", (windows) => {
    expect(OUTSIDE.map((target) => resolveIncludePath("docs", target, windows))).toEqual(OUTSIDE.map(() => null));
  });

  it.each([
    ["docs", "a.adoc", "docs/a.adoc"],
    ["docs", "./part/a.adoc", "docs/part/a.adoc"],
    ["docs", "../a.adoc", "a.adoc"],
    ["docs/deep", "../../other/a.adoc", "other/a.adoc"],
    ["docs", "part/../a.adoc", "docs/a.adoc"],
    ["docs", "part//a.adoc", "docs/part/a.adoc"],
    ["docs/deep", "/a.adoc", "a.adoc"],
    ["", "/docs/a.adoc", "docs/a.adoc"],
    ["", "a.adoc", "a.adoc"],
    ["docs", "um título ção.adoc", "docs/um título ção.adoc"],
    ["docs", "..a/...b.adoc", "docs/..a/...b.adoc"],
    // Nothing decodes a name: this is one of the folder.
    ["docs", "%2e%2e/%2e%2e/a.adoc", "docs/%2e%2e/%2e%2e/a.adoc"],
  ])("from %p, %p is %p", (dir, target, path) => {
    expect([resolveIncludePath(dir, target, false), resolveIncludePath(dir, target, true)]).toEqual([path, path]);
  });

  // What the path is on Windows, and elsewhere, where these are letters of a name.
  it.each([
    ["..\\..\\x.adoc", null, "docs/..\\..\\x.adoc"],
    ["..\\../x.adoc", null, "docs/..\\../x.adoc"],
    ["\\x.adoc", null, "docs/\\x.adoc"],
    ["C:\\x.adoc", null, "docs/C:\\x.adoc"],
    ["c:/x.adoc", null, "docs/c:/x.adoc"],
    ["C:x.adoc", null, "docs/C:x.adoc"],
    ["/C:/x.adoc", null, "C:/x.adoc"],
    ["part/C:x.adoc", null, "docs/part/C:x.adoc"],
    [".. /x.adoc", null, "docs/.. /x.adoc"],
    [".../x.adoc", null, "docs/.../x.adoc"],
    ["..\\part\\x.adoc", "part/x.adoc", "docs/..\\part\\x.adoc"],
  ])("%p is %p on Windows and %p elsewhere", (target, windows, elsewhere) => {
    expect([resolveIncludePath("docs", target, true), resolveIncludePath("docs", target, false)]).toEqual([windows, elsewhere]);
  });
});

/** A disk that answers for any path, and what it was asked for. */
function disk(files: Record<string, string>) {
  const asked: string[] = [];
  const readFile = async (path: string) => {
    asked.push(path);
    return files[path] ?? "text of another file";
  };
  return { asked, readFile };
}

describe("an include outside the open folder", () => {
  // As the app does: the includes are read here, and the worker makes the HTML.
  const worker = new Worker(new URL("./convert-worker.ts", import.meta.url).href);
  const app = createConverter(worker);
  afterAll(() => worker.terminate());

  const notice = (problem: string, address: string) =>
    `<span class="held-address include-notice include-${problem}" title="${address}"></span>`;
  const inCode = (target: string) => `----\ninclude::${target}[]\n----\n\ninclude::../a.adoc[]\n\n----\ninclude::${target}[]\n----`;
  const count = (html: string, text: string) => html.split(text).length - 1;

  it.each(OUTSIDE)("in AsciiDoc, %p is not asked for and gives the notice of one outside", async (target) => {
    const all = { filePath: "docs/main.adoc", fileContent: inCode(target) };
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { asked, readFile } = disk({ "a.adoc": "good text" });
      const { html } = await convert({ ...all, readFile });
      expect(asked).toEqual(["a.adoc"]);
      expect(count(html, notice("outside", target))).toBe(2);
      expect(count(html, "good text")).toBe(1);
    }
  });

  it.each(OUTSIDE)("in Markdown, %p is not asked for and gives the notice of one outside", async (target) => {
    const all = { filePath: "docs/main.md", fileContent: `<!-- include: ${target} -->\n\n<!-- include: a.md -->` };
    for (const convert of [app.convertMarkdown, convertMarkdown]) {
      const { asked, readFile } = disk({ "docs/a.md": "good text" });
      const { html } = await convert({ ...all, readFile });
      expect(asked).toEqual(["docs/a.md"]);
      expect(count(html, notice("outside", target))).toBe(1);
      expect(count(html, "good text")).toBe(1);
    }
  });

  it("does not show the file of the folder that has the rest of its path", async () => {
    const fileContent = "include::/x.adoc[]\n\n----\ninclude::../../x.adoc[]\n----";
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { asked, readFile } = disk({ "x.adoc": "text of x" });
      const { html } = await convert({ filePath: "docs/main.adoc", fileContent, readFile });
      expect(asked).toEqual(["x.adoc"]);
      expect(count(html, "text of x")).toBe(1);
      expect(html).toContain(notice("outside", "../../x.adoc"));
    }
  });

  it("in a file that was included, counts from the folder of that file", async () => {
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { asked, readFile } = disk({
        "docs/deep/a.adoc": "include::../../top.adoc[]\n\ninclude::../../../x.adoc[]",
        "top.adoc": "include::../y.adoc[]\n\ntop text",
      });
      const { html } = await convert({ filePath: "docs/main.adoc", fileContent: "include::deep/a.adoc[]", readFile });
      expect(asked).toEqual(["docs/deep/a.adoc", "top.adoc"]);
      expect(html).toContain("top text");
    }
    for (const convert of [app.convertMarkdown, convertMarkdown]) {
      const { asked, readFile } = disk({
        "docs/deep/a.md": "<!-- include: ../../top.md -->\n<!-- include: ../../../x.md -->",
        "top.md": "<!-- include: ../y.md -->\n\ntop text",
      });
      const { html } = await convert({ filePath: "docs/main.md", fileContent: "<!-- include: deep/a.md -->", readFile });
      expect(asked).toEqual(["docs/deep/a.md", "top.md"]);
      expect(html).toContain("top text");
    }
  });

  // MRK-376: the rule is for the address with the value of the attribute.
  it("an attribute in the address leads to a file of the folder, and not to one outside", async () => {
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { asked, readFile } = disk({ "part/x.adoc": "text of x" });
      const { html } = await convert({
        filePath: "docs/main.adoc", readFile,
        fileContent: ":up: ../..\n:in: ../part\n:root: //x\n\n----\ninclude::{up}/x.adoc[]\ninclude::{root}/x.adoc[]\ninclude::{in}/x.adoc[]\n----",
      });
      expect(asked).toEqual(["part/x.adoc"]);
      expect(html).toContain(`<pre>${notice("outside", "{up}/x.adoc")}\n${notice("outside", "{root}/x.adoc")}\ntext of x</pre>`);
    }
  });

  it("a name with braces and no such attribute is asked for as it is written, after the rule", async () => {
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { asked, readFile } = disk({ "docs/users-{id}.adoc": "text of users" });
      const { html } = await convert({
        filePath: "docs/main.adoc", readFile: async (path) => (path.includes("{nope}") ? readFile(path).then(() => null) : readFile(path)),
        fileContent: "x\n\ninclude::users-{id}.adoc[]\n\ninclude::{nope}/x.adoc[]\n\ninclude::../../{id}/x.adoc[]",
      });
      expect(asked).toEqual(["docs/users-{id}.adoc", "docs/{nope}/x.adoc"]);
      expect(count(html, "text of users")).toBe(1);
      expect(html).toContain(notice("missing", "{nope}/x.adoc"));
      expect(html).toContain(notice("outside", "../../{id}/x.adoc"));
      expect(count(html, "include-notice")).toBe(2);
    }
  });

  it("is not in the list of files to follow", () => {
    const adoc = OUTSIDE.map((target) => `include::${target}[]`).join("\n");
    expect(getIncludePaths(`${adoc}\ninclude::../a.adoc[]`, "docs")).toEqual(["a.adoc"]);
    const md = OUTSIDE.map((target) => `<!-- include: ${target} -->`).join("\n");
    expect(getMarkdownIncludePaths(`${md}\n<!-- include: ../a.md -->`, "docs")).toEqual(["a.md"]);
  });

  it("and one inside keeps its text, the order and the notice of a cycle", async () => {
    const files = {
      "docs/a b ção.adoc": "one\ntwo\nthree",
      "tags.adoc": "// tag::x[]\ntagged\n// end::x[]\nrest",
    };
    const fileContent = "----\ninclude::a b ção.adoc[lines=2..2]\ninclude::/tags.adoc[tag=x]\ninclude::../tags.adoc[]\n----";
    for (const convert of [app.convertAdoc, convertAdoc]) {
      const { html } = await convert({ filePath: "docs/main.adoc", fileContent, readFile: disk(files).readFile });
      // Without `tags`, the lines of the tags are text of the file, as in Asciidoctor.
      expect(html.replace(/<[^>]*>/g, "").trim()).toBe("two\ntagged\n// tag::x[]\ntagged\n// end::x[]\nrest");
    }
    for (const convert of [app.convertMarkdown, convertMarkdown]) {
      const { html } = await convert({
        filePath: "docs/main.md", fileContent: "<!-- include: a.md -->",
        readFile: disk({ "docs/a.md": "first <!-- include: .//a.md -->" }).readFile,
      });
      expect(html).toContain(`first ${notice("itself", ".//a.md")}`);
    }
  });
});
