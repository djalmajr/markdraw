import { describe, expect, it } from "bun:test";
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

describe("nameRefusalOf", () => {
  it.each([
    ["file already exists", "exists"],
    ["directory already exists", "exists"],
    ["destination already exists", "exists"],
    ["File exists (os error 17)", "exists"],
    ["O arquivo existe. (os error 80)", "exists"],
    ["Não é possível criar um arquivo já existente. (os error 183)", "exists"],
    ["invalid path", "invalid"],
    ["invalid file name", "invalid"],
    ["invalid directory name", "invalid"],
    ["rename destination escapes workspace root", "invalid"],
    ["Invalid argument (os error 22)", "invalid"],
    ["A sintaxe do nome está incorreta. (os error 123)", "invalid"],
    ["File name too long (os error 36)", "too-long"],
    ["File name too long (os error 63)", "too-long"],
    ["O nome é muito longo. (os error 206)", "too-long"],
    ["Operation not permitted (os error 1)", "denied"],
    ["Acesso negado. (os error 5)", "denied"],
    ["Permission denied (os error 13)", "denied"],
    ["A mídia está protegida contra gravação. (os error 19)", "denied"],
    ["Read-only file system (os error 30)", "denied"],
    ["Input/output error (os error 5)", "failed"],
    ["No space left on device (os error 28)", "failed"],
    ["No such file or directory (os error 2)", "failed"],
    ["Root not found", "failed"],
  ] as const)("%p is %s", (message, reason) => {
    // The backend rejects with a plain string, the frontend with an Error.
    for (const error of [message, new Error(message)]) {
      const refusal = nameRefusalOf(error, "a.md");
      expect([refusal.reason, refusal.entryName]).toEqual([reason, "a.md"]);
    }
  });

  it.each([
    ["sub/taken.md", "file already exists", "exists"],
    ["sub/taken", "directory already exists", "exists"],
    ["top.md/x.md", "File exists (os error 17)", "file-in-path"],
    ["top.md/x.md", "O arquivo já existe. (os error 183)", "file-in-path"],
    ["top.md/b/x.md", "Not a directory (os error 20)", "file-in-path"],
    ["new/long.md", "File name too long (os error 36)", "too-long"],
    ["locked/x.md", "Permission denied (os error 13)", "denied"],
  ] as const)("the path %p with %p is %s", (path, message, reason) => {
    const refusal = nameRefusalOf(message, path);
    expect([refusal.reason, refusal.entryName]).toEqual([reason, path]);
  });

  it("keeps a refusal that is already one, with its own name", () => {
    const refusal = new NameRefusal("exists", "notes.md");
    expect(nameRefusalOf(refusal, "notes")).toBe(refusal);
  });
});
