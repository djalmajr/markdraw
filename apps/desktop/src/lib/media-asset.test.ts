import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mockConvertFileSrc } from "@tauri-apps/api/mocks";
import {
  createBlobAddresses,
  fetchMediaBytes,
  fileAddress,
  hasDotComponent,
  mimeForPath,
  playsAddressOfApp,
  readConfinedBytes,
  routeMediaAsset,
  routeMediaPlayback,
  splitUnderRoots,
  type MediaAssetDeps,
} from "./media-asset.ts";

function makeDeps(bytes: Uint8Array = new Uint8Array([1, 2, 3])) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const converted: string[] = [];
  const deps: MediaAssetDeps = {
    convertFileSrc: (p) => {
      converted.push(p);
      return `asset://localhost/${encodeURIComponent(p)}`;
    },
    invoke: (async (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      return bytes;
    }) as MediaAssetDeps["invoke"],
  };
  return { deps, calls, converted };
}

describe("fileAddress", () => {
  // `convertFileSrc` of Tauri itself. The hosts are the ones of local_files.rs.
  it.each([
    ["Linux x86_64", "linux", "/a b/ção.png", "asset://localhost/%2Fa%20b%2F%C3%A7%C3%A3o.png"],
    ["MacIntel", "macos", "/a.png", "asset://localhost/%2Fa.png"],
    ["Win32", "windows", "C:\\a\\b.png", "http://asset.page.localhost/C%3A%5Ca%5Cb.png"],
  ])("makes the address that the app serves on %s", (platform, system, path, address) => {
    const scope = globalThis as unknown as Record<string, unknown>;
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
    const window = scope.window;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform } });
    scope.window = globalThis;
    try {
      mockConvertFileSrc(system);
      expect(fileAddress(path)).toBe(address);
      // The viewer and the reader of a PDF use it when they are given nothing else.
      expect(routeMediaAsset(path.slice(0, 1), path.slice(1))).toMatchObject({ kind: "asset" });
    } finally {
      Object.defineProperty(globalThis, "navigator", before);
      scope.window = window;
      delete scope.__TAURI_INTERNALS__;
    }
  });
});

describe("hasDotComponent", () => {
  it("flags any dot-prefixed component, in the root or the relative part", () => {
    expect(hasDotComponent("/home/u/ws/.docs/img.png")).toBe(true);
    expect(hasDotComponent("/home/u/.notes/img.png")).toBe(true);
    expect(hasDotComponent("C:\\ws\\.docs\\img.png")).toBe(true);
    expect(hasDotComponent("/home/u/ws/.hidden.png")).toBe(true);
  });
  it("does not flag plain paths, dots inside names, `.` or `..`", () => {
    expect(hasDotComponent("/home/u/ws/docs/img.v2.png")).toBe(false);
    expect(hasDotComponent("/home/u/ws/./a/../b.png")).toBe(false);
  });
});

describe("routeMediaAsset", () => {
  it("keeps convertFileSrc for a path without dot components (no blob, no invoke)", () => {
    const { deps, calls, converted } = makeDeps();
    const route = routeMediaAsset("/home/u/ws", "docs/img.png", deps);
    expect(route.kind).toBe("asset");
    expect(converted).toEqual(["/home/u/ws/docs/img.png"]);
    expect(calls).toEqual([]);
  });

  it("routes a dot-folder file to a confined blob loader and never to convertFileSrc", async () => {
    const { deps, calls, converted } = makeDeps(new Uint8Array([9, 8, 7]));
    const route = routeMediaAsset("/home/u/ws", ".docs/img.png", deps);
    expect(route.kind).toBe("blob");
    expect(converted).toEqual([]);
    expect(calls).toEqual([]); // lazy: nothing read until the viewer asks
    if (route.kind !== "blob") throw new Error("unreachable");
    const blob = await route.load();
    expect(blob.type).toBe("image/png");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    expect(calls).toEqual([
      { command: "read_file_bytes_confined", args: { root: "/home/u/ws", relativePath: ".docs/img.png" } },
    ]);
  });

  it("routes by the root too: a root with a dot component uses the blob path", () => {
    const { deps } = makeDeps();
    expect(routeMediaAsset("/home/u/.notes", "img.png", deps).kind).toBe("blob");
  });

  it("types the blob by extension (pdf, svg) and falls back to octet-stream", async () => {
    const { deps } = makeDeps();
    for (const [name, mime] of [
      [".d/a.pdf", "application/pdf"],
      [".d/a.SVG", "image/svg+xml"],
      [".d/a.xyz", "application/octet-stream"],
    ] as const) {
      const route = routeMediaAsset("/ws", name, deps);
      if (route.kind !== "blob") throw new Error("unreachable");
      expect((await route.load()).type).toBe(mime);
    }
    expect(mimeForPath("noext")).toBe("application/octet-stream");
  });

  it("propagates a read failure from the command (code only, no path added)", async () => {
    const { deps } = makeDeps();
    deps.invoke = (async () => {
      throw { code: "not_allowed", message: "Path is not allowed" };
    }) as MediaAssetDeps["invoke"];
    const route = routeMediaAsset("/ws", ".d/a.png", deps);
    if (route.kind !== "blob") throw new Error("unreachable");
    await expect(route.load()).rejects.toEqual({ code: "not_allowed", message: "Path is not allowed" });
  });
});

