/**
 * The names of other documents in an AsciiDoc text. Asciidoctor knows an
 * extension only in small letters, and on Linux `a.adoc` and `A.ADOC` are two
 * files: a name in capitals keeps its letters on the way to the link.
 *
 * There is no rewrite of the text before Asciidoctor reads it: it is the one
 * that knows what is a link and what is an example of one, in a block of
 * listing, of literal, of passthrough, of a comment or of inline code. The
 * `<<...>>` shorthand is the only one it gets wrong for a document: it
 * takes any extension for a reference of the same document, or turns it into
 * `.html`. An inline macro takes it over, in the place where Asciidoctor
 * reads the line, and the rest goes on as it does today.
 */
const EXTENSION = /\.(?:adoc|asciidoc|asc|ad)$/i;

/** The name of the file, without its extension. */
function nameOf(path: string): string {
  return path.split("/").pop()!.replace(EXTENSION, "");
}

/**
 * The address of the document `path`. Only a name whose extension is `.adoc`
 * in small letters goes to `.html`, as Asciidoctor writes it: any other
 * extension, in small letters or in capitals, keeps the name of the file, so
 * the preview opens that file and not a `.adoc` that is not there. A `"` in
 * the name would end the attribute in the HTML, so it is escaped here, once:
 * the rest of the address (`&`, `<`) already comes escaped from Asciidoctor.
 */
function addressOf(path: string, fragment: string): string {
  const address = path.endsWith(".adoc") ? path.slice(0, -5) + ".html" : path;
  return `${address}${fragment}`.replaceAll('"', "&quot;");
}

/** A `"` of an anchor or of a name, escaped the same way as the address. */
function escapeAddress(address: string): string {
  return address.replaceAll('"', "&quot;");
}

/**
 * The name back as it was written. Asciidoctor changes `--`, `...`, `'`,
 * `->`, `(C)` and the rest in the text before the macros run, so a name
 * `a--b.adoc` arrives as `a&#8212;&#8203;b.adoc`. This is the way back, for
 * the address and for the text that comes from the name.
 */
function unreplace(text: string): string {
  return text
    .replaceAll("&#8201;&#8212;&#8201;", " -- ")
    .replaceAll("&#8212;&#8203;", "--")
    .replaceAll("&#8230;&#8203;", "...")
    .replaceAll("&#8594;", "->")
    .replaceAll("&#8658;", "=>")
    .replaceAll("&#8592;", "<-")
    .replaceAll("&#8656;", "<=")
    .replaceAll("&#169;", "(C)")
    .replaceAll("&#174;", "(R)")
    .replaceAll("&#8482;", "(TM)")
    .replaceAll("&#8217;", "'");
}

/**
 * The path and the anchor of a target. A `#` of a character code
 * (`&#8217;`, `&#x2019;`) is not the start of an anchor.
 */
