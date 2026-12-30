// Nothing of a document loads by itself from an address with a password or key
// in it (MRK-286): a text from outside can have put it there, to send it out.
// In its place there is a notice with the address, without the key, and a button
// that loads it. The check is on the elements that will be on the screen, after
// the converter and the sanitizer, and before they are in a live document: an
// image loads as soon as it is in one.
// The notice names a site only when nobody can doubt it (MRK-305): the address is a
// whole attribute, written whole. Everything else is counted, and never read to find
// an address in it: a page made to deceive would have one there.
import * as m from "@markdraw/i18n";
import { aroundSecrets, scrubSecrets, type FoundSecrets, type ProgramSearch } from "@markdraw/ai/secret-scrub.ts";

/** An address that can be shown, and the attribute that it is in. */
interface Address {
  text: string;
  attribute: string;
}

/** What of a place would load. */
interface Finding {
  /** The texts with the key, as they are in the document. */
  values: string[];
  /** By what the browser asks for. Only the ones that are shown are put in words. */
  shown: Map<string, Address>;
  /** What is only counted. */
  hidden: Set<string>;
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

const KEY = "\0";
const MAX_LISTED = 5;
/** Of a page with many addresses that cannot be shown, no more are tried. */
const MAX_TRIES = 50;
/** No longer name of a site exists. */
const MAX_HOST = 253;
/** An address with codes in codes in codes is not read further. */
const MAX_TURNS = 20;

/** The start of an address whose site is the same for every program that reads it:
 *  no letter up to the end of the site is a code, an escape or a sign that one of
 *  them takes for another. */
const SURE = /^https?:\/\/(?:[\w.~:-]*@)?([a-z0-9.-]+)(?::\d+)?(?=[/?#]|$)/i;
/** An address of the folder of the page: no scheme, no two bars at the start, and no
 *  sign that the browser takes for a bar or leaves out. */
const RELATIVE = /^(?!\/\/)[^\\\0-\x20:/?#]*(?:[/?#][^\\\t\r\n]*)?$/;
/** A base, or a policy about it. */
const BASE = /<base|xml:base|base-uri/i;
/** A script, a handler, an inner page, or a `<noscript>`: a frame reads that one as
 *  text, and the parser here reads elements in it. */
const RUNS = /<(?:[\w-]+:)?(?:no)?script|[\s"'/]on[^\s=<>"'/]*\s*=|javascript:|srcdoc/i;
/** Of a frame: a page in the address, or one of the app. */
const OWN_SCHEME = /^[\0-\x20]*(?!https?:)[a-z][a-z0-9+.-]*:/i;

/** The same start, with the sign after the site. */
const HEADS = /https?:\/\/(?:[\w.~:-]*@)?[a-z0-9.-]+(?::\d+)?[/?#]?/gi;

/** `heads`: the start of each address as the page has it. One with a code is not there. */
function isSure(address: string, heads?: Set<string>): boolean {
  const head = SURE.exec(address)?.[0];
  return head !== undefined && (!heads || heads.has(address.slice(0, head.length + 1))) && URL.canParse(address);
}

function cut(text: string, max: number): string {
  const letters = Array.from(text);
  return letters.length > max ? `${letters.slice(0, max).join("")}…` : text;
}

const codesOf = (sign: string) =>
  Array.from(new TextEncoder().encode(sign), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");

/** A space, or a sign that is not seen or that turns the text around it, as the
 *  browser sends it. */
const plainly = (text: string) => text.replace(/(?!\0)[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, codesOf);

/** One turn of the percent codes. The ones that write no letter stay. */
const withoutCodes = (text: string) =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });

/** One turn of the entities. */
function withoutEntities(text: string): string {
  const decoder = document.createElement("textarea");
  return text.replace(/&(?:#\w+|[a-z]\w{1,31});?/gi, (entity) => {
    decoder.innerHTML = entity;
    return decoder.value;
  });
}

/** What `text` says with no code left in it, or null when it has too many turns. */
function decoded(text: string): string | null {
  let now = text;
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const before = now;
    // The place of a key is ours alone: the page cannot write one.
    now = withoutEntities(withoutCodes(now.replace(/%(?:25)+/g, "%"))).replace(/[\0\t\r\n]/g, "");
    if (now === before) return now;
  }
  return null;
}

/** The part of a key can be left beside the place of another one that it shares
 *  letters with: no long word stays next to one. */
function withoutRests(text: string): string {
  const parts = text.split(KEY);
  const isWord = (sign: string | undefined) => sign !== undefined && /[\w~+-]/.test(sign);
  return parts.map((part, i) => {
    let from = 0;
    let to = part.length;
    if (i > 0) while (isWord(part[from])) from += 1;
    if (i < parts.length - 1) while (to > from && isWord(part[to - 1])) to -= 1;
    return part.slice(from < 8 ? 0 : from, part.length - to < 8 ? part.length : to);
  }).join(KEY);
}

/** A decoded text with no key that any reading finds, or null when one stays. */
function masked(text: string): string | null {
  let now = text;
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const before = now;
    for (const search of [undefined, { hasAddress: true }]) now = around(now, search)?.parts.join(KEY) ?? now;
    now = scrubSecrets(now).text.replace(/\[secret-[a-z0-9]+-\d+\]/g, KEY);
    if (now === before) return withoutRests(now);
  }
  return null;
}

/** One line for the address, or null when it cannot be shown safely. Its site is
 *  always in sight: the page chooses all the rest, also a name before the site that
 *  looks like one. An address of the folder of the page has no site. */
function written({ text: address, attribute }: Address): string | null {
  const name = SURE.exec(address)?.[1] ?? "";
  const url = name ? new URL(address) : null;
  const texts = [name, url?.username ?? "", url ? url.pathname + url.search + url.hash : address].map((text) => {
    const plain = decoded(text);
    return plain === null ? null : masked(plain);
  });
  const [site, user, rest] = texts;
  if (site == null || user == null || rest == null) return null;
  // A key can go over the end of the site, or of the address.
  const clean = [masked(decoded(address) ?? "") ?? "", decoded(around(attribute)?.parts.join(" ") ?? attribute) ?? ""].map((text) => text.toLowerCase());
  const words = texts.join(KEY).toLowerCase().split(/[^a-z0-9]/).filter((word) => word.length >= 8);
  if (words.some((word) => !clean.every((text) => text.includes(word)))) return null;

  // The codes of the address can write an escape, which a program reads after them:
  // a key can be in it, and no search sees it. `rest` is read after `decoded`,
  // so a code in the address (`a/%5C...`) can have written the sign by now.
  if (!url && rest.includes("\\")) return null;
  const end = rest.includes("\\") ? "/…" : cut(plainly(rest.slice(0, 500)), 120);
  // What the codes of one wrote is no site.
  if (!url) {
    if (/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(end) || masked(end) !== end) return null;
    // `bank.test/a.png` is a file of the folder, and looks like a site.
    return /^[^./?#]/.test(end) ? `./${end}` : end;
  }
  // The browser writes another host than the one in the text (a host that is a
  // number, for example), and no search finds a key in the one it writes.
  if (site.includes(KEY) && url.hostname !== name.toLowerCase()) return null;
  let host = site.includes(KEY) ? site.toLowerCase() : url.hostname;
  if (host.length > MAX_HOST) host = `…${host.slice(-MAX_HOST)}`;
  if (url.port) host += `:${url.port}`;
  const before = user || url.password ? `${cut(user, 40)}${url.password ? `:${KEY}` : ""}@` : "";
  const line = `${url.protocol}//${before}${host}${end}`;
  return masked(line) === line ? line : null;
}

/** The addresses of a `srcset`, as the browser reads it: one goes up to a space,
 *  with the commas inside of it, and its size up to a comma that is in no brackets. */
function listed(value: string): string[] {
  return Array.from(value.matchAll(/[ \t\r\n\f,]*([^ \t\r\n\f]+)(?:(?<!,)(?:\([^)]*\)?|[^,(])*)?/g), ([, address]) => address!.replace(/,+$/, ""));
}

/** Whether an address that is a whole attribute can be shown. */
type CanShow = (address: string) => boolean;
const inDocument: CanShow = (address) => isSure(address) || RELATIVE.test(address);

/** A `javascript:` address written with character codes in an attribute the
 *  parser already read: percent codes, or `\x` / `\u` escapes. */
function isCodedScript(value: string): boolean {
  if (isScript(value) || isScript(withoutCodes(value))) return true;
  const unescaped = value.replace(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi,
    (whole: string, braced: string | undefined, hex4: string | undefined, hex2: string | undefined) => {
      // A number that is no letter is left as it is: `String.fromCodePoint`
      // throws above `0x10FFFF`, and one bad attribute must not end the check.
      const code = Number.parseInt(braced ?? hex4 ?? hex2!, 16);
      return code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
    });
  return isScript(unescaped);
}

function attributesRunScript(elements: Iterable<Element>): boolean {
  for (const el of elements) {
    // In the text of a title, for example, it runs nothing.
    for (const { name, value } of el.attributes) if (!NEVER_LOADS.test(name.toLowerCase()) && isCodedScript(value)) return true;
  }
  return false;
}

/** Whether the page can run a script, or can be read in two ways. A script can change
 *  every address after the parser here read it, so in doubt this says that it can. */
function canChange(texts: string, elements: Element[]): boolean {
  return RUNS.test(texts) || attributesRunScript(elements) || elements.some((el) =>
    /^(?:i?frame|object|embed)$/.test(el.localName)
    && ["src", "data"].some((name) => OWN_SCHEME.test(el.getAttribute(name)?.replace(/[\t\r\n]/g, "") ?? "")));
}

/** The same in a page, which nobody cleaned. */
function inPage(html: string, elements: Element[]): CanShow {
  const heads = new Set(html.match(HEADS));
  let page: { changes: boolean; hasBase: boolean } | undefined;
  const look = () => {
    const plain = decoded(html);
    const texts = `${html}\n${plain}`;
    return { changes: plain === null || canChange(texts, elements), hasBase: BASE.test(texts) };
  };
  return (address) => {
    page ??= look();
    return !page.changes && (isSure(address, heads) || (!page.hasBase && RELATIVE.test(address)));
  };
}

const noFinding = (): Finding => ({ values: [], shown: new Map(), hidden: new Set() });

/** Whether `el` really loads the address of this attribute (HTML standard): a
 *  `src` in a `div`, a `poster` in an `img`, or the `href` of a `link` that
 *  only names the page load nothing, and in doubt this says that it does not. */
function loadsAddress(el: Element, kind: string): boolean {
  const tag = el.localName.toLowerCase();
  const rel = el.getAttribute("rel")?.toLowerCase().split(/\s+/) ?? [];
  switch (kind) {
    case "src":
      return ["script", "img", "iframe", "frame", "embed", "video", "audio", "source", "track"].includes(tag)
        || (tag === "input" && el.getAttribute("type")?.toLowerCase() === "image");
    case "href":
      if (tag === "link") return ["stylesheet", "preload", "modulepreload", "prefetch", "prerender", "icon", "shortcut", "mask-icon", "apple-touch-icon", "apple-touch-icon-precomposed", "manifest"].some((name) => rel.includes(name));
      return ["image", "use", "feimage"].includes(tag);
    case "xlink:href":
      return ["image", "use", "feimage"].includes(tag);
    case "poster":
      return tag === "video";
    case "background":
      // The HTML standard's rendering section: the background attribute loads
      // on body, table, thead, tbody, tfoot, tr, td and th. SVG has none.
      return ["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"].includes(tag);
    case "data":
      return tag === "object";
    case "srcset":
      return tag === "img" || tag === "source";
    case "imagesrcset":
      return tag === "link" && rel.includes("preload");
    default:
      return false;
  }
}

/** Puts an attribute with a key in the notice: its addresses, or only that it is one more. */
function addAttribute(to: Finding, el: Element, name: string, value: string, canShow: CanShow): void {
  to.values.push(value);
  const kind = name.toLowerCase();
  const isList = kind === "srcset" || kind === "imagesrcset";
  // Only an element that really loads the attribute can be named.
  const isOne = ONE_ADDRESS.test(kind) && loadsAddress(el, kind);
  const all = isList && loadsAddress(el, kind) ? listed(value).filter((text) => around(text)) : isOne ? [value] : [];
  if (all.length === 0) to.hidden.add(value);
  for (const text of all) {
    if (canShow(text)) to.shown.set(URL.canParse(text) ? new URL(text).href : text, { text, attribute: value });
    else to.hidden.add(text);
  }
}

function addProgram(to: Finding, text: string): void {
  to.values.push(text);
  to.hidden.add(text);
}

/** The attributes of `el` that load an address with a key in it. */
function heldAttributes(el: Element, base: string): { name: string; value: string }[] {
  const media = MEDIA.test(el.localName);
  return Array.from(el.attributes).filter(({ name, value }) => {
    const kind = name.toLowerCase();
    if (value.length < 8 || NEVER_LOADS.test(kind) || allowed.has(value)) return false;
    // A link loads with a click.
    if (/^(?:xlink:)?href$/.test(kind) && /^(?:a|area)$/i.test(el.localName)) return false;
    return /^on/.test(kind)
      ? heldProgram(value, "script")
      : ONE_ADDRESS.test(kind) && isScript(value)
        // A browser takes one turn of the percent codes of a script address
        // before it runs it, so the value after that turn is searched too.
        ? heldProgram(value, "script") ?? heldProgram(withoutCodes(value), "script")
        : around(ONE_ADDRESS.test(kind) ? sentPart(value, media, base) : value);
  });
}

/** A diagram, a style or a script with a key in it. Nothing tells here what its
 *  program does with it. A diagram has too many ways to write an address to look
 *  for one: with a known secret, or a text with the mark of a key, it waits. A
 *  script waits with a known secret, but a value that reads as code and what only
 *  looks like a key need an address beside them. So does anything in a style, where
 *  any escape counts as an address.
 *  `base`: the page gives a style the address of another place. */
function heldProgram(text: string, language: "script" | "style" | "diagram", base = false): FoundSecrets | null {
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
  return around(plain, search) ?? around(text, search);
}

/** For a Mermaid diagram that is drawn somewhere else than in a document: null
 *  when it can be, or else the markers of the known keys that it has. */
export function heldInDiagram(source: string): string[] | null {
  const found = heldProgram(source, "diagram");
  return found && (found.markers ?? []);
}

/** The words of the notice: what it is, the addresses, and what of them is not there. */
function wordsOf({ shown, hidden }: Finding): { text: string; listed: string[]; more: string } {
  const lines = new Set<string>();
  let count = hidden.size;
  let others = hidden.size > 0;
  let tries = 0;
  for (const address of shown.values()) {
    if (lines.size === MAX_LISTED || tries === MAX_TRIES) {
      count += shown.size - tries;
      break;
    }
    tries += 1;
    const line = written(address);
    if (line !== null) lines.add(line);
    else {
      count += 1;
      others = true;
    }
  }
  // With none that can be told, only the place of the key: it stands for one.
  if (lines.size === 0) {
    lines.add(KEY);
    count -= 1;
  }
  return {
    text: lines.size > 1 || count > 0 ? m.preview_addresses_held() : m.preview_address_held(),
    listed: Array.from(lines, (line) => line.replaceAll(KEY, m.ai_secret_hidden())),
    more: [count > 0 ? m.preview_addresses_more({ count }) : "", others ? m.preview_addresses_others() : ""].filter(Boolean).join(" "),
  };
}

function label(notice: Element, finding: Finding): void {
  const { text, listed, more } = wordsOf(finding);
  // The button stays: it can have the focus.
  const button = notice.querySelector(":scope > button")!;
  while (button.previousSibling) button.previousSibling.remove();
  const element = (name: string, words: string) => Object.assign(document.createElement(name), { textContent: words });
  const codes = listed.map((address) => {
    const code = element("code", address);
    // Letters of a language that reads the other way do not move the host.
    code.dir = "ltr";
    return code;
  });
  button.before(element("span", text));
  if (codes.length === 1) button.before(codes[0]!);
  else {
    const list = document.createElement("ul");
    for (const code of codes) list.appendChild(document.createElement("li")).append(code);
    button.before(list);
  }
  if (more) button.before(Object.assign(element("span", more), { className: "held-address-more" }));
  button.textContent = m.preview_address_load();
  button.setAttribute("aria-label", `${m.preview_address_load()}: ${[...listed, more].filter(Boolean).join(" ")}`);
}

function createNotice(finding: Finding): HTMLElement {
  const notice = document.createElement("div");
  notice.className = "held-address";
  notice.setAttribute("role", "note");
  notice.setAttribute(NOTICE, "");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "no-print";
  notice.append(button);
  label(notice, finding);
  return notice;
}

/** Puts a notice where each held address of `root` would load. The table of
 *  contents has no place for one: there it is the text of the image. */
function hold(root: ParentNode): Map<string, Finding> {
  // A `javascript:` written with character codes in an attribute the parser
  // already read makes the page one that can run a script: name no address.
  const canShow: CanShow = attributesRunScript(root.querySelectorAll("*")) ? () => false : inDocument;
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
    const finding = known?.finding ?? noFinding();
    for (const { name, value } of attributes) addAttribute(finding, el, name, value, canShow);
    if (program) addProgram(finding, el.textContent!);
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
  const canShow = inPage(html, elements);
  const found = noFinding();
  for (const el of elements) {
    for (const { name, value } of heldAttributes(el, from)) addAttribute(found, el, name, value, canShow);
    const language = el.localName;
    const text = el.textContent ?? "";
    if ((language === "style" || language === "script") && heldProgram(text, language, language === "style" && !!elsewhere)) addProgram(found, text);
  }
  // What is a comment here can be an image in the frame, which reads a `<noscript>` as
  // text. So the whole text counts.
  const whole = /<noscript/i.test(html) ? heldProgram(html, "diagram") : null;
  if (found.values.length === 0) {
    if (!whole) return null;
    addProgram(found, html);
    found.markers = whole.markers;
  } else if (whole) found.values.push(html); // One click lets both load.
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
    if (!finding) return null;
    const { text, listed, more } = wordsOf(finding);
    return [text, ...listed, more].filter(Boolean).join(" ");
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
