import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parsePressKey, performScript } from "../src/perform.ts";
import { READER_SOURCE } from "../src/reader.ts";
import {
  FakeEl,
  evalInFakeDom,
  installFakeDom,
  type FakeDocumentLike,
  type FakeDomEnv,
} from "./fake-dom.ts";

/**
 * Iframe fidelity (explore batch-d OM2/OM6/OM11): a same-origin frame
 * (the Excalidraw guest) is read into the semantic tree under its
 * `iframe` boundary node with refs `perform` can act on; a frame whose
 * document is not accessible (cross-origin `markdraw-preview://`, or
 * sandboxed without `allow-same-origin`) is exposed as a named
 * boundary node carrying an explicit not-readable marker — never
 * skipped into an apparently empty pane.
 */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

interface ReaderNode {
  ref: { id: string };
  role?: string;
  name?: string;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
  attributes?: Record<string, string>;
  children?: ReaderNode[];
  states?: Record<string, unknown>;
}

function readTree(): ReaderNode[] {
  return evalInFakeDom<{ nodes: ReaderNode[] }>(
    `${READER_SOURCE}({nodeCap: 800})`,
  ).nodes;
}

function makeFrameDoc(title = "Guest"): FakeDocumentLike {
  const html = new FakeEl("html", env.log);
  const body = new FakeEl("body", env.log);
  html.append(body);
  const doc: FakeDocumentLike = {
    documentElement: html,
    body,
    activeElement: null,
    title,
    defaultView: env.document.defaultView,
    querySelector: () => null,
    getElementById: () => null,
  };
  return doc;
}

function frameButton(
  doc: FakeDocumentLike,
  text: string,
  rect?: { x: number; y: number; width: number; height: number },
): FakeEl {
  const btn = new FakeEl("button", env.log, { ownerDocument: doc, rect });
  btn.appendText(text);
  doc.body.append(btn);
  return btn;
}

describe("reader: same-origin iframe is read into the tree", () => {
  test("guest controls appear under the iframe node, rect offset into the host viewport", () => {
    const guest = makeFrameDoc("Excalidraw");
    frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Excalidraw editor", src: "/excalidraw/index.html" },
      contentDocument: guest,
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Excalidraw editor");
    expect(node?.attributes?.src).toBe("/excalidraw/index.html");
    expect(node?.text).toBeUndefined();
    const btn = node?.children?.find((c) => c.role === "button");
    expect(btn?.name).toBe("Draw");
    expect(btn?.rect).toEqual({ x: 105, y: 57, width: 40, height: 20 });
  });

  test("a ref read inside the frame is actionable by perform (tap)", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw");
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Guest" },
      contentDocument: guest,
    });
    env.document.body.append(frame);

    const frameNode = readTree().find((n) => n.role === "iframe");
    const btnNode = frameNode?.children?.find((c) => c.role === "button");
    expect(btnNode).toBeDefined();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: btnNode!.ref.id, action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);
  });

  test("press Enter and fill act on elements inside the frame", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Save").stamp("n77");
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "",
      ownerDocument: guest,
    }).stamp("n78");
    guest.body.append(input);
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Guest" },
      contentDocument: guest,
    });
    env.document.body.append(frame);

    const enter = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n77",
        action: { kind: "press", key: "Enter" } as never,
        parsedKey: parsePressKey("Enter"),
      }),
    );
    expect(enter).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);

    const fill = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n78",
        action: { kind: "fill", value: "hi" } as never,
      }),
    );
    expect(fill).toEqual({ ok: true });
    expect(input.value).toBe("hi");
    expect(guest.activeElement).toBe(input);
  });

  test("keyboard.press reaches the element focused inside the frame", () => {
    const guest = makeFrameDoc();
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "h",
      ownerDocument: guest,
    });
    input.selectionStart = 1;
    input.selectionEnd = 1;
    guest.body.append(input);
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Guest" },
      contentDocument: guest,
    });
    env.document.body.append(frame);
    input.focus();
    // The host document reports the frame element as its active element.
    env.document.activeElement = frame;

    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-press" } as never,
        parsedKey: parsePressKey("x"),
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(input.value).toBe("hx");
  });

  test("nesting beyond depth 4 stops at an unread boundary, innermost content absent", () => {
    const build = (depthLeft: number): FakeDocumentLike => {
      const doc = makeFrameDoc();
      if (depthLeft === 0) {
        frameButton(doc, "Too deep");
      } else {
        const inner = build(depthLeft - 1);
        doc.body.append(
          new FakeEl("iframe", env.log, {
            attrs: { title: `level ${depthLeft}` },
            contentDocument: inner,
            ownerDocument: doc,
          }),
        );
      }
      return doc;
    };
    env.document.body.append(
      new FakeEl("iframe", env.log, {
        attrs: { title: "outer" },
        contentDocument: build(4),
      }),
    );

    const roles: string[] = [];
    let node = readTree().find((n) => n.role === "iframe");
    while (node?.role === "iframe") {
      roles.push(node.text ?? "");
      node = node.children?.[0];
    }
    expect(roles).toHaveLength(5);
    expect(roles[roles.length - 1]).toBe("(nested frame content not read)");
    expect(node).toBeUndefined();
  });
});

describe("reader: inaccessible iframe is a named, marked boundary (never skipped)", () => {
  test("cross-origin/sandboxed frame (contentDocument null) carries name, src and the not-readable marker", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: {
        title: "HTML preview",
        src: "markdraw-preview://token/index.html",
      },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node).toBeDefined();
    expect(node?.name).toBe("HTML preview");
    expect(node?.attributes?.src).toBe("markdraw-preview://token/index.html");
    expect(node?.text).toBe("(frame content not readable)");
    expect(node?.children).toBeUndefined();
  });

  test("a throwing contentDocument getter is the same not-readable marker, not a crash or a skip", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { title: "Locked frame" },
    });
    Object.defineProperty(frame, "contentDocument", {
      get() {
        throw new Error("Blocked a frame with origin from accessing cross-origin frames.");
      },
      configurable: true,
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Locked frame");
    expect(node?.text).toBe("(frame content not readable)");
  });

  test("an unnamed inaccessible frame still appears, with the marker as its text", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { src: "https://example.invalid/page" },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.role).toBe("iframe");
    expect(node?.name).toBeUndefined();
    expect(node?.text).toBe("(frame content not readable)");
  });

  test("aria-label names the frame over its title attribute", () => {
    const frame = new FakeEl("iframe", env.log, {
      attrs: { "aria-label": "Diagram editor", title: "Guest" },
    });
    env.document.body.append(frame);

    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node?.name).toBe("Diagram editor");
  });
});
