import { describe, expect, it } from "bun:test";
import { createOpenQuestions } from "./open-questions.ts";

describe("createOpenQuestions", () => {
  it("a file is asked about until the last question about it closes", () => {
    const questions = createOpenQuestions();
    const first = questions.open(["/d/a.md", "/d/b.md"]);
    const second = questions.open(["/d/a.md"]);
    const open = () => ["/d/a.md", "/d/b.md", "/d/c.md"].map(questions.isOpen);
    expect(open()).toEqual([true, true, false]);
    first();
    first();
    expect(open()).toEqual([true, false, false]);
    second();
    expect(open()).toEqual([false, false, false]);
  });

  it("counts the questions of each file, also the ones that are over", () => {
    const questions = createOpenQuestions();
    questions.open(["/d/a.md"])();
    questions.open(["/d/a.md"]);
    expect(["/d/a.md", "/d/b.md"].map(questions.count)).toEqual([2, 0]);
  });
});
