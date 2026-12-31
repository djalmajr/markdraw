// MRK-168: the memory of the files that play from the open folder. The store is
// the real one; the player of a file is here reduced to what the store asks of
// it (if it plays, if it loads, the button it goes back to, the address it takes).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDocumentMediaStore, createMediaScope, type MediaSlot } from "./document-media.ts";

const made: string[] = [];
const gone: string[] = [];
const real = { create: URL.createObjectURL.bind(URL), revoke: URL.revokeObjectURL.bind(URL) };
let madeCount = 0;

beforeEach(() => {
  made.length = 0;
  gone.length = 0;
  madeCount = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:markdraw/${madeCount++}`;
    made.push(url);
    void blob;
    return url;
  };
  URL.revokeObjectURL = (url) => { gone.push(url); };
});
afterEach(() => {
  URL.createObjectURL = real.create;
  URL.revokeObjectURL = real.revoke;
});

const bytes = () => Promise.resolve(new Blob([1, 2, 3]));

/** Lets the promises the store chained on its addresses (`revokeObjectURL`) run. */
const tick = () => new Promise((done) => setTimeout(done, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A player at one place of the page: idle, loading or playing, and recording
 *  what the store did to it. */
function slot(playing = false): MediaSlot & {
  reverts: number; swaps: [string, string][];
  setPlaying: (v: boolean) => void; setLoading: (v: boolean) => void;
} {
  const record = {
    reverts: 0,
    swaps: [] as [string, string][],
    playing,
    loading: false,
    isPlaying: () => record.playing,
    isLoading: () => record.loading,
    revertToButton: () => { record.reverts += 1; record.playing = false; record.loading = false; },
    swapAddress: (from: string, to: string) => { record.swaps.push([from, to]); },
    setPlaying: (v: boolean) => { record.playing = v; },
    setLoading: (v: boolean) => { record.loading = v; },
  };
  return record;
}

describe("the files kept of the open folder", () => {
  it("keeps a file from the press, and shares its bytes with another press of the same file", async () => {
    const store = createDocumentMediaStore(2);
    const load = vi.fn(bytes);
    const one = await store.hold("/ws/a.mp3", load, slot());
    const two = await store.hold("/ws/a.mp3", bytes, slot());
    expect([one, two, load]).toEqual(["blob:markdraw/0", "blob:markdraw/0", expect.any(Function)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.kept()).toEqual(["/ws/a.mp3"]);
  });

  it("a third file takes the place of the oldest that does not play, which goes back to its button", async () => {
    const store = createDocumentMediaStore(2);
    const a = slot();
    await store.hold("/ws/a.mp3", bytes, a);
    await store.hold("/ws/b.mp3", bytes, slot());
    await store.hold("/ws/c.mp3", bytes, slot());
    expect(store.kept()).toEqual(["/ws/b.mp3", "/ws/c.mp3"]);
    expect(a.reverts).toBe(1);
    expect(gone).toEqual(["blob:markdraw/0"]);
  });

  it("the press renews the file: it is no longer the one that gives way", async () => {
    const store = createDocumentMediaStore(2);
    const a = slot();
    await store.hold("/ws/a.mp3", bytes, a);
    await store.hold("/ws/b.mp3", bytes, slot());
    await store.hold("/ws/a.mp3", bytes, slot()); // a press renews a.mp3
    await store.hold("/ws/c.mp3", bytes, slot());
    expect(store.kept()).toEqual(["/ws/a.mp3", "/ws/c.mp3"]);
  });

  it("a file that plays is passed over, and only with all of them playing the oldest gives way", async () => {
    const store = createDocumentMediaStore(2);
    const playing = slot(true);
    const idle = slot();
    await store.hold("/ws/play.mp3", bytes, playing);
    await store.hold("/ws/idle.mp3", bytes, idle);
    const next = slot();
    await store.hold("/ws/new.mp3", bytes, next);
    expect([store.kept(), idle.reverts, playing.reverts]).toEqual([["/ws/play.mp3", "/ws/new.mp3"], 1, 0]);
    next.setPlaying(true); // now all of them play
    await store.hold("/ws/last.mp3", bytes, slot());
    expect(store.kept()).toEqual(["/ws/new.mp3", "/ws/last.mp3"]);
    expect(playing.reverts).toBe(1);
  });

  it("a file that is still loading counts as in use, and is not the one that gives way", async () => {
    const store = createDocumentMediaStore(2);
    const loading = slot();
    loading.setLoading(true); // the read is on its way
    await store.hold("/ws/loading.mp3", bytes, loading);
    await store.hold("/ws/idle.mp3", bytes, slot());
    await store.hold("/ws/new.mp3", bytes, slot());
    // The idle one gives way; the file being read stays, and the loading slot keeps its place.
    expect([store.kept(), loading.reverts]).toEqual([["/ws/loading.mp3", "/ws/new.mp3"], 0]);
  });

  it("a player that leaves the page gives its bytes back", async () => {
    const store = createDocumentMediaStore(2);
    const one = slot();
    await store.hold("/ws/a.mp3", bytes, one);
    store.release("/ws/a.mp3", one);
    await tick();
    expect([store.kept(), gone]).toEqual([[], ["blob:markdraw/0"]]);
    store.release("/ws/a.mp3", slot()); // a second one asks for it
    expect(await store.hold("/ws/a.mp3", bytes, slot())).toBe("blob:markdraw/1");
  });

  it("a folder that closes turns its players back to buttons and gives the bytes back", async () => {
    const store = createDocumentMediaStore(2);
    const one = slot();
    await store.hold("/ws/a.mp3", bytes, one);
    await store.hold("/other/b.mp3", bytes, slot());
    store.dropWhere((path) => path.startsWith("/ws/"));
    await tick();
    expect([store.kept(), one.reverts, gone]).toEqual([["/other/b.mp3"], 1, ["blob:markdraw/0"]]);
  });

  it("a folder that closes while a file is being read gives even the late bytes back", async () => {
    const store = createDocumentMediaStore(2);
    const open = deferred<Blob>();
    const one = slot();
    const held = store.hold("/ws/a.mp3", () => open.promise, one);
    store.dropWhere(() => true); // the folder closes while the bytes are on their way
    expect(one.reverts).toBe(1);
    open.resolve(new Blob([1]));
    await expect(held).resolves.toBe("blob:markdraw/0");
    await tick();
    expect([store.kept(), gone]).toEqual([[], ["blob:markdraw/0"]]);
  });

  it("a file being read that gives its place away revokes the bytes that arrive late", async () => {
    const store = createDocumentMediaStore(2);
    const open = deferred<Blob>();
    const one = slot();
    one.setLoading(true); // the press is on its way: the file is in use
    const held = store.hold("/ws/a.mp3", () => open.promise, one);
    const playing = slot(true);
    await store.hold("/ws/b.mp3", bytes, playing);
    // The third file finds all of them in use: the oldest, the one being read, gives way.
    await store.hold("/ws/c.mp3", bytes, slot());
    expect([one.reverts, store.kept()]).toEqual([1, ["/ws/b.mp3", "/ws/c.mp3"]]);
    open.resolve(new Blob([1])); // the bytes arrive after the place was taken
    await expect(held).resolves.toBe("blob:markdraw/2");
    await tick();
    expect(gone).toContain("blob:markdraw/2");
    expect(store.kept()).toEqual(["/ws/b.mp3", "/ws/c.mp3"]);
  });

  it("a file that changed on the disk goes to the player that does not play, and the old address goes back", async () => {
    const store = createDocumentMediaStore(2);
    const one = slot();
    const address = await store.hold("/ws/a.mp3", bytes, one);
    await store.renewWhere((path) => path === "/ws/a.mp3");
    expect(one.swaps).toEqual([[address, "blob:markdraw/1"]]);
    expect(gone).toEqual([address]);
    expect(store.kept()).toEqual(["/ws/a.mp3"]);
    // A file nobody watches is not read again.
    await store.renewWhere(() => false);
    expect(made).toHaveLength(2);
  });

  it("a change to a file that went away while the change started does not even read it", async () => {
    const store = createDocumentMediaStore(2);
    const load = vi.fn(bytes);
    await store.hold("/ws/a.mp3", load, slot());
    const renewal = store.renewWhere(() => true); // captures the file; the read has not started
    store.dropWhere(() => true); // the folder closes before the first microtask
    await renewal;
    expect(load).toHaveBeenCalledTimes(1); // the gone file is not read again
  });

  it("what plays is not interrupted: it gets the new file when it stops", async () => {
    const store = createDocumentMediaStore(2);
    const one = slot(true);
    const address = await store.hold("/ws/a.mp3", bytes, one);
    await store.renewWhere(() => true);
    // The new file is read and waits: the player of the person is left alone.
    expect([one.swaps, one.reverts, made, gone]).toEqual([[], 0, ["blob:markdraw/0", "blob:markdraw/1"], []]);
    one.setPlaying(false);
    store.stopped("/ws/a.mp3"); // the stop applies what waited
    expect([one.swaps, gone]).toEqual([[[address, "blob:markdraw/1"]], [address]]);
  });

  it("the same file in two places: the new one waits for the last of them that plays", async () => {
    const store = createDocumentMediaStore(2);
    const [one, two] = [slot(true), slot(true)];
    const address = await store.hold("/ws/a.mp3", bytes, one);
    await store.hold("/ws/a.mp3", bytes, two);
    await store.renewWhere(() => true);
    one.setPlaying(false);
    store.stopped("/ws/a.mp3");
    expect([one.swaps, two.swaps, gone]).toEqual([[], [], []]);
    two.setPlaying(false);
    store.stopped("/ws/a.mp3");
    const swap = [[address, "blob:markdraw/1"]];
    expect([one.swaps, two.swaps, gone]).toEqual([swap, swap, [address]]);
  });

  it("a change whose file went away while it was read gives the new bytes back", async () => {
    const store = createDocumentMediaStore(2);
    const open = deferred<Blob>();
    const one = slot();
    let first = true;
    const load = () => (first ? (first = false, bytes()) : open.promise);
    const address = await store.hold("/ws/a.mp3", load, one);
    const renewal = store.renewWhere(() => true);
    await tick(); // the reading of the new bytes starts
    store.dropWhere(() => true); // and the folder closes while they are on their way
    open.resolve(new Blob([2]));
    await renewal;
    await tick();
    expect([store.kept(), one.swaps, gone]).toEqual([[], [], [address, "blob:markdraw/1"]]);
  });

  it("two changes one after the other: the last one is the one that stays", async () => {
    const store = createDocumentMediaStore(2);
    const one = slot();
    const slow = deferred<Blob>(); // the first change reads slow, and its bytes are older
    const fast = deferred<Blob>(); // the second change reads fast
    let n = 0;
    const load = () => {
      n += 1;
      return n === 1 ? bytes() : n === 2 ? slow.promise : fast.promise;
    };
    const address = await store.hold("/ws/a.mp3", load, one);
    const renewal1 = store.renewWhere(() => true);
    const renewal2 = store.renewWhere(() => true);
    fast.resolve(new Blob([3])); // the second read came first: blob/1
    await tick();
    slow.resolve(new Blob([4])); // the first read, the older bytes, comes last
    await Promise.all([renewal1, renewal2]);
    expect(one.swaps).toEqual([[address, "blob:markdraw/1"]]);
    expect([store.kept(), gone]).toEqual([
      ["/ws/a.mp3"],
      [address, "blob:markdraw/2"], // the old address and the older bytes, each given back once
    ]);
  });

  it("reads two at a time, and what comes after waits its turn", async () => {
    const store = createDocumentMediaStore(5);
    let active = 0;
    let max = 0;
    const slow = () => {
      active += 1;
      max = Math.max(max, active);
      return new Promise<Blob>((done) => {
        setTimeout(() => { active -= 1; done(new Blob([0])); }, 20);
      });
    };
    await Promise.all(Array.from({ length: 5 }, (_, i) => store.hold(`/ws/${i}.mp3`, slow, slot())));
    expect(max).toBe(2);
  });

  it("waits and asks again while the command is busy with another reader", async () => {
    const store = createDocumentMediaStore(2);
    let tries = 0;
    const load = () => {
      tries += 1;
      return tries < 3 ? Promise.reject({ code: "busy" }) : bytes();
    };
    expect(await store.hold("/ws/a.mp3", load, slot())).toBe("blob:markdraw/0");
    expect(tries).toBe(3);
  });

  it("a read that refused keeps no memory, and the next press asks again", async () => {
    const store = createDocumentMediaStore(2);
    await expect(store.hold("/ws/big.mp4", () => Promise.reject({ code: "too_large" }), slot()))
      .rejects.toEqual({ code: "too_large" });
    expect(store.kept()).toEqual([]);
    expect(await store.hold("/ws/big.mp4", bytes, slot())).toBe("blob:markdraw/0");
  });

  it("a player of an address that does not play loads the changed file at once", async () => {
    const store = createDocumentMediaStore(2);
    const now = vi.fn();
    const later = vi.fn();
    store.watchAddress({ path: "/ws/talk.webm", isPlaying: () => false, reloadNow: now, deferReload: later });
    await store.renewWhere(() => true);
    expect(now).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
  });

  it("a player of an address that plays is only asked to reload when it stops", async () => {
    const store = createDocumentMediaStore(2);
    let playing = true;
    let pending = false;
    const now = vi.fn(() => { pending = false; });
    store.watchAddress({
      path: "/ws/talk.webm",
      isPlaying: () => playing,
      reloadNow: now,
      deferReload: () => { pending = true; },
    });
    await store.renewWhere(() => true);
    expect(now).not.toHaveBeenCalled(); // not while the person watches
    expect(pending).toBe(true);
    // The player applies the wait itself, on its own stop.
    playing = false;
    now();
    expect(pending).toBe(false);
  });

  it("MEDIA_FILE_KEEP is the cap the app shares", async () => {
    const { MEDIA_FILE_KEEP, documentMediaFiles } = await import("./document-media.ts");
    expect(MEDIA_FILE_KEEP).toBe(2);
    expect(documentMediaFiles.kept()).toEqual([]);
  });
});

describe("the wiring of a fresh drawing", () => {
  const opts = {
    resolve: (src: string) => ({ kind: "address" as const, url: `asset://f/${src}`, name: src, path: `/ws/${src}` }),
    noticeText: "off",
    noticeClass: "n",
  };
  const draw = (html: string) => {
    const box = document.createElement("div");
    box.innerHTML = `<article>${html}</article>`;
    document.body.append(box);
    return box;
  };
  afterEach(() => { document.body.innerHTML = ""; });

  it("strips the autoplay the person did not ask for and always gives the controls", () => {
    const box = draw("<video src=\"talk.mp4\" autoplay></video>");
    createMediaScope(createDocumentMediaStore(2)).setup(box, opts);
    const video = box.querySelector("video")!;
    expect([video.hasAttribute("autoplay"), video.hasAttribute("controls"), video.getAttribute("src"), video.getAttribute("preload")])
      .toEqual([false, true, "asset://f/talk.mp4", "metadata"]);
  });

  it("a waiting slot belongs to its own scope: another preview drawing the same file takes nothing", () => {
    const store = createDocumentMediaStore(2);
    const scopeA = createMediaScope(store);
    const a = draw('<video src="same.mp4"></video>');
    scopeA.setup(a, opts);
    const first = a.querySelector("video")!;
    scopeA.stash(a); // A's page is being drawn again: the slot waits for A.
    // B, another preview of the same file, draws: it must not adopt A's slot.
    const b = draw('<video src="same.mp4"></video>');
    const scopeB = createMediaScope(store);
    scopeB.setup(b, opts);
    expect(b.querySelector("video")).not.toBe(first);
    // A's own next drawing takes its own player back, with the person's place.
    const a2 = draw('<video src="same.mp4"></video>');
    scopeA.setup(a2, opts);
    expect(a2.querySelector("video")).toBe(first);
    scopeA.dispose();
    scopeB.dispose();
  });

  it("the place of a file that waits for a press wears the poster at the written size", () => {
    const box = draw('<video src="clip.mp4" poster="cover.jpg" width="320" height="200"></video>');
    createMediaScope(createDocumentMediaStore(2)).setup(box, {
      ...opts,
      resolve: () => ({ kind: "play", name: "clip.mp4", path: "/ws/clip.mp4", load: bytes }),
      resolvePoster: (src) => `asset://i/${src}`,
    });
    const wrapper = box.querySelector<HTMLElement>(".doc-media")!;
    expect(wrapper.classList.contains("doc-media-poster")).toBe(true);
    const print = wrapper.querySelector(".doc-media-print")!;
    expect([print.getAttribute("width"), print.getAttribute("height")]).toEqual(["320", "200"]);
    expect([print.tagName, print.getAttribute("src"), print.getAttribute("alt"), print.getAttribute("aria-hidden")])
      .toEqual(["IMG", "asset://i/cover.jpg", "", "true"]);
  });

  it("a player with an address has the poster of the folder too, and keeps it while the person types", () => {
    const scope = createMediaScope(createDocumentMediaStore(2));
    const resolvePoster = vi.fn((src: string) => `asset://i/${src}`);
    const all = { ...opts, resolve: () => ({ kind: "address" as const, url: "asset://v", name: "c.mp4", path: "/ws/c.mp4" }), resolvePoster };
    const one = draw('<video src="c.mp4" poster="a.jpg"></video>');
    scope.setup(one, all);
    const video = one.querySelector("video")!;
    expect(video.getAttribute("poster")).toBe("asset://i/a.jpg");
    expect(one.querySelector(".doc-media-poster")).toBeNull(); // the player shows it
    scope.stash(one);
    const two = draw('<video src="c.mp4" poster="a.jpg"></video>');
    scope.setup(two, all);
    expect(resolvePoster).toHaveBeenCalledTimes(1);
    scope.stash(two);
    const three = draw('<video src="c.mp4"></video>');
    scope.setup(three, all);
    expect([three.querySelector("video") === video, video.hasAttribute("poster")]).toEqual([true, false]);
    scope.dispose();
  });

  it("the drawing that follows a key updates the kept player without replacing it, and the track stays", () => {
    const scope = createMediaScope(createDocumentMediaStore(2));
    const one = draw('<video controls style="color: red;" class="wide"><track src="c.vtt"><source src="c.mp4"></video>');
    scope.setup(one, opts);
    const first = one.querySelector("video")!;
    scope.stash(one);
    const two = draw('<video controls width="640" style="color: blue;" class="tall"><source src="c.mp4"></video>');
    scope.setup(two, opts);
    const el = two.querySelector("video")!;
    expect(el).toBe(first); // the same element, with its time and its bytes
    expect([el.getAttribute("width"), el.getAttribute("class"), el.getAttribute("style")])
      .toEqual(["640", "tall", "color: blue;"]);
    expect(el.querySelectorAll("track")).toHaveLength(1); // what the document wrote around it stays
    scope.dispose();
  });

  it("the paper sheet hides only the players the app wired, and the name of the file is generated content", async () => {
    const css = readFileSync(process.cwd() + "/src/styles/index.css", "utf8");
    const paper = css.slice(css.indexOf("\n@media print {"));
    expect(paper).toContain(".doc-media audio");
    expect(paper).not.toMatch(/\.doc-body\s+(audio|video)/); // web media prints as written
    expect(css).toContain("content: attr(data-doc-media-name)");
    const box = draw('<audio src="tone.mp3"></audio>');
    createMediaScope(createDocumentMediaStore(2)).setup(box, { ...opts, resolve: () => null });
    const print = box.querySelector<HTMLElement>(".doc-media-print")!;
    expect([print.tagName, print.textContent, print.getAttribute("aria-hidden"), print.dataset.docMediaName])
      .toEqual(["SPAN", "", "true", "tone.mp3"]); // no text node: no find bar finds it
  });
});