describe("readConfinedBytes", () => {
  it("accepts ArrayBuffer and number[] payloads as well as Uint8Array", async () => {
    const { deps } = makeDeps();
    deps.invoke = (async () => new Uint8Array([5, 6]).buffer) as MediaAssetDeps["invoke"];
    expect(await readConfinedBytes("/ws", ".d/a", deps)).toEqual(new Uint8Array([5, 6]));
    deps.invoke = (async () => [7, 8]) as MediaAssetDeps["invoke"];
    expect(await readConfinedBytes("/ws", ".d/a", deps)).toEqual(new Uint8Array([7, 8]));
  });
});

describe("splitUnderRoots", () => {
  it("picks the longest opened root containing the path", () => {
    expect(splitUnderRoots("/a/b/.d/x.pdf", ["/a", "/a/b"])).toEqual({ root: "/a/b", relative: ".d/x.pdf" });
  });
  it("is null outside every root, for a sibling prefix and for the root itself", () => {
    expect(splitUnderRoots("/other/.d/x.pdf", ["/a"])).toBeNull();
    expect(splitUnderRoots("/ab/.d/x.pdf", ["/a"])).toBeNull();
    expect(splitUnderRoots("/a", ["/a"])).toBeNull();
  });
  it("handles a filesystem root and a drive root, returning the root as registered", () => {
    expect(splitUnderRoots("/.notes/sample.pdf", ["/"])).toEqual({ root: "/", relative: ".notes/sample.pdf" });
    expect(splitUnderRoots("C:/.notes/sample.pdf", ["C:/"])).toEqual({ root: "C:/", relative: ".notes/sample.pdf" });
    expect(splitUnderRoots("C:\\.notes\\sample.pdf", ["C:\\"])).toEqual({ root: "C:\\", relative: ".notes/sample.pdf" });
    // Control: a regular root keeps working, and the longest root still wins.
    expect(splitUnderRoots("/workspace/.notes/sample.pdf", ["/workspace"])).toEqual({
      root: "/workspace",
      relative: ".notes/sample.pdf",
    });
    expect(splitUnderRoots("/ws/.d/x.pdf", ["/", "/ws"])).toEqual({ root: "/ws", relative: ".d/x.pdf" });
    expect(splitUnderRoots("/ws/.d/x.pdf", ["/ws", "/"])).toEqual({ root: "/ws", relative: ".d/x.pdf" });
  });
  it("never matches the root itself, an empty root or another drive", () => {
    expect(splitUnderRoots("/", ["/"])).toBeNull();
    expect(splitUnderRoots("C:/", ["C:/"])).toBeNull();
    expect(splitUnderRoots("/x/.d/a.pdf", [""])).toBeNull();
    expect(splitUnderRoots("D:/.d/a.pdf", ["C:/"])).toBeNull();
  });
  it("returns the root string exactly as registered, not a normalized spelling", () => {
    // The backend matches the registered string exactly, so a trailing slash
    // or a backslash spelling must survive.
    expect(splitUnderRoots("/ws/.d/x.pdf", ["/ws/"])).toEqual({ root: "/ws/", relative: ".d/x.pdf" });
    expect(splitUnderRoots("C:/ws/.d/x.pdf", ["C:\\ws"])).toEqual({ root: "C:\\ws", relative: ".d/x.pdf" });
  });
});

