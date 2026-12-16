/**
 * Minimal fake DOM that executes the shipped in-page reader/perform
 * sources (`READER_SOURCE`, `PERFORM_SOURCE`) under `bun test`, where
 * no DOM exists. Only the surface those two sources touch is modeled:
 * element tree, attributes, events (recorded in a shared ordered log),
 * focus, click, caret/selection, `setRangeText`, `execCommand`.
 * This runs the real source strings, not a reimplementation.
 */

export class FakeEvent {
  readonly type: string;
  readonly key?: string;
  readonly code?: string;
  readonly bubbles: boolean;
  readonly relatedTarget?: unknown;
  readonly data?: unknown;
  readonly inputType?: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  defaultPrevented = false;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    if (typeof init.key === "string") this.key = init.key;
    if (typeof init.code === "string") this.code = init.code;
    this.bubbles = init.bubbles === true;
    if ("relatedTarget" in init) this.relatedTarget = init.relatedTarget;
    if ("data" in init) this.data = init.data;
    if (typeof init.inputType === "string") this.inputType = init.inputType;
    this.ctrlKey = init.ctrlKey === true;
    this.shiftKey = init.shiftKey === true;
    this.altKey = init.altKey === true;
    this.metaKey = init.metaKey === true;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

/** A fake `Window`: event constructors distinct per instance, so a
 *  test can prove an event was built from an element's own window
 *  and not the host's (cross-realm dispatch). */
export interface FakeWindowLike {
  readonly HTMLInputElement: new (...args: never[]) => unknown;
  readonly HTMLTextAreaElement: new (...args: never[]) => unknown;
  KeyboardEvent: typeof FakeEvent;
  MouseEvent: typeof FakeEvent;
  PointerEvent: typeof FakeEvent;
  InputEvent: typeof FakeEvent;
  FocusEvent: typeof FakeEvent;
  Event: typeof FakeEvent;
  frameElement: unknown;
  innerWidth: number;
  innerHeight: number;
  getComputedStyle: (el?: FakeEl) => {
    display: string;
    visibility: string;
    opacity: string;
  };
}

export function makeFakeWindow(): FakeWindowLike {
  class FrameKeyboardEvent extends FakeEvent {}
  class FrameMouseEvent extends FakeEvent {}
  class FramePointerEvent extends FakeEvent {}
  class FrameInputEvent extends FakeEvent {}
  class FrameFocusEvent extends FakeEvent {}
  class FrameEvent extends FakeEvent {}
  return {
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    KeyboardEvent: FrameKeyboardEvent,
    MouseEvent: FrameMouseEvent,
    PointerEvent: FramePointerEvent,
    InputEvent: FrameInputEvent,
    FocusEvent: FrameFocusEvent,
    Event: FrameEvent,
    frameElement: null,
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: (el?: FakeEl) => ({
      display: el?.display ?? "block",
      visibility: el?.visibility ?? "visible",
      opacity: el?.opacity ?? "1",
    }),
  };
}

/** Minimal stand-in for a `Document` (host or a same-origin frame's). */
export interface FakeDocumentLike {
  documentElement: FakeEl;
  body: FakeEl;
  activeElement: FakeEl | null;
  title: string;
  defaultView?: unknown;
  querySelector: (selector: string) => unknown;
  getElementById: (id: string) => unknown;
  execCommand?: (command: string, _ui?: boolean, value?: unknown) => boolean;
  execCommandCalls?: Array<{ command: string; value: unknown }>;
  execCommandResult?: boolean;
  frameElement?: unknown;
}

export interface FakeFrameDocumentLike extends FakeDocumentLike {
  defaultView: FakeWindowLike;
  execCommandCalls: Array<{ command: string; value: unknown }>;
  execCommandResult: boolean;
  execCommand: (command: string, _ui?: boolean, value?: unknown) => boolean;
}

/** A same-origin frame document with its OWN window (distinct event
 *  constructors, `frameElement` set by `attachFrameDocument`) and its
 *  own recording `execCommand` — never the host document's. */
export function makeFakeFrameDocument(
  log: string[],
  title = "Guest",
): FakeFrameDocumentLike {
  const documentElement = new FakeEl("html", log);
  const body = new FakeEl("body", log);
  documentElement.append(body);
  const doc: FakeFrameDocumentLike = {
    documentElement,
    body,
    activeElement: null,
    title,
    defaultView: makeFakeWindow(),
    querySelector: () => null,
    getElementById: () => null,
    execCommandCalls: [],
    execCommandResult: true,
    execCommand(command: string, _ui?: boolean, value?: unknown): boolean {
      this.execCommandCalls.push({ command, value });
      return this.execCommandResult;
    },
  };
  documentElement.ownerDocument = doc;
  body.ownerDocument = doc;
  return doc;
}

/** Link an iframe element to its frame document the way a browser
 *  does: `contentDocument` on the host element, `defaultView.frameElement`
 *  back to it from the frame's own window. */
export function attachFrameDocument(
  frame: FakeEl,
  doc: FakeFrameDocumentLike,
): FakeEl {
  frame.contentDocument = doc;
  doc.defaultView.frameElement = frame;
  return frame;
}

/** Shape of a WAAPI/CSS animation as read by the in-page sources:
 *  `playState`, a CSS transition's `transitionProperty`, and
 *  `effect.getKeyframes()` keyframe opacity values. */
export interface FakeAnimationLike {
  playState?: string;
  transitionProperty?: string;
  effect?: {
    getKeyframes?: () => Array<Record<string, unknown>>;
  } | null;
}

interface FakeElOptions {
  readonly attrs?: Record<string, string>;
  readonly contentDocument?: unknown;
  readonly ownerDocument?: FakeDocumentLike;
  readonly rect?: { x: number; y: number; width: number; height: number };
  readonly value?: string;
  readonly tabIndex?: number;
  readonly isContentEditable?: boolean;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly inert?: boolean;
  readonly display?: string;
  readonly visibility?: string;
  readonly opacity?: string;
  readonly scrollHeight?: number;
  readonly clientHeight?: number;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  readonly animations?: FakeAnimationLike[];
}

export class FakeEl {
  readonly tagName: string;
  children: FakeEl[] = [];
  readonly childNodes: Array<FakeEl | { nodeType: 3; textContent: string }> =
    [];
  parentElement: FakeEl | null = null;
  readonly shadowRoot: null = null;
  readonly #attrs = new Map<string, string>();
  readonly #log: string[];
  value: string;
  tabIndex: number;
  isContentEditable: boolean;
  disabled: boolean;
  readonly form: FakeEl | null = null;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  /** Same-origin frame document, or null (cross-origin/sandboxed). */
  contentDocument: unknown;
  /** Owning document for frame-internal elements; undefined = host. */
  ownerDocument: FakeDocumentLike | undefined;
  readonly #rect: { x: number; y: number; width: number; height: number } | undefined;
  checked = false;
  clickCount = 0;
  readonly dispatched: FakeEvent[] = [];
  submitCount = 0;
  hidden: boolean;
  inert: boolean;
  display: string;
  visibility: string;
  opacity: string;
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  animations: FakeAnimationLike[];
  scrollTop = 0;
  scrollLeft = 0;
  readonly scrollByCalls: Array<{ top?: number; left?: number }> = [];
  handlers: Record<string, (event: FakeEvent) => void> = {};
  readonly listeners: Record<string, Array<(event: FakeEvent) => void>> = {};

