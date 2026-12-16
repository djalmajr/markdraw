import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  parsePressKey,
  performScript,
} from "../src/perform.ts";
import { READER_SOURCE } from "../src/reader.ts";
import {
  FakeEl,
  evalInFakeDom,
  installFakeDom,
  type FakeDomEnv,
} from "./fake-dom.ts";

/**
 * Executes the shipped in-page perform/reader sources against the fake
 * DOM. These are the discriminating tests for the F2 (press defaults),
 * F5 (click order) and F6 (secure empty) fixes: making an emulated
 * key a no-op, restoring the old click order, or reporting
 * `states.empty` on a password field each fail here.
 */

let env: FakeDomEnv;

beforeEach(() => {
  env = installFakeDom();
});

afterEach(() => {
  env.restore();
});

function pressOn(el: FakeEl, key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId: "n1",
      action: { kind: "press", key } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

function keyboardPress(key: string): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({
      refId: "root",
      action: { kind: "keyboard-press" } as never,
      parsedKey: parsePressKey(key),
    }),
  );
}

function textInput(value: string, caret: number): FakeEl {
  const el = new FakeEl("input", env.log, {
    attrs: { type: "text" },
    value,
  }).stamp("n1");
  el.selectionStart = caret;
  el.selectionEnd = caret;
  env.document.body.append(el);
  return el;
}

