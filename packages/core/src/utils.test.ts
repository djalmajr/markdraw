import { describe, expect, it } from "bun:test";
import {
  ADOC_EXTENSIONS,
  chatReadFailureToast,
  cn,
  escapeHtml,
  fileKind,
  fileManagerKind,
  fileManagerLabel,
  visiblePath,
  hasTextBuffer,
  HTML_EXTENSIONS,
  IGNORED_DIRS,
  IMAGE_EXTENSIONS,
  isAdocFile,
  isChatReadableFile,
  isHtmlFile,
  isMdFile,
  isSupportedFile,
  MD_EXTENSIONS,
  PDF_EXTENSIONS,
} from "./utils.ts";

describe("isAdocFile", () => {
  it.each(ADOC_EXTENSIONS)("recognizes %s as AsciiDoc", (ext) => {
    expect(isAdocFile(`doc${ext}`)).toBe(true);
  });

  it("returns false for non-asciidoc extensions", () => {
    expect(isAdocFile("doc.md")).toBe(false);
    expect(isAdocFile("doc.txt")).toBe(false);
    expect(isAdocFile("doc")).toBe(false);
  });

  it("matches by suffix so paths with directories work", () => {
    expect(isAdocFile("/abs/path/notes.adoc")).toBe(true);
  });
});

describe("isMdFile", () => {
  it.each(MD_EXTENSIONS)("recognizes %s as Markdown", (ext) => {
    expect(isMdFile(`doc${ext}`)).toBe(true);
  });

  it("returns false for non-markdown extensions", () => {
    expect(isMdFile("doc.adoc")).toBe(false);
    expect(isMdFile("README")).toBe(false);
  });
});

describe("isSupportedFile", () => {
  it("accepts both AsciiDoc and Markdown extensions", () => {
    expect(isSupportedFile("a.md")).toBe(true);
    expect(isSupportedFile("b.adoc")).toBe(true);
    expect(isSupportedFile("c.txt")).toBe(false);
  });
});

describe("hasTextBuffer", () => {
  it.each(["notes.md", "guide.adoc", "page.html", "data.json", "no-extension"])("%s opens as text", (name) => {
    expect(hasTextBuffer(name)).toBe(true);
  });

  it.each(["photo.PNG", "logo.svg", "report.pdf", "sketch.excalidraw"])("%s opens in a viewer or the drawing editor", (name) => {
    expect(hasTextBuffer(name)).toBe(false);
  });
});

describe("the extension of a document in capital letters", () => {
  it.each([
    ["GUIDE.ADOC", true], ["Guide.Adoc", true], ["X.ADOC.TXT", true], ["A.ASC", true],
    ["NOTE.MD", false], ["Note.Markdown", false], ["a.MDOWN", false],
  ])("%s is AsciiDoc: %p, or else Markdown", (name, isAdoc) => {
    expect([isAdocFile(name), isMdFile(name)]).toEqual([isAdoc, !isAdoc]);
  });

  it("is still an extension, at the end of the name", () => {
    for (const name of ["NOTES.TXT", "ADOC", "MD", "GUIDE.ADOC.BAK", "NOTE.MD.PNG"]) {
      expect([name, isAdocFile(name), isMdFile(name)]).toEqual([name, false, false]);
    }
  });
});

describe("fileKind", () => {
  it.each([...ADOC_EXTENSIONS, ...MD_EXTENSIONS])(
    "classifies %s as document",
    (ext) => {
      // Mutation: routing a .md/.adoc through the media viewer would
      // bypass the editor/preview pipeline entirely.
      expect(fileKind(`doc${ext}`)).toBe("document");
    },
  );

  it.each(IMAGE_EXTENSIONS)("classifies %s as image", (ext) => {
    expect(fileKind(`photo${ext}`)).toBe("image");
  });

  it.each(PDF_EXTENSIONS)("classifies %s as pdf", (ext) => {
    expect(fileKind(`report${ext}`)).toBe("pdf");
  });

  it.each(HTML_EXTENSIONS)("classifies %s as html", (ext) => {
    // Mutation: routing .html through the document pipeline would run it
    // through the Markdown sanitizer (stripping its own scripts/styles).
    expect(fileKind(`page${ext}`)).toBe("html");
    expect(isHtmlFile(`page${ext}`)).toBe(true);
  });

  it("treats unknown/text extensions as other", () => {
    // Mutation: returning "document" for .txt would force a useless
    // markdown conversion; "image" would route binary into <img>.
    expect(fileKind("notes.txt")).toBe("other");
    expect(fileKind("config.json")).toBe("other");
    expect(fileKind("data.yaml")).toBe("other");
    expect(fileKind("README")).toBe("other");
  });

  it("matches case-insensitively", () => {
    // Mutation: dropping toLowerCase() would misroute Photo.PNG to "other".
    expect(fileKind("Photo.PNG")).toBe("image");
    expect(fileKind("DOC.MD")).toBe("document");
    expect(fileKind("Report.PDF")).toBe("pdf");
  });

  it("classifies by suffix so directory paths work", () => {
    expect(fileKind("/abs/path/diagram.svg")).toBe("image");
    expect(fileKind("a/b/c/manual.pdf")).toBe("pdf");
  });
});

