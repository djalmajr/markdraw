import "../lib/happy-dom-nodes.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { convertAdoc } from "@markdraw/core/asciidoc.ts";
import { convertMarkdown } from "@markdraw/core/markdown.ts";
import { switchLocale } from "@markdraw/i18n/solid";

vi.mock(import("../lib/mermaid-frame.ts"), async (original) => ({
  ...await original(),
  ensureMermaidWarm: async () => {},
}));

import { Preview } from "./preview.tsx";

const defaults = {
  frontmatter: null,
  loading: false,
  searchOpen: false,
  syncScrollActive: false,
  syncScrollTargetRatio: null,
  syncScrollTargetVersion: 0,
  wrapTables: false,
  findTrigger: 0,
  pendingFragment: null,
  tocVisible: false,
  currentFilePath: "doc.md",
  onFragmentHandled: () => {},
  onNavigate: () => {},
  onScrollRatioChange: () => {},
  onSearchOpenChange: () => {},
  onTocChange: () => {},
};

const EN =
  "This audio or video cannot play: this Linux is missing the GStreamer media plugins. Install gst-plugins-good (Arch), gstreamer1.0-plugins-good (Debian and Ubuntu) or gstreamer1-plugins-good (Fedora), then restart Markdraw.";
const PT =
  "Este áudio ou vídeo não pode ser reproduzido: faltam os plugins de mídia do GStreamer neste Linux. Instale gst-plugins-good (Arch), gstreamer1.0-plugins-good (Debian e Ubuntu) ou gstreamer1-plugins-good (Fedora) e reinicie o Markdraw.";
const ES =
  "Este audio o vídeo no se puede reproducir: faltan los plugins multimedia de GStreamer en este Linux. Instala gst-plugins-good (Arch), gstreamer1.0-plugins-good (Debian y Ubuntu) o gstreamer1-plugins-good (Fedora) y reinicia Markdraw.";

const adoc = async (content: string) => (await convertAdoc({ filePath: "doc.adoc", fileContent: content, readFile: async () => null })).html;
const markdown = async (content: string) => (await convertMarkdown({ filePath: "doc.md", fileContent: content, readFile: async () => null })).html;

const documents = {
  "AsciiDoc video": () => adoc("= Doc\n\nbefore\n\nvideo::clip.webm[]\n\nafter\n"),
  "AsciiDoc audio": () => adoc("= Doc\n\nbefore\n\naudio::tone.wav[]\n\nafter\n"),
  "Markdown video": () => markdown('# Doc\n\nbefore\n\n<video src="clip.webm" controls></video>\n\nafter\n'),
  "Markdown audio": () => markdown('# Doc\n\nbefore\n\n<audio src="tone.wav" controls></audio>\n\nafter\n'),
};

/** The script the desktop app runs in every frame, on a Linux without the plugins. */
const guardScript = (() => {
  const rust = readFileSync(resolve("../../apps/desktop/src-tauri/src/media_guard.rs"), "utf8");
  const script = rust.match(/const MEDIA_OFF_SCRIPT: &str = r#"([^]*?)"#;/)?.[1];
  if (!script) throw new Error("media_guard.rs has no MEDIA_OFF_SCRIPT");
  return script;
})();
const appImageScript = (() => {
  const rust = readFileSync(resolve("../../apps/desktop/src-tauri/src/media_guard.rs"), "utf8");
  const script = rust.match(/const APPIMAGE_SCRIPT: &str =\s*"([^"]*)";/)?.[1];
  if (!script) throw new Error("media_guard.rs has no APPIMAGE_SCRIPT");
  return script;
})();
/** Tauri wraps the script in a function of its own, as this does. */
const runGuard = (frame: object) => new Function("window", guardScript)(frame);
const nativeAudio = window.Audio;
const turnMediaOff = () => runGuard(window);

const notes = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('article [role="note"]'), (el) => el.textContent);
const media = (root: HTMLElement) => root.querySelectorAll("article video, article audio").length;
const bodyText = (root: HTMLElement) =>
  Array.from(root.querySelectorAll("article p"), (el) => el.textContent?.trim()).filter(Boolean);