describe("F2 press defaults (executed in-page source)", () => {
  test("Enter on a button activates it (click), between keydown and keyup", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(pressOn(btn, "Enter")).toEqual({ ok: true });
    expect(btn.clickCount).toBe(1);
    const down = env.log.indexOf("BUTTON:keydown:Enter");
    const click = env.log.indexOf("BUTTON:click");
    const up = env.log.indexOf("BUTTON:keyup:Enter");
    expect(down).toBeGreaterThanOrEqual(0);
    expect(click).toBeGreaterThan(down);
    expect(up).toBeGreaterThan(click);
  });

  test("Enter on a link activates it", () => {
    const link = new FakeEl("a", env.log, {
      attrs: { href: "http://example.invalid/" },
    }).stamp("n1");
    env.document.body.append(link);
    expect(pressOn(link, "Enter")).toEqual({ ok: true });
    expect(link.clickCount).toBe(1);
  });

  test("Space on a checkbox toggles it, click after keyup (native order)", () => {
    const box = new FakeEl("input", env.log, {
      attrs: { type: "checkbox" },
    }).stamp("n1");
    env.document.body.append(box);
    expect(pressOn(box, "Space")).toEqual({ ok: true });
    expect(box.checked).toBe(true);
    expect(box.clickCount).toBe(1);
    expect(env.log.indexOf("INPUT:click")).toBeGreaterThan(
      env.log.indexOf("INPUT:keyup: "),
    );
  });

  test("Enter in a single-line form input calls requestSubmit()", () => {
    const form = new FakeEl("form", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "q",
    }).stamp("n1");
    form.append(input);
    env.document.body.append(form);
    expect(pressOn(input, "Enter")).toEqual({ ok: true });
    expect(form.submitCount).toBe(1);
  });

  test("Enter in a textarea inserts a newline", () => {
    const ta = new FakeEl("textarea", env.log, { value: "ab" }).stamp("n1");
    ta.selectionStart = 2;
    ta.selectionEnd = 2;
    env.document.body.append(ta);
    expect(pressOn(ta, "Enter")).toEqual({ ok: true });
    expect(ta.value).toBe("ab\n");
  });

  test("Tab and Shift+Tab move focus in tab order", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const second = new FakeEl("input", env.log, {
      attrs: { type: "text" },
    }).stamp("n2");
    env.document.body.append(first);
    env.document.body.append(second);
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(second);
    second.focus();
    expect(keyboardPress("Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(first);
  });

  test("Backspace/Delete edit a text input at the caret", () => {
    const input = textInput("abc", 3);
    expect(pressOn(input, "Backspace")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
    expect(input.selectionStart).toBe(2);
    expect(pressOn(input, "Delete")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
    input.selectionStart = 0;
    input.selectionEnd = 0;
    expect(pressOn(input, "Delete")).toEqual({ ok: true });
    expect(input.value).toBe("b");
    expect(
      input.dispatched.some((e) => e.type === "input"),
    ).toBe(true);
  });

  test("ArrowLeft/Home/End move the caret in a text input", () => {
    const input = textInput("abcd", 2);
    expect(pressOn(input, "ArrowLeft")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(1);
    expect(pressOn(input, "End")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(4);
    expect(pressOn(input, "Home")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(0);
  });

  test("Control+a selects all text in a text input", () => {
    const input = textInput("abcd", 2);
    expect(pressOn(input, "Control+a")).toEqual({ ok: true });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);
  });

  test("a character inserts at the caret through beforeinput/input", () => {
    const input = textInput("ab", 1);
    expect(pressOn(input, "x")).toEqual({ ok: true });
    expect(input.value).toBe("axb");
    expect(input.dispatched.map((e) => e.type)).toContain("beforeinput");
    expect(input.dispatched.map((e) => e.type)).toContain("input");
  });

  test("keyboard.press Backspace edits the focused input", () => {
    const input = textInput("abc", 3);
    input.focus();
    expect(keyboardPress("Backspace")).toEqual({ ok: true });
    expect(input.value).toBe("ab");
  });

  test("arrows adjust a range input value and fire input+change", () => {
    const range = new FakeEl("input", env.log, {
      attrs: { type: "range", min: "0", max: "10" },
      value: "5",
    }).stamp("n1");
    env.document.body.append(range);
    expect(pressOn(range, "ArrowRight")).toEqual({ ok: true });
    expect(range.value).toBe("6");
    expect(range.dispatched.map((e) => e.type)).toContain("change");
  });

  test("character insertion on contenteditable goes through execCommand insertText", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    expect(pressOn(editor, "x")).toEqual({ ok: true });
    expect(env.document.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
    ]);
  });

  test("navigation/deletion keys on contenteditable are refused before any dispatch", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    for (const key of ["ArrowLeft", "Backspace", "Delete", "Home", "Tab", "Enter"]) {
      const before = editor.dispatched.length;
      const result = pressOn(editor, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(String(result.message)).toContain(key === "Enter" ? "Enter" : key);
      expect(editor.dispatched.length).toBe(before);
    }
  });

  test("PageDown on a text input is refused, not a silent no-op", () => {
    const input = textInput("abc", 3);
    const result = pressOn(input, "PageDown");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });

  test("Space on a non-button generic element is refused (scroll default)", () => {
    const div = new FakeEl("div", env.log, { tabIndex: 0 }).stamp("n1");
    env.document.body.append(div);
    const result = pressOn(div, "Space");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(div.clickCount).toBe(0);
  });

  test("an unsupported modifier combination is refused before dispatch", () => {
    const input = textInput("abc", 3);
    const result = pressOn(input, "Control+z");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });
});

describe("F5 tap event order (executed in-page source)", () => {
  test("tap fires pointerdown → mousedown → pointerup → mouseup → click", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    expect(env.log).toEqual([
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
    ]);
  });
});

describe("F6 secure fields (executed reader source)", () => {
  test("a password input gets no value and no states.empty", () => {
    const password = new FakeEl("input", env.log, {
      attrs: { type: "password" },
      value: "secret",
    });
    const text = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "",
    });
    env.document.body.append(password);
    env.document.body.append(text);
    const payload = evalInFakeDom<{
      nodes: Array<{
        role?: string;
        value?: string;
        states?: Record<string, unknown>;
        attributes?: Record<string, string>;
      }>;
    }>(`${READER_SOURCE}({nodeCap: 800})`);
    const byType = new Map(
      payload.nodes.map((n) => [n.attributes?.type, n]),
    );
    const pw = byType.get("password");
    expect(pw?.states?.secure).toBe(true);
    expect(pw?.value).toBeUndefined();
    expect(pw?.states).not.toHaveProperty("empty");
    const tx = byType.get("text");
    expect(tx?.states?.empty).toBe(true);
  });
});