function splitTarget(target: string): { fragment: string; path: string } {
  for (let i = 0; i < target.length; i++) {
    if (target[i] !== "#") continue;
    if (/^#(?:\d+|x[0-9a-fA-F]+);/.test(target.slice(i))) continue;
    return { fragment: target.slice(i), path: target.slice(0, i) };
  }
  return { fragment: "", path: target };
}

/** The text of a `<<...>>` link, as the author wrote it. Asciidoctor takes
 *  no attribute out of `<<...>>` (unlike `xref:`, which splits on `,`), so
 *  nothing is taken out here either: `E=mc2`, `a=1 test` and `Go window=_blank`
 *  stay as written. */
function textOf(text: string | undefined, path: string): string {
  return text?.trim() ? text.trim() : nameOf(path);
}

/**
 * A target that starts with the private mark of `docdir` (`includes.ts`
 * gives Asciidoctor a `docdir` that no text has): the rest is relative to
 * the open folder, as an include with the same address is.
 */
function stripDocdirMark(target: string, doc: any): string {
  const mark = doc?.attributes?.docdir;
  return typeof mark === "string" && target.startsWith(`${mark}/`) ? target.slice(mark.length + 1) : target;
}

/**
 * The `<<...>>` shorthand of a document, as an inline macro of Asciidoctor.
 * Only a target that ends in a document extension is taken: the rest of the
 * shorthand (`<<id>>`, `<<id,text>>`) goes on with the library, which takes
 * it for an anchor of this document. A target with no anchor that names an
 * anchor of the document goes to the anchor, as it does there.
 */
export function registerDocumentXrefs(registry: any): void {
  registry.inlineMacro(function (this: any) {
    this.named("document-xref");
    this.contentModel("text");
    // At this point the text is escaped: `<<` is `&lt;&lt;`. The target is
    // short on purpose: a line of many `<<` with no end must fail fast, not
    // scan the rest of the line for each one of them. An escaped `\<<` is not
    // taken: the library's own handling of the escape would lose it here,
    // and then take the escaped text for a link. The text can go on in the
    // next line of the paragraph, as written.
    this.match(
      /(?<!\\)&lt;&lt;(?<target>[^\s,]{1,200}?\.(?:adoc|asciidoc|asc|ad)(?:#[^\s,]{0,200})?)(?:,(?<content>[\s\S]*?))?&gt;&gt;/i,
    );
    this.process(function (this: any, parent: any, target: string, attributes: any) {
      const doc = parent?.document ?? this.document;
      const split = splitTarget(stripDocdirMark(target, doc));
      const path = unreplace(split.path);
      const fragment = unreplace(split.fragment);
      const refs = doc?.catalog?.refs;
      // A file that this document includes whole, or the document itself, is
      // not another page: with an anchor, the link is to the anchor here.
      // The catalog names an included file without its extension, and a
      // partial include (`lines=`, `tag=`) has a null value.
      const included = doc?.catalog?.includes;
      if (
        fragment !== "" && included &&
        (included[path.replace(EXTENSION, "")] || path.replace(EXTENSION, "") === doc?.attributes?.docname)
      ) {
        return this.createInline(parent, "anchor", attributes.text ? textOf(attributes.text, path) : fragment.slice(1), {
          type: "xref",
          target: escapeAddress(fragment),
          attributes: {},
        });
      }
      if (fragment === "" && refs && Object.prototype.hasOwnProperty.call(refs, path)) {
        return this.createInline(parent, "anchor", attributes.text ? textOf(attributes.text, path) : `[${path}]`, {
          type: "xref",
          target: escapeAddress(`#${path}`),
          attributes: {},
        });
      }
      return this.createInline(parent, "anchor", textOf(attributes.text, path), {
        type: "xref",
        target: addressOf(path, fragment),
        attributes: {},
      });
    });
  });

  // `xref:` of a document: Asciidoctor takes the address as it writes it for
  // any other extension, but the text of one without a text is the whole
  // address. The name of the file, as before, and the address as above.
  registry.inlineMacro(function (this: any) {
    this.named("document-xref-macro");
    this.contentModel("text");
    this.match(
      /(?<!\\)xref:(?<target>[^\s\[]+?\.(?:[aA][dD][oO][cC]|[aA][sS][cC][iI][iI][dD][oO][cC]|[aA][sS][cC]|[aA][dD])(?:#[^\s\[]*)?)\[(?<content>(?:\\\]|[^\]])*?)\]/,
    );
    this.process(function (this: any, parent: any, target: string, attributes: any) {
      const doc = parent?.document ?? this.document;
      const split = splitTarget(stripDocdirMark(target, doc));
      const path = unreplace(split.path);
      const fragment = unreplace(split.fragment);
      // As in Asciidoctor, a comma splits the words from the attributes:
      // `Go,window=_blank` is the word `Go` in a new window, and `role=big`
      // alone is the name of the file with that role. What is not an
      // attribute stays in the words.
      let text: string = attributes.text ? attributes.text.replace(/\\\]/g, "]") : "";
      const given: Record<string, string> = {};
      if (text.includes(",")) {
        const [words, ...rest]: string[] = text.split(",");
        const kept = rest.filter((part: string) => !/^\s*\w+=/.test(part));
        if (kept.length < rest.length) {
          for (const part of rest) {
            const [key, value]: string[] = part.split("=").map((part: string) => part.trim());
            if ((key === "window" || key === "role") && value) given[key] = value;
          }
          text = words.trim() ? `${words.trim()}${kept.length > 0 ? `,${kept.join(",")}` : ""}` : "";
        }
      } else if (/^\w+=.+$/s.test(text)) {
        // A lone attribute, `role=big`, is the attribute, not the words.
        const [key, value]: string[] = text.split("=").map((part: string) => part.trim());
        if ((key === "window" || key === "role") && value) {
          given[key] = value;
          text = "";
        }
      }
      return this.createInline(parent, "anchor", text || nameOf(path), {
        type: "xref",
        target: addressOf(path, fragment),
        // `path` is what makes the converter read `window` and `role`.
        attributes: { ...given, path: addressOf(path, "") },
      });
    });
  });
}

/** The name to give Asciidoctor for an included file: by its extension it decides
 *  whether the directives inside (`include::`, `ifdef::`) are read. */
export function includeName(target: string): string {
  return target.replace(/\.[^./]+$/, (extension) => extension.toLowerCase());
}
