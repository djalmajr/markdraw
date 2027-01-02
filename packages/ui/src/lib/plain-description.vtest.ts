import { describe, expect, it } from "vitest";
import { skillDescriptionPlainText } from "./plain-description.ts";

describe("skillDescriptionPlainText", () => {
  it("drops emphasis, code and heading markers, keeping every word", () => {
    expect(
      skillDescriptionPlainText("**MANDATORY prerequisite** for `figma-use` and _italic_ and __strong__"),
    ).toBe("MANDATORY prerequisite for figma-use and italic and strong");
    expect(skillDescriptionPlainText("## A heading")).toBe("A heading");
    expect(skillDescriptionPlainText("# Title\nBody")).toBe("Title\nBody");
    expect(skillDescriptionPlainText("> quoted text")).toBe("quoted text");
  });

  it("a text far longer than a description stays as it is", () => {
    const text = "*a ".repeat(100_000);
    expect(skillDescriptionPlainText(text)).toBe(text);
    expect(skillDescriptionPlainText("**a** ".repeat(1_000))).toBe("a ".repeat(1_000));
  });

  it("keeps a link's text and drops the target and the syntax", () => {
    expect(skillDescriptionPlainText("See [the guide](https://example.test/guide) now")).toBe(
      "See the guide now",
    );
    expect(skillDescriptionPlainText("[**bold** link](https://example.test)")).toBe("bold link");
    expect(skillDescriptionPlainText("![diagram alt](https://example.test/d.png)")).toBe("diagram alt");
  });

  it("keeps brackets that are not a link: no address, no link", () => {
    expect(skillDescriptionPlainText("Use [optional] here")).toBe("Use [optional] here");
    expect(skillDescriptionPlainText("The [a][b] form stays")).toBe("The [a][b] form stays");
    expect(skillDescriptionPlainText("A [shortcut] stays")).toBe("A [shortcut] stays");
  });

  it("keeps angle brackets as written: a text node is never HTML", () => {
    expect(skillDescriptionPlainText("Use <component> and <name> as props")).toBe(
      "Use <component> and <name> as props",
    );
    expect(skillDescriptionPlainText("A <b>bold</b> word")).toBe("A <b>bold</b> word");
  });

  it("keeps a backtick with no pair, and drops paired code markers", () => {
    expect(skillDescriptionPlainText("A lone ` stays")).toBe("A lone ` stays");
    expect(skillDescriptionPlainText("`snake_case` stays")).toBe("snake_case stays");
  });

  it("unescapes a backslash only before a quote or a markdown sign", () => {
    expect(skillDescriptionPlainText("Say \\\"hello\\\" and \\'world\\'")).toBe("Say \"hello\" and 'world'");
    expect(skillDescriptionPlainText("\\*not emphasis\\* and \\`code\\`")).toBe("*not emphasis* and `code`");
    expect(skillDescriptionPlainText("C:\\Users\\djalmajr\\notes.md")).toBe("C:\\Users\\djalmajr\\notes.md");
    expect(skillDescriptionPlainText("\\\\server\\share")).toBe("\\\\server\\share");
  });

  it("keeps text that only looks like markdown", () => {
    expect(skillDescriptionPlainText("Use snake_case_name and 2 * 3 * 4 here")).toBe(
      "Use snake_case_name and 2 * 3 * 4 here",
    );
  });
});
