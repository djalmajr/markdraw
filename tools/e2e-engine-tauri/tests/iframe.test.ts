import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parsePressKey, performScript } from "../src/perform.ts";
import { READER_SOURCE } from "../src/reader.ts";
import {
  FakeEl,
  FakeEvent,
  attachFrameDocument,
  evalInFakeDom,
  installFakeDom,
  makeFakeFrameDocument,
  type FakeDocumentLike,
  type FakeDomEnv,
  type FakeFrameDocumentLike,
} from "./fake-dom.ts";

/**
 * Iframe fidelity (explore batch-d OM2/OM6/OM11): a same-origin frame
 * (the Excalidraw guest) is read into the semantic tree under its
 * `iframe` boundary node with refs `perform` can act on; a frame whose
 * document is not accessible (cross-origin `markdraw-preview://`, or
 * sandboxed without `allow-same-origin`) is exposed as a named
 * boundary node carrying an explicit not-readable marker — never
 * skipped into an apparently empty pane.
 *
 * Correction round (review enginee-rev F1–F3): reader context must
 * thread through non-interesting wrappers; host inert/visibility must
 * propagate into frame contents; fake frame documents carry their own
 * window and execCommand so own-realm dispatch is actually proven.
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

function findAll(
  nodes: ReaderNode[],
  pred: (n: ReaderNode) => boolean,
): ReaderNode[] {
  const out: ReaderNode[] = [];
  const walk = (ns: ReaderNode[] | undefined) => {
    for (const n of ns ?? []) {
      if (pred(n)) out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function makeFrameDoc(title = "Guest"): FakeFrameDocumentLike {
  return makeFakeFrameDocument(env.log, title);
}

/** Create the host iframe element for `doc`, link it both ways
 *  (`contentDocument` / `defaultView.frameElement`), append to `parent`. */
