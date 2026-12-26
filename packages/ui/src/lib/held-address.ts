// Nothing of a document loads by itself from an address with a password or key
// in it (MRK-286): a text from outside can have put it there, to send it out.
// In its place there is a notice with the address, without the key, and a button
// that loads it. The check is on the elements that will be on the screen, after
// the converter and the sanitizer, and before they are in a live document: an
// image loads as soon as it is in one.
import * as m from "@markdraw/i18n";
import { aroundSecrets, type FoundSecrets, type ProgramSearch } from "@markdraw/ai/secret-scrub.ts";

/** What of a place would load. */
interface Finding {
  /** The texts with the key, as they are in the document. */
  values: string[];
  /** The addresses, cut around the keys. */
  addresses: string[][];
  /** The markers of the keys that the app knows. */
  markers?: string[];
}

type SecretFinder = (address: string, program?: ProgramSearch) => FoundSecrets | null;
let around: SecretFinder = (address, program) => aroundSecrets(address, undefined, program);
/** The host knows the keys of this session; without it, only the patterns do. */
export function setSecretFinder(find: SecretFinder): void {
  around = find;
}

/** What the person let load, until the app closes. */
let allowed = new Set<string>();
/** Of the notices on the screen, by their button. */
const findings = new WeakMap<Element, Finding>();

const NOTICE = "data-held-address";
const NEVER_LOADS = /^(?:alt|title|id|class|name|lang|dir|cite|label|value|placeholder|width|height|(?:aria|data)-.*)$/;
const ONE_ADDRESS = /^(?:src|(?:xlink:)?href|poster|background|data)$/;
/** An address of another place, in a text that a program reads, also with an
 *  escape that can write one. */
const WEB_ADDRESS = /https?:|[\\/]{2}|\\(?:x|u|[0-9a-f])/i;

/** These load one picture or sound, and never run or read anything in it. */
const MEDIA = /^(?:img|source|video|audio)$/;
/** An address that is itself a script. The browser reads it with no line break
 *  or tab, and with nothing of what is before it. */
const isScript = (value: string) => /^[\0-\x20]*javascript:/i.test(value.replace(/[\t\r\n]/g, ""));
const isData = (value: string) => /^\s*data:/i.test(value.slice(0, 64));

function isLocal(value: string, base: string): boolean {
  try {
    const { protocol, origin } = new URL(value, base);
    return !/^(?:https?|ftp|file):$/.test(protocol) || (protocol !== "file:" && origin === new URL(document.baseURI).origin);
  } catch {
    return false;
  }
}

/** What of an attribute can send a key when it loads. A fragment is not sent. */
function sentPart(value: string, media: boolean, base: string): string {
  // Anything else can load more from the page or the style in a `data:`.
  if (isData(value)) return media ? "" : value;
  if (isLocal(value, base)) return "";
  return media ? value.split("#", 1)[0]! : value;
}

/** The attributes of `el` that load an address with a key in it. */
function heldAttributes(el: Element, base: string): { name: string; value: string; parts: string[] }[] {
  const held = [];
  const media = MEDIA.test(el.localName);
  for (const { name, value } of el.attributes) {
    const kind = name.toLowerCase();
    if (value.length < 8 || NEVER_LOADS.test(kind) || allowed.has(value)) continue;
    // A link loads with a click.
    if (/^(?:xlink:)?href$/.test(kind) && /^(?:a|area)$/i.test(el.localName)) continue;
    const parts = /^on/.test(kind) || (ONE_ADDRESS.test(kind) && isScript(value))
      ? heldProgram(value, "script")?.addresses[0]
      : around(ONE_ADDRESS.test(kind) ? sentPart(value, media, base) : value)?.parts;
    if (parts) held.push({ name, value, parts });
  }
  return held;
}

/** A diagram, a style or a script with a key in it. Nothing tells here what its
 *  program does with it. A diagram has too many ways to write an address to look
 *  for one: with a known secret, or a text with the mark of a key, it waits. A
 *  script waits with a known secret, but a value that reads as code and what only
 *  looks like a key need an address beside them. So does anything in a style, where
 *  any escape counts as an address.
 *  `base`: the page gives a style the address of another place. */
