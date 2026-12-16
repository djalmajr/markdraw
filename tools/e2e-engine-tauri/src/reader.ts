import type { SemanticNode } from "e2e/engine";

/**
 * Minimal in-page semantic reader (stage B1; not vendored from
 * `@e2e-dev/web`). Runs inside the Tauri webview through one `execute_js`:
 * role, accessible name (simplified HTML-AAM: aria-label/labelledby/label,
 * name-from-content for button/heading/link/..., placeholder fallback for
 * text controls), direct text, value, rect, `data-testid`, and states.
 * Every kept element is stamped with `Symbol.for('e2e.observation.ref')`
 * so `perform` can re-find it by id in a later `execute_js`.
 *
 * An `IFRAME` is kept as an `iframe` boundary node (name from
 * `aria-label`/`aria-labelledby`, else its `title`), never skipped:
 * a same-origin frame's `contentDocument` is read into its children
 * (rects offset into the host viewport, nested frames to depth 4),
 * while a cross-origin or sandboxed frame whose document is not
 * accessible carries the text marker `(frame content not readable)`
 * so a pane holding only a frame never reads as an empty success.
 *
 * The reader is a self-contained string: no imports, no template literals
 * or `${}` inside (it lives in a template literal here).
 *
 * Entry transitions (engi fix1): ui-sdk menus mount at opacity 0 with
 * `data-starting-style`, removed on the next animation frame before
 * opacity transitions to 1. `ENTRY_PENDING_SOURCE` counts such entry
 * elements and `ENTRY_SETTLE_SOURCE` waits (bounded, parked on
 * `globalThis.__e2eTauriEntrySettle`) for them to finish, so an
 * observation does not read an open dropdown as empty. The reader
 * itself also treats an opacity-0 element carrying
 * `data-starting-style` or a running opacity animation toward a
 * non-zero value as visible; an element resting at opacity 0 with
 * no running entry transition stays hidden.
 */

/**
 * Shared in-page helper (injected into the reader, pending-probe and
 * settle sources): does this element have a running opacity
 * transition/animation whose end opacity is non-zero? A CSSTransition
 * reports `transitionProperty` and keyframe end values; a WAAPI
 * opacity animation reports keyframes only. A transition restricted
 * to other properties, or keyframes that never mention opacity, is
 * not an opacity entry. When only `transitionProperty: opacity|all`
 * is known, the transition moves toward the element's target style;
 * at computed opacity exactly 0 that is an entry from the floor (a
 * fade-out reaches computed 0 only as it finishes).
 */
const ENTRY_ANIM_HELPER = `function animEndOpacity(a) {
  try {
    var tp = a && typeof a.transitionProperty === 'string' ? a.transitionProperty : '';
    if (tp && tp !== 'opacity' && tp !== 'all') return -1;
    var fx = a && a.effect ? a.effect : null;
    if (fx && typeof fx.getKeyframes === 'function') {
      var kfs = fx.getKeyframes();
      if (kfs && kfs.length) {
        for (var i = kfs.length - 1; i >= 0; i--) {
          var op = kfs[i] ? kfs[i].opacity : undefined;
          if (op !== undefined && op !== null && op !== '') { var v = parseFloat(String(op)); return isNaN(v) ? -1 : v; }
        }
        return -1;
      }
    }
    if (tp === 'opacity' || tp === 'all') return 1;
    return -1;
  } catch (e) { return -1; }
}
function hasOpacityAnimTowardNonzero(el) {
  var list = null;
  try { list = el && typeof el.getAnimations === 'function' ? el.getAnimations() : null; } catch (e) { list = null; }
  if (!list || !list.length) return false;
  for (var i = 0; i < list.length; i++) {
    var a = list[i];
    if (!a) continue;
    if (a.playState === 'finished' || a.playState === 'idle') continue;
    if (animEndOpacity(a) > 0) return true;
  }
  return false;
}`;