function guestFrame(
  doc: FakeFrameDocumentLike,
  parent: FakeEl,
  options: {
    attrs?: Record<string, string>;
    rect?: { x: number; y: number; width: number; height: number };
    display?: string;
    visibility?: string;
    opacity?: string;
    inert?: boolean;
    ownerDocument?: FakeDocumentLike;
  } = {},
): FakeEl {
  const frame = new FakeEl("iframe", env.log, {
    ...options,
    attrs: options.attrs ?? { title: "Guest" },
  });
  attachFrameDocument(frame, doc);
  parent.append(frame);
  return frame;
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

function pressOn(refId: string, key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId,
      action: { kind: "press", key } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

describe("reader: same-origin iframe is read into the tree", () => {
  test("guest controls appear under the iframe node, rect offset into the host viewport", () => {
    const guest = makeFrameDoc("Excalidraw");
    frameButton(guest, "Draw", { x: 5, y: 7, width: 40, height: 20 });
    guestFrame(guest, env.document.body, {
      attrs: { title: "Excalidraw editor", src: "/excalidraw/index.html" },
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });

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
    guestFrame(guest, env.document.body);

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
    guestFrame(guest, env.document.body);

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
    const frame = guestFrame(guest, env.document.body);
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
    const build = (depthLeft: number): FakeFrameDocumentLike => {
      const doc = makeFrameDoc();
      if (depthLeft === 0) {
        frameButton(doc, "Too deep");
      } else {
        const inner = build(depthLeft - 1);
        guestFrame(inner, doc.body, {
          attrs: { title: `level ${depthLeft}` },
          ownerDocument: doc,
        });
      }
      return doc;
    };
    guestFrame(build(4), env.document.body, { attrs: { title: "outer" } });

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

describe("F1: reader context threads through a non-interesting wrapper", () => {
  test("guest button under a generic wrapper keeps its host-offset rect", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
      rect: { x: 5, y: 7, width: 40, height: 20 },
    });
    btn.appendText("Draw");
    wrap.append(btn);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body, {
      rect: { x: 100, y: 50, width: 800, height: 600 },
    });
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns[0]?.rect).toEqual({ x: 105, y: 57, width: 40, height: 20 });
  });

  test("guest input with id under a generic wrapper does not crash label lookup", () => {
    const guest = makeFrameDoc();
    const lab = new FakeEl("label", env.log);
    lab.appendText("Name");
    guest.body.append(lab);
    guest.querySelector = () => lab;
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { id: "name", type: "text" },
      value: "x",
      ownerDocument: guest,
    });
    wrap.append(input);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs[0]?.name).toBe("Name");
  });

  test("guest input with aria-labelledby under a generic wrapper resolves through the guest document", () => {
    const guest = makeFrameDoc();
    const lab = new FakeEl("span", env.log);
    lab.appendText("Guest label");
    guest.body.append(lab);
    guest.getElementById = (id: string) => (id === "glab" ? lab : null);
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text", "aria-labelledby": "glab" },
      value: "x",
      ownerDocument: guest,
    });
    wrap.append(input);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs[0]?.name).toBe("Guest label");
  });

  test("host input with aria-labelledby under a generic wrapper does not crash", () => {
    const lab = new FakeEl("span", env.log);
    lab.appendText("Host label");
    env.document.body.append(lab);
    (
      env.document as unknown as {
        getElementById: (id: string) => FakeEl | null;
      }
    ).getElementById = (id: string) => (id === "lbl" ? lab : null);
    const wrap = new FakeEl("div", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text", "aria-labelledby": "lbl" },
      value: "x",
    });
    wrap.append(input);
    env.document.body.append(wrap);
    const inputs = findAll(readTree(), (n) => n.role === "textbox");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.name).toBe("Host label");
  });

  test("nested frame under a generic wrapper in the guest is read, not marked nested-unread", () => {
    const inner = makeFrameDoc();
    const deep = new FakeEl("button", env.log, { ownerDocument: inner });
    deep.appendText("Deep");
    inner.body.append(deep);
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    guestFrame(inner, wrap, {
      attrs: { title: "inner" },
      ownerDocument: guest,
    });
    guest.body.append(wrap);
    guestFrame(guest, env.document.body, { attrs: { title: "outer" } });
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns.map((b) => b.name)).toContain("Deep");
  });

  test("guest button focused under a generic wrapper reports states.focused", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log);
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Draw");
    wrap.append(btn);
    guest.body.append(wrap);
    guestFrame(guest, env.document.body);
    btn.focus();
    const btns = findAll(readTree(), (n) => n.role === "button");
    expect(btns[0]?.states?.focused).toBe(true);
  });
});

describe("F2: host inert/visibility propagates into frame contents", () => {
  function inertGuestFrame() {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    return { guest, btn, wrap };
  }

  test("focus action refuses a guest button whose frame sits in an inert host subtree", () => {
    const { guest, btn } = inertGuestFrame();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "focus" } as never }),
    );
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(guest.activeElement).not.toBe(btn);
  });

  test("focus action refuses when inert is on the iframe element itself", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    guestFrame(guest, env.document.body, { inert: true });
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "focus" } as never }),
    );
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(guest.activeElement).not.toBe(btn);
  });

  test("Tab from the last host dialog button does not escape into an inert-wrapped frame", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest }).stamp("n9");
    btn.appendText("Guest");
    guest.body.append(btn);
    const last = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(last);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const result = pressOn("n1", "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(last);
  });

  test("Tab skips inert guest content and lands on the following host button", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    const wrap = new FakeEl("div", env.log, { inert: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("Tab does not focus guest content of a display:none iframe", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body, { display: "none" });
    const result = pressOn("n1", "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(guest.activeElement).not.toBe(btn);
  });

  test("Tab skips guest content of a visibility:hidden iframe to the following host button", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body, { visibility: "hidden" });
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("Tab skips a frame inside a hidden host wrapper", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    btn.appendText("Guest");
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    const wrap = new FakeEl("div", env.log, { hidden: true });
    guestFrame(guest, wrap);
    env.document.body.append(wrap);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
    expect(env.document.activeElement).toBe(after);
  });

  test("tap does not move focus into an inert-wrapped guest button", () => {
    const { guest, btn } = inertGuestFrame();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n9", action: { kind: "tap" } as never }),
    );
    expect(result).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
  });

  test("press does not pre-focus an inert-wrapped guest button", () => {
    const { guest, btn } = inertGuestFrame();
    expect(pressOn("n9", "Enter")).toEqual({ ok: true });
    expect(guest.activeElement).not.toBe(btn);
  });
});