describe("fetchMediaBytes", () => {
  it("uses the confined command for a dot path inside an opened root", async () => {
    const { deps, calls, converted } = makeDeps(new Uint8Array([4, 2]));
    const fetchFn = async () => {
      throw new Error("must not fetch");
    };
    const bytes = await fetchMediaBytes("/ws/.docs/a.pdf", ["/ws"], fetchFn, deps);
    expect(bytes).toEqual(new Uint8Array([4, 2]));
    expect(converted).toEqual([]);
    expect(calls[0]).toEqual({
      command: "read_file_bytes_confined",
      args: { root: "/ws", relativePath: ".docs/a.pdf" },
    });
  });

  it("keeps the asset fetch for plain paths", async () => {
    const { deps, calls, converted } = makeDeps();
    const fetchFn = async (url: string) => {
      expect(url).toContain("asset://");
      return new Response(new Uint8Array([1, 1]));
    };
    const bytes = await fetchMediaBytes("/ws/docs/a.pdf", ["/ws"], fetchFn, deps);
    expect(bytes).toEqual(new Uint8Array([1, 1]));
    expect(converted).toEqual(["/ws/docs/a.pdf"]);
    expect(calls).toEqual([]);
  });

  it("outside every root a dot path keeps today's behavior (asset fetch, no confined read)", async () => {
    const { deps, calls, converted } = makeDeps();
    const fetchFn = async () => new Response("nope", { status: 403 });
    await expect(fetchMediaBytes("/etc/.ssh/id.pdf", ["/ws"], fetchFn, deps)).rejects.toThrow(
      "asset fetch failed (403)",
    );
    expect(converted).toEqual(["/etc/.ssh/id.pdf"]);
    expect(calls).toEqual([]);
  });
});

