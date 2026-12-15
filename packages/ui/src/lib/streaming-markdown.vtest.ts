import { describe, expect, it } from "vitest";
import { closeStreamingMarkdown } from "./streaming-markdown.ts";

describe("closeStreamingMarkdown (partial markdown while streaming)", () => {
  it.each([
    ["**Segunda", "**Segunda**"],
    ["Sua semana: **Segunda-feira", "Sua semana: **Segunda-feira**"],
    ["**Segunda-feira** cheia e *terça", "**Segunda-feira** cheia e *terça*"],
    ["**Agenda de *amanhã", "**Agenda de *amanhã***"],
    ["use `agenda_list", "use `agenda_list`"],
    ["**Segunda ", "**Segunda**"],
    // F1: emphasis and inline code open together — ticks first, then the
    // emphasis stack (innermost last), so no raw `**` is left behind.
    ["**Segunda `agenda", "**Segunda `agenda`**"],
    ["*terça `agenda", "*terça `agenda`*"],
    ["**bold `", "**bold**"],
    // F5 control: the `*` inside the URL is ignored, the bold around the
    // sentence still closes.
    [
      "**veja https://example.com/a*b depois",
      "**veja https://example.com/a*b depois**",
    ],
    // F1: a glued opener pushes, a `*` inside the token is ignored, and a
    // later marker still closes — in code, in a markdown link destination
    // (`](` starts the token proper), and around e-mails.
    [
      "veja **https://example.com/a*b depois",
      "veja **https://example.com/a*b depois**",
    ],
    [
      "veja **https://example.com/a** e *depois",
      "veja **https://example.com/a** e *depois*",
    ],
    [
      "**[rota](https://example.com/a) fim",
      "**[rota](https://example.com/a) fim**",
    ],
    [
      "[rota](https://example.com/a*b) e **mais texto",
      "[rota](https://example.com/a*b) e **mais texto**",
    ],
    [
      "ana*@example.test hoje **nota",
      "ana*@example.test hoje **nota**",
    ],
    [
      "**veja `https://example.com/a*b` depois",
      "**veja `https://example.com/a*b` depois**",
    ],
    [
      "veja **https://example.com/a** e `codigo",
      "veja **https://example.com/a** e `codigo`",
    ],
    // An open code span closes even when its content looks e-mail-like.
    [
      "Open `mailto:ana@example.test/docs/a.md",
      "Open `mailto:ana@example.test/docs/a.md`",
    ],
  ])("closes the marker open at the end: %j", (partial, expected) => {
    expect(closeStreamingMarkdown(partial)).toBe(expected);
  });

  it.each([
    ["Olá **", "Olá"],
    ["Olá *", "Olá"],
    ["Veja `", "Veja"],
  ])("marker opened with nothing after it goes away: %j", (partial, expected) => {
    expect(closeStreamingMarkdown(partial)).toBe(expected);
  });

  it("closing fence only as in CommonMark (same char, >= length, nothing after)", () => {
    // `~~~não-fecha` does not close a `~~~text` block: it stays open and only
    // gains the closing fence, without touching the `**literal` inside.
    expect(
      closeStreamingMarkdown("~~~text\nconteúdo\n~~~não-fecha\n**literal"),
    ).toBe("~~~text\nconteúdo\n~~~não-fecha\n**literal\n~~~");
    // A shorter fence does not close the longer one.
    expect(closeStreamingMarkdown("````text\n**literal\n```")).toBe(
      "````text\n**literal\n```\n````",
    );
    // A longer fence with trailing spaces closes.
    const closed = "````text\n**literal\n`````  ";
    expect(closeStreamingMarkdown(closed)).toBe(closed);
  });

  it("open code block gains the closing fence", () => {
    expect(closeStreamingMarkdown("Exemplo:\n```ts\nconst a = 1")).toBe(
      "Exemplo:\n```ts\nconst a = 1\n```",
    );
    expect(closeStreamingMarkdown("```\nlinha\n")).toBe("```\nlinha\n```");
  });

  it("F3: a fence inside a list item or blockquote closes with the opening prefix", () => {
    // List item: closing fence indented like the opening one.
    expect(closeStreamingMarkdown("- item\n\n  ```ts\n  const a = 1")).toBe(
      "- item\n\n  ```ts\n  const a = 1\n  ```",
    );
    // Blockquote: closing fence carries the `> ` prefix; inline markers in
    // the quoted code stay untouched.
    expect(closeStreamingMarkdown("> ```ts\n> const a = 1 **x")).toBe(
      "> ```ts\n> const a = 1 **x\n> ```",
    );
    // Nested list (two levels): deeper indentation is the container indent.
    expect(
      closeStreamingMarkdown("- outer\n  - inner\n\n    ```ts\n    const a = 1"),
    ).toBe("- outer\n  - inner\n\n    ```ts\n    const a = 1\n    ```");
    // Blockquote inside a list item.
    expect(
      closeStreamingMarkdown("- item\n\n  > ```ts\n  > const a = 1"),
    ).toBe("- item\n\n  > ```ts\n  > const a = 1\n  > ```");
    // Balanced container fences come back identical.
    const balancedList = "- item\n\n  ```ts\n  const a = 1\n  ```";
    expect(closeStreamingMarkdown(balancedList)).toBe(balancedList);
    const balancedQuote = "> ```ts\n> const a = 1\n> ```";
    expect(closeStreamingMarkdown(balancedQuote)).toBe(balancedQuote);
  });

  it("F3: container state follows the last non-blank line, not the whole message", () => {
    // A >= 4-space fence-like line after a top-level paragraph is indented
    // code, even when an earlier line of the message was a list/blockquote.
    const afterListPara = "- item\n\npara\n\n    ```ts\n    const a = 1";
    expect(closeStreamingMarkdown(afterListPara)).toBe(afterListPara);
    const afterQuotePara = "> cita\n\npara\n\n    ```ts\n    const a = 1";
    expect(closeStreamingMarkdown(afterQuotePara)).toBe(afterQuotePara);
    // A quote does not justify indentation alone: without `>` on the line
    // the fence-like line is top-level indented code.
    const afterQuoteBlank = "> cita\n\n    ```ts\n    const a = 1";
    expect(closeStreamingMarkdown(afterQuoteBlank)).toBe(afterQuoteBlank);
    const afterPara = "para\n\n    ```ts\n    const a = 1";
    expect(closeStreamingMarkdown(afterPara)).toBe(afterPara);
    // The container can resume: a new list item, an indented continuation
    // of the item, and a blank inside the list all keep the >= 4 fence a
    // fence (closed with the opening indentation).
    expect(
      closeStreamingMarkdown("- item\n\npara\n\n- outro\n\n    ```ts\n    const a = 1"),
    ).toBe("- item\n\npara\n\n- outro\n\n    ```ts\n    const a = 1\n    ```");
    expect(
      closeStreamingMarkdown("- item\n  continua\n\n    ```ts\n    const a = 1"),
    ).toBe("- item\n  continua\n\n    ```ts\n    const a = 1\n    ```");
    // List inside a blockquote, and ordered items (1. / 10.).
    expect(
      closeStreamingMarkdown("> - item\n>\n>   ```ts\n>   const a = 1"),
    ).toBe("> - item\n>\n>   ```ts\n>   const a = 1\n>   ```");
    expect(
      closeStreamingMarkdown("1. item\n\n   ```ts\n   const a = 1"),
    ).toBe("1. item\n\n   ```ts\n   const a = 1\n   ```");
    expect(
      closeStreamingMarkdown("10. item\n\n    ```ts\n    const a = 1"),
    ).toBe("10. item\n\n    ```ts\n    const a = 1\n    ```");
  });

  it("F3: a fence as the first content of a list item closes at the content column", () => {
    expect(closeStreamingMarkdown("- ```ts\n  const a = 1")).toBe(
      "- ```ts\n  const a = 1\n  ```",
    );
    expect(closeStreamingMarkdown("1. ```ts\n   const a = 1")).toBe(
      "1. ```ts\n   const a = 1\n   ```",
    );
    expect(closeStreamingMarkdown("> - ```ts\n>   const a = 1")).toBe(
      "> - ```ts\n>   const a = 1\n>   ```",
    );
    const balanced = "- ```ts\n  const a = 1\n  ```";
    expect(closeStreamingMarkdown(balanced)).toBe(balanced);
    // The same line indented 4 at the top level is indented code.
    const indented = "    - ```ts\n    const a = 1";
    expect(closeStreamingMarkdown(indented)).toBe(indented);
  });

  it("F4: a long dense URL token is handled in one pass (identity)", () => {
    const dense = `veja https://example.com/${"*a".repeat(5000)} depois`;
    expect(closeStreamingMarkdown(dense)).toBe(dense);
  });

  it("F4: CRLF fences and paragraphs are detected (original text preserved)", () => {
    expect(closeStreamingMarkdown("```ts\r\nconst a = 1")).toBe(
      "```ts\r\nconst a = 1\n```",
    );
    expect(closeStreamingMarkdown("~~~ts\r\nconst a = 1 **x")).toBe(
      "~~~ts\r\nconst a = 1 **x\n~~~",
    );
    // Blank line is CRLF: only the last paragraph's marker closes.
    expect(closeStreamingMarkdown("a **b\r\n\r\nc **d")).toBe(
      "a **b\r\n\r\nc **d**",
    );
    const balanced = "```ts\r\nconst a = 1\r\n```";
    expect(closeStreamingMarkdown(balanced)).toBe(balanced);
    expect(closeStreamingMarkdown("\r\n")).toBe("\r\n");
    expect(closeStreamingMarkdown("")).toBe("");
  });

  it("open tilde fence (~~~) gains the closing fence", () => {
    expect(closeStreamingMarkdown("Exemplo:\n~~~ts\nconst a = 1")).toBe(
      "Exemplo:\n~~~ts\nconst a = 1\n~~~",
    );
    // Markers inside the open tilde block stay untouched.
    expect(closeStreamingMarkdown("~~~\nconst x = a ** b * c")).toBe(
      "~~~\nconst x = a ** b * c\n~~~",
    );
  });

  it("marker inside code stays untouched", () => {
    // Inside the open block: only the fence is added, the `**`s stay.
    expect(closeStreamingMarkdown("```\nconst x = a ** b * c")).toBe(
      "```\nconst x = a ** b * c\n```",
    );
    // Closed block with `**` inside: nothing to close outside it.
    const closedBlock = "```\n**negrito?\n```\nDepois do bloco";
    expect(closeStreamingMarkdown(closedBlock)).toBe(closedBlock);
    // Inline code with markers: the code closes, the `*`s stay.
    expect(closeStreamingMarkdown("rode `a * b ** c")).toBe("rode `a * b ** c`");
    const inline = "rode `a * b` agora";
    expect(closeStreamingMarkdown(inline)).toBe(inline);
  });

  it("closes an open inline-code span holding a document path", () => {
    // The path itself is left alone; only the closing backtick is added, so
    // the `markdraw_document_path_links` rule in chat-markdown.ts can link it.
    expect(
      closeStreamingMarkdown(
        "Open `apps/site/public/demo-folder/docs/architecture.adoc",
      ),
    ).toBe("Open `apps/site/public/demo-folder/docs/architecture.adoc`");
  });

  it.each([
    "**Segunda-feira** com 3 atendimentos.",
    "Lista:\n* item um\n* item dois",
    "5 * 3 = 15",
    "nome_do_servico e agenda_list",
    // `_` is never touched (URLs, e-mails and snake_case are common).
    "um _detalhe",
    "a_@example.test",
    "veja https://example.test/a_b",
    // Marker open inside a link: left as-is.
    "veja https://example.test/**rota",
    "escreva para ana*@example.test",
    // F5: a marker inside a URL/e-mail token is not emphasis, even when the
    // token is not the last one (or is parenthesized).
    "veja https://example.com/a*b e mais texto",
    "para ana*@example.test hoje",
    "https://example.com/*.md agora",
    "(https://example.com/**rota",
    "veja www.example.com/*path depois",
    // F1: emphasis glued to a URL/e-mail token — the closing marker pops
    // the opener already on the stack instead of being suppressed by the
    // link-token guard (no stray closer at the end), including a `*`/`**`
    // inside the URL and a markdown link destination after `](`.
    "veja **https://example.com/a** depois",
    "escreva **ana@example.test** hoje",
    "veja *https://example.com/a* depois",
    "veja *ana@example.test* hoje",
    "veja **https://example.com/a*b** depois e mais texto",
    "escreva para **ana*@example.test** hoje",
    "*veja https://example.com/a*b* depois",
    "veja https://example.com/a**b depois",
    "[rota](https://example.com/a*b) e mais texto",
    "**[rota](https://example.com/a*b) fim**",
    "**[rota](https://example.com/a) fim**",
    // Indented code in the last paragraph: returned unchanged.
    "    const x = **literal",
    // Fake fence (suffix after `~~~`) does not close: still code.
    "~~~text\nconteúdo\n~~~não-fecha\n**literal\n~~~",
    "Primeiro **parágrafo\n\nSegundo parágrafo",
    "```\ncodigo\n```",
    "texto com \\*asterisco escapado",
    "",
  ])(
    "balanced text (or no marker open at the end) returns identical: %j",
    (text) => {
      expect(closeStreamingMarkdown(text)).toBe(text);
    },
  );
});
