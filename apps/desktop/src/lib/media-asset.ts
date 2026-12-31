/**
 * Routes a workspace file (image / PDF) to the right loader, and audio and
 * video to a player that can load it (`routeMediaPlayback`).
 *
 * The address of a file (`fileAddress`) is answered by `local_files.rs`, with
 * media of the open folders only, and never from a path with a dot component (`.docs/img.png`, or a
 * root such as `~/.notes`), so that `~/.ssh` and the like stay out of the
 * webview. Such files — and only when they sit inside an opened root — are read
 * as bytes through the confined `read_file_bytes_confined` command and shown
 * from a `blob:` URL. Everything else uses the address.
 *
 * `@tauri-apps/cli` is pinned to 2.12.6 in package.json for the same reason:
 * from 2.13 on it puts a GStreamer plugin in the Linux packages that plays any
 * `asset://` audio or video without checking the scope, dot folders included,
 * and it has no option to leave the plugin out.
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import type { MediaRoute } from "@markdraw/ui/lib/document-media.ts";
import { invoke } from "./chaos-invoke.ts";

export interface MediaAssetDeps {
  convertFileSrc: (path: string) => string;
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
}

/** The address of a file for an image or a `fetch` of the app. On Windows the
 *  plain host of the protocol would count as a page of the app, so it has a
 *  label more (`local_files.rs`). */
export function fileAddress(path: string): string {
  return convertFileSrc(path, navigator.platform.startsWith("Win") ? "asset.page" : "asset");
}

const defaultDeps: MediaAssetDeps = {
  convertFileSrc: fileAddress,
  invoke: <T>(command: string, args: Record<string, unknown>) => invoke<T>(command, args),
};

export type MediaAssetRoute =
  | { kind: "asset"; url: string }
  | { kind: "blob"; load: () => Promise<Blob> };

/** True when any component of `path` starts with a dot (`.`/`..` excluded). */
export function hasDotComponent(path: string): boolean {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .some((part) => part.startsWith(".") && part !== "." && part !== "..");
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  mpga: "audio/mpeg",
  weba: "audio/webm",
};

/** Whether this system's player takes the addresses of the app (`asset:`).
 *  Today: not on Linux, where WebKitGTK hands the address to GStreamer and
 *  GStreamer only takes `http`, `https`, `data`, `blob` and `file` — a later
 *  WebKitGTK (2.55.2 up) takes them all, and this is the one line to change. */
export function playsAddressOfApp(): boolean {
  return !/^linux/i.test(navigator.platform);
}

export function mimeForPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function joinPath(root: string, relative: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${relative.replace(/^\/+/, "")}`;
}

/** Bytes of `relativePath` under `rootPath` via the confined command. */
export async function readConfinedBytes(
  rootPath: string,
  relativePath: string,
  deps: MediaAssetDeps = defaultDeps,
): Promise<Uint8Array> {
  const bytes = await deps.invoke<ArrayBuffer | Uint8Array | number[]>("read_file_bytes_confined", {
    root: rootPath,
    relativePath,
  });
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Decide how to load `relativePath` of the root at `rootPath`:
 *  - no dot component anywhere in the absolute path → `asset` URL
 *    (`convertFileSrc`, unchanged behavior);
 *  - a dot component → `blob` loader (confined byte read), which the viewer
 *    turns into an object URL and revokes when it switches file or unmounts.
 */
export function routeMediaAsset(
  rootPath: string,
  relativePath: string,
  deps: MediaAssetDeps = defaultDeps,
): MediaAssetRoute {
  const absolute = joinPath(rootPath, relativePath);
  if (!hasDotComponent(absolute)) {
    return { kind: "asset", url: deps.convertFileSrc(absolute) };
  }
  const mime = mimeForPath(relativePath);
  return {
    kind: "blob",
    load: async () => {
      const bytes = await readConfinedBytes(rootPath, relativePath, deps);
      // Copy into a plain ArrayBuffer-backed view (BlobPart rejects SharedArrayBuffer).
      return new Blob([new Uint8Array(bytes)], { type: mime });
    },
  };
}

/**
 * How a file of audio or video of the document at `rootPath` plays:
 *  - a system whose player takes the addresses of the app, and no dot in the
 *    path → the `asset:` address, which loads and seeks by ranges;
 *  - anywhere else (Linux, and every path with a dot) → nothing is read until
 *    the person asks: the preview shows a button, and the press reads the
 *    bytes through the confined command (100 MB, two at a time, `media_read.rs`).
 * The `openInDefaultApp` of the answer is left for the app, which knows the
 * folders and the question about a file outside them.
 */
export function routeMediaPlayback(
  rootPath: string,
  relativePath: string,
  deps: MediaAssetDeps = defaultDeps,
): Exclude<MediaRoute, null> {
  const absolute = joinPath(rootPath, relativePath);
  const name = relativePath.split("/").pop() ?? relativePath;
  if (playsAddressOfApp() && !hasDotComponent(absolute)) {
    return { kind: "address", url: deps.convertFileSrc(absolute), name, path: absolute };
  }
  const mime = mimeForPath(relativePath);
  return {
    kind: "play",
    name,
    path: absolute,
    load: async () => {
      const bytes = await readConfinedBytes(rootPath, relativePath, deps);
      return new Blob([new Uint8Array(bytes)], { type: mime });
    },
  };
}

/**
 * Longest opened root that contains `absolutePath`, with the relative rest.
 * `root` is returned exactly as registered (the backend only accepts the
 * string it holds); matching ignores `\\` vs `/` and a trailing separator, and
 * a filesystem or drive root (`/`, `C:/`) matches with its separator kept.
 */
export function splitUnderRoots(
  absolutePath: string,
  roots: readonly string[],
): { root: string; relative: string } | null {
  const target = absolutePath.replace(/\\/g, "/");
  let best: { root: string; relative: string; length: number } | null = null;
  for (const root of roots) {
    if (!root) continue;
    // "/" -> "" and "C:/" -> "C:" after trimming; the prefix is always `<trimmed>/`.
    const prefix = `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    if (!target.startsWith(prefix) || target.length === prefix.length) continue;
    if (!best || prefix.length > best.length) {
      best = { root, relative: target.slice(prefix.length), length: prefix.length };
    }
  }
  return best && { root: best.root, relative: best.relative };
}

