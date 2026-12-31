/**
 * The ids of headings with the same text: `intro`, `intro-1`, `intro-2`. The two
 * libraries look for a free one from the start each time, so a file with ten
 * headings that is included 5,000 times takes minutes. Here each search starts
 * where the last one of the same text ended. The ids are the same.
 */
import { Section } from "@asciidoctor/core";

/** For each document (`taken`), the last number that each text got. */
const lastNumbers = new WeakMap<object, Map<string, number>>();

function freeId(id: string, taken: object, isTaken: (id: string) => boolean, separator: string, first: number): string {
  if (!isTaken(id)) return id;
  let numbers = lastNumbers.get(taken);
  if (!numbers) lastNumbers.set(taken, (numbers = new Map()));
  let number = numbers.get(id) ?? first;
  while (isTaken(`${id}${separator}${number}`)) number++;
  numbers.set(id, number);
  return `${id}${separator}${number}`;
}

type GenerateId = (title: string, document: any) => string;
const library = Section as unknown as { generateId: GenerateId };
const generateId = library.generateId;

library.generateId = (title, document) => {
  const refs: object | undefined = document.catalog?.refs;
  // The title can have the private mark of `docdir` in it: the id is the one
  // of the folder, not of the mark, and it must not change at each conversion.
  const mark = document.attributes?.docdir;
  const plain = document.attributes?.["docdir-plain"];
  const clean = typeof mark === "string" && typeof plain === "string" && title.includes(mark)
    ? title.replaceAll(mark, plain)
    : title;
  // The library takes the first id when the document has none.
  const id = generateId(clean, { attributes: document.attributes });
  const separator: string = document.attributes.idseparator ?? "_";
  // `uniqueIdStartIndex` of the library.
  return refs ? freeId(id, refs, (one) => one in refs, separator.slice(0, 1), 2) : id;
};

/** For `slugifyWithState` of markdown-it-anchor, which keeps the ids in `env`. */
export function uniqueSlug(slug: string, env: object): string {
  const slugs = (env as { markdownItAnchor?: { slugs?: object } }).markdownItAnchor?.slugs;
  return slugs ? freeId(slug, slugs, (one) => Object.hasOwn(slugs, one), "-", 1) : slug;
}
