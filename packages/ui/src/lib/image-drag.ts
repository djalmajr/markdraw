import { imagePath, isUrl } from "@markdraw/core/image-address.ts";
import { isAdocFile, isMdFile } from "@markdraw/core/utils.ts";

/** The drag type a preview puts on a drag that starts on one of its images.
 *  The editor reads only this one: `text/plain`, `text/uri-list` and
 *  `text/html` carry the same image in the form of the document that shows
 *  it, for the chat and for other programs. */
export const IMAGE_DRAG_TYPE = "application/x-markdraw-preview-image";

export type ImageDocumentKind = "markdown" | "asciidoc" | "other";

/** What the preview knows of an image when a drag starts on it. `address`
 *  is the address as the document has it, before the preview rewrote it to
 *  one the app can load (`asset:`, `blob:`); `sourcePath` is the document's
 *  path from the open folder. */
export interface PreviewImageDrag {
  address: string;
  alt: string;
  sourcePath: string | null;
  sourceRootId: string | null;
  sourceTabId: string | null;
  kind: ImageDocumentKind;
}

/** The document a drop lands in. `documentPath` / `documentRootId` are the
 *  target's path from its open folder and that folder's id: without them a
 *  drop from another document writes nothing, because the address that
 *  leads from the target to the file cannot be computed. */
export interface ImageDropTarget {
  kind: ImageDocumentKind;
  fileName: string | null | undefined;
  documentPath?: string | null;
  documentRootId?: string | null;
  documentKey?: string | null;
  /** The document's text as it stands: the `:imagesdir:` of an AsciiDoc
   *  document is read from it. */
  docText: string;
}

export function imageDocumentKind(fileName: string | null | undefined): ImageDocumentKind {
  if (!fileName) return "other";
  if (isMdFile(fileName)) return "markdown";
  if (isAdocFile(fileName)) return "asciidoc";
  return "other";
}

/** An address that only the app can load (`media-asset.ts`): Windows has `http:` in it. */
export function isAppAddress(address: string): boolean {
  return /^(?:asset:|blob:|https?:\/\/asset(?:\.page)?\.localhost(?:[/:]|$))/i.test(address.trim());
}

/** An address of the internet: it goes, as it is, in any document. */
export function isWebAddress(address: string): boolean {
  return /^https?:\/\//i.test(address.trim()) && !isAppAddress(address);
}

/** An address of a file of the document, as written there: no scheme and
 *  no host. `asset:`, `blob:` and `data:` are not document addresses. A `:` in
 *  a name is, where the preview shows such a file (`isUrl`). */
export function isDocumentAddress(address: string): boolean {
  const text = address.trim();
  return text !== "" && !isUrl(text) && !isAppAddress(text) && !text.startsWith("//");
}

/** The path, from the open folder, of the file that `address` names in the
 *  document at `sourcePath`, by the one rule of `packages/core` (`imagePath`). */
export function resolveImageFilePath(address: string, sourcePath: string | null): string | null {
  return sourcePath === null ? null : imagePath(address, sourcePath);
}

/** The folders and the name of a path, with no `.` and no `..` that has a folder to leave. */
function segmentsOf(path: string): string[] {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === ".." && out.length > 0 && out.at(-1) !== "..") out.pop();
    else if (part !== "" && part !== ".") out.push(part);
  }
  return out;
}

/** The address that leads from the folder `fromDir` (a path from the open
 *  folder) to the file at `filePath`, in the same folder. */
export function relativeImageAddress(fromDir: string, filePath: string): string {
  const { up, down } = wayBetween(fromDir, filePath);
  return "../".repeat(up) + down;
}

/** How many folders to leave, and what comes after. `isKnown`: none of them is a `..`. */
function wayBetween(fromDir: string, filePath: string): { up: number; down: string; isKnown: boolean } {
  const from = segmentsOf(fromDir);
  const to = segmentsOf(filePath);
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common]) common += 1;
  return { up: from.length - common, down: to.slice(common).join("/"), isKnown: from[common] !== ".." };
}

const DOCDIR = /^\{docdir\}(?=\/|$)/;

/** The `:imagesdir:` that holds where an image is dropped: the last one,
 *  as Asciidoctor takes the last. */
export function parseImagesdir(text: string): string | undefined {
  let imagesdir: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^:imagesdir:\s*(.+?)\s*$/.exec(line);
    if (match) imagesdir = match[1];
  }
  return imagesdir;
}

/** The address of `filePath` as a document in the folder `docDir` writes it under its
 *  `imagesdir`; both paths are from the same place. Null when the folder of the images is
 *  not known here: it has the name of another attribute, or leaves that place. */
function addressUnder(imagesdir: string, docDir: string, filePath: string): string | null {
  const dir = imagesdir.replace(DOCDIR, "");
  if (dir.includes("{")) return null;
  const { up, down, isKnown } = wayBetween(`${docDir}/${dir}`, filePath);
  if (!isKnown) return null;
  // To Asciidoctor `{docdir}` is a folder more, and the first `..` after the others leaves it.
  const way = "../".repeat(up) + down;
  return DOCDIR.test(imagesdir) && way.startsWith("../") ? `../${way}` : way;
}

/** In AsciiDoc a comma, a quote or an `=` makes more attributes of the text (the size of
 *  the image): then it goes in quotes. The block form ends at the last `]` of its line,
 *  and shows a `\` before one; the one in a text ends at the first `]` without it. A `\`
 *  that would take the `]` or the quote after it is written by its number. */
