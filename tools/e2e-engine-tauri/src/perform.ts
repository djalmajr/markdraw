import { EngineError, parseKey } from "e2e/engine";
import type {
  LocatorAction,
  NodeRef,
  ParsedKey,
} from "e2e/engine";

/**
 * Synthetic DOM input (stage B1). The bridge has no input commands, so
 * every action is dispatched as untrusted DOM events (`isTrusted=false`)
 * from `execute_js`. `fill`/`keyboard.type` dispatch, per character:
 * `keydown -> keypress -> beforeinput -> input -> keyup`, setting the
 * value through the native setter between `beforeinput` and `input` so
 * frameworks reading `currentTarget.value` on `input` (Solid) see it.
 *
 * `tap`/`doubleTap` (`fireClick`): pointerdown → mousedown → the
 * native mousedown focus default (skipped when mousedown was
 * defaultPrevented: focus moves to the target's nearest focusable
 * ancestor, or the previously focused element blurs to `<body>`
 * when there is none) → pointerup → mouseup → click. The focus
 * move probes whether the webview fired `blur` on the previous
 * element: WebKitGTK in the Tauri build fires `focusout` but never
 * `blur` on a programmatic focus change, so the engine synthesizes
 * the missing `blur` exactly then — a webview that fires `blur`
 * natively never sees a duplicate (stage C2, finding F6).
 *
 * On a contenteditable, insertion is `execCommand('insertText')`
 * only: when the editor refuses it, the action fails with
 * UNSUPPORTED_CAPABILITY and nothing is mutated or announced. There
 * is deliberately no hand-rolled DOM fallback (deleting the live
 * selection's contents and inserting a text node, or wiping
 * `textContent` on clear): on an editor-backed editable (CodeMirror)
 * that surgery removes the editor's own line nodes when the selection
 * spans lines, and the editor's mutation observer then syncs the
 * wreckage back as if it were a user edit — the edit-save-document
 * explore lost whole first lines exactly that way (F3/F4, 2026-12-16
 * triage). A refused insertion is reported, never faked with an
 * `input` event over a change that did not land.
 *
 * Pointer movement (`movePointerTo`, used by `hover` and by the
 * pointer path of `tap`/`doubleTap`): the real browser boundary
 * sequence — `pointerout`/`pointerleave` (inner to outer) and
 * `mouseout`/`mouseleave` on the elements the pointer left,
 * then `pointerover`/`pointerenter` (outer to inner, enter does
 * not bubble) and `mouseover`/`mouseenter` on the entered chain,
 * then `pointermove`/`mousemove`. The previously hovered element
 * is parked on the page global (`__e2eTauriHoveredEl`) across
 * `execute_js` calls, so a second hover/tap leaves it; common
 * ancestors neither leave nor re-enter. HoverCards listening for
 * `pointerenter`/`focusin` therefore open on `hover` and on `tap`.
 *
 * Every synthetic KeyboardEvent carries a US-layout `code`
 * (`codeOfKey`: `KeyA`…, `Digit1`…, `Space`, `Enter`, named keys…)
 * derived from its `key`, so handlers reading `event.code` (the
 * Settings keybinding recorder) see what a real keyboard sends.
 *
 * `press`/`keyboard.press` (`execPress`): a synthetic KeyboardEvent
 * never runs the native default, so the defaults below are emulated
 * explicitly or the key is refused with UNSUPPORTED_CAPABILITY —
 * never a silent no-op success. When the dispatched `keydown` is
 * defaultPrevented the emulated default is skipped entirely
 * (activation, insertion, newline, submit, caret moves, deletion,
 * scrolling; `keypress` is not dispatched either) and `keyup`
 * still fires — a real browser does the same, so a handler that
 * consumes Enter (mention popup) or Space (keybinding recorder)
 * is not overridden by the engine. Emulated: characters and Space as
 * text insertion in input/textarea/contenteditable; Enter on a
 * button/link/input-button (click), Enter in a form's single-line
 * input (`requestSubmit()`), Enter-newline in textarea; Space on a
 * button/checkbox/radio (click after keyup, as native); Tab/
 * Shift+Tab focus movement in tab order; Backspace/Delete and
 * caret keys (arrows/Home/End) and Ctrl/Cmd+A select-all in
 * input/textarea; arrows/Home/End value adjustment on range/
 * number inputs; arrows/Home/End on other non-editable targets
 * scroll the nearest scroll container (line step, start/end for
 * Home/End) when keydown was not defaultPrevented. A Shift+letter
 * inserts the uppercase form. A Ctrl/Cmd(+Shift) combination other
 * than select-all is dispatched (keydown/keyup only — no insertion,
 * no native default) and reported ok only when a handler claims it
 * by preventDefault on the keydown, which is the shape of app
 * shortcut handlers (a window keydown listener that acts and
 * preventDefaults); an unclaimed combination is refused. That is
 * what lets a test press e.g. Ctrl+Shift+F or Ctrl+F from a
 * contenteditable whose window handler owns the shortcut.
 * Refused: every named key except
 * Space on contenteditable (CodeMirror receives insertion only);
 * PageUp/PageDown everywhere; Insert on input/textarea; Space on
 * a link or other non-button non-editable; Alt modifier combos;
 * characters, Space, Backspace/
 * Delete and (outside a form) Enter on non-text-like inputs
 * (number/date/time/month/week/color/range/file/…), whose arrows
 * only adjust on number/range; selection keys on <select> and
 * radio-group arrows; Shift+digit/punctuation (shifted form is
 * layout-dependent). Other named keys (Escape, F1–F12, Enter on
 * focusable generic elements) are dispatched to page handlers, which do
 * run on synthetic events; no browser default exists or is
 * emulated for them there.
 *
 * Locator `press` on a non-focusable target (engi fix2, GS6): real
 * keyboard focus stays in the element that owns the interaction --
 * e.g. a combobox input whose `aria-activedescendant` marks the
 * highlighted option row, which is not focusable and is not an
 * ancestor of the input, so dispatching to the row never reaches
 * the input's handler. When the target is not focusable but is the
 * active descendant (by id) of a focusable owner in the same
 * document, the owner is focused and receives the keys instead.
 * An owner-less composite item relying on that pattern (role
 * `option`, `treeitem`, `menuitem`/`menuitemcheckbox`/
 * `menuitemradio`, `tab`, or a native `<option>`) is instead
 * refused with NOT_ACTIONABLE before any dispatch -- never a
 * silent ok. Any other non-focusable target keeps the baseline
 * behaviour: dispatch to the element itself (containers that
 * receive global shortcuts or scrolling keys, e.g. the tree's
 * `navigation` landmark, are addressed this way by suites).
 *
 * Tab/Shift+Tab dispatch the `keydown` first and only move focus
 * themselves when the page did not handle the key (neither
 * `preventDefault()` nor moving focus — a modal focus trap wrapping
 * focus in its `keydown` therefore wins, and focus never lands
 * inside an `inert` subtree — counting host ancestors of a
 * same-origin frame). Refs inside a same-origin iframe are
 * re-found by descending into its `contentDocument`, and events are
 * constructed from the element's own window so a cross-realm
 * dispatch cannot throw.
 */

