import { describe, expect, test } from "bun:test";
import { textChanges } from "./text-changes.ts";

/** What an editor does with the changes: all are of the text from before. */
function changed(before: string, after: string): string {
  let [text, at] = ["", 0];
  for (const { from, insert, to } of textChanges(before, after)) {
    if (from < at || to < from || to > before.length) throw new Error(`out of order or out of the text: ${from} to ${to}`);
    text += before.slice(at, from) + insert;
    at = to;
  }
  return text + before.slice(at);
}

describe("textChanges", () => {
  test("nothing for the same text", () => {
    expect(textChanges("a\nb", "a\nb")).toEqual([]);
  });

  test("only the word, in the middle of a line", () => {
    expect(textChanges("one two three\nend", "one 2 three\nend")).toEqual([{ from: 4, insert: "2", to: 7 }]);
  });

  test("two lines far apart are two changes, and what is between them is in none", () => {
    expect(textChanges("first\nkept\nlast", "first!\nkept\nlast?")).toEqual([
      { from: 5, insert: "!", to: 5 },
      { from: 15, insert: "?", to: 15 },
    ]);
  });

  test("any two texts: the changes make the second out of the first", () => {
    // Few letters and many ends of line: lines that repeat, empty ones, none.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    const text = () => Array.from({ length: next(9) }, () => "ab\n\n"[next(4)]).join("");
    for (let round = 0; round < 20_000; round += 1) {
      const [before, after] = [text(), text()];
      expect([before, after, changed(before, after)]).toEqual([before, after, after]);
    }
  });

  test("the first line and the last one of a long text: what is between them is in no change", () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i}`);
    const after = ["new", ...lines.slice(1, -1), "another", "end"];
    const [before, now] = [lines.join("\n"), after.join("\n")];
    expect(textChanges(before, now).map(({ from, to }) => to - from)).toEqual([6, 10]);
    expect(changed(before, now)).toBe(now);
  });

  test("two long texts with nothing in common are one change, and it does not take long", () => {
    const [before, after] = ["a", "b"].map((name) => Array.from({ length: 20_000 }, (_, i) => `${name} ${i} ${name}`).join("\n")) as [string, string];
    const start = performance.now();
    expect(textChanges(before, after)).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(changed(before, after)).toBe(after);
  });
});