function asciidocAlt(alt: string, placement: "block" | "inline"): string {
  const text = alt.replace(/\s*\r?\n\s*/g, " ").replace(/&(?=#?\w+;)/g, "&amp;");
  const isQuoted = /[,"=]/.test(text);
  let line = placement === "inline" ? text.replace(/\]/g, "\\]") : text;
  if (isQuoted || placement === "inline") line = line.replace(/\\+(?="|$)/g, (marks) => "&#92;".repeat(marks.length));
  return isQuoted ? `"${line.replace(/"/g, '\\"')}"` : line;
}

/** The alt text as it can stand inside `[ ]` of Markdown: one image, nothing else. */
function escapeAlt(alt: string): string {
  return alt
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/&(?=#?\w+;)/g, "\\&");
}

/** A Markdown destination: bare when it can stand bare, in `< >` when it
 *  has a space or a parenthesis. The address is already an address (of the
 *  document, or of the internet): a `#` or a `?` stays, and only what
 *  cannot stand inside `< >` is changed. */
function markdownDestination(address: string): string {
  if (!/[\s()<>]/.test(address)) return address;
  return `<${address.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}>`;
}

/** An AsciiDoc target: a `[` or a `]` ends the macro, and a `"` or a
 *  line break ends the address, so those are percent-encoded. A `#` or
 *  a `?` stays: the address is already an address. */
function asciidocTarget(address: string): string {
  return address
    .replace(/\[/g, "%5B")
    .replace(/\]/g, "%5D")
    .replace(/"/g, "%22")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/** A name made from the path of a file, not an address: its `%`, `#`,
 *  `?` and space are encoded once, so the address that leads to the file
 *  is read back as the same file. */
function encodeFileAddress(address: string): string {
  return address
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\?/g, "%3F")
    .replace(/ /g, "%20");
}

/** The text a drop writes for an image of `address`: in the language of
 *  the document it lands in, with the address as that document has it.
 *  `block` is a line of its own (AsciiDoc `image::`), `inline` is in the
 *  middle of a text (AsciiDoc `image:`). An editor of another language
 *  gets the address alone. */
export function formatImageText(
  kind: ImageDocumentKind,
  address: string,
  alt: string,
  placement: "block" | "inline" = "block",
): string {
  if (kind === "markdown") return `![${escapeAlt(alt)}](${markdownDestination(address)})`;
  if (kind === "asciidoc") {
    return placement === "inline"
      ? `image:${asciidocTarget(address)}[${asciidocAlt(alt, placement)}]`
      : `image::${asciidocTarget(address)}[${asciidocAlt(alt, placement)}]`;
  }
  return address;
}

/** The text of the drag for the document that shows the image: what the
 *  chat and other programs get. */
export function previewImageDragText(payload: PreviewImageDrag): string {
  return formatImageText(payload.kind, payload.address, payload.alt, "block");
}

export function encodePreviewImageDrag(payload: PreviewImageDrag): string {
  return JSON.stringify(payload);
}

export function decodePreviewImageDrag(data: string): PreviewImageDrag | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.address !== "string" || typeof record.alt !== "string") return null;
  if (!isWebAddress(record.address) && !isDocumentAddress(record.address)) return null;
  const kind = record.kind;
  if (kind !== "markdown" && kind !== "asciidoc" && kind !== "other") return null;
  const stringOrNull = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  return {
    address: record.address,
    alt: record.alt,
    sourcePath: stringOrNull(record.sourcePath),
    sourceRootId: stringOrNull(record.sourceRootId),
    sourceTabId: stringOrNull(record.sourceTabId),
    kind,
  };
}

/** The address that leads from the target document to the file, or null
 *  when the drop writes nothing: the same document keeps the address as
 *  written there; another document of the same open folder gets the
 *  relative path; another open folder, or a target whose folder is not
 *  known, writes nothing. */
export function imageAddressForDrop(
  payload: PreviewImageDrag,
  target: ImageDropTarget,
): string | null {
  if (isWebAddress(payload.address)) return payload.address;
  if (!isDocumentAddress(payload.address)) return null;

  // The same document has the same tab id in both panes; two documents
  // with the same name in different folders do not.
  const sameDocument =
    payload.sourceTabId !== null && target.documentKey != null
      && payload.sourceTabId === target.documentKey;
  if (sameDocument) {
    // The address the converter gave already has the `imagesdir`: writing
    // it again would put it twice. Take one prefix off for AsciiDoc.
    const imagesdir = target.kind === "asciidoc" ? parseImagesdir(target.docText) : undefined;
    // An address from the root has no `imagesdir`, but for one from the root too.
    if (imagesdir !== undefined && payload.address.startsWith("/") === imagesdir.startsWith("/")) {
      return addressUnder(imagesdir, "", payload.address);
    }
    return payload.address;
  }

  if (
    payload.sourceRootId === null ||
    target.documentRootId == null ||
    payload.sourceRootId !== target.documentRootId ||
    !target.documentPath
  ) {
    return null;
  }
  const filePath = resolveImageFilePath(payload.address, payload.sourcePath);
  if (filePath === null) return null;
  const fromDir = target.documentPath.split("/").slice(0, -1).join("/");
  if (target.kind === "asciidoc") {
    const imagesdir = parseImagesdir(target.docText);
    if (imagesdir !== undefined) {
      // With a `:` in its name, Asciidoctor takes the folder for an address of the internet.
      if (/^[a-z][a-z0-9+.-]*:/i.test(imagesdir) || imagesdir.startsWith("/")) return null;
      const address = addressUnder(imagesdir, fromDir, filePath);
      return address === null ? null : encodeFileAddress(address);
    }
  }
  return encodeFileAddress(relativeImageAddress(fromDir, filePath));
}