  addEventListener(type: string, fn: (event: FakeEvent) => void): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }

  removeEventListener(type: string, fn: (event: FakeEvent) => void): void {
    const list = this.listeners[type];
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  #hasTabIndexAttr: boolean;

  constructor(
    tagName: string,
    log: string[],
    options: FakeElOptions = {},
  ) {
    this.tagName = tagName.toUpperCase();
    this.#log = log;
    for (const [k, v] of Object.entries(options.attrs ?? {})) {
      this.#attrs.set(k, v);
    }
    this.value = options.value ?? "";
    const natural =
      this.tagName === "BUTTON" ||
      this.tagName === "INPUT" ||
      this.tagName === "TEXTAREA" ||
      this.tagName === "SELECT" ||
      this.tagName === "SUMMARY" ||
      (this.tagName === "A" && this.#attrs.has("href"));
    this.tabIndex = options.tabIndex ?? (natural ? 0 : -1);
    this.isContentEditable = options.isContentEditable ?? false;
    this.disabled = options.disabled ?? false;
    this.hidden = options.hidden ?? this.#attrs.has("hidden");
    this.inert = options.inert ?? this.#attrs.has("inert");
    this.display = options.display ?? "block";
    this.visibility = options.visibility ?? "visible";
    this.opacity = options.opacity ?? "1";
    this.scrollHeight = options.scrollHeight ?? 0;
    this.clientHeight = options.clientHeight ?? 0;
    this.scrollWidth = options.scrollWidth ?? 0;
    this.clientWidth = options.clientWidth ?? 0;
    this.animations = options.animations ?? [];
    this.#hasTabIndexAttr =
      options.tabIndex !== undefined || this.#attrs.has("tabindex");
    this.contentDocument = options.contentDocument ?? null;
    this.ownerDocument = options.ownerDocument;
    this.#rect = options.rect;
  }

  /** Browser-like: false inside a hidden/display:none subtree. */
  checkVisibility(): boolean {
    let cur: FakeEl | null = this;
    while (cur !== null) {
      if (cur.hidden || cur.display === "none") return false;
      cur = cur.parentElement;
    }
    return true;
  }

  /** WAAPI surface: the animations currently affecting this element. */
  getAnimations(): FakeAnimationLike[] {
    return this.animations.slice();
  }

  get id(): string {
    return this.#attrs.get("id") ?? "";
  }

  get textContent(): string {
    let out = "";
    for (const node of this.childNodes) {
      out += node.textContent;
    }
    return out;
  }

  set textContent(value: string) {
    // Browser-like: setting textContent replaces every child with a
    // single text node (none for ""). A getter-only fake made a
    // `textContent = ''` wipe a silent no-op in evaluated sources,
    // so no test could detect the wipe returning.
    for (const node of this.childNodes) {
      if (node instanceof FakeEl) node.parentElement = null;
    }
    this.childNodes.length = 0;
    this.children.length = 0;
    if (value) this.childNodes.push({ nodeType: 3, textContent: value });
  }

  getAttribute(name: string): string | null {
    return this.#attrs.has(name) ? (this.#attrs.get(name) as string) : null;
  }

  hasAttribute(name: string): boolean {
    return this.#attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.#attrs.set(name, value);
    if (name === "tabindex") this.#hasTabIndexAttr = true;
  }

  removeAttribute(name: string): void {
    this.#attrs.delete(name);
  }

  append(child: FakeEl): FakeEl {
    child.parentElement = this;
    this.children.push(child);
    this.childNodes.push(child);
    return child;
  }

  appendText(text: string): void {
    this.childNodes.push({ nodeType: 3, textContent: text });
  }

  stamp(id: string): this {
    (this as unknown as Record<symbol, string>)[
      Symbol.for("e2e.observation.ref")
    ] = id;
    return this;
  }

  dispatchEvent(event: FakeEvent): boolean {
    this.#log.push(
      `${this.tagName}:${event.type}${event.key ? `:${event.key}` : ""}`,
    );
    this.dispatched.push(event);
    const handler = this.handlers[event.type];
    if (handler) handler(event);
    const listeners = this.listeners[event.type];
    if (listeners) {
      for (const fn of listeners.slice()) fn(event);
    }
    return !event.defaultPrevented;
  }

  blur(): void {
    // Mirrors the Tauri WebKitGTK build: blur() moves focus to <body>
    // firing no 'blur' event (only 'focusout', which this fake does
    // not model); the perform source synthesizes the missing 'blur'
    // when its probe sees the webview fired none.
    const doc =
      this.ownerDocument ??
      (
        globalThis as unknown as {
          document: { activeElement: FakeEl | null; body: FakeEl };
        }
      ).document;
    if (doc.activeElement === this) doc.activeElement = doc.body;
  }

  scrollBy(opts: { top?: number; left?: number }): void {
    this.scrollByCalls.push({ top: opts.top, left: opts.left });
    const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
    const maxLeft = Math.max(0, this.scrollWidth - this.clientWidth);
    this.scrollTop = Math.min(
      maxTop,
      Math.max(0, this.scrollTop + (opts.top ?? 0)),
    );
    this.scrollLeft = Math.min(
      maxLeft,
      Math.max(0, this.scrollLeft + (opts.left ?? 0)),
    );
  }

  scrollIntoView(): void {}

  focus(): void {
    // Browser-like: focus() is a no-op for elements that are not
    // focusable (a plain div without tabindex, a disabled control).
    if (this.disabled) return;
    const natural =
      this.tagName === "BUTTON" ||
      this.tagName === "INPUT" ||
      this.tagName === "TEXTAREA" ||
      this.tagName === "SELECT" ||
      this.tagName === "SUMMARY" ||
      (this.tagName === "A" && this.#attrs.has("href"));
    if (!natural && !this.isContentEditable && !this.#hasTabIndexAttr) return;
    const doc =
      this.ownerDocument ??
      (globalThis as { document: { activeElement: FakeEl | null } }).document;
    doc.activeElement = this;
  }

  click(): void {
    this.clickCount++;
    this.#log.push(`${this.tagName}:click`);
    const type = (this.getAttribute("type") ?? "").toLowerCase();
    if (this.tagName === "INPUT" && (type === "checkbox" || type === "radio")) {
      this.checked = !this.checked;
    }
  }

  requestSubmit(): void {
    this.submitCount++;
  }

  closest(selector: string): FakeEl | null {
    const wanted = selector.toUpperCase();
    let cur: FakeEl | null = this;
    while (cur !== null) {
      if (cur.tagName === wanted) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  getBoundingClientRect(): {
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    return this.#rect ?? { x: 0, y: 0, width: 10, height: 10 };
  }

  setRangeText(
    text: string,
    start: number,
    end: number,
    mode?: string,
  ): void {
    this.value =
      this.value.slice(0, start) + text + this.value.slice(end);
    if (mode === "end") {
      this.selectionStart = start + text.length;
      this.selectionEnd = start + text.length;
    }
  }
}

export interface FakeDomEnv {
  readonly log: string[];
  readonly document: {
    documentElement: FakeEl;
    body: FakeEl;
    activeElement: FakeEl | null;
    title: string;
    execCommandCalls: Array<{ command: string; value: unknown }>;
    execCommandResult: boolean;
    fakeSelection: unknown;
    querySelector: () => null;
    getElementById: () => null;
    defaultView?: unknown;
  };
  restore(): void;
}

export function installFakeDom(): FakeDomEnv {
  // A fresh fake page has no pointer anywhere: drop any hover target
  // a previous test in this process parked on the shared global.
  delete (globalThis as unknown as Record<string, unknown | undefined>)
    .__e2eTauriHoveredEl;
  const log: string[] = [];
  const documentElement = new FakeEl("html", log);
  const body = new FakeEl("body", log);
  documentElement.append(body);
  const document = {
    documentElement,
    body,
    activeElement: null as FakeEl | null,
    title: "Fake",
    execCommandCalls: [] as Array<{ command: string; value: unknown }>,
    execCommandResult: true,
    fakeSelection: null as unknown,
    querySelector: () => null,
    getElementById: () => null,
    defaultView: undefined as unknown,
    execCommand(command: string, _ui?: boolean, value?: unknown): boolean {
      this.execCommandCalls.push({ command, value });
      return this.execCommandResult;
    },
    getSelection(this: { fakeSelection: unknown }) {
      return this.fakeSelection ?? { rangeCount: 0 };
    },
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
  };
  const fakeGetComputedStyle = (el?: FakeEl) => ({
    display: el?.display ?? "block",
    visibility: el?.visibility ?? "visible",
    opacity: el?.opacity ?? "1",
  });
  const window = {
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    innerWidth: 800,
    innerHeight: 600,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    Event: FakeEvent,
    frameElement: null,
    getComputedStyle: fakeGetComputedStyle,
  };
  document.defaultView = window;
  // Other suites in the same `bun test` process (happy-dom registrators)
  // may leave these globals as non-writable accessors, so install and
  // restore through property descriptors instead of plain assignment.
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const install: Record<string, unknown> = {
    document,
    window,
    location: { href: "http://127.0.0.1:2446/" },
    getComputedStyle: fakeGetComputedStyle,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    Event: FakeEvent,
  };
  for (const key of Object.keys(install)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      value: install[key],
      configurable: true,
      enumerable: saved[key]?.enumerable ?? true,
      writable: true,
    });
  }
  return {
    log,
    document,
    restore() {
      for (const key of Object.keys(install)) {
        const descriptor = saved[key];
        if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key];
        else Object.defineProperty(globalThis, key, descriptor);
      }
    },
  };
}

/** Evaluate a shipped in-page source string against the fake DOM. */
export function evalInFakeDom<T>(script: string): T {
  // Indirect eval: runs in global scope where the fake DOM is installed.
  return (0, eval)(script) as T;
}