describe("F3: own-window dispatch, own-document execCommand, cross-boundary Tab", () => {
  test("the fake frame document uses its own window, distinct from the host window", () => {
    const guest = makeFrameDoc();
    const hostView = env.document.defaultView as { KeyboardEvent: unknown };
    expect(guest.defaultView).not.toBe(env.document.defaultView);
    expect(guest.defaultView.KeyboardEvent).not.toBe(hostView.KeyboardEvent);
    expect(guest.defaultView.KeyboardEvent).not.toBe(FakeEvent);
  });

  test("press on a guest button dispatches KeyboardEvents from the guest window", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Save").stamp("n77");
    guestFrame(guest, env.document.body);
    expect(pressOn("n77", "Enter")).toEqual({ ok: true });
    const keys = btn.dispatched.filter((e) => e.type !== "click");
    expect(keys.map((e) => e.type)).toEqual(["keydown", "keypress", "keyup"]);
    for (const ev of keys) {
      expect(ev).toBeInstanceOf(guest.defaultView.KeyboardEvent);
      expect(ev.constructor).toBe(guest.defaultView.KeyboardEvent);
      expect(ev.constructor).not.toBe(FakeEvent);
    }
  });

  test("tap on a guest button dispatches Pointer/Mouse events from the guest window", () => {
    const guest = makeFrameDoc();
    const btn = frameButton(guest, "Draw").stamp("n77");
    guestFrame(guest, env.document.body);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n77", action: { kind: "tap" } as never }),
    );
    expect(result).toEqual({ ok: true });
    const byType = new Map(btn.dispatched.map((e) => [e.type, e]));
    expect(byType.get("pointerdown")).toBeInstanceOf(
      guest.defaultView.PointerEvent,
    );
    expect(byType.get("mousedown")?.constructor).toBe(
      guest.defaultView.MouseEvent,
    );
    expect(byType.get("mousedown")?.constructor).not.toBe(FakeEvent);
  });

  test("character insertion on a contenteditable inside a frame goes through the frame document's execCommand only", () => {
    const guest = makeFrameDoc();
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    expect(pressOn("n9", "x")).toEqual({ ok: true });
    expect(guest.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
    const inputs = editor.dispatched.filter((e) => e.type === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.constructor).toBe(guest.defaultView.InputEvent);
  });

  test("fill on a contenteditable inside a frame clears and inserts through the frame document only", () => {
    const guest = makeFrameDoc();
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    editor.appendText("old");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n9",
        action: { kind: "fill", value: "hi" } as never,
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(guest.execCommandCalls).toEqual([
      { command: "selectAll", value: null },
      { command: "delete", value: null },
      { command: "insertText", value: "h" },
      { command: "insertText", value: "i" },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
  });

  test("a refusing frame execCommand fails the fill; the host execCommand is never consulted", () => {
    const guest = makeFrameDoc();
    guest.execCommandResult = false;
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
      ownerDocument: guest,
    }).stamp("n9");
    editor.appendText("first line");
    guest.body.append(editor);
    guestFrame(guest, env.document.body);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n9",
        action: { kind: "fill", value: "replacement" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.textContent).toBe("first line");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(guest.execCommandCalls).toEqual([
      { command: "selectAll", value: null },
      { command: "delete", value: null },
    ]);
    expect(env.document.execCommandCalls).toEqual([]);
  });

  test("Tab crosses host -> guest (forward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    guest.body.append(btn);
    const first = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(first);
    guestFrame(guest, env.document.body);
    env.document.body.append(new FakeEl("button", env.log));
    expect(pressOn("n1", "Tab")).toEqual({ ok: true });
    expect(guest.activeElement).toBe(btn);
  });

  test("Tab crosses guest -> host (forward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(btn);
    const before = new FakeEl("button", env.log);
    env.document.body.append(before);
    guestFrame(guest, env.document.body);
    const after = new FakeEl("button", env.log);
    env.document.body.append(after);
    expect(pressOn("n9", "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(after);
    expect(env.document.activeElement).not.toBe(before);
  });

  test("Shift+Tab crosses guest -> host (backward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, {
      ownerDocument: guest,
    }).stamp("n9");
    guest.body.append(btn);
    const before = new FakeEl("button", env.log);
    env.document.body.append(before);
    guestFrame(guest, env.document.body);
    env.document.body.append(new FakeEl("button", env.log));
    expect(pressOn("n9", "Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(before);
  });

  test("engf fix4: an opacity-0 iframe element hides the whole frame subtree", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    guestFrame(guest, env.document.body, { opacity: "0" });
    expect(findAll(readTree(), (n) => n.role === "iframe")).toHaveLength(0);
    expect(findAll(readTree(), (n) => n.name === "Draw")).toHaveLength(0);
  });

  test("engf fix4: an opacity-0 host ancestor hides frame contents (crossing frames)", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    const wrap = new FakeEl("div", env.log, { opacity: "0" });
    env.document.body.append(wrap);
    guestFrame(guest, wrap);
    expect(findAll(readTree(), (n) => n.role === "iframe")).toHaveLength(0);
  });

  test("engf fix4: an opacity-0 wrapper inside the frame hides only its subtree", () => {
    const guest = makeFrameDoc();
    const wrap = new FakeEl("div", env.log, {
      opacity: "0",
      ownerDocument: guest,
    });
    const hidden = new FakeEl("button", env.log, { ownerDocument: guest });
    hidden.appendText("HiddenGuest");
    wrap.append(hidden);
    guest.body.append(wrap);
    frameButton(guest, "VisibleGuest");
    guestFrame(guest, env.document.body);
    const names = findAll(readTree(), () => true).map((n) => n.name);
    expect(names).not.toContain("HiddenGuest");
    expect(names).toContain("VisibleGuest");
  });

  test("engf fix4: an opacity-0 frame body leaves the iframe node childless (not unreadable)", () => {
    const guest = makeFrameDoc();
    frameButton(guest, "Draw");
    guestFrame(guest, env.document.body);
    guest.body.opacity = "0";
    const [node] = readTree().filter((n) => n.role === "iframe");
    expect(node).toBeDefined();
    expect(node?.children).toBeUndefined();
    expect(node?.text).not.toBe("(frame content not readable)");
  });

  test("engi fix2 (GS6): press on a guest active-descendant option reaches the guest combobox owner", () => {
    const guest = makeFrameDoc();
    const input = new FakeEl("input", env.log, {
      attrs: {
        type: "text",
        role: "combobox",
        id: "guest-input",
        "aria-activedescendant": "guest-row-0",
      },
      ownerDocument: guest,
    });
    const option = new FakeEl("li", env.log, {
      attrs: { id: "guest-row-0", role: "option" },
      ownerDocument: guest,
    }).stamp("n9");
    option.appendText("Guest row");
    guest.body.append(input);
    guest.body.append(option);
    guestFrame(guest, env.document.body, { attrs: { title: "Guest" } });
    let picked = 0;
    input.handlers = {
      keydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          picked += 1;
        }
      },
    };
    expect(pressOn("n9", "Enter")).toEqual({ ok: true });
    expect(picked).toBe(1);
    expect(option.dispatched).toHaveLength(0);
    expect(guest.activeElement).toBe(input);
  });

  test("Shift+Tab crosses host -> guest (backward)", () => {
    const guest = makeFrameDoc();
    const btn = new FakeEl("button", env.log, { ownerDocument: guest });
    guest.body.append(btn);
    env.document.body.append(new FakeEl("button", env.log));
    guestFrame(guest, env.document.body);
    const after = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(after);
    expect(pressOn("n1", "Shift+Tab")).toEqual({ ok: true });
    expect(guest.activeElement).toBe(btn);
  });
});
