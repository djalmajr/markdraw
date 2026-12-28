/**
 * The names of other documents in an AsciiDoc text. Asciidoctor knows an
 * extension only in small letters, and on Linux `a.adoc` and `A.ADOC` are two
 * files: a name in capitals keeps its letters on the way to the link.
 */
import { escapeHtml } from "./utils.ts";

const EXTENSION = /\.(adoc|asciidoc|asc|ad)$/i;

/**
 * The address of the document `path`. The preview reads a page `x.html` as the
 * document `x.adoc`, which would lose the letters of any other extension: a name
 * whose extension is not all in small letters goes as it is, and opens that file.
 */
function addressOf(path: string, fragment = ""): string {
  const extension = EXTENSION.exec(path)![0];
  const address = extension === extension.toLowerCase() ? path.replace(EXTENSION, ".html") : path;
  return escapeHtml(`${address}${fragment}`);
}

const nameOf = (path: string) => path.split("/").pop()!.replace(EXTENSION, "");
const linkTo = (path: string, fragment: string | undefined, text: string) =>
  `pass:[<a href="${addressOf(path, fragment)}">${escapeHtml(text)}</a>]`;

/**
 * Pre-process inter-document xref macros into pass-through HTML links.
 *
 * Asciidoctor.js with `standalone: false` can't resolve inter-document xrefs
 * (generates `href="#"`). We convert them into `pass:[]` inline macros that
 * output proper `<a>` tags which our Preview click handler can intercept.
 *
 * Handles:
 * - `xref:path/file.adoc[Text]`
 * - `xref:path/file.adoc#section[Text]`
 * - `<<path/file.adoc#section,Text>>`
 * - `<<path/file.adoc,Text>>`
 * - `<<path/file.adoc>>`
 */
export function preprocessXrefs(content: string): string {
  // xref: macro syntax — xref:path.adoc[text] or xref:path.adoc#frag[text]
  content = content.replace(
    /xref:([^\[#\s]+(?:\.(?:adoc|asciidoc|asc|ad)))(#[^\[\s]*)?\[([^\]]*)\]/gi,
    (match, path: string, fragment: string | undefined, text: string) =>
      // Only the extension may be in capitals: `XREF:` is no macro.
      match.startsWith("xref:") ? linkTo(path, fragment, text || nameOf(path)) : match,
  );

  // <<path.adoc#frag,text>> shorthand with explicit text
  // NOTE: This must run before the no-text variant below, otherwise
  // the simpler regex would partially match inputs with comma+text.
  content = content.replace(
    /<<([^\s,>#]+\.(?:adoc|asciidoc|asc|ad))(#[^,>]*)?,\s*([^>]+)>>/gi,
    (_match, path: string, fragment: string | undefined, text: string) => linkTo(path, fragment, text),
  );

  // <<path.adoc>> or <<path.adoc#frag>> shorthand without text
  return content.replace(
    /<<([^\s,>#]+\.(?:adoc|asciidoc|asc|ad))(#[^,>]*)?>>/gi,
    (_match, path: string, fragment: string | undefined) => linkTo(path, fragment, nameOf(path)),
  );
}

/** The name to give Asciidoctor for an included file: by its extension it decides
 *  whether the directives inside (`include::`, `ifdef::`) are read. */
export function includeName(target: string): string {
  return target.replace(/\.[^./]+$/, (extension) => extension.toLowerCase());
}

/** `<<OTHER.ADOC#part>>` in an included file is not pre-processed: Asciidoctor
 *  takes the name for one without an extension, and adds `.html` to it. An address
 *  of another place is the one that the author wrote. */
export function restoreXrefNames(html: string): string {
  return html.replace(/(<a href="(?![a-z][a-z0-9+.-]*:|\/\/)[^"#]*(\.(?:adoc|asciidoc|asc|ad)))\.html(?=#)/gi, (match, name: string, extension: string) =>
    extension === extension.toLowerCase() ? match : name);
}
