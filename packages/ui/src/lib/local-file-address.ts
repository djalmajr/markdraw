// The address that shows a file of the computer (`fileAddress` of the desktop
// app, which `local_files.rs` answers). Only the app writes one, for a file of the
// document that is on the screen. One that is written in a document is taken out
// here, before the document is on the page, so that nothing asks for the file.
// The app does not count on it: the backend decides by the open folders.

/** An address of nothing: what has it looks as a file that did not load. */
const NOTHING = "data:,";

/** These load what they name. Any other attribute can only name a file in a style. */
const ADDRESS = /^(?:src|srcset|poster|background|data|(?:xlink:)?href)$/i;
const TEXT = /^(?:alt|title|id|class|name|lang|dir|cite|label|value|placeholder|width|height|(?:aria|data)-.*)$/i;
/** The marks of such an address, or of another way to write one. */
const MARKS = /asset|[%\\\t\n\r\f]|[^\0-\x7f]/i;
const ESCAPE = /\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\r\n|([^]))/gi;

/** As the browser reads it in a page of the app, on each system. */
function isLocalFile(address: string): boolean {
  return ["http://app.invalid/", "https://app.invalid/"].some((page) => {
    if (!URL.canParse(address, page)) return false;
    const { hostname, protocol } = new URL(address, page);
    return protocol === "asset:" || (/^https?:$/.test(protocol) && /^asset\.page\.localhost\.?$/.test(hostname));
  });
}

/** The text of a style with no escape in it. */
function withoutEscapes(style: string): string {
  return style.replace(ESCAPE, (_, code?: string, letter?: string) => {
    if (!code) return letter && !/[\n\r\f]/.test(letter) ? letter : "";
    const point = Number.parseInt(code, 16);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
  });
}

/** Whether a text has such an address: alone, in a list or in a style. */
export function namesLocalFile(text: string): boolean {
  if (!MARKS.test(text)) return false;
  return [text, withoutEscapes(text)].some((plain) =>
    // The browser takes a tab and a line break out of an address.
    [plain, plain.replace(/[\t\n\r\f]/g, "")].some((line) => line.split(/[\s"'(),]+/).some(isLocalFile)));
}

/** In the source of a diagram, where a label can have the word alone. What the
 *  source hides in another way is taken out of the drawing. */
const IN_DIAGRAM = /(?:asset:|https?:\/\/asset\.page\.localhost)\/[^\s"'<>()]*/gi;

/** Takes such addresses out of the clean nodes of a document. */
export function dropLocalFiles(nodes: ParentNode): void {
  for (const el of nodes.querySelectorAll("*")) {
    if (el.matches("div.mermaid, div.kroki")) {
      const source = el.textContent ?? "";
      const without = source.replace(IN_DIAGRAM, NOTHING);
      if (without !== source) el.textContent = without;
    }
    if (/^style$/i.test(el.localName) && namesLocalFile(el.textContent ?? "")) el.textContent = "";
    // A link loads with a click, which the app answers.
    const isLink = /^(?:a|area)$/i.test(el.localName);
    for (const attribute of Array.from(el.attributes)) {
      const isAddress = ADDRESS.test(attribute.name);
      if (TEXT.test(attribute.name) || (isLink && isAddress) || !namesLocalFile(attribute.value)) continue;
      if (isAddress) attribute.value = NOTHING;
      else el.removeAttributeNode(attribute);
    }
  }
}