describe("createBlobAddresses", () => {
  const made: string[] = [];
  const gone: string[] = [];
  const { createObjectURL, revokeObjectURL } = URL;
  beforeEach(() => {
    made.length = gone.length = 0;
    URL.createObjectURL = () => { made.push(`blob:${made.length}`); return made.at(-1)!; };
    URL.revokeObjectURL = (url) => { gone.push(url); };
  });
  afterEach(() => { Object.assign(URL, { createObjectURL, revokeObjectURL }); });
  const load = () => Promise.resolve(new Blob(["x"]));

  it("gives the same address until the file changes", async () => {
    const addresses = createBlobAddresses();
    expect([await addresses.get("/w/.a/1.png", load), await addresses.get("/w/.a/1.png", load)]).toEqual(["blob:0", "blob:0"]);
    addresses.dropWhere((path) => path === "/w/.a/1.png");
    expect(await addresses.get("/w/.a/1.png", load)).toBe("blob:1");
    expect(gone).toEqual(["blob:0"]);
  });

  it("keeps the last ones, and lets the bytes of the oldest go", async () => {
    const addresses = createBlobAddresses(2);
    for (const name of ["1", "2", "1", "3"]) await addresses.get(name, load);
    await Promise.resolve();
    expect(gone).toEqual(["blob:1"]);
    expect(await addresses.get("1", load)).toBe("blob:0");
  });

  it("reads two at a time, and waits when the command is busy with another", async () => {
    const addresses = createBlobAddresses();
    let now = 0;
    let most = 0;
    const read = async () => {
      now += 1;
      most = Math.max(most, now);
      await new Promise((done) => setTimeout(done, 5));
      now -= 1;
      return new Blob(["x"]);
    };
    const all = await Promise.all(["1", "2", "3", "4", "5"].map((name) => addresses.get(name, read)));
    expect([new Set(all).size, most]).toEqual([5, 2]);
    let refused = 0;
    const busy = () => (refused++ === 0 ? Promise.reject({ code: "busy", message: "Too many reads in progress" }) : load());
    expect(await addresses.get("6", busy)).toBe("blob:5");
    expect(refused).toBe(2);
  });

  it("gives the new image to what shows the old one when the file changes", async () => {
    const shown = [{ src: "" }, { src: "blob:of-another" }];
    const addresses = createBlobAddresses(200, (url) => shown.filter((image) => image.src === url));
    let reads = 0;
    const read = () => { reads += 1; return load(); };
    shown[0]!.src = await addresses.get("/w/.a/one.png", read);
    await addresses.get("/w/.a/hidden.png", read);
    await addresses.renewWhere((path) => path.startsWith("/w/.a/"));
    // One that nobody shows is read only when a document asks for it.
    expect([shown.map(({ src }) => src), reads]).toEqual([["blob:2", "blob:of-another"], 3]);
    expect(gone.toSorted()).toEqual(["blob:0", "blob:1"]);
    expect(await addresses.get("/w/.a/one.png", read)).toBe("blob:2");
    await addresses.renewWhere((path) => path === "/w/.a/other.png");
    expect(shown[0]!.src).toBe("blob:2");
  });

  it("leaves the image of a file that went away as it is", async () => {
    const image = { src: "" };
    const addresses = createBlobAddresses(200, (url) => (image.src === url ? [image] : []));
    let isThere = true;
    image.src = await addresses.get("1", () => (isThere ? load() : Promise.reject({ code: "unavailable" })));
    isThere = false;
    await addresses.renewWhere(() => true);
    expect(image.src).toBe("blob:0");
  });

  it("asks again for a file that could not be read", async () => {
    const addresses = createBlobAddresses();
    await expect(addresses.get("1", () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect(await addresses.get("1", load)).toBe("blob:0");
  });
});

describe("routeMediaPlayback", () => {
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  const asLinux = () => Object.defineProperty(navigator, "platform", { value: "Linux x86_64", configurable: true, writable: true });
  const asMac = () => Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true, writable: true });
  afterEach(() => {
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else delete (navigator as { platform?: string }).platform;
  });

  it("gives the address of the app where the player takes it and the path has no dot", () => {
    asMac();
    const { deps, calls, converted } = makeDeps();
    const route = routeMediaPlayback("/ws", "clips/talk.mp4", deps);
    expect(route).toEqual({
      kind: "address", url: "asset://localhost/%2Fws%2Fclips%2Ftalk.mp4", name: "talk.mp4", path: "/ws/clips/talk.mp4",
    });
    expect(converted).toEqual(["/ws/clips/talk.mp4"]);
    expect(calls).toEqual([]);
  });

  it("the bytes of every file that gets a player say what they are", () => {
    // The extensions of `VIDEO_EXT` and `AUDIO_EXT` in packages/ui/src/lib/document-media.ts,
    // which needs a page to load.
    const kinds = {
      video: "mp4 m4v webm ogv mov mpg mpeg mkv avi",
      audio: "mp3 m4a wav ogg oga opus flac aac mpga weba",
    };
    for (const [kind, all] of Object.entries(kinds)) {
      for (const ext of all.split(" ")) expect([ext, mimeForPath(`clips/a.${ext}`).split("/")[0]!]).toEqual([ext, kind]);
    }
  });

  it("on Linux nothing is resolved to an address: every file waits for a press", () => {
    asLinux();
    expect(playsAddressOfApp()).toBe(false);
    const { deps, converted } = makeDeps();
    const route = routeMediaPlayback("/ws", "clips/talk.mp4", deps);
    expect(route.kind).toBe("play");
    expect(converted).toEqual([]);
    if (route.kind !== "play") return;
    expect(route).toMatchObject({ name: "talk.mp4", path: "/ws/clips/talk.mp4" });
  });

  it("a path with a dot waits for a press on any platform", () => {
    asMac();
    const { deps, calls } = makeDeps();
    const route = routeMediaPlayback("/ws", ".hidden/talk.webm", deps);
    expect(route.kind).toBe("play");
    expect(calls).toEqual([]);
    if (route.kind !== "play") return;
    expect(route.name).toBe("talk.webm");
  });

  it("the press reads through the confined command, typed by extension", async () => {
    asLinux();
    const { deps, calls } = makeDeps(new Uint8Array([4, 5, 6]));
    const route = routeMediaPlayback("/ws", "sound/Theme.mp3", deps);
    if (route.kind !== "play") throw new Error("expected a play route");
    const blob = await route.load();
    expect(blob.type).toBe("audio/mpeg");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([4, 5, 6]);
    expect(calls).toEqual([{ command: "read_file_bytes_confined", args: { root: "/ws", relativePath: "sound/Theme.mp3" } }]);
  });

  it("a failed read hands the refusal (with its code) to the press, and the next press asks again", async () => {
    asLinux();
    let failing = true;
    const deps: MediaAssetDeps = {
      convertFileSrc: (p) => `asset://${p}`,
      invoke: (async () => {
        if (failing) throw { code: "too_large" };
        return new Uint8Array([1]);
      }) as MediaAssetDeps["invoke"],
    };
    const route = routeMediaPlayback("/ws", "big.mp4", deps);
    if (route.kind !== "play") throw new Error("expected a play route");
    await expect(route.load()).rejects.toEqual({ code: "too_large" });
    failing = false;
    expect((await route.load()).type).toBe("video/mp4");
  });
});
