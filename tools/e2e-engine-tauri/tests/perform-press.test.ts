import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  parsePressKey,
  performScript,
} from "../src/perform.ts";
import { READER_SOURCE } from "../src/reader.ts";
import {
  FakeEl,
  FakeEvent,
  evalInFakeDom,
  installFakeDom,
  type FakeDomEnv,
} from "./fake-dom.ts";
import { tauri } from "../src/index.ts";

/**
 * Executes the shipped in-page perform/reader sources against the fake
 * DOM. These are the discriminating tests for the F2 (press defaults),
 * F5 (click order) and F6 (secure empty) fixes, and for the round-2
 * sweep (F1 synthetic defaults on non-text inputs/summary/Shift/arrows,
 * F2 tab order under hidden ancestors, F3 verified focus): making an
 * emulated key a no-op, restoring the old click order, or reporting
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

  test("contenteditable insertion refusal deletes nothing and is reported (press)", () => {
    // Edit-save-document triage F3/F4 sweep: the old insertAtCursor
    // fallback hand-deleted the live selection (whole editor lines
    // when it spanned them) and the press still announced an input
    // event over a change the editor never took.
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    const range = {
      deleteContentsCalls: 0,
      insertNodeCalls: 0,
      deleteContents() {
        this.deleteContentsCalls++;
      },
      insertNode() {
        this.insertNodeCalls++;
      },
      setStartAfter() {},
      collapse() {},
    };
    env.document.fakeSelection = {
      rangeCount: 1,
      getRangeAt: () => range,
      removeAllRanges() {},
      addRange() {},
    };
    env.document.execCommandResult = false;
    const result = pressOn(editor, "x");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(range.deleteContentsCalls).toBe(0);
    expect(range.insertNodeCalls).toBe(0);
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(editor.textContent).toBe("first line");
  });

  test("keyboard.type into a refusing contenteditable fails instead of faking success", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.focus();
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-type", text: "x", replace: false } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
  });

  test("keyboard.type into an accepting contenteditable inserts and announces once per char", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.focus();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "root",
        action: { kind: "keyboard-type", text: "xy", replace: false } as never,
      }),
    );
    expect(result).toEqual({ ok: true });
    expect(env.document.execCommandCalls).toEqual([
      { command: "insertText", value: "x" },
      { command: "insertText", value: "y" },
    ]);
    expect(
      editor.dispatched.filter((e) => e.type === "input"),
    ).toHaveLength(2);
  });

  test("fill on a refusing contenteditable fails before typing instead of wiping by hand", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n1",
        action: { kind: "fill", value: "replacement" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(editor.textContent).toBe("first line");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
  });

  test("clear on a refusing contenteditable fails, announces no input, and preserves the text", () => {
    // The `clear` caller must honour clearValue's refusal the same
    // way fill does: ignoring the result would announce an `input`
    // over a delete the editor never took and report success.
    // Preserving the text also kills a restored `textContent = ''`
    // wipe inside clearValue, which the fake DOM now models.
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    editor.appendText("first line");
    env.document.body.append(editor);
    env.document.execCommandResult = false;
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({
        refId: "n1",
        action: { kind: "clear" } as never,
      }),
    );
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(String(result.message)).toContain("clear");
    expect(editor.dispatched.map((e) => e.type)).not.toContain("input");
    expect(editor.textContent).toBe("first line");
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

  test("an unclaimed Ctrl combination is refused after dispatch, value unchanged", () => {
    const input = textInput("abc", 3);
    const result = pressOn(input, "Control+z");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(String(result.message)).toContain("not claimed");
    // The keydown reached handlers, but nothing was inserted and no
    // keyup followed a refusal.
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown"]);
    expect(input.value).toBe("abc");
  });
});

describe("Ctrl/Cmd shortcut combos: claimed dispatch only", () => {
  test("claimed Control+Shift+f dispatches keydown/keyup with modifiers and inserts nothing", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Control+Shift+f")).toEqual({ ok: true });
    expect(input.value).toBe("abc");
    expect(input.dispatched.map((e) => e.type)).toEqual([
      "keydown",
      "keyup",
    ]);
    const down = input.dispatched[0]!;
    expect(down.key).toBe("F");
    expect(down.ctrlKey).toBe(true);
    expect(down.shiftKey).toBe(true);
    expect(down.altKey).toBe(false);
  });

  test("claimed Control+f on a contenteditable dispatches instead of refusing the editor", () => {
    const editor = new FakeEl("div", env.log, {
      isContentEditable: true,
      tabIndex: 0,
    }).stamp("n1");
    env.document.body.append(editor);
    editor.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(editor, "Control+f")).toEqual({ ok: true });
    expect(editor.dispatched.map((e) => e.type)).toEqual([
      "keydown",
      "keyup",
    ]);
    expect(editor.dispatched[0]!.key).toBe("f");
    expect(editor.dispatched[0]!.ctrlKey).toBe(true);
  });

  test("claimed Control+Tab on a button dispatches the named key", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    btn.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(btn, "Control+Tab")).toEqual({ ok: true });
    expect(btn.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
    expect(btn.dispatched[0]!.key).toBe("Tab");
    expect(btn.clickCount).toBe(0);
  });

  test("Alt combinations stay refused before dispatch", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    const result = pressOn(input, "Alt+f");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });

  test("Control+Shift+1 is refused before dispatch (layout-dependent shifted form)", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    const result = pressOn(input, "Control+Shift+1");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("abc");
  });
});

function focusOn(): Record<string, unknown> {
  return evalInFakeDom<Record<string, unknown>>(
    performScript({ refId: "n1", action: { kind: "focus" } }),
  );
}

describe("round-2 F1: non-text-like inputs refuse keys they cannot honor", () => {
  function typedInput(type: string, value: string): FakeEl {
    const el = new FakeEl("input", env.log, {
      attrs: { type },
      value,
    }).stamp("n1");
    env.document.body.append(el);
    return el;
  }

  test("a character on a number input is refused before any dispatch, value unchanged", () => {
    const input = typedInput("number", "12");
    const result = pressOn(input, "5");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.value).toBe("12");
    expect(input.dispatched).toHaveLength(0);
  });

  test("Backspace/Delete on a number input are refused, value unchanged", () => {
    const input = typedInput("number", "12");
    for (const key of ["Backspace", "Delete"]) {
      const result = pressOn(input, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(input.value).toBe("12");
    }
    expect(input.dispatched).toHaveLength(0);
  });

  test("Enter on a number input outside a form is refused", () => {
    const input = typedInput("number", "12");
    const result = pressOn(input, "Enter");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
  });

  test("Enter on a number input inside a form calls requestSubmit()", () => {
    const form = new FakeEl("form", env.log);
    const input = new FakeEl("input", env.log, {
      attrs: { type: "number" },
      value: "12",
    }).stamp("n1");
    form.append(input);
    env.document.body.append(form);
    expect(pressOn(input, "Enter")).toEqual({ ok: true });
    expect(form.submitCount).toBe(1);
  });

  test("characters on date/time/month/week/color/range/file inputs are refused", () => {
    for (const type of ["date", "time", "datetime-local", "month", "week", "color", "range", "file"]) {
      const input = typedInput(type, type === "color" ? "#000000" : "5");
      const result = pressOn(input, "5");
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
      expect(input.dispatched).toHaveLength(0);
    }
  });

  test("arrows on a date input are refused (segment adjustment is not emulated)", () => {
    const input = typedInput("date", "2026-12-15");
    const result = pressOn(input, "ArrowUp");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.dispatched).toHaveLength(0);
    expect(input.value).toBe("2026-12-15");
  });

  test("selection keys on a <select> are refused", () => {
    const select = new FakeEl("select", env.log).stamp("n1");
    env.document.body.append(select);
    for (const key of ["a", "Enter", "Space", "ArrowDown", "Home"]) {
      const result = pressOn(select, key);
      expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    }
    expect(select.dispatched).toHaveLength(0);
  });

  test("arrows on a radio input are refused (group navigation is not emulated)", () => {
    const radio = typedInput("radio", "on");
    const result = pressOn(radio, "ArrowDown");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(radio.dispatched).toHaveLength(0);
  });
});

describe("round-2 F1: summary activation, Shift+char, arrow scrolling", () => {
  test("Enter on <summary> activates it (click)", () => {
    const summary = new FakeEl("summary", env.log).stamp("n1");
    env.document.body.append(summary);
    expect(pressOn(summary, "Enter")).toEqual({ ok: true });
    expect(summary.clickCount).toBe(1);
  });

  test("Space on <summary> activates it after keyup", () => {
    const summary = new FakeEl("summary", env.log).stamp("n1");
    env.document.body.append(summary);
    expect(pressOn(summary, "Space")).toEqual({ ok: true });
    expect(summary.clickCount).toBe(1);
    expect(env.log.indexOf("SUMMARY:click")).toBeGreaterThan(
      env.log.indexOf("SUMMARY:keyup: "),
    );
  });

  test("Shift+a inserts the uppercase form and dispatches key 'A'", () => {
    const input = textInput("ab", 2);
    expect(pressOn(input, "Shift+a")).toEqual({ ok: true });
    expect(input.value).toBe("abA");
    expect(input.dispatched.find((e) => e.type === "keydown")?.key).toBe("A");
  });

  test("Shift+1 is refused before dispatch (shifted form is layout-dependent)", () => {
    const input = textInput("ab", 2);
    const result = pressOn(input, "Shift+1");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(input.value).toBe("ab");
    expect(input.dispatched).toHaveLength(0);
  });

  test("ArrowDown/Home/End on a button scroll the nearest container by a line / to start / to end", () => {
    const wrap = new FakeEl("div", env.log, {
      scrollHeight: 400,
      clientHeight: 100,
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(wrap);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(40);
    expect(pressOn(btn, "ArrowUp")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
    wrap.scrollTop = 80;
    expect(pressOn(btn, "End")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(300);
    expect(pressOn(btn, "Home")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
  });

  test("arrow scrolling is skipped when a keydown handler calls preventDefault()", () => {
    const wrap = new FakeEl("div", env.log, {
      scrollHeight: 400,
      clientHeight: 100,
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    btn.handlers = { keydown: (e) => e.preventDefault() };
    wrap.append(btn);
    env.document.body.append(wrap);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
    expect(wrap.scrollTop).toBe(0);
    expect(btn.dispatched.map((e) => e.type)).toContain("keydown");
  });

  test("ArrowDown with nothing scrollable is ok (no default exists)", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(pressOn(btn, "ArrowDown")).toEqual({ ok: true });
  });
});

describe("round-2 F2/F3: tab order excludes hidden subtrees; focus is verified", () => {
  function tabScene(wrap: FakeEl): { first: FakeEl; third: FakeEl } {
    const first = new FakeEl("button", env.log).stamp("n1");
    const hiddenBtn = new FakeEl("button", env.log);
    wrap.append(hiddenBtn);
    const third = new FakeEl("button", env.log);
    env.document.body.append(first);
    env.document.body.append(wrap);
    env.document.body.append(third);
    return { first, third };
  }

  test("Tab skips a button under a hidden ancestor (checkVisibility path)", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { hidden: true }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a button under a display:none ancestor", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { display: "none" }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a button under an inert ancestor", () => {
    const { first, third } = tabScene(
      new FakeEl("div", env.log, { inert: true }),
    );
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab skips a hidden subtree via the ancestor walk when checkVisibility is unavailable", () => {
    const wrap = new FakeEl("div", env.log, { hidden: true });
    const { first, third } = tabScene(wrap);
    const hiddenBtn = wrap.children[0] as FakeEl;
    (hiddenBtn as unknown as Record<string, unknown>).checkVisibility =
      undefined;
    expect(pressOn(first, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(third);
  });

  test("Tab with only a hidden successor is refused", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const wrap = new FakeEl("div", env.log, { hidden: true });
    wrap.append(new FakeEl("button", env.log));
    env.document.body.append(first);
    env.document.body.append(wrap);
    const result = pressOn(first, "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
  });

  test("Tab returns NOT_ACTIONABLE when focus does not land on the target", () => {
    const first = new FakeEl("button", env.log).stamp("n1");
    const second = new FakeEl("button", env.log);
    (second as unknown as { focus: () => void }).focus = () => {};
    env.document.body.append(first);
    env.document.body.append(second);
    const result = pressOn(first, "Tab");
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(env.document.activeElement).not.toBe(second);
  });

  test("focus on a plain div without tabindex returns NOT_ACTIONABLE", () => {
    const div = new FakeEl("div", env.log).stamp("n1");
    env.document.body.append(div);
    const result = focusOn();
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(env.document.activeElement).not.toBe(div);
  });

  test("focus on a button lands and returns ok", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(focusOn()).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(btn);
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

describe("stage C2 tap focus default (finding F6: defocus blur)", () => {
  function tapOn(kind: string): Record<string, unknown> {
    return evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind } as never }),
    );
  }

  function focusedInputWithButton(): { input: FakeEl; btn: FakeEl } {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(input);
    env.document.body.append(btn);
    input.focus();
    return { input, btn };
  }

  test("focus moves after mousedown, not before it", () => {
    const { input, btn } = focusedInputWithButton();
    let seenAtMousedown: unknown = null;
    btn.handlers.mousedown = () => {
      seenAtMousedown = env.document.activeElement;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(seenAtMousedown).toBe(input);
    expect(env.document.activeElement).toBe(btn);
  });

  test("blur is synthesized exactly once when focus() fired no blur (WebKitGTK build)", () => {
    const { input } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(1);
  });

  test("no second blur when the webview fires blur natively during focus()", () => {
    const { input, btn } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    (btn as unknown as { focus: () => void }).focus = () => {
      input.dispatchEvent(new FakeEvent("blur"));
      env.document.activeElement = btn;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(1);
    expect(env.document.activeElement).toBe(btn);
  });

  test("mousedown preventDefault keeps focus and fires no blur", () => {
    const { input, btn } = focusedInputWithButton();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    btn.handlers.mousedown = (event) => {
      event.preventDefault();
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(blurs).toBe(0);
    expect(env.document.activeElement).toBe(input);
  });

  test("tap on a non-focusable element blurs the focused element to body", () => {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const div = new FakeEl("div", env.log).stamp("n1");
    env.document.body.append(input);
    env.document.body.append(div);
    input.focus();
    let blurs = 0;
    input.handlers.blur = () => {
      blurs += 1;
    };
    expect(tapOn("tap")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(env.document.body);
    expect(blurs).toBe(1);
  });

  test("doubleTap fires two click sequences then dblclick", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(tapOn("doubleTap")).toEqual({ ok: true });
    expect(env.log).toEqual([
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
      "BUTTON:pointerdown",
      "BUTTON:mousedown",
      "BUTTON:pointerup",
      "BUTTON:mouseup",
      "BUTTON:click",
      "BUTTON:dblclick",
    ]);
  });

  test("secondaryTap dispatches contextmenu only", () => {
    const btn = new FakeEl("button", env.log).stamp("n1");
    env.document.body.append(btn);
    expect(tapOn("secondaryTap")).toEqual({ ok: true });
    expect(env.log).toEqual(["BUTTON:contextmenu"]);
  });

  test("engine declares doubleTap and secondaryTap (perform implements both)", () => {
    const engine = tauri({ mode: "attach" });
    expect(engine.actions).toContain("doubleTap");
    expect(engine.actions).toContain("secondaryTap");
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

describe("claimed Meta chord dispatches metaKey (F1: Meta variant of the claimed-dispatch tests)", () => {
  test("claimed Meta+Shift+f dispatches keydown/keyup with metaKey, no ctrlKey, inserts nothing", () => {
    const input = textInput("abc", 3);
    input.handlers = { keydown: (e) => e.preventDefault() };
    expect(pressOn(input, "Meta+Shift+f")).toEqual({ ok: true });
    expect(input.value).toBe("abc");
    expect(input.dispatched.map((e) => e.type)).toEqual(["keydown", "keyup"]);
    const down = input.dispatched[0]!;
    expect(down.key).toBe("F");
    expect(down.metaKey).toBe(true);
    expect(down.ctrlKey).toBe(false);
    expect(down.shiftKey).toBe(true);
    expect(down.altKey).toBe(false);
  });
});

describe("Tab honours a modal focus trap (batch-d AB3)", () => {
  function button(stampId?: string): FakeEl {
    const btn = new FakeEl("button", env.log);
    if (stampId) btn.stamp(stampId);
    return btn;
  }

  test("a trap that wraps focus on Tab wins over the engine's precomputed next target", () => {
    // Dialog buttons precede the background button in DOM order, so the
    // old unconditional move would escape the dialog onto it.
    const d1 = new FakeEl("button", env.log);
    const d2 = button("n1");
    const bg = new FakeEl("button", env.log);
    d2.handlers = {
      keydown: (e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          d1.focus();
        }
      },
    };
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(bg);
    expect(pressOn(d2, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d1);
  });

  test("preventDefault alone (trap holds focus in place) stops the engine moving focus", () => {
    const bg = new FakeEl("button", env.log);
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: (e) => {
        if (e.key === "Tab") e.preventDefault();
      },
    };
    env.document.body.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    expect(pressOn(d1, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d1);
  });

  test("focus already moved by the handler (no preventDefault) is not overridden", () => {
    const bg = new FakeEl("button", env.log);
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: () => {
        bg.focus();
      },
    };
    env.document.body.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    expect(pressOn(d1, "Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(bg);
  });

  test("Shift+Tab wrap inside the trap wins backwards", () => {
    const d1 = button("n1");
    const d2 = new FakeEl("button", env.log);
    const bg = new FakeEl("button", env.log);
    d1.handlers = {
      keydown: (e) => {
        if (e.key === "Tab" && e.shiftKey) {
          e.preventDefault();
          d2.focus();
        }
      },
    };
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(bg);
    expect(pressOn(d1, "Shift+Tab")).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(d2);
  });

  test("Tab from the last dialog button with the page inert is refused and never focuses the inert background", () => {
    const d1 = new FakeEl("button", env.log);
    const d2 = button("n1");
    const inertWrap = new FakeEl("div", env.log, { inert: true });
    const bg = new FakeEl("button", env.log);
    inertWrap.append(bg);
    env.document.body.append(d1);
    env.document.body.append(d2);
    env.document.body.append(inertWrap);
    const result = pressOn(d2, "Tab");
    expect(result.__e2eError).toBe("UNSUPPORTED_CAPABILITY");
    expect(env.document.activeElement).toBe(d2);
  });
});

describe("sweep: other focus-moving actions never focus an inert subtree", () => {
  test("tap inside an inert subtree does not focus the inert button", () => {
    const input = new FakeEl("input", env.log, {
      attrs: { type: "text" },
      value: "x",
    });
    const wrap = new FakeEl("div", env.log, { inert: true });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(input);
    env.document.body.append(wrap);
    input.focus();
    const result = evalInFakeDom<Record<string, unknown>>(
      performScript({ refId: "n1", action: { kind: "tap" } }),
    );
    expect(result).toEqual({ ok: true });
    expect(env.document.activeElement).toBe(env.document.body);
    expect(env.document.activeElement).not.toBe(btn);
  });

  test("focus action on a button inside an inert subtree is NOT_ACTIONABLE", () => {
    const wrap = new FakeEl("div", env.log, { inert: true });
    const btn = new FakeEl("button", env.log).stamp("n1");
    wrap.append(btn);
    env.document.body.append(wrap);
    const result = focusOn();
    expect(result.__e2eError).toBe("NOT_ACTIONABLE");
    expect(env.document.activeElement).not.toBe(btn);
  });
});