function heldProgram(text: string, language: "script" | "style" | "diagram", base = false): Finding | null {
  if (allowed.has(text) || text.length < 8) return null;
  // Mermaid also writes an entity as `#58;`. No tag can end the element early.
  const decoder = document.createElement("textarea");
  decoder.innerHTML = text
    // Its own signs for an entity, which it also reads when a text has them.
    .replace(/ﬂ°°/g, "&#").replace(/ﬂ°/g, "&").replace(/¶ß/g, ";")
    .replaceAll("<", "&lt;")
    .replace(/&?#(x?[0-9a-f]+);|#(\w+);/gi, (_, code?: string, name?: string) => (code && /^(?:x|\d+$)/i.test(code) ? `&#${code};` : `&${code ?? name};`));
  const plain = decoder.value;
  const diagram = language === "diagram";
  // A YAML block takes the spaces at the start of a line away.
  const hasAddress = base || WEB_ADDRESS.test(plain.replace(diagram ? /[\t\r\n]+ */g : /[\t\r\n]/g, ""));
  // Any escape can hide an address in a style: `https\:`, `ht\tps:`, a line that goes on.
  if (language === "style" && !hasAddress && !text.includes("\\")) return null;
  const search = language === "style" ? undefined : { diagram, hasAddress };
  const found = around(plain, search) ?? around(text, search);
  if (!found) return null;
  const { parts, markers } = found;
  // Of the whole text, the word with the key or, when it is alone, the address.
  const words = parts.join("\0").split(/[\s"'<>()]+/);
  const word = words.find((part) => part.includes("\0") && WEB_ADDRESS.test(part)) ?? words.find((part) => /https?:|[\\/]{2}\w/i.test(part)) ?? "\0";
  return { values: [text], addresses: [word.split("\0")], markers };
}

/** For a Mermaid diagram that is drawn somewhere else than in a document: null
 *  when it can be, or else the markers of the known keys that it has. */
export function heldInDiagram(source: string): string[] | null {
  const finding = heldProgram(source, "diagram");
  return finding && (finding.markers ?? []);
}

function describe(finding: Finding): string {
  const text = finding.addresses.map((parts) => parts.join(m.ai_secret_hidden()).trim()).join(" ");
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function label(notice: Element, finding: Finding): void {
  const [text, address, button] = notice.children;
  text!.textContent = m.preview_address_held();
  address!.textContent = describe(finding);
  button!.textContent = m.preview_address_load();
  button!.setAttribute("aria-label", `${m.preview_address_load()}: ${describe(finding)}`);
}

function createNotice(finding: Finding): HTMLElement {
  const notice = document.createElement("div");
  notice.className = "held-address";
  notice.setAttribute("role", "note");
  notice.setAttribute(NOTICE, "");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "no-print";
  notice.append(document.createElement("span"), document.createElement("code"), button);
  label(notice, finding);
  return notice;
}

/** Puts a notice where each held address of `root` would load. The table of
 *  contents has no place for one: there it is the text of the image. */
function hold(root: ParentNode): Map<string, Finding> {
  const places = new Map<Element, { finding: Finding; keep: boolean }>();
  for (const el of root.querySelectorAll("*")) {
    const attributes = heldAttributes(el, document.baseURI);
    const program = el.matches("div.mermaid, div.kroki") ? heldProgram(el.textContent ?? "", "diagram") : null;
    if (attributes.length === 0 && !program) continue;
    let place = el.closest("picture, video, audio") ?? el;
    for (let svg = el.closest("svg"); svg; svg = svg.parentElement?.closest("svg") ?? null) place = svg;
    // Anything else keeps its content, and loses the attribute.
    const keep = !program && !place.matches("picture, video, audio, svg, img, input");
    if (keep) {
      for (const { name } of attributes) el.removeAttribute(name);
      place = el.closest("table, ul, ol, dl") ?? el;
    }
    const known = places.get(place);
    const finding = known?.finding ?? { values: [], addresses: [] };
    finding.values.push(...attributes.map(({ value }) => value), ...(program?.values ?? []));
    finding.addresses.push(...attributes.map(({ parts }) => parts), ...(program?.addresses ?? []));
    places.set(place, { finding, keep: keep && (known?.keep ?? true) });
  }
  const held = new Map<string, Finding>();
  for (const [place, { finding, keep }] of places) {
    if (place.closest("#toc")) {
      if (!keep) place.replaceWith(place.getAttribute("alt") ?? "");
      continue;
    }
    const notice = createNotice(finding);
    // No document can write one with the same name.
    const id = crypto.randomUUID();
    notice.setAttribute(NOTICE, id);
    held.set(id, finding);
    if (keep) place.before(notice);
    else place.replaceWith(notice);
  }
  return held;
}

/** Shows the clean nodes of a document (`sanitizeHtml`) in `container`. The same
 *  nodes go to the screen: a text that is read again can become others. */
export function showHtml(container: Element, nodes: DocumentFragment): void {
  // They are of a document that is not on the screen, where nothing loads.
  const held = hold(nodes);
  container.replaceChildren(document.importNode(nodes, true));
  for (const [id, finding] of held) {
    const button = container.querySelector(`[${NOTICE}="${id}"] > button`);
    if (button) findings.set(button, finding);
  }
}

/** The same check for a table of contents that is not on the screen yet. */
export function holdToc(toc: Element): void {
  hold(toc);
}

/** The elements of `root`, also in its templates: one can be a shadow root. */
function* elementsIn(root: ParentNode): Generator<Element> {
  for (const el of root.querySelectorAll("*")) {
    yield el;
    if (el instanceof HTMLTemplateElement) yield* elementsIn(el.content);
  }
}

/** What a whole page would load by itself with a key in the address, or null.
 *  It runs in a frame, where nothing can be put in the place of one element. */
export function heldInPage(html: string): Finding | null {
  const page = new DOMParser().parseFromString(html, "text/html");
  const elements = [...elementsIn(page)];
  // One of another place counts for the whole page, wherever it is.
  const bases = [page.querySelector("base[href]")?.getAttribute("href"), ...elements.map((el) => el.getAttribute("xml:base"))];
  const elsewhere = bases.find((base) => base && URL.canParse(base, document.baseURI) && !isLocal(base, document.baseURI));
  const from = elsewhere ? new URL(elsewhere, document.baseURI).href : document.baseURI;
  const found: Finding = { values: [], addresses: [] };
  for (const el of elements) {
    for (const { value, parts } of heldAttributes(el, from)) {
      found.values.push(value);
      found.addresses.push(parts);
    }
    const language = el.localName;
    const program = language === "style" || language === "script"
      ? heldProgram(el.textContent ?? "", language, language === "style" && !!elsewhere)
      : null;
    if (!program) continue;
    found.values.push(...program.values);
    found.addresses.push(...program.addresses);
  }
  // A frame reads a `<noscript>` as text, and the parser here reads elements in it:
  // what is a comment here can be an image there. So the whole text counts.
  const whole = /<noscript/i.test(html) ? heldProgram(html, "diagram") : null;
  if (found.values.length === 0) return whole;
  // One click lets both load.
  if (whole) found.values.push(...whole.values);
  return found;
}

/** The words of the notice of a page, for the paper in place of its source. A page
 *  that the person let load has them too: that was for the screen, and its source
 *  would put the password on a paper that is made to be shared. */
export function heldText(html: string): string | null {
  const loaded = allowed;
  allowed = new Set();
  try {
    const finding = heldInPage(html);
    return finding && `${m.preview_address_held()} ${describe(finding)}`;
  } finally {
    allowed = loaded;
  }
}

/** The notice of a page, for `container`. */
export function showNotice(container: Element, finding: Finding): void {
  const notice = createNotice(finding);
  findings.set(notice.querySelector("button")!, finding);
  container.replaceChildren(notice);
}

/** Lets load what the button that was clicked holds. False: it is no such button. */
export function allowHeld(target: EventTarget | null): boolean {
  const button = target instanceof Element ? target.closest("button") : null;
  const finding = button && findings.get(button);
  if (!finding) return false;
  for (const value of finding.values) allowed.add(value);
  return true;
}

function buttonsIn(container: Element): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(`[${NOTICE}] > button`)).filter((button) => findings.has(button));
}

export function relabelHeld(container: Element): void {
  for (const button of buttonsIn(container)) label(button.parentElement!, findings.get(button)!);
}

/** Runs a change of `container`. The focus that was on one of its buttons goes to
 *  the one of the same address, or else to the nearest one, or to `container`. */
export function keepHeldFocus(container: HTMLElement, change: () => void): void {
  const before = buttonsIn(container);
  const at = before.findIndex((button) => button === document.activeElement);
  const name = at < 0 ? "" : findings.get(before[at]!)!.values.join("\0");
  change();
  if (at < 0) return;
  const after = buttonsIn(container);
  const same = after.filter((button) => findings.get(button)!.values.join("\0") === name);
  const next = same.find((button) => button === after[at]) ?? same[0] ?? after[Math.min(at, after.length - 1)];
  if (!next) container.tabIndex = -1;
  (next ?? container).focus({ preventScroll: true });
}