/** Pending-entry scan shared by the probe and settle sources. */
const ENTRY_SCAN_HELPER = `${ENTRY_ANIM_HELPER}
function entryPendingCount() {
  var count = 0;
  function visit(el, doc, frameDepth) {
    if (!el || !el.tagName) return;
    var pending = false;
    try { if (el.hasAttribute && el.hasAttribute('data-starting-style')) pending = true; } catch (e) {}
    if (!pending) {
      try {
        var view = doc && doc.defaultView ? doc.defaultView : (typeof window !== 'undefined' ? window : null);
        var st = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : (typeof getComputedStyle === 'function' ? getComputedStyle(el) : null);
        if (st && st.opacity !== undefined && st.opacity !== null && String(st.opacity) !== '' && parseFloat(String(st.opacity)) === 0 && hasOpacityAnimTowardNonzero(el)) pending = true;
      } catch (e) {}
    }
    if (pending) count++;
    var kids = el.children || [];
    for (var i = 0; i < kids.length; i++) visit(kids[i], doc, frameDepth);
    var sr = null;
    try { sr = el.shadowRoot; } catch (e) { sr = null; }
    if (sr) { var sk = sr.children || []; for (var j = 0; j < sk.length; j++) visit(sk[j], doc, frameDepth); }
    if (el.tagName === 'IFRAME' && frameDepth < 4) {
      try {
        var fd = el.contentDocument;
        if (fd && fd.documentElement) visit(fd.documentElement, fd, frameDepth + 1);
      } catch (e) {}
    }
  }
  try {
    var homeDoc = typeof document !== 'undefined' ? document : null;
    if (homeDoc && homeDoc.documentElement) visit(homeDoc.documentElement, homeDoc, 0);
  } catch (e) {}
  return count;
}`;
export const READER_SOURCE = `(function (opts) {
  var REF = Symbol.for('e2e.observation.ref');
  var g = globalThis;
  if (typeof g.__e2eTauriNextId !== 'number') g.__e2eTauriNextId = 1;
  var cap = opts.nodeCap;
  var count = 0;
  var truncated = false;
  var SKIP = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, HEAD: 1, NOSCRIPT: 1, SVG: 1, MATH: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, TITLE: 1, BR: 1, WBR: 1 };
  function norm(s) { return String(s == null ? '' : s).replace(/[ \\t\\r\\n\\u00a0]+/g, ' ').trim(); }
  function cut(s, n) { return s.length > n ? s.slice(0, n) : s; }
  ${ENTRY_ANIM_HELPER}
  function stamp(el) {
    var id = el[REF];
    if (id === undefined) {
      id = 'n' + (g.__e2eTauriNextId++);
      try { el[REF] = id; } catch (e) { Object.defineProperty(el, REF, { value: id, configurable: true }); }
    }
    return id;
  }
  function isHidden(el, doc) {
    if (el.hidden) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    var st = null;
    try {
      var view = doc && doc.defaultView ? doc.defaultView : null;
      st = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : getComputedStyle(el);
    } catch (e) { return false; }
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return true;
    // Computed opacity 0 (self; ancestors prune the descent in
    // buildInto, so an opacity-0 wrapper excludes its whole subtree,
    // including same-origin frame contents reached through it).
    // Any positive opacity -- a mid-transition value included --
    // stays visible. Entry exceptions: an element still carrying
    // data-starting-style (presence has not removed it yet) or with
    // a running opacity transition/animation toward a non-zero
    // value is entering, not resting hidden; an element resting at
    // opacity 0 with no such transition stays hidden.
    if (st.opacity !== undefined && st.opacity !== null && String(st.opacity) !== '' && parseFloat(String(st.opacity)) === 0) {
      try { if (el.hasAttribute && el.hasAttribute('data-starting-style')) return false; } catch (e) {}
      if (hasOpacityAnimTowardNonzero(el)) return false;
      return true;
    }
    return false;
  }
  function explicitRole(el) {
    var r = el.getAttribute('role');
    if (!r) return null;
    var first = norm(r).split(' ')[0];
    return first ? first : null;
  }
  function roleOf(el) {
    var ex = explicitRole(el);
    if (ex) return ex;
    var tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) return 'heading';
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON': return 'button';
      case 'INPUT': {
        var t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'search') return 'searchbox';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'hidden') return 'none';
        return 'textbox';
      }
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return el.hasAttribute('multiple') ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return 'banner';
      case 'FOOTER': return 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'ARTICLE': return 'article';
      case 'UL': case 'OL': return 'list';
      case 'LI': return 'listitem';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return 'columnheader';
      case 'IMG': return el.getAttribute('alt') === '' ? 'presentation' : 'img';
      case 'SUMMARY': return 'button';
      case 'PROGRESS': return 'progressbar';
      case 'HR': return 'separator';
      case 'IFRAME': return 'iframe';
      case 'P': return 'paragraph';
      default:
        if (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') return 'textbox';
        return 'generic';
    }
  }
  function labelText(el, doc) {
    var id = el.id;
    if (id) {
      var lab = doc.querySelector('label[for="' + id.replace(/"/g, '') + '"]');
      if (lab) return norm(lab.textContent);
    }
    var wrap = el.closest ? el.closest('label') : null;
    if (wrap) return norm(wrap.textContent);
    return '';
  }
  var NAME_FROM_CONTENT = { button: 1, heading: 1, link: 1, option: 1, cell: 1, columnheader: 1, rowheader: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, treeitem: 1 };
  function accName(el, role, doc) {
    var aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    var by = el.getAttribute('aria-labelledby');
    if (by) {
      var parts = [];
      var ids = by.split(/\\s+/);
      for (var i = 0; i < ids.length; i++) {
        if (!ids[i]) continue;
        var ref = doc.getElementById(ids[i]);
        if (ref) parts.push(norm(ref.textContent));
      }
      var joined = norm(parts.join(' '));
      if (joined) return joined;
    }
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      var lt = labelText(el, doc);
      if (lt) return lt;
    }
    if (tag === 'IMG') {
      var alt = el.getAttribute('alt');
      if (alt !== null && norm(alt)) return norm(alt);
    }
    if (tag === 'IFRAME') {
      var ft = norm(el.getAttribute('title'));
      if (ft) return ft;
    }
    if (tag === 'INPUT') {
      var t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'submit' || t === 'reset' || t === 'button') {
        var v = norm(el.getAttribute('value'));
        if (v) return v;
      }
    }
    if (NAME_FROM_CONTENT[role]) {
      var content = norm(el.textContent);
      if (content) return content;
    }
    if (tag === 'TEXTAREA' || (tag === 'INPUT' && role !== 'button' && role !== 'checkbox' && role !== 'radio' && role !== 'slider' && role !== 'spinbutton')) {
      var ph = el.getAttribute('placeholder') || el.getAttribute('aria-placeholder');
      if (ph && norm(ph)) return norm(ph);
    }
    var title = norm(el.getAttribute('title'));
    if (title && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || tag === 'SELECT')) return title;
    return '';
  }
  function directText(el) {
    var out = '';
    var nodes = el.childNodes;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3) out += nodes[i].textContent || '';
    }
    return norm(out);
  }
  function childElements(el) {
    var out = [];
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) out.push(kids[i]);
    var sr = null;
    try { sr = el.shadowRoot; } catch (e) { sr = null; }
    if (sr) {
      var sk = sr.children;
      for (var j = 0; j < sk.length; j++) out.push(sk[j]);
    }
    return out;
  }
  function buildInto(el, into, depth, doc, offX, offY, frameDepth) {
    if (depth > 48) { truncated = true; return; }
    var kids = childElements(el);
    for (var i = 0; i < kids.length; i++) {
      if (truncated && count >= cap) return;
      var child = kids[i];
      var tag = child.tagName;
      if (!tag || SKIP[tag]) continue;
      if (tag === 'INPUT' && (child.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
      if (isHidden(child, doc)) continue;
      var role = roleOf(child);
      var name = accName(child, role, doc);
      var text = directText(child);
      var testId = child.getAttribute('data-testid');
      var interesting = !!testId || (role !== 'generic' && role !== 'none' && role !== 'presentation') || !!name || !!text;
      if (!interesting) { buildInto(child, into, depth + 1, doc, offX, offY, frameDepth); continue; }
      count++;
      if (count > cap) { truncated = true; return; }
      var node = { ref: { id: stamp(child), revision: '' } };
      if (role) node.role = role;
      if (name) node.name = cut(name, 256);
      if (text) node.text = cut(text, 512);
      if (testId) node.testId = testId;
      if (/^H[1-6]$/.test(tag)) node.level = Number(tag.slice(1));
      var states = {};
      var r = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
      if (r) node.rect = { x: Math.round(r.x + offX), y: Math.round(r.y + offY), width: Math.round(r.width), height: Math.round(r.height) };
      var itype = tag === 'INPUT' ? (child.getAttribute('type') || 'text').toLowerCase() : '';
      var isSecure = itype === 'password';
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (!isSecure) node.value = cut(String(child.value == null ? '' : child.value), 512);
        // states.empty is never reported on a secure field (contract:
        // absent means the engine does not say) — not even derived
        // from the withheld value.
        if (!isSecure) states.empty = String(child.value == null ? '' : child.value) === '';
        if (child.hasAttribute('readonly')) states.readonly = true;
      } else if (tag === 'SELECT') {
        if (child.value != null) node.value = cut(String(child.value), 512);
        states.empty = !child.value;
      } else {
        states.empty = norm(child.textContent) === '';
      }
      if (isSecure) states.secure = true;
      if (child.disabled === true || child.getAttribute('aria-disabled') === 'true') states.disabled = true;
      if (itype === 'checkbox' || itype === 'radio') states.checked = !!child.checked;
      var ac = child.getAttribute('aria-checked');
      if (ac !== null && states.checked === undefined) states.checked = ac === 'true';
      var asel = child.getAttribute('aria-selected');
      if (tag === 'OPTION') states.selected = !!child.selected;
      else if (asel !== null) states.selected = asel === 'true';
      var aexp = child.getAttribute('aria-expanded');
      if (aexp !== null) states.expanded = aexp === 'true';
      var ap = child.getAttribute('aria-pressed');
      if (ap !== null) states.pressed = ap === 'true';
      if (doc && child === doc.activeElement) states.focused = true;
      if (child.getAttribute('aria-readonly') === 'true') states.readonly = true;
      node.states = states;
      var attrs = {};
      var ph = child.getAttribute('placeholder');
      if (ph !== null) attrs.placeholder = ph;
      if (itype) attrs.type = itype;
      var href = child.getAttribute('href');
      if (href !== null && (tag === 'A')) attrs.href = href;
      if (tag === 'IFRAME') { var src = child.getAttribute('src'); if (src !== null) attrs.src = src; }
      if (Object.keys(attrs).length) node.attributes = attrs;
      if (isSecure) node.inputPurpose = 'password';
      into.push(node);
      var sub = [];
      if (tag === 'IFRAME') {
        var fdoc = null;
        if (frameDepth < 4) {
          try {
            var cd = child.contentDocument;
            if (cd && (cd.body || cd.documentElement)) fdoc = cd;
          } catch (e) { fdoc = null; }
        }
        if (fdoc) {
          var froot = fdoc.body || fdoc.documentElement;
          var frootHidden = !froot || isHidden(froot, fdoc) || (fdoc.documentElement && froot !== fdoc.documentElement && isHidden(fdoc.documentElement, fdoc));
          if (!frootHidden) buildInto(froot, sub, depth + 1, fdoc, offX + (r ? r.x : 0), offY + (r ? r.y : 0), frameDepth + 1);
        } else {
          node.text = cut(frameDepth < 4 ? '(frame content not readable)' : '(nested frame content not read)', 512);
        }
      } else {
        buildInto(child, sub, depth + 1, doc, offX, offY, frameDepth);
      }
      if (sub.length) node.children = sub;
    }
  }
  var roots = [];
  var startEl = document.body || document.documentElement;
  // MRK-53(b): the host root also checks documentElement, mirroring
  // the frame branch above -- opacity/display on <html> hides the
  // whole page even when <body> itself is styled visible.
  var hostRootHidden = !startEl || isHidden(startEl, document) || (document.documentElement && startEl !== document.documentElement && isHidden(document.documentElement, document));
  if (!hostRootHidden) buildInto(startEl, roots, 0, document, 0, 0, 0);
  return {
    nodes: roots,
    truncated: truncated,
    title: document.title || '',
    url: location.href,
    viewport: { width: window.innerWidth, height: window.innerHeight }
  };
})`;

