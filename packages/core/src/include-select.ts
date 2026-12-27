/**
 * The lines of a file that an AsciiDoc include selects with `lines=`, `tag=` or
 * `tags=`. The rules, with their exceptions, are those of Asciidoctor:
 * `#preprocessIncludeDirective`, `#filterLinesByLinenos` and `#filterLinesByTags`
 * in `@asciidoctor/core/src/reader.js`. The code is another one because there a
 * range makes one entry for each number in it, and a file can have a line in
 * which the search for a tag starts over at each letter.
 */

/** A file, for all the includes of a document that take a part of it. */
export interface FileLines {
  /** The lines that open or close a tag. */
  directives?: { ends: boolean; index: number; tag: string }[];
  lines: string[];
}

/** `null`: the include names no part, and all the file goes. */
export function selectLines(file: () => FileLines, attributes: Readonly<Record<string, unknown>>): string[] | null {
  if ("lines" in attributes) {
    const wanted = parseLines(String(attributes.lines ?? ""));
    return wanted && byNumber(file().lines, wanted);
  }
  const tags = parseTags(attributes);
  return tags && byTag(file(), tags);
}

export function linesOf(content: string): FileLines {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return { lines };
}

function split(value: string): string[] {
  const fields = value.split(value.includes(",") ? "," : ";");
  while (fields.at(-1) === "") fields.pop();
  return fields;
}

/** What does not start with a number is 0, and there is no line 0. */
function toInt(text: string): number {
  const value = Number.parseInt(text, 10);
  return Number.isNaN(value) ? 0 : Math.max(-1, Math.min(value, Number.MAX_SAFE_INTEGER));
}

interface Lines {
  /** After the last number of the others, all the rest. */
  open: boolean;
  ranges: [from: number, to: number][];
}

function parseLines(value: string): Lines | null {
  const ranges: Lines["ranges"] = [];
  let open = false;
  for (const field of split(value)) {
    const dots = field.indexOf("..");
    const from = toInt(dots < 0 ? field : field.slice(0, dots));
    const end = dots < 0 ? "" : field.slice(dots + 2);
    const to = toInt(end);
    if (dots < 0) ranges.push([from, from]);
    else if (end === "" || to < 0) {
      open = true;
      ranges.push([from, from]);
    } else if (from <= to) ranges.push([from, to]);
  }
  if (ranges.length === 0) return null;
  return { open, ranges: ranges.sort((a, b) => a[0] - b[0]) };
}

function byNumber(lines: string[], { open, ranges }: Lines): string[] {
  // Asciidoctor waits for the lowest number, and one below 1 never comes.
  if (ranges[0]![0] < 1) return [];
  const selected: string[] = [];
  let last = 0;
  for (const [from, to] of ranges) {
    for (let number = Math.max(from, last + 1); number <= to && number <= lines.length; number++) {
      selected.push(lines[number - 1]!);
    }
    last = Math.max(last, to);
  }
  if (open) for (let index = last; index < lines.length; index++) selected.push(lines[index]!);
  return selected;
}

/** Each tag, in the order in which they are written, and whether it is wanted. */
type Tags = Map<string, boolean>;

function parseTags(attributes: Readonly<Record<string, unknown>>): Tags | null {
  let fields: string[];
  if ("tag" in attributes) fields = [String(attributes.tag ?? "")];
  else if ("tags" in attributes) fields = split(String(attributes.tags ?? ""));
  else return null;
  const tags: Tags = new Map();
  for (const field of fields) {
    if (!field || field === "!") continue;
    if (field.startsWith("!")) tags.set(field.slice(1), false);
    else tags.set(field, true);
  }
  return tags.size > 0 ? tags : null;
}

/** The tag that a line opens or closes. Asciidoctor finds it with
 *  `/\b(?:tag|(e)nd)::(\S+?)\[\](?=$|[ \r])/`: it is a word that ends in `[]`. */
function directiveOf(line: string): { ends: boolean; tag: string } | null {
  if (!line.includes("::") || !line.includes("[]")) return null;
  for (const { 0: word, index } of line.matchAll(/\S+/g)) {
    if (!word.endsWith("[]")) continue;
    const next = line[index + word.length];
    if (next !== undefined && next !== " " && next !== "\r") continue;
    const start = /\b(?:tag|end)::/.exec(word);
    const tag = start ? word.slice(start.index + 5, -2) : "";
    if (tag) return { ends: start![0] === "end::", tag };
  }
  return null;
}

interface OpenTag {
  closed: boolean;
  selects: boolean;
  tag: string;
}

function byTag(file: FileLines, wanted: Tags): string[] {
  const tags = new Map(wanted);
  const [first] = tags;
  let base: boolean;
  let wildcard: boolean | undefined;
  const all = tags.get("**");
  const any = tags.get("*");
  tags.delete("**");
  tags.delete("*");
  if (all !== undefined) {
    base = all;
    if (any !== undefined) wildcard = any;
    else if (!all && [...tags.values()][0] === false) wildcard = true;
  } else if (any !== undefined) {
    base = first![0] === "*" ? !any : false;
    wildcard = any;
  } else {
    base = ![...tags.values()].includes(true);
  }

  const selected: string[] = [];
  const open: OpenTag[] = [];
  // Where each tag is open, so that no end looks through all of them.
  const byName = new Map<string, OpenTag[]>();
  let select = base;
  let next = 0;
  /** The lines up to the one at `end`, when they are wanted. */
  const take = (end: number) => {
    if (select) for (let index = next; index < end; index++) selected.push(file.lines[index]!);
    next = end + 1;
  };
  file.directives ??= file.lines.flatMap((line, index) => {
    const directive = directiveOf(line);
    return directive ? [{ ...directive, index }] : [];
  });
  for (const { ends, index, tag } of file.directives) {
    take(index);
    const active = open.at(-1);
    if (ends) {
      // An end out of its order takes only its own tag away.
      const closing = active?.tag === tag || tags.has(tag) ? byName.get(tag)?.pop() : undefined;
      if (!closing) continue;
      closing.closed = true;
      if (closing !== active) continue;
      while (open.at(-1)?.closed) open.pop();
      select = open.at(-1)?.selects ?? base;
      continue;
    }
    const own = tags.get(tag);
    if (own === undefined && wildcard === undefined) continue;
    select = own ?? (active && !select ? false : wildcard!);
    const opened = { closed: false, selects: select, tag };
    open.push(opened);
    const same = byName.get(tag);
    if (same) same.push(opened);
    else byName.set(tag, [opened]);
  }
  take(file.lines.length);
  return selected;
}
