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
 */

/** One step of the pure per-character typing plan (unit-testable). */
export type TypingStep =
  | { readonly type: "focus" }
  | { readonly type: "clear" }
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
  if (options.replace) steps.push({ type: "clear" });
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
  function collectAll() {
    var out = [];
    var stack = [document.documentElement];
    while (stack.length) {
      var el = stack.pop();
      if (!el || !el.tagName) continue;
      out.push(el);
      var kids = el.children || [];
      for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      var sr = null;
      try { sr = el.shadowRoot; } catch (e) { sr = null; }
      if (sr) {
        var sk = sr.children || [];
        for (var j = sk.length - 1; j >= 0; j--) stack.push(sk[j]);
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
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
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
          return;
        }
      } catch (e) {}
      nativeSet(el, next);
      try { el.selectionStart = el.selectionEnd = start + ch.length; } catch (e) {}
      return;
    }
    var ok = false;
    try { ok = document.execCommand('insertText', false, ch); } catch (e) { ok = false; }
    if (!ok) {
      var sel = document.getSelection();
      if (sel && sel.rangeCount) {
        var range = sel.getRangeAt(0);
        range.deleteContents();
        var node = document.createTextNode(ch);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  }
  function clearValue(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      nativeSet(el, '');
      try { el.selectionStart = el.selectionEnd = 0; } catch (e) {}
    } else {
      try { document.execCommand('selectAll', false, null); } catch (e) {}
      try { document.execCommand('delete', false, null); } catch (e) {}
      if (el.textContent) el.textContent = '';
    }
  }
  function typeChar(el, ch) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keypress', { key: ch, bubbles: true, cancelable: true }));
    var proceed = true;
    try {
      var bi = new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: ch, inputType: 'insertText' });
      proceed = el.dispatchEvent(bi);
    } catch (e) { proceed = true; }
    if (proceed !== false) insertAtCursor(el, ch);
    try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: ch, inputType: 'insertText' })); }
    catch (e) { el.dispatchEvent(new Event('input', { bubbles: true })); }
    el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true, cancelable: true }));
  }
  function typeText(el, text, replace) {
    try { el.focus(); } catch (e) {}
    if (replace) clearValue(el);
    var chars = Array.from(text);
    for (var i = 0; i < chars.length; i++) typeChar(el, chars[i]);
  }
  function dispatchKey(el, keyName, mods, withPress) {
    var init = { key: keyName, bubbles: true, cancelable: true, shiftKey: !!mods.shiftKey, ctrlKey: !!mods.ctrlKey, altKey: !!mods.altKey, metaKey: !!mods.metaKey };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (withPress) el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }
  function scrollMain(direction) {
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
    var sc = document.scrollingElement;
    if (sc) { if (horizontal) sc.scrollBy({ left: delta, top: 0 }); else sc.scrollBy({ top: delta, left: 0 }); }
  }
  function scrollContainerOf(el, direction) {
    var horizontal = direction === 'left' || direction === 'right';
    var delta = direction === 'down' ? 400 : direction === 'up' ? -400 : direction === 'right' ? 400 : -400;
    var cur = el;
    while (cur && cur !== document.body) {
      var can = horizontal ? cur.scrollWidth > cur.clientWidth + 1 : cur.scrollHeight > cur.clientHeight + 1;
      if (can) {
        if (horizontal) cur.scrollBy({ left: delta, top: 0 }); else cur.scrollBy({ top: delta, left: 0 });
        return;
      }
      cur = cur.parentElement;
    }
    scrollMain(direction);
  }
  function fireClick(el) {
    try { el.focus(); } catch (e) {}
    var opts = { bubbles: true, cancelable: true };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
  }
  var action = payload.action;
  var kind = action.kind;
  if (payload.refId === 'root' && kind === 'swipe') {
    scrollMain(action.direction);
    return { ok: true };
  }
  if (kind === 'keyboard-type') {
    var target = document.activeElement;
    if (!isEditable(target)) return err('NOT_ACTIONABLE', 'keyboard.type: no editable element has focus (activeElement is ' + (target ? target.tagName : 'none') + ')');
    typeText(target, String(action.text || ''), !!action.replace);
    return { ok: true };
  }
  if (kind === 'keyboard-press') {
    var kt = document.activeElement || document.body;
    var parsed = payload.parsedKey;
    var mods = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    var list = (parsed && parsed.modifiers) || [];
    for (var mi = 0; mi < list.length; mi++) {
      if (list[mi] === 'Shift') mods.shiftKey = true;
      else if (list[mi] === 'Control' || list[mi] === 'ControlOrMeta') mods.ctrlKey = true;
      else if (list[mi] === 'Alt') mods.altKey = true;
      else if (list[mi] === 'Meta') mods.metaKey = true;
    }
    var keyName = parsed && parsed.key.kind === 'char' ? parsed.key.char : (parsed ? parsed.key.name : '');
    if (keyName === 'Space') keyName = ' ';
    var isChar = parsed && parsed.key.kind === 'char';
    dispatchKey(kt, keyName, mods, isChar || keyName === 'Enter');
    if (isChar && isEditable(kt) && !mods.ctrlKey && !mods.metaKey && !mods.altKey) {
      insertAtCursor(kt, keyName);
      try { kt.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: keyName, inputType: 'insertText' })); } catch (e) {}
    }
    return { ok: true };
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
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      return { ok: true };
    case 'secondaryTap':
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return { ok: true };
    case 'focus':
      try { el.focus(); } catch (e) {}
      return { ok: true };
    case 'hover':
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true }));
      return { ok: true };
    case 'scrollIntoView':
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return { ok: true };
    case 'fill':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'fill: node ' + payload.refId + ' is not an editable input, textarea, or contentEditable');
      typeText(el, String(action.value == null ? '' : action.value), true);
      return { ok: true };
    case 'clear':
      if (!isEditable(el)) return err('NOT_ACTIONABLE', 'clear: node ' + payload.refId + ' is not editable');
      try { el.focus(); } catch (e) {}
      clearValue(el);
      try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: null, inputType: 'deleteContent' })); }
      catch (e) { el.dispatchEvent(new Event('input', { bubbles: true })); }
      return { ok: true };
    case 'press': {
      try { el.focus(); } catch (e) {}
      var pp = payload.parsedKey;
      var pm = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
      var pl = (pp && pp.modifiers) || [];
      for (var pi = 0; pi < pl.length; pi++) {
        if (pl[pi] === 'Shift') pm.shiftKey = true;
        else if (pl[pi] === 'Control' || pl[pi] === 'ControlOrMeta') pm.ctrlKey = true;
        else if (pl[pi] === 'Alt') pm.altKey = true;
        else if (pl[pi] === 'Meta') pm.metaKey = true;
      }
      var pk = pp && pp.key.kind === 'char' ? pp.key.char : (pp ? pp.key.name : '');
      if (pk === 'Space') pk = ' ';
      var pIsChar = pp && pp.key.kind === 'char';
      dispatchKey(el, pk, pm, pIsChar || pk === 'Enter');
      if (pIsChar && isEditable(el) && !pm.ctrlKey && !pm.metaKey && !pm.altKey) {
        insertAtCursor(el, pk);
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: pk, inputType: 'insertText' })); } catch (e) {}
      } else if (isEditable(el) && (pk === 'Backspace' || pk === 'Delete') && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        var v = el.value;
        var s = (typeof el.selectionStart === 'number') ? el.selectionStart : v.length;
        var en = (typeof el.selectionEnd === 'number') ? el.selectionEnd : s;
        var nv;
        if (s !== en) nv = v.slice(0, s) + v.slice(en);
        else if (pk === 'Backspace') nv = v.slice(0, Math.max(0, s - 1)) + v.slice(s);
        else nv = v.slice(0, s) + v.slice(s + 1);
        nativeSet(el, nv);
        try { el.selectionStart = el.selectionEnd = pk === 'Backspace' ? Math.max(0, s - 1) : s; } catch (e) {}
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: null, inputType: pk === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward' })); } catch (e) {}
      }
      return { ok: true };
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
  if (result === null || typeof result !== "object") return;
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