/** Synchronous in-page probe: how many elements are mid-entry
 *  (`data-starting-style` present, or resting at opacity 0 with a
 *  running opacity transition/animation toward a non-zero value),
 *  across the host document, shadow roots and same-origin frames. */
export const ENTRY_PENDING_SOURCE = `(function () {
  ${ENTRY_SCAN_HELPER}
  return entryPendingCount();
})()`;

/**
 * Bounded in-page settle: parks `{done, pending, timedOut, error}` on
 * `globalThis.__e2eTauriEntrySettle`, then polls the pending count
 * every 16ms for at most 300ms while the page's own presence
 * machinery (next animation frame) removes `data-starting-style`
 * and the opacity transition lands. Returns `'started'`
 * synchronously -- the bridge does not reliably await a promise, so
 * the engine polls the parked slot (the openFolder pattern).
 */
export const ENTRY_SETTLE_SOURCE = `(function () {
  var slot = { done: false, pending: null, timedOut: false, error: null };
  try { globalThis.__e2eTauriEntrySettle = slot; } catch (e) {}
  ${ENTRY_SCAN_HELPER}
  (async function () {
    try {
      var deadline = Date.now() + 300;
      var pending = entryPendingCount();
      while (pending > 0 && Date.now() < deadline) {
        await new Promise(function (resolve) { setTimeout(resolve, 16); });
        pending = entryPendingCount();
      }
      slot.pending = pending;
      slot.timedOut = pending > 0;
    } catch (e) { slot.error = String((e && e.message) || e); }
    slot.done = true;
  })();
  return 'started';
})()`;

