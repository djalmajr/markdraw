// MRK-168: the audio and the video of a document play from the open folder.
// The converters, the sanitizer, the store and the component are the real ones;
// only the app's resolver is faked, with the same two answers the desktop gives.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render as renderIn, waitFor } from "@solidjs/testing-library";
import { createRoot, createSignal } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";

vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
}));

import { Preview } from "./preview.tsx";
import { SearchOverlay } from "./search-overlay.tsx";
import { createSearchState } from "../composables/create-search-state.ts";
import { documentMediaFiles, MEDIA_FILE_KEEP } from "../lib/document-media.ts";
import type { MediaRoute, ResolveMedia } from "../lib/document-media.ts";

const defaults = {
  frontmatter: null, loading: false, searchOpen: false, syncScrollActive: false, syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0, wrapTables: false, findTrigger: 0, pendingFragment: null, tocVisible: false,
  currentFilePath: "doc.adoc", onFragmentHandled: () => {}, onNavigate: () => {}, onScrollRatioChange: () => {},
  onSearchOpenChange: () => {}, onTocChange: () => {},
};
const read = { readFile: async () => null };
const adoc = async (content: string) => (await convertAdoc({ filePath: "doc.adoc", fileContent: content, ...read })).html;
const markdown = async (content: string) => (await convertMarkdown({ filePath: "doc.adoc", fileContent: content, ...read })).html;

