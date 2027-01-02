import { describe, expect, it, spyOn } from "bun:test";
import { isEntryName, NameRefusal, nameRefusalOf } from "./entry-name.ts";

describe("isEntryName", () => {
  it.each(["a.md", ".env", "...", "a..b", "nome com espaço.md", "日本.md", "-", " padded.md "])("accepts %p", (name) => {
    expect(isEntryName(name)).toBe(true);
  });
  it.each(["", "  ", ".", "..", " .. ", "../x.md", "a/b", "a\\b", "a:b", "a*", "a?", 'a"b', "a<b", "a>b", "a|b", "a\nb", "a\0b"])(
    "refuses %p",
    (name) => {
      expect(isEntryName(name)).toBe(false);
    },
  );
});

describe("isEntryName of a path", () => {
  it.each(["a.md", "notes/today.md", "a/b/c.md", "notes/", ".github/a.yml", " notes/today.md "])("accepts %p", (path) => {
    expect(isEntryName(path, { path: true })).toBe(true);
  });
  it.each([
    "", "/", "..", ".", "../x.md", "a/../b.md", "a/./b.md", "a/..", "./a.md", "a//b.md", "a/ /b.md", "a//", "/a.md", "//a.md",
    "a\\b.md", "a/b\\c.md", "a:b/c.md", "a/b*.md", "a/b?.md", 'a/"b".md', "a/<b.md", "a/b>.md", "a|b/c.md", "a/b\nc.md",
  ])("refuses %p", (path) => {
    expect(isEntryName(path, { path: true })).toBe(false);
  });
  it.each(["notes/today.md", "notes/"])("a single name refuses %p", (path) => {
    expect(isEntryName(path)).toBe(false);
  });
});

/**
 * What each system writes for each number that has a reason, in two languages.
 * The number is the same for all the texts of a line.
 *
 * From a source: Linux, both languages, from glibc (`strerror`, locales en_US
 * and pt_BR); macOS in English, from Apple's Libc `gen/errlst.c`; Windows in
 * English, from Microsoft's "System Error Codes (0-499)".
 * From memory: Windows in Portuguese, and the Portuguese text of number 63 (the
 * one of glibc for number 36: macOS translates none that we know of).
 */
const SYSTEM_SENTENCES = [
  ["unix", 1, "denied", "Operation not permitted", "Operação não permitida"],
  ["unix", 13, "denied", "Permission denied", "Permissão negada"],
  ["unix", 17, "exists", "File exists", "Arquivo existe"],
  ["unix", 20, "file-in-path", "Not a directory", "Não é um diretório"],
  ["unix", 22, "not-accepted", "Invalid argument", "Argumento inválido"],
  ["unix", 30, "denied", "Read-only file system", "Sistema de arquivos somente para leitura"],
  ["unix", 36, "too-long", "File name too long", "Nome de arquivo muito longo"],
  ["unix", 63, "too-long", "File name too long", "Nome de arquivo muito longo"],
  // No reason of their own, and close to one that has.
  ["unix", 5, "failed", "Input/output error", "Erro de entrada/saída"],
  ["unix", 28, "failed", "No space left on device", "Não há espaço disponível no dispositivo"],
  ["windows", 5, "denied", "Access is denied.", "Acesso negado."],
  ["windows", 19, "denied", "The media is write protected.", "A mídia está protegida contra gravação."],
  ["windows", 80, "exists", "The file exists.", "O arquivo existe."],
  [
    "windows", 123, "not-accepted",
    "The filename, directory name, or volume label syntax is incorrect.",
    "A sintaxe do nome do arquivo, do nome do diretório ou do rótulo do volume está incorreta.",
  ],
  [
    "windows", 183, "exists",
    "Cannot create a file when that file already exists.",
    "Não é possível criar um arquivo já existente.",
  ],
  ["windows", 206, "too-long", "The filename or extension is too long.", "O nome do arquivo ou a extensão é muito grande."],
  ["windows", 1, "failed", "Incorrect function.", "Função incorreta."],
] as const;

describe("nameRefusalOf", () => {
  for (const [system, number, reason, ...texts] of SYSTEM_SENTENCES) {
    for (const text of texts) {
      it(`${system} ${number}, "${text}" is ${reason}`, () => {
        const windows = system === "windows";
        const message = `${text} (os error ${number})`;
        // The backend rejects with a plain string, the frontend with an Error.
        for (const error of [message, new Error(message)]) {
          const refusal = nameRefusalOf(error, "a.md", windows);
          expect([refusal.reason, refusal.entryName]).toEqual([reason, "a.md"]);
        }
        // In a path, what the system finds there is a file on the way.
        expect(nameRefusalOf(message, "page.md/a.md", windows).reason).toBe(reason === "exists" ? "file-in-path" : reason);
      });
    }
  }

  // The sentences of apps/desktop/src-tauri/src/lib.rs, the same on every system.
  it.each([
    ["file already exists", "exists"],
    ["directory already exists", "exists"],
    ["destination already exists", "exists"],
    ["invalid path", "not-accepted"],
    ["invalid file name", "not-accepted"],
    ["invalid directory name", "not-accepted"],
    ["invalid destination", "not-accepted"],
    ["destination escapes workspace root", "outside"],
    ["rename source escapes workspace root", "outside"],
    ["rename destination escapes workspace root", "outside"],
    ["The file was renamed, moved or deleted before it was saved", "gone"],
    ["Root not found", "failed"],
  ] as const)("our own %p is %s, for a name and for a path", (message, reason) => {
    for (const windows of [false, true]) {
      for (const name of ["a.md", "shared/a.md"]) expect(nameRefusalOf(message, name, windows).reason).toBe(reason);
    }
  });

  it("reads the system from the web view", () => {
    const agent = spyOn(navigator, "userAgent", "get");
    try {
      agent.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edg/140.0");
      expect(nameRefusalOf("Access is denied. (os error 5)", "a.md").reason).toBe("denied");
      agent.mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");
      expect(nameRefusalOf("Input/output error (os error 5)", "a.md").reason).toBe("failed");
    } finally {
      agent.mockRestore();
    }
  });

  it("keeps a refusal that is already one, with its own name", () => {
    const refusal = new NameRefusal("exists", "notes.md");
    expect(nameRefusalOf(refusal, "notes")).toBe(refusal);
  });
});
