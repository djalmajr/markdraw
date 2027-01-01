/**
 * The addresses of `include::` in an AsciiDoc text, as the preview reads
 * them: at the start of a line or of a cell of a table, also inside a
 * one-line condition (`ifdef::x[include::…]`).
 *
 * An include in a listing, source, literal, passthrough or fenced block
 * is followed too, as in the preview. Only a comment block (`////`) is
 * not followed, and a condition inside of it opens nothing. An attribute
 * entry inside a code block sets nothing. A cell without the `a` style
 * shows the words in the preview; References keeps the reference anyway.
 *
 * An attribute that the document itself defines before the line is used
 * with the value it has there (names are not case-sensitive, and the
 * ones that tell where the document is have the value of `placeOf`).
 * An attribute that only Asciidoctor, or another file, gives is not
 * known here: the address keeps it as written, as the preview asks for
 * that file. A condition the document alone cannot decide (`ifeval`, or
 * an attribute it does not give) counts as true: a reference too many
 * is better than a file that says that nobody uses it. Only a condition
 * that the document itself makes false takes the include away.
 */
import { DIRECTIVE, IN_A_CELL, placeOf } from "./includes.ts";

export function scanAdocIncludes(content: string, sourceFilePath = ""): string[] {
  const targets: string[] = [];
  const attributes = new Map<string, string>();
  if (sourceFilePath) {
    for (const [name, value] of Object.entries(placeOf(sourceFilePath))) {
      if (value) attributes.set(name, value);
    }
  }
  let comment = "";
  let code = "";
  /** Inside an `====` example block: includes are followed, but what
   *  sets an attribute does not count. */
  let example = "";
  let table = "";
  /** Whether each open `ifdef::…[]` / `ifndef::…[]` / `ifeval::…` block holds. */
  const conditions: boolean[] = [];
  /** An attribute entry whose value goes on in the next line. */
  let continuation: { name: string; value: string } | null = null;
  /** Whether the next line starts a block: an attribute entry counts
   *  only there, in every place of the document. */
  let atStart = true;
  let prevLine = "";
  if (!content.includes("include::")) return [];
  if (content.startsWith("\ufeff")) content = content.slice(1);
  let start = 0;
  for (let at = content.indexOf("\n"); at >= 0; at = content.indexOf("\n", start)) {
    scanLine(content.slice(start, at));
    start = at + 1;
  }
  scanLine(content.slice(start));
  return targets;

  function scanLine(rawLine: string) {
    const wasContinuation = continuation !== null;
    try {
      scanLineInner(rawLine);
    } finally {
      const line = rawLine.trimEnd();
      atStart = wasContinuation || isBlockBoundary(line, prevLine);
      prevLine = line;
    }
  }

  /** The next line starts a block after a blank line, a fence, a
   *  title, an author line, a condition or another entry. */
  function isBlockBoundary(line: string, prev: string): boolean {
    if (!line || line.startsWith("//") || /^\/{4,}[ \t]*$/.test(line)) return true;
    if (/^(-{4,}|\.{4,}|\+{4,}|={4,}|[|,:!]={3,}|```.*)$/.test(line)) return true;
    if (/^=+\s+\S/.test(line)) return true;
    if (line.startsWith("endif::") || line.startsWith("ifeval::") || line.startsWith("ifdef::") || line.startsWith("ifndef::")) return true;
    if (/^:(!)?[^:\s!]+:\s*.*$/.test(line)) return true;
    // The author line of the document follows its title.
    return /^=\s+\S/.test(prev);
  }

  function scanLineInner(rawLine: string) {
    const last = rawLine.charCodeAt(rawLine.length - 1);
    const line = last === 32 || last === 9 || last === 13 ? rawLine.trimEnd() : rawLine;
    if (continuation) {
      // As in the preview, the backslash stays in the value and the
      // lines it goes on to are read, but give nothing to it.
      if (rawLine.replace(/\r$/, "").endsWith("\\")) return;
      attributes.set(continuation.name, continuation.value);
      continuation = null;
      return;
    }
    if (comment) {
      if (line === comment) comment = "";
      return;
    }
    // As in the preview, a condition counts in every block but a comment, and
    // what it leaves out opens and closes no block.
    if (line.startsWith("endif::")) {
      conditions.pop();
      return;
    }
    if (line.startsWith("ifeval::")) {
      // The document alone cannot decide it: it counts as true.
      conditions.push(true);
      return;
    }
    const block = line.startsWith("ifdef::") || line.startsWith("ifndef::")
      ? /^(ifn?def)::([^\s\[]*)\[\]$/.exec(line)
      : null;
    if (block) {
      conditions.push(holds(block[1] === "ifdef", block[2]!));
      return;
    }
    if (conditions.includes(false)) return;
    if (code) {
      // The block is read as text, and its includes are followed; only
      // what sets an attribute does not count.
      if (code.startsWith("```") ? /^```/.test(line) : line === code) code = "";
      else if (line.includes("include::")) targets.push(...findOnLine(line, false, attributes));
      return;
    }
    if (example) {
      if (line === example) example = "";
      else if (line.includes("include::")) targets.push(...findOnLine(line, false, attributes));
      return;
    }
    if (/^={4,}[ \t]*$/.test(line)) {
      example = line.replace(/[ \t]*$/, "");
      return;
    }
    if (line[0] === "/" && /^(\/{4,})[ \t]*$/.test(line)) {
      comment = line.replace(/[ \t]*$/, "");
      return;
    }
    const fence = (line[0] === "-" || line[0] === "." || line[0] === "+" || line[0] === "`")
      ? /^(-{4,}|\.{4,}|\+{4,}|```.*)$/.exec(line)
      : null;
    if (fence) {
      code = fence[1]!;
      return;
    }
    if (table) {
      if (line === table) table = "";
      else if (line.includes("include::")) targets.push(...findOnLine(line, true, attributes));
      return;
    }
    if (line[0] === "|" || line[0] === "," || line[0] === "!" || line[0] === ":") {
      if (/^[|,:!]={3,}[ \t]*$/.test(line)) {
        table = line.replace(/[ \t]*$/, "");
        return;
      }
    }
    if (line.startsWith("//")) return;
    if (!line) return;
    if (line[0] === ":" && atStart) {
      const unset = /^:!(?![\s:])/.test(line) ? /^:!?([^:\s!]+):\s*$/ : null;
      const entry = unset
        ? /^:(!)?([^:\s!]+):\s*(.*)$/.exec(line)
        : /^:([^:\s!]+)(!)?\s*:\s*(.*)$/.exec(line);
      if (entry) {
        const isUnset = unset !== null || entry[2] === "!";
        const name = (unset ? entry[2]! : entry[1]!).toLowerCase();
        if (isUnset) {
          attributes.delete(name);
        } else {
          const value = entry[3]!.trim();
          if (value.endsWith("\\")) continuation = { name, value };
          else attributes.set(name, value);
        }
        return;
      }
    }
    if (line.includes("include::")) targets.push(...findOnLine(line, false, attributes));
  }

  /** `ifdef::a,b[]` is true when one of them is set, `ifdef::a+b[]` when
   *  all of them are; `ifndef` is the negation of each. */
  function holds(isIfdef: boolean, names: string): boolean {
    return holdsCondition(isIfdef, names, attributes);
  }
}

/** Attributes Asciidoctor gives on its own, that the document need not set. */
const BUILTINS = new Set(["backend", "backend-html5"]);
/** The built-in character attributes of Asciidoctor, with their values. */
const BUILTIN_VALUES: Record<string, string> = { sp: " " };

/** `ifdef::a,b[]` is true when one of them is set, `ifdef::a+b[]` when
 *  all of them are; `ifndef` is the negation of each. */
function holdsCondition(isIfdef: boolean, names: string, attributes: ReadonlyMap<string, string>): boolean {
  const groups = names.split(",").map((group) => group.split("+").filter(Boolean));
  const anyGroup = groups.some((group) => group.length > 0
    && group.every((name) => attributes.has(name.toLowerCase()) || BUILTINS.has(name.toLowerCase())));
  return isIfdef ? anyGroup : !anyGroup;
}

function expand(address: string, attributes: ReadonlyMap<string, string>): string {
  let text = address;
  for (let pass = 0; pass < 8; pass++) {
    if (!/\{[^\s{}]+\}/.test(text)) return text;
    const next = text.replace(/\{([^\s{}]+)\}/g, (all, name: string) => attributes.get(name.toLowerCase()) ?? BUILTIN_VALUES[name.toLowerCase()] ?? all);
    if (next === text) return text;
    text = next;
  }
  return text;
}

/** A one-line condition around an include is unwrapped, as it is read:
 *  only when the condition holds with the attributes defined so far.
 *  One the document cannot decide counts as true. */
function unwrapConditions(text: string, attributes: ReadonlyMap<string, string>): string {
  if (!text.includes("ifdef::") && !text.includes("ifndef::")) return text;
  for (;;) {
    const at = Math.min(
      ...["ifdef::", "ifndef::"].map((mark) => text.indexOf(mark)).filter((i) => i >= 0),
    );
    if (!Number.isFinite(at)) return text;
    const condition = /^(ifn?def)::([^\s\[]*)\[(.*)\]$/.exec(text.slice(at));
    if (!condition) return text;
    if (!holdsCondition(condition[1] === "ifdef", condition[2]!, attributes)) return text.slice(0, at);
    text = text.slice(0, at) + condition[3]!;
  }
}

function findOnLine(line: string, inTable: boolean, attributes: ReadonlyMap<string, string>): string[] {
  const text = unwrapConditions(line, attributes);
  const first = DIRECTIVE.exec(text);
  if (first) return [expand(first[1]!, attributes)];
  if (!inTable) return [];
  const targets: string[] = [];
  for (const match of text.matchAll(IN_A_CELL)) {
    const start = match.index + "include::".length;
    const bracket = text.indexOf("[", start);
    if (bracket > start) targets.push(expand(text.slice(start, bracket).trimEnd(), attributes));
  }
  return targets;
}