/** One step of the pure per-character typing plan (unit-testable). */
export type TypingStep =
  | { readonly type: "focus" }
  | { readonly type: "clear" }
  | { readonly type: "clear-input" }
  | { readonly type: "keydown"; readonly key: string }
  | { readonly type: "keypress"; readonly key: string }
  | { readonly type: "beforeinput"; readonly data: string }
  | { readonly type: "set-value-at-cursor"; readonly data: string }
  | { readonly type: "input"; readonly data: string }
  | { readonly type: "keyup"; readonly key: string };

export function planTyping(
  text: string,
  options: { readonly replace: boolean },
): TypingStep[] {
  const steps: TypingStep[] = [{ type: "focus" }];
  if (options.replace) steps.push({ type: "clear" }, { type: "clear-input" });
  for (const ch of text) {
    steps.push(
      { type: "keydown", key: ch },
      { type: "keypress", key: ch },
      { type: "beforeinput", data: ch },
      { type: "set-value-at-cursor", data: ch },
      { type: "input", data: ch },
      { type: "keyup", key: ch },
    );
  }
  return steps;
}

export function parsePressKey(key: string): ParsedKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw new EngineError(
      "UNSUPPORTED_CAPABILITY",
      `tauri engine: key ${JSON.stringify(key)} is not in the press-key grammar`,
      { retryable: false },
    );
  }
  return parsed;
}

export type ActionErrorCode =
  | "NODE_STALE"
  | "NOT_ACTIONABLE"
  | "UNSUPPORTED_CAPABILITY";

export interface PerformPayload {
  readonly refId: string;
  readonly action: LocatorAction;
  readonly parsedKey?: ParsedKey;
}

/**
 * In-page action runner. Self-contained string (no backticks/`${}` inside).
 * Returns `{ok:true}` or `{__e2eError, message}`; the engine maps the
 * sentinel to an `EngineError`.
 */
