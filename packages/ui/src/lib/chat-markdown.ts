// Renders the AI assistant's GitHub-flavored markdown for the chat bubbles.
// Deliberately a SMALL, separate markdown-it instance (not the full preview
// pipeline): chat replies are short and don't need adoc/katex/mermaid.
//
// Security: `html: false` makes markdown-it ESCAPE any raw HTML in the source
// (so a tool result or document echoed into the reply can't inject markup), and
// markdown-it's default link validator already blocks `javascript:`/`vbscript:`
// URLs. That's the standard safe config for rendering LLM output — no separate
// sanitizer pass needed.

import MarkdownIt from "markdown-it";
import { isSupportedFile } from "@markdraw/core/utils.ts";
import { closeStreamingMarkdown } from "./streaming-markdown.ts";

const md = new MarkdownIt({
  html: false, // escape raw HTML — never inject model/tool markup verbatim
  linkify: true, // turn bare URLs into links
  breaks: true, // treat single newlines as <br> (chat-friendly)
});

const DOC_PATH_RE =
  /(?:\.{1,2}\/|\/)?(?:[\w@~.-]+\/)+[\w@~.-]+\.(?:adoc\.txt|asciidoc|markdown|mdown|adoc|asc|ad|md)(?::\d+(?::\d+)?)?(?:#[\w%.-]+)?/gi;

function stripDocumentLocationSuffix(path: string): string {
  const hashIdx = path.indexOf("#");
  const base = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const fragment = hashIdx >= 0 ? path.slice(hashIdx) : "";
  return base.replace(
    /(\.(?:adoc\.txt|asciidoc|markdown|mdown|adoc|asc|ad|md)):\d+(?::\d+)?$/i,
    "$1",
  ) + fragment;
}

// Only the declared allowlist may carry a scheme into an href: `http:`,
// `https:` and `mailto:` (so `https://example.com/x/a.md` in code still
// links, as it did before) plus a scheme-less relative document path.
// Anything else carrying a scheme before the first `/` (`javascript:…`,
// `data:…`, any case, possibly padded or split by whitespace/control
// characters that browsers strip inside a URL) must never become an href
// — nor may a protocol-relative `//host/…` path. Backslashes count as
// slashes here: WHATWG URL parsing with an http(s) base resolves `/\host`,
// `\/host` and `\\host` as protocol-relative too. Checked on the compacted
// value so padding cannot smuggle a scheme past the anchor.
const ALLOWED_URL_SCHEMES = new Set(["http", "https", "mailto"]);

function hasUrlScheme(path: string): boolean {
  const compact = path
    .replace(/[\s\u0000-\u001f\u007f]/g, "")
    .replace(/\\/g, "/");
  if (compact.startsWith("//")) return true;
  const colon = compact.indexOf(":");
  if (colon <= 0) return false;
  const slash = compact.indexOf("/");
  if (slash >= 0 && slash < colon) return false;
  const scheme = compact.slice(0, colon).toLowerCase();
  if (ALLOWED_URL_SCHEMES.has(scheme)) return false;
  return /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

function isDocumentPathCandidate(path: string): boolean {
  if (hasUrlScheme(path) || !md.validateLink(path)) return false;
  if (!path.includes("/")) return false;
  const noFragment = stripDocumentLocationSuffix(path).split("#")[0] ?? "";
  return isSupportedFile(noFragment);
}

function linkDocumentPaths(state: any): void {
  for (const blockToken of state.tokens) {
    const children = blockToken.children;
    if (!children) continue;
    const nextChildren: any[] = [];
    let linkDepth = 0;

    for (const child of children) {
      if (child.type === "link_open") linkDepth += 1;
      if (child.type === "link_close") linkDepth = Math.max(0, linkDepth - 1);
      if (child.type !== "text" || linkDepth > 0) {
        nextChildren.push(child);
        continue;
      }

      const text = child.content ?? "";
      DOC_PATH_RE.lastIndex = 0;
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      let changed = false;

      while ((match = DOC_PATH_RE.exec(text))) {
        const candidate = match[0];
        if (!isDocumentPathCandidate(candidate)) continue;
        changed = true;
        if (match.index > lastIdx) {
          const t = new state.Token("text", "", 0);
          t.content = text.slice(lastIdx, match.index);
          nextChildren.push(t);
        }
        const open = new state.Token("link_open", "a", 1);
        open.attrSet("href", candidate);
        nextChildren.push(open);
        const label = new state.Token("text", "", 0);
        label.content = candidate;
        nextChildren.push(label);
        nextChildren.push(new state.Token("link_close", "a", -1));
        lastIdx = match.index + candidate.length;
      }

      if (!changed) {
        nextChildren.push(child);
        continue;
      }
      if (lastIdx < text.length) {
        const t = new state.Token("text", "", 0);
        t.content = text.slice(lastIdx);
        nextChildren.push(t);
      }
    }

    blockToken.children = nextChildren;
  }
}

// Fuzzy linkify treats anything shaped like a domain as a URL — and `.md` is
// Moldova's TLD, so plain file names like `README.md` became live links to
// parked spam domains. Require an explicit scheme (https://…) instead.
// `urlAuth` keeps credentials inside the link: without it linkify stops at the
// `@`, so `http://user:pass@example.com/path` became a link to `http://user`
// followed by the rest as plain text.
md.linkify.set({ fuzzyLink: false, urlAuth: true });
md.core.ruler.after("inline", "markdraw_document_path_links", linkDocumentPaths);

const originalCodeInline =
  md.renderer.rules.code_inline
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
  const content = tokens[idx]?.content ?? "";
  DOC_PATH_RE.lastIndex = 0;
  if (DOC_PATH_RE.test(content) && isDocumentPathCandidate(content)) {
    const escaped = md.utils.escapeHtml(content);
    const href = md.utils.escapeHtml(content);
    return `<a href="${href}"><code>${escaped}</code></a>`;
  }
  return originalCodeInline(tokens, idx, options, env, self);
};

/** Render assistant markdown to a safe HTML string. */
export function renderChatMarkdown(source: string): string {
  return md.render(source ?? "");
}

/**
 * Render assistant markdown that is still arriving: closes whatever markup
 * is open at the end of the partial text first (see
 * `closeStreamingMarkdown`), then renders exactly like `renderChatMarkdown`
 * — same escaping of raw HTML and same link rules. The helper only appends
 * closing markers and never creates HTML.
 */
export function renderStreamingChatMarkdown(source: string): string {
  return renderChatMarkdown(closeStreamingMarkdown(source));
}
