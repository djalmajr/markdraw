import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// What the window of the app may load and call (MRK-290): the content security
// policy of `src-tauri/tauri.conf.json`. JSON has no comments, so the reason of
// each source is here. A source that is not in this list fails the test: write
// down who needs it before it goes in.
//
// The policy is of the window, and of the page of the drawing, which has the
// same origin. The preview of an `.html` file is another origin, and has none.
// Calls to the AI providers and to the MCP servers are made by Rust: no address
// of theirs belongs here.
const RUST = join(import.meta.dir, "../../src-tauri");

const APP = "the build of the app";
const FROM_ANY_SITE = "a document shows the images and media of any site";
const PLAYER = "a drawing can have a frame of this site";

const RELEASE: Record<string, Record<string, string>> = {
  "default-src": { "'self'": APP },
  // The drawing also tries `new Function` and WebAssembly, to make the fonts of an
  // exported image smaller and to resize a picture. Refused, it exports the whole
  // fonts and resizes with plain code, so neither is here.
  "script-src": { "'self'": APP },
  "worker-src": { "'self'": "the converter of the documents and pdf.js" },
  "style-src": {
    "'self'": APP,
    "'unsafe-inline'": "documents, diagrams and the editor write styles; Tauri must not add a nonce here, see below",
  },
  "img-src": {
    "'self'": APP,
    "asset:": "a file of the folder, on Linux and macOS (Windows has an http address)",
    "data:": "an image inside a document or a drawing",
    "blob:": "a file of a folder that starts with a dot",
    "http:": FROM_ANY_SITE,
    "https:": FROM_ANY_SITE,
  },
  "media-src": {
    "'self'": APP,
    "asset:": "a file of the folder, on Linux and macOS",
    "data:": "a sound inside a document",
    "blob:": "a file of a folder that starts with a dot",
    "http:": FROM_ANY_SITE,
    "https:": FROM_ANY_SITE,
  },
  "font-src": { "'self'": "the app, the math and the drawing", "data:": "a font inside the styles of the build, and in an image that the drawing exports" },
  "connect-src": {
    "'self'": APP,
    "ipc:": "the inner channel, on Linux and macOS",
    "http://ipc.localhost": "the inner channel, on Windows",
    "asset:": "a PDF of the folder is read by the page, on Linux and macOS",
    "http://asset.page.localhost": "the same, on Windows",
    "blob:": "a PDF of a folder that starts with a dot",
    "data:": "the drawing reads a pasted image with a request, and nothing leaves",
    "https://kroki.io": "it draws PlantUML, Graphviz and the like, and the page asks it (packages/core/src/kroki.ts)",
  },
  "frame-src": {
    "'self'": "the page of the drawing",
    "markdraw-preview:": "the preview of an .html file, on Linux and macOS",
    "http://*.preview.localhost": "the same, on Windows, where each folder has a host of its own",
    "https://www.youtube.com": PLAYER,
    "https://player.vimeo.com": PLAYER,
    "https://www.figma.com": PLAYER,
    "https://giphy.com": PLAYER,
    "https://stackblitz.com": PLAYER,
    "https://www.val.town": PLAYER,
    "https://val.town": PLAYER,
    "https://link.excalidraw.com": PLAYER,
  },
  "object-src": { "'none'": "nothing uses it" },
  "base-uri": { "'none'": "a document cannot move the addresses of the page" },
  "form-action": { "'none'": "no form of the app is sent to an address" },
  "frame-ancestors": { "'self'": "the drawing is in a frame of the app. On Windows no other page can show the app in one; WebKitGTK does not apply this to `tauri:`" },
};

/** What only the development server needs. */
const DEVELOPMENT: typeof RELEASE = {
  "worker-src": { "blob:": "Vite waits in one for its server to come back, and then loads the page again" },
  // Nothing in `connect-src`: `'self'` has the socket of Vite too, and a source with
  // `ws:` and any port would let requests by `http:` go to every port.
};

const security = (file: string) => JSON.parse(readFileSync(join(RUST, file), "utf8")).app?.security;
const sorted = (policy: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(policy).map(([name, sources]) => [name, [...sources].sort()]));
const allowed = (...lists: (typeof RELEASE)[]) =>
  sorted(Object.fromEntries(Object.keys(RELEASE).map((name) => [name, lists.flatMap((list) => Object.keys(list[name] ?? {}))])));

describe("the content policy of the window", () => {
  test("the released app allows what is in the list, and nothing else", () => {
    expect(sorted(security("tauri.conf.json").csp)).toEqual(allowed(RELEASE));
  });

  test("development adds only the worker that Vite waits in", () => {
    expect(sorted(security("tauri.conf.json").devCsp)).toEqual(allowed(RELEASE, DEVELOPMENT));
  });

  // Tauri adds a hash of each script of the build, which is wanted, and a nonce
  // for styles, which turns `unsafe-inline` off: then no document has its colors.
  test("Tauri adds to the scripts and leaves the styles as they are", () => {
    expect(security("tauri.conf.json").dangerousDisableAssetCspModification).toEqual(["style-src"]);
  });

  const others = readdirSync(RUST).filter((file) => /^tauri\..+\.conf\.json$/.test(file));
  test.each(others)("%s does not replace it", (file) => {
    expect(security(file)).toBeUndefined();
  });
});