export const PERFORM_SOURCE = `(function (payload) {
  var REF = Symbol.for('e2e.observation.ref');
  function err(code, message) { return { __e2eError: code, message: message }; }
  function docOf(el) {
    try { if (el && el.ownerDocument) return el.ownerDocument; } catch (e) {}
    return document;
  }
  function winOf(el) {
    try { var v = docOf(el).defaultView; if (v) return v; } catch (e) {}
    return window;
  }
  function evOf(el, name) {
    var v = null;
    try { v = winOf(el); } catch (e) { v = null; }
    var C = v && v[name];
    if (typeof C === 'function') return C;
    C = window[name];
    if (typeof C === 'function') return C;
    return globalThis[name];
  }
  function frameDocOf(el) {
    try {
      var d = el && el.contentDocument;
      if (d && d.documentElement) return d;
    } catch (e) {}
    return null;
  }
  function focusedEl() {
    var a = document.activeElement;
    var guard = 0;
    while (a && a.tagName === 'IFRAME' && guard++ < 8) {
      var d = frameDocOf(a);
      if (!d) break;
      var inner = d.activeElement;
      if (!inner || inner === a) break;
      a = inner;
    }
    return a;
  }
  function collectAll() {
    var out = [];
    var seen = [document];
    var stack = [[document.documentElement, 0]];
    while (stack.length) {
      var top = stack.pop();
      var el = top[0];
      var fdepth = top[1];
      if (!el || !el.tagName) continue;
      out.push(el);
      var kids = el.children || [];
      for (var i = kids.length - 1; i >= 0; i--) stack.push([kids[i], fdepth]);
      var sr = null;
      try { sr = el.shadowRoot; } catch (e) { sr = null; }
      if (sr) {
        var sk = sr.children || [];
        for (var j = sk.length - 1; j >= 0; j--) stack.push([sk[j], fdepth]);
      }
      if (el.tagName === 'IFRAME' && fdepth < 4) {
        var fd = frameDocOf(el);
        if (fd && seen.indexOf(fd) < 0) {
          seen.push(fd);
          stack.push([fd.documentElement, fdepth + 1]);
        }
      }
    }
    return out;
  }
  function findById(id) {
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      if (all[i][REF] === id) return all[i];
    }
    return null;
  }
  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    return !!el.isContentEditable;
  }
  function nativeSet(el, value) {
    var view = winOf(el);
    var Klass = el.tagName === 'TEXTAREA' ? (view.HTMLTextAreaElement || window.HTMLTextAreaElement) : (view.HTMLInputElement || window.HTMLInputElement);
    var proto = Klass ? Klass.prototype : null;
    var desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }
  function insertAtCursor(el, ch) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      var start = (typeof el.selectionStart === 'number') ? el.selectionStart : el.value.length;
      var end = (typeof el.selectionEnd === 'number') ? el.selectionEnd : start;
      var next = el.value.slice(0, start) + ch + el.value.slice(end);
      try {
        if (typeof el.setRangeText === 'function') {
          el.setRangeText(ch, start, end, 'end');
          return true;
        }
      } catch (e) {}
      nativeSet(el, next);
      try { el.selectionStart = el.selectionEnd = start + ch.length; } catch (e) {}
      return true;
    }
    var ok = false;
    try { ok = docOf(el).execCommand('insertText', false, ch); } catch (e) { ok = false; }
    // No DOM-surgery fallback (see the header): execCommand itself
    // replaces the current selection. Hand-deleting that selection
    // first removes whole editor line nodes when it spans lines.
    return ok === true;
  }
  function clearValue(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      nativeSet(el, '');
      try { el.selectionStart = el.selectionEnd = 0; } catch (e) {}
      return true;
    }
    var cleared = false;
    try {
      docOf(el).execCommand('selectAll', false, null);
      cleared = docOf(el).execCommand('delete', false, null) === true;
    } catch (e) { cleared = false; }
    // No direct textContent wipe either: on an editor-backed
    // contenteditable that removes the editor's own line nodes and the
    // next sync reads the wreckage as the document. Refuse instead.
    return cleared;
  }
  function codeOfKey(key) {
    // US-layout KeyboardEvent.code derived from the key value.
    // Named keys carry their own name as code; single characters map
    // by physical position, shifted digits/punctuation included.
    // No US position exists for other characters: '' (honest).
    if (typeof key !== 'string' || key === '') return '';
    switch (key) {
      case ' ': return 'Space';
      case 'Enter': case 'Escape': case 'Tab': case 'Backspace': case 'Delete': case 'Insert':
      case 'ArrowUp': case 'ArrowDown': case 'ArrowLeft': case 'ArrowRight':
      case 'Home': case 'End': case 'PageUp': case 'PageDown':
      case 'F1': case 'F2': case 'F3': case 'F4': case 'F5': case 'F6':
      case 'F7': case 'F8': case 'F9': case 'F10': case 'F11': case 'F12':
        return key;
    }
    if (key.length !== 1) return '';
    if (/^[a-zA-Z]$/.test(key)) return 'Key' + key.toUpperCase();
    if (/^[0-9]$/.test(key)) return 'Digit' + key;
    switch (key) {
      case '!': return 'Digit1'; case '@': return 'Digit2'; case '#': return 'Digit3';
      case '$': return 'Digit4'; case '%': return 'Digit5'; case '^': return 'Digit6';
      case '&': return 'Digit7'; case '*': return 'Digit8'; case '(': return 'Digit9';
      case ')': return 'Digit0'; case '-': case '_': return 'Minus';
      case '=': case '+': return 'Equal'; case '[': case '{': return 'BracketLeft';
      case ']': case '}': return 'BracketRight'; case String.fromCharCode(92): case '|': return 'Backslash';
      case ';': case ':': return 'Semicolon'; case "'": case '"': return 'Quote';
      case ',': case '<': return 'Comma'; case '.': case '>': return 'Period';
      case '/': case '?': return 'Slash'; case String.fromCharCode(96): case '~': return 'Backquote';
    }
    return '';
  }
  function announceClear(el) {
    // Announce a landed clear the way a deletion input event does,
    // so frameworks syncing a signal from input (Solid) drop the
    // old text instead of keeping it over the emptied DOM value.
    try { el.dispatchEvent(new (evOf(el, 'InputEvent'))('input', { bubbles: true, cancelable: true, data: null, inputType: 'deleteContentBackward' })); }
    catch (e) { try { el.dispatchEvent(new (evOf(el, 'Event'))('input', { bubbles: true })); } catch (e2) {} }
  }
  function typeChar(el, ch) {
    el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keydown', { key: ch, code: codeOfKey(ch), bubbles: true, cancelable: true }));
    el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keypress', { key: ch, code: codeOfKey(ch), bubbles: true, cancelable: true }));
    var proceed = true;
    try {
      var bi = new (evOf(el, 'InputEvent'))('beforeinput', { bubbles: true, cancelable: true, data: ch, inputType: 'insertText' });
      proceed = el.dispatchEvent(bi);
    } catch (e) { proceed = true; }
    var inserted = proceed === false;
    if (!inserted) inserted = insertAtCursor(el, ch);
    // Only announce an insertion the editor actually took (its own
    // beforeinput handling, or our execCommand). Announcing a refused
    // insertion makes DOM-syncing editors read a change that never
    // landed on top of whatever selection was live.
    if (inserted) {
      try { el.dispatchEvent(new (evOf(el, 'InputEvent'))('input', { bubbles: true, cancelable: true, data: ch, inputType: 'insertText' })); }
      catch (e) { el.dispatchEvent(new (evOf(el, 'Event'))('input', { bubbles: true })); }
    }
    el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keyup', { key: ch, code: codeOfKey(ch), bubbles: true, cancelable: true }));
    return inserted;
  }
  function typeText(el, text, replace) {
    try { el.focus(); } catch (e) {}
    if (replace) {
      if (!clearValue(el)) return false;
      // Only a clear the editor took is announced (above); a refused
      // contenteditable clear already returned UNSUPPORTED_CAPABILITY
      // via the caller and fakes no input. With zero following
      // characters (fill('')) this announcement is the whole sync.
      announceClear(el);
    }
    var chars = Array.from(text);
    for (var i = 0; i < chars.length; i++) {
      if (!typeChar(el, chars[i])) return false;
    }
    return true;
  }
  function dispatchKey(el, keyName, mods, withPress) {
    var init = { key: keyName, code: codeOfKey(keyName), bubbles: true, cancelable: true, shiftKey: !!mods.shiftKey, ctrlKey: !!mods.ctrlKey, altKey: !!mods.altKey, metaKey: !!mods.metaKey };
    el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keydown', init));
    if (withPress) el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keypress', init));
    el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keyup', init));
  }
  function pressModsOf(parsed) {
    var mods = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    var list = (parsed && parsed.modifiers) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] === 'Shift') mods.shiftKey = true;
      else if (list[i] === 'Control' || list[i] === 'ControlOrMeta') mods.ctrlKey = true;
      else if (list[i] === 'Alt') mods.altKey = true;
      else if (list[i] === 'Meta') mods.metaKey = true;
    }
    return mods;
  }
  function pressRawKey(parsed) { return parsed && parsed.key.kind === 'char' ? parsed.key.char : (parsed ? parsed.key.name : ''); }
  function inputTypeOf(el) { return el && el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : ''; }
  function isTextLikeEl(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    var t = inputTypeOf(el);
    return t === 'text' || t === 'search' || t === 'tel' || t === 'url' || t === 'email' || t === 'password';
  }
  function isCEEl(el) { return !!el && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !!el.isContentEditable; }
  function isLinkEl(el) { return !!el && el.tagName === 'A' && typeof el.hasAttribute === 'function' && el.hasAttribute('href'); }
  function isButtonLikeEl(el) {
    if (!el) return false;
    if (el.tagName === 'BUTTON') return true;
    if (el.tagName === 'SUMMARY') return true;
    if (el.tagName === 'INPUT') { var t = inputTypeOf(el); return t === 'button' || t === 'submit' || t === 'reset' || t === 'image'; }
    if (isLinkEl(el)) return true;
    var r = el.getAttribute ? el.getAttribute('role') : null;
    return r === 'button' || r === 'link';
  }
  function isCheckableEl(el) { var t = inputTypeOf(el); return t === 'checkbox' || t === 'radio'; }
  function isNonTextInputEl(el) { return !!el && el.tagName === 'INPUT' && !isTextLikeEl(el) && !isButtonLikeEl(el) && !isCheckableEl(el); }
  function inputIsNumberOrRangeEl(el) { var t = inputTypeOf(el); return t === 'number' || t === 'range'; }
  function describeEl(el) {
    if (!el) return 'none';
    var d = String(el.tagName || '?');
    var t = inputTypeOf(el);
    if (t) d += '[type=' + t + ']';
    if (isCEEl(el)) d += '[contenteditable]';
    return d;
  }
  function unsupportedPress(keyLabel, el, why) { return err('UNSUPPORTED_CAPABILITY', 'press: key ' + JSON.stringify(keyLabel) + ' on <' + describeEl(el) + '> is not supported: ' + why); }
  function formOfEl(el) {
    try { if (el.form) return el.form; } catch (e) {}
    try { return el.closest ? el.closest('form') : null; } catch (e) { return null; }
  }
  function insertTextWithEvents(el, text) {
    var proceed = true;
    try { proceed = el.dispatchEvent(new (evOf(el, 'InputEvent'))('beforeinput', { bubbles: true, cancelable: true, data: text, inputType: 'insertText' })); } catch (e) { proceed = true; }
    if (proceed === false) return true;
    var insertedOk = insertAtCursor(el, text);
    if (insertedOk) {
      try { el.dispatchEvent(new (evOf(el, 'InputEvent'))('input', { bubbles: true, cancelable: true, data: text, inputType: 'insertText' })); }
      catch (e) { try { el.dispatchEvent(new (evOf(el, 'Event'))('input', { bubbles: true })); } catch (e2) {} }
    }
    return insertedOk === true;
  }
  function setCaret(el, start, end) { try { el.selectionStart = start; el.selectionEnd = end; } catch (e) {} }
  function caretOf(el) {
    var v = String(el.value == null ? '' : el.value);
    var s = typeof el.selectionStart === 'number' ? el.selectionStart : v.length;
    var en = typeof el.selectionEnd === 'number' ? el.selectionEnd : s;
    return { value: v, start: s, end: en };
  }
  function deleteAtCaret(el, keyName) {
    var c = caretOf(el);
    var v = c.value;
    var nv;
    var pos;
    if (c.start !== c.end) { nv = v.slice(0, c.start) + v.slice(c.end); pos = c.start; }
    else if (keyName === 'Backspace') { nv = v.slice(0, Math.max(0, c.start - 1)) + v.slice(c.start); pos = Math.max(0, c.start - 1); }
    else { nv = v.slice(0, c.start) + v.slice(c.start + 1); pos = c.start; }
    nativeSet(el, nv);
    setCaret(el, pos, pos);
    try { el.dispatchEvent(new (evOf(el, 'InputEvent'))('input', { bubbles: true, cancelable: true, data: null, inputType: keyName === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward' })); } catch (e) {}
  }
  function moveCaret(el, keyName) {
    var c = caretOf(el);
    var v = c.value;
    var ns = c.start;
    var ne = c.end;
    if (keyName === 'ArrowLeft') { if (c.start !== c.end) { ns = ne = c.start; } else { ns = ne = Math.max(0, c.start - 1); } }
    else if (keyName === 'ArrowRight') { if (c.start !== c.end) { ns = ne = c.end; } else { ns = ne = Math.min(v.length, c.start + 1); } }
    else if (keyName === 'Home') { ns = ne = 0; }
    else if (keyName === 'End') { ns = ne = v.length; }
    else if (keyName === 'ArrowUp') {
      if (el.tagName === 'TEXTAREA') {
        var uptoUp = v.slice(0, c.start);
        var nlUp = uptoUp.lastIndexOf(String.fromCharCode(10));
        if (nlUp < 0) ns = ne = 0;
        else { var lsUp = uptoUp.lastIndexOf(String.fromCharCode(10), nlUp - 1) + 1; var colUp = c.start - (nlUp + 1); ns = ne = lsUp + Math.min(colUp, nlUp - lsUp); }
      } else ns = ne = 0;
    } else if (keyName === 'ArrowDown') {
      if (el.tagName === 'TEXTAREA') {
        var nlDn = v.indexOf(String.fromCharCode(10), c.end);
        if (nlDn < 0) ns = ne = v.length;
        else { var lsDn = v.lastIndexOf(String.fromCharCode(10), c.start) + 1; var colDn = c.start - lsDn; var nextNl = v.indexOf(String.fromCharCode(10), nlDn + 1); var lineEndDn = nextNl < 0 ? v.length : nextNl; ns = ne = nlDn + 1 + Math.min(colDn, lineEndDn - (nlDn + 1)); }
      } else ns = ne = v.length;
    } else return false;
    setCaret(el, ns, ne);
    return true;
  }
  function adjustValueInput(el, keyName) {
    var t = inputTypeOf(el);
    if (t !== 'range' && t !== 'number') return false;
    var cur = parseFloat(String(el.value));
    if (!isFinite(cur)) cur = 0;
    var minAttr = el.getAttribute ? el.getAttribute('min') : null;
    var maxAttr = el.getAttribute ? el.getAttribute('max') : null;
    var stepAttr = el.getAttribute ? el.getAttribute('step') : null;
    var min = minAttr !== null && isFinite(parseFloat(minAttr)) ? parseFloat(minAttr) : (t === 'range' ? 0 : -Infinity);
    var max = maxAttr !== null && isFinite(parseFloat(maxAttr)) ? parseFloat(maxAttr) : (t === 'range' ? 100 : Infinity);
    var step = stepAttr !== null && isFinite(parseFloat(stepAttr)) && parseFloat(stepAttr) > 0 ? parseFloat(stepAttr) : 1;
    var nv = cur;
    if (keyName === 'ArrowRight' || keyName === 'ArrowUp') nv = cur + step;
    else if (keyName === 'ArrowLeft' || keyName === 'ArrowDown') nv = cur - step;
    else if (keyName === 'Home') nv = min === -Infinity ? cur : min;
    else if (keyName === 'End') nv = max === Infinity ? cur : max;
    else return false;
    if (nv < min) nv = min;
    if (nv > max) nv = max;
    nativeSet(el, String(nv));
    try { el.dispatchEvent(new (evOf(el, 'InputEvent'))('input', { bubbles: true, cancelable: true })); } catch (e) {}
    try { el.dispatchEvent(new (evOf(el, 'Event'))('change', { bubbles: true })); } catch (e) {}
    return true;
  }
  function frameHostOf(doc) {
    try {
      if (!doc) return null;
      var view = doc.defaultView;
      if (view && view.frameElement) return view.frameElement;
      if (doc.frameElement) return doc.frameElement;
    } catch (e) {}
    return null;
  }
  function walkSelfAndAncestors(el, visit) {
    var seen = [];
    var cur = el;
    var curDoc = null;
    try { curDoc = el ? docOf(el) : null; } catch (e) { curDoc = null; }
    var guard = 0;
    while (cur && guard++ < 512) {
      if (seen.indexOf(cur) >= 0) break;
      seen.push(cur);
      if (visit(cur) === true) return true;
      var parent = null;
      try { parent = cur.parentElement; } catch (e) { parent = null; }
      if (parent) { cur = parent; continue; }
      var topDoc = null;
      try { topDoc = cur.ownerDocument ? cur.ownerDocument : curDoc; } catch (e) { topDoc = curDoc; }
      var host = frameHostOf(topDoc);
      if (!host || seen.indexOf(host) >= 0) break;
      cur = host;
      try { curDoc = docOf(cur); } catch (e) { curDoc = topDoc; }
    }
    return false;
  }
  function hasInertSelfOrAncestor(el) {
    if (!el) return false;
    return walkSelfAndAncestors(el, function (cur) {
      if (cur.inert === true) return true;
      try { if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('inert')) return true; } catch (e) {}
      return false;
    });
  }
  function isVisibilityExcluded(el) {
    if (!el) return false;
    var excluded = walkSelfAndAncestors(el, function (cur) {
      if (cur.hidden === true) return true;
      try { if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden')) return true; } catch (e) {}
      try { var st = winOf(cur).getComputedStyle(cur); if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return true; } catch (e) {}
      // MRK-53(a): computed opacity is deliberately NOT an exclusion
      // here -- native sequential focus keeps opacity-0 focusables
      // in tab order (the spec checkVisibility() likewise ignores
      // opacity). The reader still hides opacity-0 subtrees; Tab
      // order is a different layer and stays native.
      return false;
    });
    if (excluded) return true;
    if (typeof el.checkVisibility === 'function') {
      try { return !el.checkVisibility(); } catch (e) {}
    }
    return false;
  }
  function isTabbableEl(el) {
    if (!el || el.disabled === true) return false;
    var tag = el.tagName;
    var ti = typeof el.tabIndex === 'number' ? el.tabIndex : -1;
    if (ti < 0) return false;
    if (tag === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    if (tag === 'IFRAME') return false;
    if (isVisibilityExcluded(el)) return false;
    if (hasInertSelfOrAncestor(el)) return false;
    return true;
  }
  function tabbableList() {
    var all = collectAll();
    var positives = [];
    var zeros = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!isTabbableEl(el)) continue;
      if (el.tabIndex > 0) positives.push(el); else zeros.push(el);
    }
    positives.sort(function (a, b) { return a.tabIndex - b.tabIndex; });
    return positives.concat(zeros);
  }
  function execPress(el, parsed) {
    var mods = pressModsOf(parsed);
    var rawKey = pressRawKey(parsed);
    var isChar = !!(parsed && parsed.key.kind === 'char');
    var evName = rawKey;
    var isArrowKey = rawKey === 'ArrowLeft' || rawKey === 'ArrowRight' || rawKey === 'ArrowUp' || rawKey === 'ArrowDown' || rawKey === 'Home' || rawKey === 'End';
    var selectAll = (mods.ctrlKey || mods.metaKey) && !mods.altKey && isChar && (rawKey === 'a' || rawKey === 'A');
    if (mods.altKey && !selectAll) return unsupportedPress(rawKey, el, 'Alt modifier combinations are not emulated');
    if ((mods.ctrlKey || mods.metaKey) && !selectAll) {
      if (isChar && mods.shiftKey && !/^[a-z]$/.test(rawKey) && rawKey.toLowerCase() === rawKey.toUpperCase()) return unsupportedPress(rawKey, el, 'Shift+character has no derivable shifted form on an unknown keyboard layout (letters shift to uppercase; digits and punctuation are refused)');
      var scKey = rawKey === 'Space' ? ' ' : (isChar && mods.shiftKey ? rawKey.toUpperCase() : rawKey);
      var scInit = { key: scKey, code: codeOfKey(scKey), bubbles: true, cancelable: true, shiftKey: !!mods.shiftKey, ctrlKey: !!mods.ctrlKey, altKey: false, metaKey: !!mods.metaKey };
      if (el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keydown', scInit)) !== false) return unsupportedPress(rawKey, el, 'Ctrl/Cmd combination was not claimed by any handler (keydown not defaultPrevented); its native default is not emulated');
      el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keyup', scInit));
      return { ok: true };
    }
    var effectiveChar = rawKey;
    if (isChar && mods.shiftKey) {
      if (/^[a-z]$/.test(rawKey)) effectiveChar = rawKey.toUpperCase();
      else if (rawKey.toLowerCase() !== rawKey.toUpperCase()) effectiveChar = rawKey.toUpperCase();
      else return unsupportedPress(rawKey, el, 'Shift+character has no derivable shifted form on an unknown keyboard layout (letters shift to uppercase; digits and punctuation are refused)');
    }
    evName = rawKey === 'Space' ? ' ' : (isChar ? effectiveChar : rawKey);
    var ce = isCEEl(el);
    if (ce) {
      var ceInsert = (!selectAll && mods.ctrlKey === false && mods.metaKey === false && mods.altKey === false && (isChar || rawKey === 'Space'));
      if (!ceInsert) return unsupportedPress(rawKey, el, 'on contenteditable only text insertion (characters and Space) is emulated; Enter, Tab, navigation, deletion and select-all keys are refused');
    }
    if (rawKey === 'PageUp' || rawKey === 'PageDown') return unsupportedPress(rawKey, el, 'page scrolling keys are refused; use swipe or scrollIntoView');
    if (rawKey === 'Insert' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return unsupportedPress(rawKey, el, 'Insert (overstrike toggle) cannot be emulated in an editable field');
    if (isNonTextInputEl(el)) {
      if (selectAll) return unsupportedPress(rawKey, el, 'select-all is only emulated in text-like inputs and textarea');
      if (isChar || rawKey === 'Space' || rawKey === 'Backspace' || rawKey === 'Delete') return unsupportedPress(rawKey, el, 'characters, Space and deletion cannot be emulated on this input type; set the value with fill/clear instead');
      if (rawKey === 'Enter' && !formOfEl(el)) return unsupportedPress(rawKey, el, 'Enter on this input type outside a form has no emulated default');
      if (isArrowKey && !inputIsNumberOrRangeEl(el)) return unsupportedPress(rawKey, el, 'arrow/Home/End adjustment on this input type is not emulated (only number/range inputs adjust their value)');
    }
    if (el.tagName === 'SELECT' && (isChar || rawKey === 'Space' || rawKey === 'Enter' || rawKey === 'Backspace' || rawKey === 'Delete' || isArrowKey)) return unsupportedPress(rawKey, el, 'selection changes on <select> (type-ahead, arrows/Home/End, Enter/Space) are not emulated');
    if (inputTypeOf(el) === 'radio' && isArrowKey) return unsupportedPress(rawKey, el, 'radio-group arrow navigation is not emulated');
    if (rawKey === 'Space' && isLinkEl(el)) return unsupportedPress(rawKey, el, 'Space on a link scrolls the page natively and does not activate it; that default is not emulated');
    if (rawKey === 'Space' && !ce && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !isCheckableEl(el) && !isButtonLikeEl(el)) return unsupportedPress(rawKey, el, 'Space is only emulated as text insertion in an editable field or as activation of a button/checkbox/radio; on this element its native default is page scrolling, which is not emulated');
    if (selectAll && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return unsupportedPress(rawKey, el, 'select-all is only emulated in input/textarea');
    var isTab = rawKey === 'Tab';
    var withPress = isChar || rawKey === 'Enter';
    var keyInit = { key: evName, code: codeOfKey(evName), bubbles: true, cancelable: true, shiftKey: !!mods.shiftKey, ctrlKey: !!mods.ctrlKey, altKey: !!mods.altKey, metaKey: !!mods.metaKey };
    var focusBeforeTab = null;
    if (isTab) { try { focusBeforeTab = docOf(el).activeElement; } catch (e) { focusBeforeTab = null; } }
    var keydownPrevented = el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keydown', keyInit)) === false;
    // A prevented keydown suppresses the native default -- and with
    // it keypress -- exactly as in a browser; every emulated default
    // below is gated on it. Keyup still fires (see the tail).
    if (withPress && !keydownPrevented) el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keypress', keyInit));
    var activateAfterKeyup = false;
    var insertFailed = false;
    var lateError = null;
    if (isTab) {
      var focusAfterTab = null;
      try { focusAfterTab = docOf(el).activeElement; } catch (e) { focusAfterTab = null; }
      var pageHandledTab = keydownPrevented === true || (focusBeforeTab !== null && focusAfterTab !== null && focusAfterTab !== focusBeforeTab);
      if (!pageHandledTab) {
        var tabList = tabbableList();
        var tabIdx = -1;
        for (var ti2 = 0; ti2 < tabList.length; ti2++) { if (tabList[ti2] === el) { tabIdx = ti2; break; } }
        var tabTarget = null;
        if (mods.shiftKey) tabTarget = tabIdx > 0 ? tabList[tabIdx - 1] : (tabIdx === -1 && tabList.length > 0 ? tabList[tabList.length - 1] : null);
        else tabTarget = tabIdx >= 0 ? (tabIdx + 1 < tabList.length ? tabList[tabIdx + 1] : null) : (tabList.length > 0 ? tabList[0] : null);
        if (!tabTarget) lateError = unsupportedPress(rawKey, el, 'no ' + (mods.shiftKey ? 'previous' : 'next') + ' focusable element in tab order');
        else if (hasInertSelfOrAncestor(tabTarget)) lateError = err('NOT_ACTIONABLE', 'press: Tab target is inside an inert subtree; refusing to focus it');
        else {
          try { tabTarget.focus(); } catch (e) {}
          var landedTab = null;
          try { landedTab = docOf(tabTarget).activeElement; } catch (e) { landedTab = null; }
          if (landedTab !== tabTarget) lateError = err('NOT_ACTIONABLE', 'press: Tab focus did not land on the next focusable element');
        }
      }
    } else if (selectAll) {
      if (!keydownPrevented) setCaret(el, 0, String(el.value == null ? '' : el.value).length);
    } else if (isChar) {
      if (!keydownPrevented && (isTextLikeEl(el) || ce)) { if (!insertTextWithEvents(el, effectiveChar)) insertFailed = true; }
    } else if (rawKey === 'Space') {
      if (!keydownPrevented) {
        if (ce) { if (!insertTextWithEvents(el, ' ')) insertFailed = true; }
        else if (isCheckableEl(el) || isButtonLikeEl(el)) { activateAfterKeyup = true; }
        else if (isTextLikeEl(el)) { if (!insertTextWithEvents(el, ' ')) insertFailed = true; }
      }
    } else if (rawKey === 'Enter') {
      if (!keydownPrevented) {
        if (isCheckableEl(el)) {
        } else if (isButtonLikeEl(el)) {
          if (typeof el.click === 'function') el.click();
        } else if (el.tagName === 'TEXTAREA') {
          insertTextWithEvents(el, String.fromCharCode(10));
        } else if (el.tagName === 'INPUT') {
          var form = formOfEl(el);
          if (form) {
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else lateError = unsupportedPress(rawKey, el, 'Enter in a form input needs form.requestSubmit(), which this form does not provide');
          }
        }
      }
    } else if (rawKey === 'Backspace' || rawKey === 'Delete') {
      if (!keydownPrevented && isTextLikeEl(el)) deleteAtCaret(el, rawKey);
    } else if (isArrowKey) {
      if (!keydownPrevented) {
        if (isTextLikeEl(el)) moveCaret(el, rawKey);
        else if (inputIsNumberOrRangeEl(el)) adjustValueInput(el, rawKey);
        else scrollForArrowKey(el, rawKey);
      }
    }
    var keyupPrevented = el.dispatchEvent(new (evOf(el, 'KeyboardEvent'))('keyup', keyInit)) === false;
    // Space activates on the keyup default; preventing keyup
    // suppresses that activation in a browser too.
    if (activateAfterKeyup && !keyupPrevented && typeof el.click === 'function') el.click();
    if (lateError) return lateError;
    if (insertFailed) return unsupportedPress(rawKey, el, 'text insertion into this contenteditable was refused by the editor (insertText failed)');
    return { ok: true };
  }
  function scrollMain(direction, doc) {
    var homeDoc = doc || document;
    var delta = direction === 'down' ? 400 : direction === 'up' ? -400 : direction === 'right' ? 400 : -400;
    var horizontal = direction === 'left' || direction === 'right';
    var best = null;
    var bestArea = 0;
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var canY = el.scrollHeight > el.clientHeight + 1;
      var canX = el.scrollWidth > el.clientWidth + 1;
      if (horizontal ? !canX : !canY) continue;
      var area = el.clientWidth * el.clientHeight;
      if (area > bestArea) { bestArea = area; best = el; }
    }
    if (best) {
      if (horizontal) best.scrollBy({ left: delta, top: 0 }); else best.scrollBy({ top: delta, left: 0 });
      return;
    }
    var sc = homeDoc.scrollingElement;
    if (sc) { if (horizontal) sc.scrollBy({ left: delta, top: 0 }); else sc.scrollBy({ top: delta, left: 0 }); }
  }
  function scrollContainerOf(el, direction) {
    var horizontal = direction === 'left' || direction === 'right';
    var delta = direction === 'down' ? 400 : direction === 'up' ? -400 : direction === 'right' ? 400 : -400;
    var homeBody = (docOf(el) || document).body;
    var cur = el;
    while (cur && cur !== homeBody) {
      var can = horizontal ? cur.scrollWidth > cur.clientWidth + 1 : cur.scrollHeight > cur.clientHeight + 1;
      if (can) {
        if (horizontal) cur.scrollBy({ left: delta, top: 0 }); else cur.scrollBy({ top: delta, left: 0 });
        return;
      }
      cur = cur.parentElement;
    }
    scrollMain(direction, docOf(el));
  }
  function applyArrowScroll(el, keyName) {
    if (keyName === 'ArrowDown') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 40, left: 0 }); else if (typeof el.scrollTop === 'number') el.scrollTop += 40; }
    else if (keyName === 'ArrowUp') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: -40, left: 0 }); else if (typeof el.scrollTop === 'number') el.scrollTop -= 40; }
    else if (keyName === 'ArrowRight') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 0, left: 40 }); else if (typeof el.scrollLeft === 'number') el.scrollLeft += 40; }
    else if (keyName === 'ArrowLeft') { if (typeof el.scrollBy === 'function') el.scrollBy({ top: 0, left: -40 }); else if (typeof el.scrollLeft === 'number') el.scrollLeft -= 40; }
    else if (keyName === 'Home') { if (typeof el.scrollTop === 'number') el.scrollTop = 0; else if (typeof el.scrollBy === 'function') el.scrollBy({ top: -(el.scrollHeight || 0), left: 0 }); }
    else if (keyName === 'End') { var maxTop = Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0)); if (typeof el.scrollTop === 'number') el.scrollTop = maxTop; else if (typeof el.scrollBy === 'function') el.scrollBy({ top: el.scrollHeight || 0, left: 0 }); }
  }
  function scrollForArrowKey(el, keyName) {
    var vertical = keyName === 'ArrowUp' || keyName === 'ArrowDown' || keyName === 'Home' || keyName === 'End';
    var homeDoc = docOf(el);
    var cur = el;
    while (cur && cur !== homeDoc.documentElement) {
      var can = vertical ? (cur.scrollHeight > cur.clientHeight + 1) : (cur.scrollWidth > cur.clientWidth + 1);
      if (can) { applyArrowScroll(cur, keyName); return; }
      cur = cur.parentElement;
    }
    var sc = null;
    try { sc = homeDoc.scrollingElement; } catch (e) { sc = null; }
    if (!sc) sc = homeDoc.documentElement;
    if (sc) {
      var canSc = vertical ? (sc.scrollHeight > sc.clientHeight + 1) : (sc.scrollWidth > sc.clientWidth + 1);
      if (canSc) applyArrowScroll(sc, keyName);
    }
  }
  function isFocusableEl(el) {
    if (!el || el.disabled === true) return false;
    if (el.tagName === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    if (isCEEl(el)) return true;
    try { if (el.getAttribute && el.getAttribute('tabindex') !== null) return true; } catch (e) {}
    if (typeof el.tabIndex === 'number' && el.tabIndex >= 0) return true;
    var tag = el.tagName;
    return tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY' || isLinkEl(el);
  }
  function isActiveDescendantItemEl(el) {
    // Composite-widget item roles whose keyboard interaction is
    // owned by a focus holder via aria-activedescendant (the GS6
    // palette row is an 'option'); a native <option> has that
    // implicit role. Only these roles keep the owner-less refusal:
    // every other non-focusable target dispatches as at baseline.
    if (!el) return false;
    if (el.tagName === 'OPTION') return true;
    var r = null;
    try { r = el.getAttribute ? el.getAttribute('role') : null; } catch (e) { r = null; }
    if (!r) return false;
    var first = String(r).trim().split(/\\s+/)[0].toLowerCase();
    return first === 'option' || first === 'treeitem' || first === 'menuitem' || first === 'menuitemcheckbox' || first === 'menuitemradio' || first === 'tab';
  }
  function activeDescendantOwnerOf(el) {
    // The focusable owner whose aria-activedescendant names el (by
    // id) in el's own document, if any. The owner is commonly a
    // sibling subtree (combobox input beside its listbox), so the
    // whole collected tree is searched, not just ancestors.
    var id = null;
    try { id = el && el.id ? String(el.id) : (el && el.getAttribute ? el.getAttribute('id') : null); } catch (e) { id = null; }
    if (!id) return null;
    var elDoc = docOf(el);
    var all = collectAll();
    for (var i = 0; i < all.length; i++) {
      var cand = all[i];
      if (cand === el) continue;
      var claimed = null;
      try { claimed = cand.getAttribute ? cand.getAttribute('aria-activedescendant') : null; } catch (e) { claimed = null; }
      if (!claimed || String(claimed).trim() !== id) continue;
      try { if (docOf(cand) !== elDoc) continue; } catch (e) {}
      if (!isFocusableEl(cand)) continue;
      return cand;
    }
    return null;
  }
  function isFocusableForTap(el) {
    if (!el || el.disabled === true) return false;
    if (el.tagName === 'INPUT' && inputTypeOf(el) === 'hidden') return false;
    if (isCEEl(el)) return true;
    if (el.getAttribute && el.getAttribute('tabindex') !== null) return true;
    var tag = el.tagName;
    return tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY' || isLinkEl(el);
  }
  function tapFocusTarget(el) {
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isFocusableForTap(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  function moveFocusForTap(el) {
    var target = hasInertSelfOrAncestor(el) ? null : tapFocusTarget(el);
    var prev = focusedEl();
    if (target) {
      if (prev === target) return;
      var fired = false;
      var onBlur = function () { fired = true; };
      if (prev && typeof prev.addEventListener === 'function') { try { prev.addEventListener('blur', onBlur); } catch (e) {} }
      try { target.focus(); } catch (e) {}
      if (prev && typeof prev.removeEventListener === 'function') { try { prev.removeEventListener('blur', onBlur); } catch (e) {} }
      if (prev && prev !== target && !fired) {
        try { prev.dispatchEvent(new (evOf(prev, 'FocusEvent'))('blur', { bubbles: false, cancelable: false })); } catch (e) {}
      }
      return;
    }
    if (prev && prev !== document.body && prev !== (docOf(prev).body || null) && prev !== el) {
      var firedToBody = false;
      var onBlurToBody = function () { firedToBody = true; };
      if (typeof prev.addEventListener === 'function') { try { prev.addEventListener('blur', onBlurToBody); } catch (e) {} }
      try { if (typeof prev.blur === 'function') prev.blur(); } catch (e) {}
      if (typeof prev.removeEventListener === 'function') { try { prev.removeEventListener('blur', onBlurToBody); } catch (e) {} }
      if (!firedToBody) {
        try { prev.dispatchEvent(new (evOf(prev, 'FocusEvent'))('blur', { bubbles: false, cancelable: false })); } catch (e) {}
      }
    }
  }
  function ancestorChainOf(el) {
    var chain = [];
    walkSelfAndAncestors(el, function (cur) { chain.push(cur); return false; });
    return chain;
  }
  function movePointerTo(el) {
    // Real boundary sequence for a pointer move (see the header).
    // The previously hovered element lives on the page global so it
    // survives across execute_js calls; a reload starts a fresh
    // page (and a fresh slot) with the pointer nowhere.
    var prev = null;
    try { prev = globalThis.__e2eTauriHoveredEl || null; } catch (e) { prev = null; }
    if (prev === el) {
      el.dispatchEvent(new (evOf(el, 'PointerEvent'))('pointermove', { bubbles: true, cancelable: true, relatedTarget: null }));
      el.dispatchEvent(new (evOf(el, 'MouseEvent'))('mousemove', { bubbles: true, cancelable: true, relatedTarget: null }));
      return;
    }
    var prevChain = prev ? ancestorChainOf(prev) : [];
    var newChain = ancestorChainOf(el);
    var left = [];
    var entered = [];
    var i;
    for (i = 0; i < prevChain.length; i++) { if (newChain.indexOf(prevChain[i]) < 0) left.push(prevChain[i]); }
    for (i = 0; i < newChain.length; i++) { if (prevChain.indexOf(newChain[i]) < 0) entered.push(newChain[i]); }
    if (prev) {
      prev.dispatchEvent(new (evOf(prev, 'PointerEvent'))('pointerout', { bubbles: true, cancelable: true, relatedTarget: el }));
      for (i = 0; i < left.length; i++) left[i].dispatchEvent(new (evOf(left[i], 'PointerEvent'))('pointerleave', { bubbles: false, cancelable: false, relatedTarget: el }));
      prev.dispatchEvent(new (evOf(prev, 'MouseEvent'))('mouseout', { bubbles: true, cancelable: true, relatedTarget: el }));
      for (i = 0; i < left.length; i++) left[i].dispatchEvent(new (evOf(left[i], 'MouseEvent'))('mouseleave', { bubbles: false, cancelable: false, relatedTarget: el }));
    }
    el.dispatchEvent(new (evOf(el, 'PointerEvent'))('pointerover', { bubbles: true, cancelable: true, relatedTarget: prev }));
    for (i = entered.length - 1; i >= 0; i--) entered[i].dispatchEvent(new (evOf(entered[i], 'PointerEvent'))('pointerenter', { bubbles: false, cancelable: false, relatedTarget: prev }));
    el.dispatchEvent(new (evOf(el, 'MouseEvent'))('mouseover', { bubbles: true, cancelable: true, relatedTarget: prev }));
    for (i = entered.length - 1; i >= 0; i--) entered[i].dispatchEvent(new (evOf(entered[i], 'MouseEvent'))('mouseenter', { bubbles: false, cancelable: false, relatedTarget: prev }));
    // MRK-53(c): move events carry no related target in a browser;
    // only the boundary events above own that field.
    el.dispatchEvent(new (evOf(el, 'PointerEvent'))('pointermove', { bubbles: true, cancelable: true, relatedTarget: null }));
    el.dispatchEvent(new (evOf(el, 'MouseEvent'))('mousemove', { bubbles: true, cancelable: true, relatedTarget: null }));
    try { globalThis.__e2eTauriHoveredEl = el; } catch (e) {}
  }
  function fireClick(el) {
    movePointerTo(el);
    var opts = { bubbles: true, cancelable: true };
    el.dispatchEvent(new (evOf(el, 'PointerEvent'))('pointerdown', opts));
    var proceeded = el.dispatchEvent(new (evOf(el, 'MouseEvent'))('mousedown', opts));
    if (proceeded !== false) moveFocusForTap(el);
    el.dispatchEvent(new (evOf(el, 'PointerEvent'))('pointerup', opts));
    el.dispatchEvent(new (evOf(el, 'MouseEvent'))('mouseup', opts));
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new (evOf(el, 'MouseEvent'))('click', opts));
  }
  var action = payload.action;
  var kind = action.kind;
  if (payload.refId === 'root' && kind === 'swipe') {
    scrollMain(action.direction);
    return { ok: true };
  }
  if (kind === 'keyboard-type') {
    var target = focusedEl();
    if (!isEditable(target)) return err('NOT_ACTIONABLE', 'keyboard.type: no editable element has focus (activeElement is ' + (target ? target.tagName : 'none') + ')');
    if (!typeText(target, String(action.text || ''), !!action.replace)) return err('UNSUPPORTED_CAPABILITY', 'keyboard.type: text insertion into this contenteditable was refused by the editor (insertText failed)');
    return { ok: true };
  }
  if (kind === 'keyboard-press') {
    var kt = focusedEl() || document.body;
    return execPress(kt, payload.parsedKey);
  }
  var el = findById(payload.refId);
  if (!el) return err('NODE_STALE', 'node ' + payload.refId + ' is gone');
  if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
    if (kind === 'tap' || kind === 'doubleTap' || kind === 'secondaryTap' || kind === 'fill' || kind === 'press') {
      return err('NOT_ACTIONABLE', 'node ' + payload.refId + ' is disabled');
    }
  }
  switch (kind) {
    case 'tap':
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
      fireClick(el);
      return { ok: true };
    case 'doubleTap':
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
      fireClick(el);
      fireClick(el);
      el.dispatchEvent(new (evOf(el, 'MouseEvent'))('dblclick', { bubbles: true, cancelable: true }));
      return { ok: true };
    case 'secondaryTap':
      el.dispatchEvent(new (evOf(el, 'MouseEvent'))('contextmenu', { bubbles: true, cancelable: true }));
      return { ok: true };
    case 'focus':
      if (hasInertSelfOrAncestor(el)) return err('NOT_ACTIONABLE', 'focus: node ' + payload.refId + ' is inside an inert subtree and cannot receive focus');
      try { el.focus(); } catch (e) {}
      if (docOf(el).activeElement !== el) return err('NOT_ACTIONABLE', 'focus: node ' + payload.refId + ' did not receive focus');
      return { ok: true };
    case 'hover':
      movePointerTo(el);
      return { ok: true };
    case 'scrollIntoView':
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return { ok: true };
    case 'fill':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'fill: node ' + payload.refId + ' is not an editable input, textarea, or contentEditable');
      if (!typeText(el, String(action.value == null ? '' : action.value), true)) return err('UNSUPPORTED_CAPABILITY', 'fill: text insertion into this contenteditable was refused by the editor (insertText failed)');
      return { ok: true };
    case 'clear':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'clear: node ' + payload.refId + ' is not editable');
      try { el.focus(); } catch (e) {}
      if (!clearValue(el)) return err('UNSUPPORTED_CAPABILITY', 'clear: deleting this contenteditable was refused by the editor (delete failed)');
      announceClear(el);
      return { ok: true };
    case 'press': {
      var pressTarget = el;
      if (!isFocusableEl(el)) {
        var owner = activeDescendantOwnerOf(el);
        if (owner) pressTarget = owner;
        else if (isActiveDescendantItemEl(el)) return err('NOT_ACTIONABLE', 'press: node ' + payload.refId + ' is not focusable, has a composite item role relying on aria-activedescendant, and no focusable owner claims it; refusing to dispatch keys to an element that cannot receive keyboard focus');
        // Any other non-focusable target dispatches to itself as
        // at baseline (shortcut/scroll containers).
      }
      if (!hasInertSelfOrAncestor(pressTarget)) { try { pressTarget.focus(); } catch (e) {} }
      return execPress(pressTarget, payload.parsedKey);
    }
    case 'swipe':
      scrollContainerOf(el, action.direction);
      return { ok: true };
    default:
      return err('UNSUPPORTED_CAPABILITY', 'action ' + kind + ' is not supported by the tauri engine');
  }
})`;

export function performScript(payload: PerformPayload): string {
  return `${PERFORM_SOURCE}(${JSON.stringify(payload)})`;
}

/** Map an in-page result sentinel to an EngineError (or undefined = ok). */
export function throwIfActionError(result: unknown, ref: NodeRef): void {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new EngineError(
      "ENGINE_FAILURE",
      `tauri engine: perform returned no usable result for node ${ref.id} (got ${result === null ? "null" : Array.isArray(result) ? "array" : typeof result})`,
      { retryable: false },
    );
  }
  const r = result as { __e2eError?: unknown; message?: unknown };
  if (typeof r.__e2eError !== "string") return;
  const code = r.__e2eError as ActionErrorCode;
  const message =
    typeof r.message === "string"
      ? r.message
      : `action failed on node ${ref.id} (${code})`;
  throw new EngineError(
    (["NODE_STALE", "NOT_ACTIONABLE", "UNSUPPORTED_CAPABILITY"].includes(
      code,
    )
      ? code
      : "ENGINE_FAILURE") as ActionErrorCode,
    message,
    { retryable: code === "NODE_STALE" },
  );
}