/**
 * Fetch the bytes of an absolute path (chat PDF mention): through the asset
 * protocol, except for a dot-component path inside an opened root, which goes
 * through the confined command. Outside every root the address is refused.
 */
export async function fetchMediaBytes(
  absolutePath: string,
  roots: readonly string[],
  fetchFn: (url: string) => Promise<Response> = fetch,
  deps: MediaAssetDeps = defaultDeps,
): Promise<Uint8Array> {
  const under = hasDotComponent(absolutePath) ? splitUnderRoots(absolutePath, roots) : null;
  if (under) return readConfinedBytes(under.root, under.relative, deps);
  const response = await fetchFn(deps.convertFileSrc(absolutePath));
  if (!response.ok) throw new Error(`asset fetch failed (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/** The `blob:` addresses of the images that the documents show from the confined
 *  read. A document is drawn again at each key, so an address stays. It goes when
 *  its file changes or its folder closes, and the oldest go after `limit`: an image
 *  that is on the screen already does not need it any more. */
export function createBlobAddresses(
  limit = 200,
  imagesWith: (url: string) => Iterable<{ src: string }> = (url) => document.querySelectorAll<HTMLImageElement>(`img[src="${url}"]`),
) {
  // The command takes two reads at a time and refuses the others (`media_read.rs`),
  // also while the viewer of images has one of them.
  let running = 0;
  const waiting: (() => void)[] = [];
  const inTurn = async (load: () => Promise<Blob>): Promise<Blob> => {
    if (running < 2) running += 1;
    else await new Promise<void>((go) => { waiting.push(go); });
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          return await load();
        } catch (error) {
          if ((error as { code?: string } | null)?.code !== "busy" || tries === 50) throw error;
          await new Promise((done) => setTimeout(done, 100));
        }
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
  const kept = new Map<string, { address: Promise<string>; load: () => Promise<Blob> }>();
  const drop = (path: string) => {
    const address = kept.get(path)?.address;
    kept.delete(path);
    void address?.then((url) => URL.revokeObjectURL(url), () => {});
  };
  const get = (path: string, load: () => Promise<Blob>): Promise<string> => {
    const one = kept.get(path) ?? { address: inTurn(load).then((blob) => URL.createObjectURL(blob)), load };
    // The file can come later: the next drawing asks again.
    if (!kept.has(path)) one.address.catch(() => { if (kept.get(path) === one) kept.delete(path); });
    kept.delete(path);
    kept.set(path, one);
    if (kept.size > limit) drop(kept.keys().next().value!);
    return one.address;
  };
  return {
    get,
    dropWhere(isGone: (path: string) => boolean): void {
      for (const path of [...kept.keys()]) if (isGone(path)) drop(path);
    },
    /** The files that changed on the disk. The document can be on the screen already
     *  with the old image, as the app hears of its text first: the image gets the new one. */
    async renewWhere(isChanged: (path: string) => boolean): Promise<void> {
      await Promise.all([...kept].filter(([path]) => isChanged(path)).map(async ([path, { address, load }]) => {
        kept.delete(path);
        const old = await address.catch(() => null);
        if (old === null) return;
        const shown = [...imagesWith(old)];
        const next = shown.length > 0 ? await get(path, load).catch(() => null) : null;
        if (next) for (const image of shown) if (image.src === old) image.src = next;
        URL.revokeObjectURL(old);
      }));
    },
  };
}