beforeEach(() => switchLocale("en"));
afterEach(() => {
  cleanup();
  delete window.__MARKDRAW_MEDIA_OFF__;
  delete window.__MARKDRAW_MEDIA_APPIMAGE__;
  window.Audio = nativeAudio;
  switchLocale("en");
});

describe("Preview: audio and video when the app turned media off", () => {
  for (const [name, convert] of Object.entries(documents)) {
    it(`${name}: media off shows one notice in its place`, async () => {
      turnMediaOff();
      const html = await convert();
      const { container } = render(() => <Preview {...defaults} html={html} />);
      await waitFor(() => expect(notes(container)).toEqual([EN]));
      expect(media(container)).toBe(0);
      const note = container.querySelector('article [role="note"]')!;
      const [before, after] = Array.from(container.querySelectorAll("article p"))
        .filter((p) => ["before", "after"].includes(p.textContent!.trim()));
      expect(before!.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(note.compareDocumentPosition(after!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it(`${name}: media on keeps the element and shows no notice`, async () => {
      const html = await convert();
      const { container } = render(() => <Preview {...defaults} html={html} />);
      await waitFor(() => expect(bodyText(container)).toContain("after"));
      expect(media(container)).toBe(1);
      expect(notes(container)).toEqual([]);
    });
  }

  it("a document opened after another one gets its notice too", async () => {
    turnMediaOff();
    const [html, setHtml] = createSignal("<p>first</p>");
    const { container } = render(() => <Preview {...defaults} html={html()} />);
    await waitFor(() => expect(bodyText(container)).toEqual(["first"]));
    expect(notes(container)).toEqual([]);
    // The host empties the preview while the next file loads.
    setHtml("");
    flush();
    setHtml(await documents["AsciiDoc video"]());
    await waitFor(() => expect(notes(container)).toEqual([EN]));
    expect(media(container)).toBe(0);
  });

  it("typing around the video keeps one notice", async () => {
    turnMediaOff();
    const source = (text: string) => markdown(`${text}\n\n<video src="clip.webm"></video>\n\nafter ${text}\n`);
    const [html, setHtml] = createSignal(await source("a"));
    const { container } = render(() => <Preview {...defaults} html={html()} />);
    for (const text of ["a", "ab", "abc"]) {
      setHtml(await source(text));
      await waitFor(() => expect(bodyText(container)).toContain(`after ${text}`));
      expect(notes(container)).toEqual([EN]);
      expect(media(container)).toBe(0);
    }
  });

  it("one notice for each media element, and one for media nested in another", async () => {
    turnMediaOff();
    const html = '<video src="a.webm"><audio src="b.wav"></audio></video><p>mid</p><audio src="c.wav"></audio>';
    const { container } = render(() => <Preview {...defaults} html={html} />);
    await waitFor(() => expect(notes(container)).toEqual([EN, EN]));
    expect(media(container)).toBe(0);
  });

  it("speaks the three languages and follows a language switch", async () => {
    turnMediaOff();
    const html = await documents["AsciiDoc video"]();
    const { container } = render(() => <Preview {...defaults} html={html} />);
    await waitFor(() => expect(notes(container)).toEqual([EN]));
    switchLocale("pt-BR");
    await waitFor(() => expect(notes(container)).toEqual([PT]));
    switchLocale("es");
    await waitFor(() => expect(notes(container)).toEqual([ES]));
  });

  it("a tab left in one language comes back in the new one", async () => {
    turnMediaOff();
    const withVideo = await documents["AsciiDoc video"]();
    const tabs = [{ id: "a", diskChange: null }, { id: "b", diskChange: null }] as never;
    const [state, setState] = createSignal({ id: "a", html: withVideo, version: 1 });
    const { container } = render(() => (
      <Preview
        {...defaults}
        html={state().html}
        currentTabId={state().id}
        tabActivationVersion={state().version}
        cacheTabs={tabs}
      />
    ));
    await waitFor(() => expect(notes(container)).toEqual([EN]));
    const article = container.querySelector("article");
    setState({ id: "b", html: "<p>other</p>", version: 2 });
    await waitFor(() => expect(bodyText(container)).toEqual(["other"]));
    switchLocale("pt-BR");
    flush();
    setState({ id: "a", html: withVideo, version: 3 });
    await waitFor(() => expect(notes(container)).toEqual([PT]));
    // The same article came back: this went through the parked copy.
    expect(container.querySelector("article")).toBe(article);
  });
});

describe("AppImage, which cannot use the plugins of the system", () => {
  const APPIMAGE = {
    en: "This audio or video cannot play: the AppImage version of Markdraw does not play media on this Linux.",
    "pt-BR": "Este áudio ou vídeo não pode ser reproduzido: a versão AppImage do Markdraw não reproduz mídia neste Linux.",
    es: "Este audio o vídeo no se puede reproducir: la versión AppImage de Markdraw no reproduce contenido multimedia en este Linux.",
  } as const;

  it("asks for no package, in the three languages and after a switch", async () => {
    turnMediaOff();
    new Function("window", appImageScript)(window);
    const { container } = render(() => <Preview {...defaults} html={'<p>a</p><video src="clip.webm"></video>'} />);
    await waitFor(() => expect(notes(container)).toEqual([APPIMAGE.en]));
    for (const locale of ["pt-BR", "es"] as const) {
      switchLocale(locale);
      flush();
      await waitFor(() => expect(notes(container)).toEqual([APPIMAGE[locale]]));
    }
  });
});

describe("Audio constructor when the app turned media off", () => {
  it("makes an audio element that a script can go on using", () => {
    turnMediaOff();
    const audio = new Audio("clip.wav");
    expect(audio.localName).toBe("audio");
    expect(audio.getAttribute("src")).toBe("clip.wav");
    expect(String(audio.src).endsWith("clip.wav")).toBe(true);
    // Its own methods: with media off, WebKit's element has none to inherit,
    // while the one of this DOM has them.
    expect(Object.keys(audio)).toEqual(expect.arrayContaining(["play", "pause", "load", "canPlayType"]));
    expect(audio.pause()).toBeUndefined();
    expect(audio.load()).toBeUndefined();
    expect(audio.canPlayType("audio/wav")).toBe("");
    document.body.append(audio);
    expect(audio.isConnected).toBe(true);
    audio.remove();
  });

  it("has no src when no URL was given", () => {
    turnMediaOff();
    expect(new Audio().hasAttribute("src")).toBe(false);
    expect(new Audio(undefined).hasAttribute("src")).toBe(false);
    expect(new Audio("").getAttribute("src")).toBe("");
  });

  it("play() rejects with NotSupportedError and does not throw", async () => {
    turnMediaOff();
    const playing = new Audio("clip.wav").play();
    expect(playing).toBeInstanceOf(Promise);
    const error = await playing.then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("NotSupportedError");
  });

  it("throws a TypeError without new, as the real one", () => {
    turnMediaOff();
    const call = window.Audio as unknown as (url: string) => unknown;
    expect(() => call("clip.wav")).toThrow(TypeError);
  });

  it("a frame inside the page gets the constructor and not the app's flag", () => {
    const frame: { top: object; Audio?: typeof Audio; __MARKDRAW_MEDIA_OFF__?: boolean } = { top: window };
    runGuard(frame);
    expect(new frame.Audio!("clip.wav").getAttribute("src")).toBe("clip.wav");
    expect("__MARKDRAW_MEDIA_OFF__" in frame).toBe(false);
    expect(window.__MARKDRAW_MEDIA_OFF__).toBeUndefined();
  });

  it("leaves elements made by createElement alone", () => {
    const own = () => Object.keys(document.createElement("audio")).filter((key) => ["play", "pause", "load", "canPlayType"].includes(key));
    const before = own();
    turnMediaOff();
    expect(own()).toEqual(before);
  });
});
