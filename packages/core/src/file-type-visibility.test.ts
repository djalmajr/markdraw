import { describe, expect, it } from "bun:test";
import { isListedInTree, isTreeVisibleFileType } from "./file-type-visibility.ts";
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

  it("isListedInTree lists every file when Show All Files is on, and only the tree kinds when it is off", () => {
    for (const name of ["photo.png", "diagram.pdf", "notes.txt", "data.json", "script.js"]) {
      expect(isListedInTree(name, true)).toBe(true);
      expect(isListedInTree(name, false)).toBe(false);
    }
    for (const name of ["notes.md", "scene.excalidraw", "page.html", "PAGE.HTML", "NOTE.MD"]) {
      expect(isListedInTree(name, false)).toBe(true);
      expect(isListedInTree(name, true)).toBe(true);
    }
  });

  it("does not look at the case of the extension", () => {
    for (const name of ["NOTE.MD", "GUIDE.ADOC", "Guide.Adoc", "X.ADOC.TXT", "BOARD.EXCALIDRAW", "PAGE.HTM"]) {
      expect([name, isTreeVisibleFileType(name)]).toEqual([name, true]);
    }
    for (const name of ["PHOTO.PNG", "NOTES.TXT", "MANUAL.PDF"]) {
      expect([name, isTreeVisibleFileType(name)]).toEqual([name, false]);
    }
  });
});
