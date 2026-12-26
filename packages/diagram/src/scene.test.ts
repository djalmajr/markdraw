import { describe, expect, test } from "bun:test";
import { createCtx, rect } from "./factories.ts";
import { buildScene, sceneIntoFile, sceneToFile } from "./scene.ts";

describe("scene serializer", () => {
  test("buildScene wraps elements in the canonical envelope", () => {
    const ctx = createCtx();
    const r = rect(ctx, 0, 0, 10, 10);
    const scene = buildScene({ elements: [r] });
    expect(scene.type).toBe("excalidraw");
    expect(scene.version).toBe(2);
    expect(scene.source).toBe("markdraw");
    expect(scene.elements).toHaveLength(1);
    expect(scene.appState).toEqual({});
    expect(scene.files).toEqual({});
  });

  test("source and appState are overridable; CLI can request pretty output", () => {
    const scene = buildScene({ elements: [], appState: { gridSize: null } }, { source: "docs" });
    expect(scene.source).toBe("docs");
    expect(scene.appState).toEqual({ gridSize: null });
    const pretty = sceneToFile({ elements: [] }, { source: "docs", pretty: true });
    expect(pretty).toContain("\n");
    expect(pretty).toContain('  "type": "excalidraw"');
  });

  test("default sceneToFile is compact and matches the desktop host envelope", () => {
    // Mirrors apps/desktop/src/components/excalidraw-frame.tsx sceneToFile:
    // compact JSON, source "markdraw", appState/elements/files passthrough.
    const out = sceneToFile({ appState: { foo: 1 }, elements: [], files: { a: 1 } });
    expect(out).toBe(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        source: "markdraw",
        elements: [],
        appState: { foo: 1 },
        files: { a: 1 },
      }),
    );
  });

  test("round-trips through JSON.parse with a stable shape", () => {
    const ctx = createCtx();
    const scene = buildScene({ elements: [rect(ctx, 1, 2, 3, 4)] });
    const parsed = JSON.parse(sceneToFile(scene));
    expect(parsed.elements[0].type).toBe("rectangle");
    expect(parsed.elements[0].x).toBe(1);
  });
});

describe("a scene written into the text of a file", () => {
  const scene = { elements: [{ id: "new" }], appState: { gridSize: 10 }, files: { a: 1 } };
  const written = { type: "excalidraw", version: 2, source: "markdraw", ...scene };

  test("replaces the scene, and keeps what else the file has", () => {
    const text = JSON.stringify({ author: "somebody", type: "excalidraw", version: 1, source: "x", elements: [{ id: "old" }], files: { b: 1 }, tags: [null] });
    expect(JSON.parse(sceneIntoFile(text, scene))).toEqual({ ...written, author: "somebody", tags: [null] });
  });

  test("a setting that the scene does not have stays, and one that it has wins", () => {
    const text = JSON.stringify({ appState: { theme: "dark", gridSize: 40, viewBackgroundColor: "#000000" } });
    expect(JSON.parse(sceneIntoFile(text, scene)).appState).toEqual({ theme: "dark", gridSize: 10, viewBackgroundColor: "#000000" });
    for (const appState of [null, []]) expect(JSON.parse(sceneIntoFile(JSON.stringify({ appState }), scene)).appState).toEqual({ gridSize: 10 });
  });

  test("a field with a name of JavaScript stays, and changes nothing else", () => {
    const text = '{"__proto__":{"root":1},"constructor":"c","elements":[],"appState":{"__proto__":{"own":1},"toString":"t"}}';
    expect(sceneIntoFile(text, { elements: [], appState: { gridSize: 10 } })).toBe(
      '{"__proto__":{"root":1},"constructor":"c","elements":[],"appState":{"__proto__":{"own":1},"toString":"t","gridSize":10},"type":"excalidraw","version":2,"source":"markdraw","files":{}}',
    );
    expect(({} as Record<string, unknown>).root).toBeUndefined();
  });

  test("the order, the indentation and the last line end of the text stay", () => {
    for (const [indent, end] of [["  ", "\n"], ["\t", ""], ["", ""]] as const) {
      const file = (id: string) => JSON.stringify({ files: {}, elements: [{ id }], source: "markdraw", appState: { a: [1] }, version: 2, type: "excalidraw" }, null, indent) + end;
      expect(sceneIntoFile(file("old"), { elements: [{ id: "new" }] })).toBe(file("new"));
      expect(sceneIntoFile(file("old").replaceAll("\n", "\r\n"), { elements: [{ id: "new" }] })).toBe(file("new"));
    }
  });

  test("a byte order mark and a blank text are read as a drawing", () => {
    expect(JSON.parse(sceneIntoFile('\uFEFF{"author":"somebody"}', scene))).toEqual({ ...written, author: "somebody" });
    for (const text of ["", " \n", "\uFEFF"]) expect(JSON.parse(sceneIntoFile(text, scene))).toEqual(written);
  });
});