export interface ReaderPayload {
  readonly nodes: SemanticNode[];
  readonly truncated: boolean;
  readonly title: string;
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
}

export function readerScript(nodeCap: number): string {
  return `${READER_SOURCE}(${JSON.stringify({ nodeCap })})`;
}

export function parseReaderPayload(data: unknown): ReaderPayload {
  if (data === null || typeof data !== "object") {
    throw new Error("reader returned no payload");
  }
  const p = data as Partial<ReaderPayload>;
  return {
    nodes: Array.isArray(p.nodes) ? (p.nodes as SemanticNode[]) : [],
    truncated: p.truncated === true,
    title: typeof p.title === "string" ? p.title : "",
    url: typeof p.url === "string" ? p.url : "",
    viewport:
      p.viewport &&
      typeof p.viewport.width === "number" &&
      typeof p.viewport.height === "number"
        ? p.viewport
        : { width: 0, height: 0 },
  };
}

/** Observation trees omit `states.empty` (locate-only per the contract). */
export function stripEmptyForObservation(
  nodes: readonly SemanticNode[],
): SemanticNode[] {
  return nodes.map((node) => {
    let states = node.states;
    if (node.states !== undefined && "empty" in node.states) {
      const { empty: _empty, ...rest } = node.states;
      states = rest;
    }
    return {
      ...node,
      ...(states !== undefined ? { states } : {}),
      ...(node.children !== undefined
        ? { children: stripEmptyForObservation(node.children) }
        : {}),
    } as SemanticNode;
  });
}