/** The addresses the app gives, as `routeMediaPlayback` does on a Mac. */
const address = (src: string): MediaRoute => {
  const clean = src.replace(/[?#].*$/s, "");
  return { kind: "address", url: `asset://localhost/f/${clean}`, name: clean.split("/").pop()!, path: `/ws/${clean}` };
};

const made: string[] = [];
let madeCount = 0;
const realObjectUrl = { make: URL.createObjectURL.bind(URL), drop: URL.revokeObjectURL.bind(URL) };

beforeEach(() => {
  switchLocale("en");
  madeCount = 0;
  made.length = 0;
  URL.createObjectURL = () => { made.push(`blob:held/${madeCount++}`); return made.at(-1)!; };
  URL.revokeObjectURL = () => {};
  delete window.__MARKDRAW_MEDIA_OFF__;
  // Each test starts with the app's shared memory empty.
  documentMediaFiles.dropWhere(() => true);
});
afterEach(() => {
  cleanup();
  URL.createObjectURL = realObject.make;
  URL.revokeObjectURL = realObject.drop;
  delete window.__MARKDRAW_MEDIA_OFF__;
});
const realObject = realObjectUrl;

const show = async (
  html: string,
  resolveMediaSrc?: ResolveMedia,
  resolveImageSrc?: (src: string) => string | Promise<string | null> | null,
) => {
  const view = renderIn(() => <Preview {...defaults} html={html} resolveMediaSrc={resolveMediaSrc} resolveImageSrc={resolveImageSrc} />);
  await waitFor(() => expect(view.container.querySelector("article")!.textContent).toContain("the end"));
  return view.container.querySelector("article")!;
};

const buttons = (root: HTMLElement) => Array.from(root.querySelectorAll("button"));
const press = async (root: HTMLElement, name: string) => {
  const button = buttons(root).find((b) => b.textContent!.includes(name));
  expect(button, `button for ${name}`).toBeTruthy();
  fireEvent.click(button!);
};

describe("E1/E3 — players that load from the address of the app", () => {
  it("gives the video of the document the address, the controls and no autoplay", async () => {
    const asked: string[] = [];
    const article = await show(
      await adoc("video::clip.webm[]\n\nthe end"),
      (src) => { asked.push(src); return address(src); },
    );
    const video = article.querySelector("video")!;
    expect([video.getAttribute("src"), video.getAttribute("preload"), video.hasAttribute("controls"), video.hasAttribute("autoplay")])
      .toEqual(["asset://localhost/f/clip.webm", "metadata", true, false]);
    expect(asked).toEqual(["clip.webm"]);
    expect(buttons(article)).toHaveLength(0);
  });

  it("puts the media fragment the document wrote back on the address, once", async () => {
    const article = await show(
      await markdown('<video src="movie.mp4#t=10,20" controls></video>\n\nthe end'),
      address,
    );
    expect(article.querySelector("video")!.getAttribute("src")).toBe("asset://localhost/f/movie.mp4#t=10,20");
  });

  it("rewrites the sources of a video to addresses too", async () => {
    const article = await show(
      await markdown('<video controls><source src="c.webm"><source src="c.mp4"></video>\n\nthe end'),
      address,
    );
    expect(Array.from(article.querySelectorAll("source"), (s) => s.getAttribute("src")))
      .toEqual(["asset://localhost/f/c.webm", "asset://localhost/f/c.mp4"]);
  });

  it("leaves what is not a file of the folder as it was written", async () => {
    const asked: string[] = [];
    const article = await show(
      await markdown('<audio src="https://x.test/talk.mp3"></audio>\n\nthe end'),
      (src) => { asked.push(src); return null; },
    );
    expect(article.querySelector("audio")!.getAttribute("src")).toBe("https://x.test/talk.mp3");
    expect(asked).toEqual(["https://x.test/talk.mp3"]);
  });
});

describe("E1/E4 — a file that is only read when the person presses", () => {
  const playRoute = (name: string, load: () => Promise<Blob>, open = () => {}) => (): MediaRoute => ({
    kind: "play", name, path: `/ws/${name}`, load, openInDefaultApp: open,
  });

  it("stands a button in the place of the player, and reads nothing before a press", async () => {
    const load = vi.fn(() => Promise.resolve(new Blob([1])));
    const article = await show(await adoc("audio::tone.mp3[]\n\nthe end"), playRoute("tone.mp3", load));
    expect(buttons(article).map((b) => b.textContent)).toEqual(["Play tone.mp3"]);
    expect(article.querySelector("audio")).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(documentMediaFiles.kept()).toEqual([]);
  });

  it("a press reads through the confined loader and starts the player in that place", async () => {
    const load = vi.fn(() => Promise.resolve(new Blob([1])));
    const article = await show(await adoc("audio::tone.mp3[]\n\nthe end"), playRoute("tone.mp3", load));
    await press(article, "Play tone.mp3");
    const audio = await waitFor(() => {
      const el = article.querySelector("audio")!;
      expect(el).toBeTruthy();
      return el;
    });
    expect([audio.getAttribute("src"), audio.hasAttribute("controls")]).toEqual(["blob:held/0", true]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(made).toEqual(["blob:held/0"]);
    expect(document.activeElement).toBe(audio);
    expect(documentMediaFiles.kept()).toEqual(["/ws/tone.mp3"]);
  });

  it("carries what the document asked (loop, muted) and never the autoplay", async () => {
    const article = await show(
      await markdown('<audio src="loop.mp3" controls loop muted autoplay></audio>\n\nthe end'),
      playRoute("loop.mp3", () => Promise.resolve(new Blob([1]))),
    );
    await press(article, "Play loop.mp3");
    const audio = await waitFor(() => (article.querySelector("audio") ? article.querySelector("audio")! : expect.unreachable()));
    expect([audio.hasAttribute("loop"), audio.hasAttribute("muted"), audio.hasAttribute("autoplay")]).toEqual([true, true, false]);
  });

  it("keeps the size and the name of an image that was really a video", async () => {
    const article = await show(
      await adoc("image::clip.mp4[the alt,320,200]\n\nthe end"),
      playRoute("clip.mp4", () => Promise.resolve(new Blob([1]))),
    );
    expect(article.querySelector("img")).toBeNull();
    expect(buttons(article).map((b) => b.textContent)).toEqual(["Play clip.mp4"]);
    await press(article, "Play clip.mp4");
    const video = await waitFor(() => (article.querySelector("video") ? article.querySelector("video")! : expect.unreachable()));
    expect([video.getAttribute("width"), video.getAttribute("height"), video.getAttribute("aria-label")])
      .toEqual(["320", "200", "the alt"]);
  });

  it("over the size limit the place says so and offers the program of the system", async () => {
    const open = vi.fn();
    const load = vi.fn(() => Promise.reject({ code: "too_large" }));
    const article = await show(await adoc("video::big.mp4[]\n\nthe end"), () => ({
      kind: "play", name: "big.mp4", path: "/ws/big.mp4", load, openInDefaultApp: open,
    }));
    await press(article, "Play big.mp4");
    const alert = await waitFor(() => (article.querySelector("[role=alert]") ? article.querySelector("[role=alert]")! : expect.unreachable()));
    expect(alert.textContent).toContain("“big.mp4” is too large to play here.");
    fireEvent.click(buttons(alert as HTMLElement).find((b) => b.textContent!.includes("Open in default app"))!);
    expect(open).toHaveBeenCalledTimes(1);
    // A refusal is not remembered: nothing is held after it.
    expect(documentMediaFiles.kept()).toEqual([]);
  });

  it("a read that failed for another reason still offers the way out, with its own words", async () => {
    const article = await show(await adoc("audio::gone.mp3[]\n\nthe end"), () => ({
      kind: "play", name: "gone.mp3", path: "/ws/gone.mp3", load: () => Promise.reject({ code: "unavailable" }),
    }));
    await press(article, "Play gone.mp3");
    await waitFor(() => expect(article.querySelector("[role=alert]")!.textContent).toContain("“gone.mp3” cannot be played here."));
    expect(buttons(article.querySelector("[role=alert]")!)).toHaveLength(0); // no way out without the question about the file
  });
});

describe("E6 — the player survives the drawing that follows a key", () => {
  it("puts the same element back, with its time and its bytes, and reads the file once", async () => {
    const load = vi.fn(() => Promise.resolve(new Blob([1])));
    const resolve: ResolveMedia = (src) => (/^tone\.mp3/.test(src)
      ? { kind: "play", name: "tone.mp3", path: "/ws/tone.mp3", load }
      : null);
    const [html, setHtml] = createSignal(await adoc("audio::tone.mp3[]\n\nthe end"));
    const view = renderIn(() => <Preview {...defaults} html={html()} resolveMediaSrc={resolve} />);
    const article = () => view.container.querySelector("article")!;
    await waitFor(() => expect(article().textContent).toContain("the end"));
    await press(article(), "Play tone.mp3");
    const audio = await waitFor(() => (article().querySelector("audio") ? article().querySelector("audio")! : expect.unreachable()));
    audio.volume = 0.3;
    audio.currentTime = 42;
    setHtml(await adoc("audio::tone.mp3[]\n\nthe end, typed on"));
    await waitFor(() => expect(article().textContent).toContain("typed on"));
    expect(article().querySelector("audio")).toBe(audio); // the same element, not a new one
    expect([audio.volume, audio.currentTime, audio.getAttribute("src")]).toEqual([0.3, 42, "blob:held/0"]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(made).toEqual(["blob:held/0"]);
  });

  it("a file that left the page gave its bytes back, and the place is a button again", async () => {
    const load = () => Promise.resolve(new Blob([1]));
    const resolve: ResolveMedia = (src) => (src.endsWith(".mp3")
      ? { kind: "play", name: src, path: `/ws/${src}`, load }
      : null);
    const [html, setHtml] = createSignal(await adoc("audio::tone.mp3[]\n\nthe end"));
    const view = renderIn(() => <Preview {...defaults} html={html()} resolveMediaSrc={resolve} />);
    const article = () => view.container.querySelector("article")!;
    await waitFor(() => expect(article().textContent).toContain("the end"));
    await press(article(), "Play tone.mp3");
    await waitFor(() => expect(article().querySelector("audio")).toBeTruthy());
    expect(documentMediaFiles.kept()).toEqual(["/ws/tone.mp3"]);
    setHtml(await adoc("nothing of it now\n\nthe end"));
    await waitFor(() => expect(article().textContent).toContain("nothing of it now"));
    expect(documentMediaFiles.kept()).toEqual([]);
  });
});

describe("E5 — at most the two files kept give way to the next", () => {
  it("the third press returns the bytes of the oldest that does not play, whose place comes back a button", async () => {
    expect(MEDIA_FILE_KEEP).toBe(2);
    const load = (n: string) => () => Promise.resolve(new Blob([n.charCodeAt(0)]));
    const resolve: ResolveMedia = (src) => ({ kind: "play", name: src, path: `/ws/${src}`, load: load(src) });
    const article = await show(await adoc("audio::a.mp3[]\n\naudio::b.mp3[]\n\naudio::c.mp3[]\n\nthe end"), resolve);
    await press(article, "Play a.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(1));
    await press(article, "Play b.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(2));
    expect(documentMediaFiles.kept()).toEqual(["/ws/a.mp3", "/ws/b.mp3"]);
    await press(article, "Play c.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(2));
    expect(documentMediaFiles.kept()).toEqual(["/ws/b.mp3", "/ws/c.mp3"]);
    // The place of a.mp3 is a button again, and it says so in its own name.
    await waitFor(() => expect(buttons(article).map((b) => b.textContent)).toContain("Play a.mp3"));
  });
});

describe("E8 — media turned off", () => {
  it("the notice takes the place of every player, the resolved and the image that looks like one", async () => {
    window.__MARKDRAW_MEDIA_OFF__ = true;
    const resolve = vi.fn(address);
    const article = await show(await adoc("video::clip.webm[]\n\nimage::clip2.mp4[a clip]\n\nthe end"), resolve);
    expect(article.querySelectorAll("[data-media-notice]")).toHaveLength(2);
    expect(article.querySelector("video")).toBeNull();
    expect(article.querySelector("img")).toBeNull();
    expect(buttons(article)).toHaveLength(0);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("E9 — without the app's resolver nothing changes", () => {
  it("leaves the players and the images of media extensions exactly as written", async () => {
    const article = await show(await adoc("video::clip.webm[]\n\nimage::clip2.mp4[a clip]\n\nthe end"));
    expect(article.querySelector("video")!.getAttribute("src")).toBe("clip.webm");
    expect(article.querySelector("video")!.hasAttribute("preload")).toBe(false);
    expect(article.querySelector("img")!.getAttribute("src")).toBe("clip2.mp4");
    expect(article.querySelector(".doc-media")).toBeNull();
  });
});

describe("E10 — on paper the player is not an empty box", () => {
  it("leaves the poster of a video, or the name of the file, where the player was", async () => {
    const article = await show(
      await adoc('video::clip.webm[poster="cover.jpg"]\n\naudio::tone.mp3[]\n\nthe end'),
      address,
      (src) => (src === "cover.jpg" ? "asset://localhost/i/cover.jpg" : null),
    );
    const prints = Array.from(article.querySelectorAll(".doc-media-print"));
    expect(prints).toHaveLength(2);
    const [poster, name] = prints as [HTMLImageElement, HTMLSpanElement];
    expect([poster.tagName, poster.getAttribute("src"), poster.getAttribute("alt")])
      .toEqual(["IMG", "asset://localhost/i/cover.jpg", ""]);
    // The name is generated content of an attribute: no text node for the find
    // bar or the selection to catch, and nothing for a reader to speak.
    expect([name.tagName, name.textContent, name.dataset.docMediaName, name.getAttribute("aria-hidden")])
      .toEqual(["SPAN", "", "tone.mp3", "true"]);
  });
});

describe("F1/F2 — one preview per pane, nothing left behind", () => {
  it("another preview drawing does not touch this preview's player, and leaving the page gives the bytes back", async () => {
    const load = () => Promise.resolve(new Blob([1]));
    const resolve: ResolveMedia = (src) => ({ kind: "play", name: src, path: `/ws/${src}`, load });
    const html = await adoc("audio::tone.mp3[]\n\nthe end");
    const a = renderIn(() => <Preview {...defaults} html={html} resolveMediaSrc={resolve} />);
    await waitFor(() => expect(a.container.querySelector("article")!.textContent).toContain("the end"));
    await press(a.container.querySelector("article")!, "Play tone.mp3");
    await waitFor(() => expect(a.container.querySelector("audio")).toBeTruthy());
    // A second pane of the same file: its own drawing, its own world.
    const b = renderIn(() => <Preview {...defaults} html={html} resolveMediaSrc={resolve} />);
    await waitFor(() => expect(b.container.querySelector("article")!.textContent).toContain("the end"));
    expect(a.container.querySelector("audio")).toBeTruthy(); // A's player is untouched
    expect(documentMediaFiles.kept()).toEqual(["/ws/tone.mp3"]);
    a.unmount(); // the first pane closes: everything it held goes with it, at once.
    expect(documentMediaFiles.kept()).toEqual([]);
    // B's place is a button again, and still works.
    await press(b.container.querySelector("article")!, "Play tone.mp3");
    await waitFor(() => expect(b.container.querySelector("audio")).toBeTruthy());
  });
});

describe("F3 — the press answers only to its own place", () => {
  it("bytes that arrive after the place gave way do not come back as a player", async () => {
    const opens: Array<(blob: Blob) => void> = [];
    const resolve: ResolveMedia = (src) => ({
      kind: "play", name: src, path: `/ws/${src}`,
      load: src === "a.mp3" ? () => new Promise<Blob>((done) => { opens.push(done); }) : () => Promise.resolve(new Blob([2])),
    });
    const article = await show(await adoc("audio::a.mp3[]\n\naudio::b.mp3[]\n\naudio::c.mp3[]\n\nthe end"), resolve);
    await press(article, "Play a.mp3"); // the read is on its way: the file is in use
    await press(article, "Play b.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(1));
    await press(article, "Play c.mp3"); // all in use: the oldest, the one being read, gives way
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(2));
    expect(documentMediaFiles.kept()).toEqual(["/ws/b.mp3", "/ws/c.mp3"]);
    opens[0]!(new Blob([1])); // the late bytes arrive after the place was taken
    await waitFor(() => expect(made).toHaveLength(3));
    expect(article.querySelectorAll("audio")).toHaveLength(2); // a's place did not come back
    expect(buttons(article).map((b) => b.textContent)).toContain("Play a.mp3");
  });

  it("a second press while the first read is still on its way gets the bytes of the second", async () => {
    const opens: Array<(blob: Blob) => void> = [];
    const dropped: string[] = [];
    URL.revokeObjectURL = (url) => { dropped.push(url); };
    const resolve: ResolveMedia = (src) => ({
      kind: "play", name: src, path: `/ws/${src}`,
      load: src === "a.mp3" ? () => new Promise<Blob>((done) => { opens.push(done); }) : () => Promise.resolve(new Blob([2])),
    });
    const article = await show(await adoc("audio::a.mp3[]\n\naudio::b.mp3[]\n\nthe end"), resolve);
    await press(article, "Play a.mp3");
    documentMediaFiles.dropWhere((path) => path === "/ws/a.mp3"); // its place is taken
    await waitFor(() => expect(buttons(article).map((b) => b.textContent)).toContain("Play a.mp3"));
    await press(article, "Play a.mp3");
    await waitFor(() => expect(opens).toHaveLength(2));
    opens[0]!(new Blob([1]));
    await waitFor(() => expect(dropped).toEqual([made[0]]));
    expect(documentMediaFiles.kept()).toEqual(["/ws/a.mp3"]);
    opens[1]!(new Blob([1]));
    await waitFor(() => expect(article.querySelector("audio")?.getAttribute("src")).toBe(made[1]));
    expect(dropped).toEqual([made[0]]);
  });

  it("the button takes the focus back from the player when its place is taken", async () => {
    const resolve: ResolveMedia = (src) => ({ kind: "play", name: src, path: `/ws/${src}`, load: () => Promise.resolve(new Blob([1])) });
    const article = await show(await adoc("audio::a.mp3[]\n\naudio::b.mp3[]\n\naudio::c.mp3[]\n\nthe end"), resolve);
    await press(article, "Play a.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(1));
    const first = article.querySelector("audio")!;
    await press(article, "Play b.mp3");
    await waitFor(() => expect(article.querySelectorAll("audio")).toHaveLength(2));
    first.focus(); // the person is with the first player
    await press(article, "Play c.mp3"); // the first gives way
    const button = await waitFor(() => {
      const b = buttons(article).find((one) => one.textContent!.includes("Play a.mp3"));
      expect(b, "the button of a.mp3").toBeTruthy();
      return b!;
    });
    expect(document.activeElement).toBe(button); // the focus did not fall to the page
  });
});

describe("F7 — a player that will not play says so", () => {
  it("an error at the address gives way to the refusal, with the way out of the system", async () => {
    const open = vi.fn();
    const article = await show(await adoc("video::clip.webm[]\n\nthe end"),
      (src) => ({ ...address(src)!, openInDefaultApp: open }));
    article.querySelector("video")!.dispatchEvent(new Event("error"));
    const alert = await waitFor(() => (article.querySelector("[role=alert]") ? article.querySelector("[role=alert]")! : expect.unreachable()));
    expect(alert.textContent).toContain("“clip.webm” cannot be played here.");
    expect(article.querySelector("video")).toBeNull(); // the player that will not play is gone
    fireEvent.click(buttons(alert as HTMLElement).find((b) => b.textContent!.includes("Open in default app"))!);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("a refusal keeps the focus in its place: after the player, after the read, and with no way out", async () => {
    const inPlace = (article: HTMLElement) =>
      waitFor(() => expect(article.querySelector(".doc-media-control")!.contains(document.activeElement)).toBe(true));
    const way = (load: () => Promise<Blob>, openInDefaultApp?: () => void): ResolveMedia =>
      () => ({ kind: "play", name: "tone.mp3", path: "/ws/tone.mp3", load, openInDefaultApp });
    const html = await adoc("audio::tone.mp3[]\n\nthe end");
    for (const open of [() => {}, undefined]) {
      const played = await show(html, way(() => Promise.resolve(new Blob([1])), open));
      await press(played, "Play tone.mp3");
      await waitFor(() => expect(document.activeElement).toBe(played.querySelector("audio")));
      played.querySelector("audio")!.dispatchEvent(new Event("error"));
      await waitFor(() => expect(played.querySelector("[role=alert]")).not.toBeNull());
      await inPlace(played);
      cleanup();
      const read = await show(html, way(() => Promise.reject(Object.assign(new Error("big"), { code: "too_large" })), open));
      buttons(read)[0]!.focus();
      await press(read, "Play tone.mp3");
      await waitFor(() => expect(read.querySelector("[role=alert]")).not.toBeNull());
      await inPlace(read);
      cleanup();
    }
    // The focus of the person, somewhere else, is not taken.
    const article = await show(html, address);
    article.querySelector("audio")!.dispatchEvent(new Event("error"));
    await waitFor(() => expect(article.querySelector("[role=alert]")).not.toBeNull());
    expect(document.activeElement).toBe(document.body);
  });

  it("a refused file that changes on the disk has its chance again, in both ways", async () => {
    const at = await show(await adoc("video::clip.webm[]\n\nthe end"), address);
    at.querySelector("video")!.dispatchEvent(new Event("error"));
    await waitFor(() => expect(at.querySelector("[role=alert]")).not.toBeNull());
    await documentMediaFiles.renewWhere((path) => path === "/ws/other.webm");
    expect(at.querySelector("video")).toBeNull();
    await documentMediaFiles.renewWhere((path) => path === "/ws/clip.webm");
    await waitFor(() => expect(at.querySelector("[role=alert]")).toBeNull());
    expect(at.querySelector("video")!.getAttribute("src")).toBe("asset://localhost/f/clip.webm");
    cleanup();
    const pressed = await show(await adoc("audio::tone.mp3[]\n\nthe end"),
      () => ({ kind: "play", name: "tone.mp3", path: "/ws/tone.mp3", load: () => Promise.reject(new Error("no")) }));
    await press(pressed, "Play tone.mp3");
    await waitFor(() => expect(pressed.querySelector("[role=alert]")).not.toBeNull());
    await documentMediaFiles.renewWhere((path) => path === "/ws/tone.mp3");
    await waitFor(() => expect(buttons(pressed).map((b) => b.textContent)).toEqual(["Play tone.mp3"]));
  });

  it("sources are heard too: the refusal comes when the last of them refuses", async () => {
    const article = await show(
      await markdown('<video controls><source src="c.webm"><source src="c.mp4"></video>\n\nthe end'),
      address,
    );
    const sources = Array.from(article.querySelectorAll("source"));
    expect(sources).toHaveLength(2);
    sources[0]!.dispatchEvent(new Event("error"));
    await new Promise((done) => setTimeout(done, 0)); // let the refusal UI settle if it came
    expect(article.querySelector("[role=alert]")).toBeNull(); // one still has a chance
    sources[1]!.dispatchEvent(new Event("error"));
    await waitFor(() => expect(article.querySelector("[role=alert]")!.textContent).toContain("cannot be played here"));
  });
});

describe("F8 — of several sources, the first the player accepts", () => {
  it("the webm the player refuses gives its place to the mp4 it takes", async () => {
    const original = window.HTMLMediaElement.prototype.canPlayType;
    window.HTMLMediaElement.prototype.canPlayType = (mime: string) => (mime === "video/mp4" ? "probably" : "");
    try {
      const resolve: ResolveMedia = (src) => ({ kind: "play", name: src, path: `/ws/${src}`, load: () => Promise.resolve(new Blob([1])) });
      const article = await show(
        await markdown('<video controls><source src="c.webm" type="video/webm"><source src="c.mp4" type="video/mp4"></video>\n\nthe end'),
        resolve,
      );
      expect(buttons(article).map((b) => b.textContent)).toEqual(["Play c.mp4"]); // the button names the accepted one
      await press(article, "Play c.mp4");
      await waitFor(() => expect(article.querySelector("video")).toBeTruthy());
      expect(documentMediaFiles.kept()).toEqual(["/ws/c.mp4"]);
    } finally {
      window.HTMLMediaElement.prototype.canPlayType = original;
    }
  });
});

describe("F11 — the name of the paper is invisible to the find bar", () => {
  it("the find bar running over the wired page finds the text, never the name of the file", async () => {
    const article = await show(await adoc("audio::gone.mp3[]\n\nthe end"), () => null);
    let dispose!: () => void;
    let state!: ReturnType<typeof createSearchState>;
    createRoot((d) => { state = createSearchState(() => "t"); dispose = d; });
    state.setQuery("end");
    renderIn(() => (
      <SearchOverlay visible container={article} search={state} contentVersion={1} documentKey="t" onClose={() => {}} />
    ));
    await waitFor(() => expect(article.querySelectorAll("mark").length).toBeGreaterThan(0)); // the bar is alive
    state.setQuery("gone.mp3");
    await waitFor(() => expect(article.querySelectorAll("mark")).toHaveLength(0));
    dispose();
  });
});
