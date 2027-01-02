import { afterEach, beforeEach, describe, expect, it } from "vitest";

// What the page of the tests promises about `selectionchange`, as in a browser: after
// the code that changed the selection, once for several changes, and always.
describe("the news of a new selection", () => {
  let seen: string[] = [];
  let text: Text;
  const note = () => seen.push(getSelection()!.toString());

  beforeEach(async () => {
    document.body.innerHTML = "<p>first second</p>";
    text = document.querySelector("p")!.firstChild as Text;
    getSelection()!.removeAllRanges();
    await Promise.resolve();
    seen = [];
    document.addEventListener("selectionchange", note);
  });

  afterEach(() => {
    document.removeEventListener("selectionchange", note);
    document.body.innerHTML = "";
  });

  function select(from: number, to: number) {
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }

  it("comes after the code that made the selection, once, with the last one", async () => {
    select(0, 5);
    select(6, 12);
    expect(seen).toEqual([]);

    await Promise.resolve();
    expect(seen).toEqual(["second"]);

    await new Promise((done) => setTimeout(done, 0));
    expect(seen).toEqual(["second"]);
  });

  it("comes again for a selection made later", async () => {
    select(0, 5);
    await Promise.resolve();
    select(6, 12);
    expect(seen).toEqual(["first"]);

    await Promise.resolve();
    expect(seen).toEqual(["first", "second"]);
  });

  it("does not hold an event that a test sends by itself", () => {
    document.dispatchEvent(new Event("selectionchange"));
    expect(seen).toHaveLength(1);
  });
});