describe("isChatReadableFile (MRK-55/Q10, SVG owner decision 2026-12-16)", () => {
  it("keeps SVG attachable — an image to the viewer but text to the chat", () => {
    // Mutation: dropping the .svg exception would hide "Add to chat" for SVG
    // rows again, although its XML source is readable UTF-8.
    expect(isChatReadableFile("diagram.svg")).toBe(true);
    expect(isChatReadableFile("LOGO.SVG")).toBe(true);
    expect(isChatReadableFile("assets/icon.svg")).toBe(true);
  });

  it("excludes every other image kind and keeps the readable kinds", () => {
    for (const ext of IMAGE_EXTENSIONS) {
      if (ext === ".svg") continue;
      expect(isChatReadableFile(`sample${ext}`)).toBe(false);
    }
    for (const name of ["notes.md", "guide.adoc", "sample.pdf", "sketch.excalidraw", "data.json"]) {
      expect(isChatReadableFile(name)).toBe(true);
    }
  });

  it("keeps unclassified binaries attachable — the handler's read failure toasts, not silence (MRK-55/F2)", () => {
    // The predicate cannot know whether a read will fail, so a .zip stays
    // offered; the addFileMention catch raises the named error toast instead
    // of the old silent skip.
    expect(isChatReadableFile("backup.zip")).toBe(true);
    expect(isChatReadableFile("setup.exe")).toBe(true);
  });
});

describe("chatReadFailureToast (MRK-55/F2)", () => {
  it("names the file in an error payload — the catch never skips in silence", () => {
    // Mutation: returning duration 0 or variant "default" would surface the
    // failure as a quiet, generic notice.
    const toast = chatReadFailureToast("backup.zip", (name) => `Can't add “${name}” to the chat`);
    expect(toast).toEqual({
      title: "Can't add “backup.zip” to the chat",
      variant: "error",
      duration: 4000,
    });
  });

  it("passes the clicked file's name through to the localized message", () => {
    const seen: string[] = [];
    chatReadFailureToast("setup.exe", (name) => {
      seen.push(name);
      return "x";
    });
    expect(seen).toEqual(["setup.exe"]);
  });
});

describe("fileManagerKind", () => {
  it("maps macOS user agents to Finder", () => {
    // Mutation: dropping the Mac branch would label the macOS menu item
    // "Open in File Manager" instead of "Reveal in Finder".
    expect(fileManagerKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("finder");
  });

  it("maps Windows user agents to Explorer", () => {
    expect(fileManagerKind("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("explorer");
  });

  it("falls back to a generic file manager on Linux/other", () => {
    expect(fileManagerKind("Mozilla/5.0 (X11; Linux x86_64)")).toBe("file-manager");
    expect(fileManagerKind("")).toBe("file-manager");
  });
});

describe("fileManagerLabel", () => {
  const labels = { finder: "Reveal in Finder", explorer: "Show in Explorer", "file-manager": "Open in File Manager" };
  it("gives the label of the system, through fileManagerKind", () => {
    expect(fileManagerLabel("Mozilla/5.0 (Macintosh)", labels)).toBe("Reveal in Finder");
    expect(fileManagerLabel("Mozilla/5.0 (Windows NT)", labels)).toBe("Show in Explorer");
    expect(fileManagerLabel("Mozilla/5.0 (X11; Linux)", labels)).toBe("Open in File Manager");
  });
});

describe("visiblePath", () => {
  it("writes what cannot be seen as its code", () => {
    expect(visiblePath("/a/\u202Edm.txt")).toBe("/a/\\u{202E}dm.txt");
    expect(visiblePath("plain/report.xlsx")).toBe("plain/report.xlsx");
  });
});

describe("escapeHtml", () => {
  it("escapes the four characters that break HTML attribute and tag context", () => {
    expect(escapeHtml('<a href="x">&"</a>')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&quot;&lt;/a&gt;",
    );
  });

  it("must escape & before other entities so &lt; doesn't become &amp;lt;", () => {
    expect(escapeHtml("<&>")).toBe("&lt;&amp;&gt;");
  });

  it("returns input unchanged when no special chars are present", () => {
    expect(escapeHtml("plain text 123")).toBe("plain text 123");
  });
});

describe("cn", () => {
  it("merges and dedupes tailwind classes via tailwind-merge", () => {
    expect(cn("p-2", "p-4")).toBe("p-4");
  });

  it("filters falsy values", () => {
    expect(cn("foo", false, null, undefined, "bar")).toBe("foo bar");
  });
});

describe("IGNORED_DIRS", () => {
  it("contains the standard noisy build/cache directories", () => {
    for (const dir of ["node_modules", ".git", "dist", "target", "coverage"]) {
      expect(IGNORED_DIRS.has(dir)).toBe(true);
    }
  });
});
