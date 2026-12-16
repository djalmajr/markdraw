import { describe, expect, it } from "bun:test";
import { isTreeVisibleFileType } from "./file-type-visibility.ts";
import { fileKind, isSupportedFile } from "./utils.ts";

// MRK-96 moved the file tree's inline `typeAllowed` rule into this module
// so Quick Open can honour the same "Show All Files" preference. The
// pre-move expression, pinned here as the parity oracle:
//   showAllFiles || isSupportedFile(entry.name) || kind === "excalidraw" || kind === "html"
// (packages/ui file-tree.tsx, before the move — `kind = fileKind(entry.name)`).
function legacyTreeTypeAllowed(name: string): boolean {
  const kind = fileKind(name);
  return isSupportedFile(name) || kind === "excalidraw" || kind === "html";
}

const NAMES = [
  "guide.adoc", "notes.md", "README.markdown", "doc.adoc.txt", "a.asc",
  "scene.excalidraw", "page.html", "index.htm", "PAGE.HTML",
  "photo.png", "photo.PNG", "diagram.pdf", "script.js", "data.json",
  "notes.txt", "archive.zip", "no-extension", "NOTE.MD", ".md", "md", "",
];

describe("isTreeVisibleFileType", () => {
  it("shows documents, excalidraw scenes and html files", () => {
    for (const name of ["guide.adoc", "notes.md", "scene.excalidraw", "page.html", "index.htm"]) {
      expect(isTreeVisibleFileType(name)).toBe(true);
    }
  });

  it("hides images, pdfs, code, text and everything else", () => {
    for (const name of ["photo.png", "diagram.pdf", "script.js", "data.json", "notes.txt", "archive.zip"]) {
      expect(isTreeVisibleFileType(name)).toBe(false);
    }
  });

  it("matches the tree's pre-move inline rule exactly (parity oracle)", () => {
    // If the two ever disagree, Quick Open would list a different set of
    // files than the tree shows — the exact duplication MRK-96 forbids.
    for (const name of NAMES) {
      expect(isTreeVisibleFileType(name)).toBe(legacyTreeTypeAllowed(name));
    }
  });

  it("keeps the tree's case quirk: an uppercase .md name is hidden", () => {
    // Pins the exact existing tree behavior: the inline rule called
    // isSupportedFile(entry.name) case-sensitively while fileKind()
    // lowercases, so "NOTE.MD" is hidden when the pref is off. Quick Open
    // inherits the same rule (MRK-96: reuse the tree's own predicate). If
    // the extension matching ever becomes case-insensitive, this test must
    // be revisited together with the tree.
    expect(isTreeVisibleFileType("NOTE.MD")).toBe(false);
    expect(isTreeVisibleFileType("notes.md")).toBe(true);
  });
});