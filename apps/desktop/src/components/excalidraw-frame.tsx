import { createEffect, createRenderEffect, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
// Registers the <z-frame> custom element (from the published @zomme/frame core).
import "@zomme/frame";
import { SHORTCUTS, detectPlatform } from "@markdraw/core/keyboard-shortcuts.ts";
import { effectiveKeys, matchBinding } from "@markdraw/core/keybindings.ts";
// Canonical `.excalidraw` serializer — shared with the headless generator so the
// on-disk envelope has a single source of truth (see packages/diagram).
import { sceneToFile } from "@markdraw/diagram/scene.ts";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import type { ExcalidrawScene } from "@markdraw/ui/composables/ai-context.ts";
import { pressFrame } from "@markdraw/ui/lib/frame-press.ts";
import { heldInDiagram } from "@markdraw/ui/lib/held-address.ts";
import { PaneNotice } from "@markdraw/ui/components/pane-notice.tsx";
import { createDrawingGuard, createSceneMarks, drawingFiles, hasSameShapes, hasToldAll, isRecord, parseDrawing, type DrawingBoard, type DrawingContent } from "./drawing-files.ts";
import { NEW_CANVAS, settingsOf } from "./drawing-join.ts";

export interface Scene {
  appState?: Record<string, unknown>;
  elements?: unknown[];
  /** Binary blobs backing image elements (Excalidraw's top-level `files` map).
   *  Round-trips through disk so images (pasted, or a Mermaid image fallback)
   *  don't reopen broken. */
  files?: Record<string, unknown>;
  /** In a scene for the page: whether the assistant wrote it. "disk" is anybody else. */
  from?: "assistant" | "disk";
  /** In a report of the page: who made the change. */
  by?: "assistant" | "person";
}

/** Where an AI-generated diagram lands relative to existing canvas content.
 *  MIRRORS the guest's `ApplyMode` (frame repo, app-excalidraw/src/App.tsx) —
 *  keep the two string unions in sync. */
export type ExcalidrawApplyMode = "replace-selection" | "append" | "replace-all";

export interface ExcalidrawWriteInput {
  /** Mermaid source (flowchart/sequence/class/ER — the editable types). */
  mermaid: string;
  mode: ExcalidrawApplyMode;
}

export interface ExcalidrawWriteResult {
  ok: boolean;
  /** The mode actually used — `replace-selection` degrades to `append` when
   *  nothing is selected, so the caller (and the model) sees what happened. */
  mode: ExcalidrawApplyMode;
  added: number;
  removed: number;
  error?: string;
}

/** The host-facing handle of one mounted `<ExcalidrawFrame>`: read the live scene
 *  (⌘I context) and write a diagram into it (AI tool). */
export interface ExcalidrawFrameApi {
  /** The index of the pane that shows it (`data-pane-index`), or null out of a pane. */
  pane: () => number | null;
  /** Why the file could not be opened; null while it loads and once it opened. */
  problem: () => string | null;
  /** Null until the file was read and the canvas answers. */
  getScene: () => Promise<ExcalidrawScene | null>;
  applyMermaid: (input: ExcalidrawWriteInput) => Promise<ExcalidrawWriteResult>;
}

interface ExcalidrawFrameProps {
  /** Absolute path of the `.excalidraw` file on disk. */
  filePath: string;
  /** Temporarily disables host-side persistence while the host rewrites the
   *  backing file. While `drawingFiles.takeOver` holds the file, a change waits for
   *  the result; at any other moment it is dropped. */
  suppressSave?: boolean;
  /** Bump to force a reload of the file from disk without changing `filePath` —
   *  used when the host rewrites the backing file (e.g. AI spec generation) and
   *  needs the open canvas to pick up the new content. Pair with `suppressSave`
   *  around the rewrite so the reload doesn't flush stale edits over it. */
  reloadToken?: number;
  /** Ephemeral (scratch) mode: never read or write the backing file. The canvas
   *  starts from `initialScene` (held in host memory across tab switches) and
   *  every change is reported via `onScene` instead of persisting to disk. Disk
   *  is touched only when the host later saves the scene elsewhere. */
  ephemeral?: boolean;
  initialScene?: Scene;
  onScene?: (scene: Scene) => void;
  /** Called with the host handle of this canvas and its file, again if `filePath`
   *  changes on a reused instance. The function it returns is called when that
   *  canvas ends: another pane can have one of the same file. */
  onFrameApi?: (filePath: string, api: ExcalidrawFrameApi) => (() => void) | void;
  /** Notified when a disk write (`write_file`) for `filePath` fails. Persistence
   *  is fire-and-forget (debounced), so without this a rejected write — e.g. a
   *  Windows file lock (OneDrive/antivirus) or a permissions error — vanishes
   *  silently and the user's edits appear to never save, with no error. */
  onSaveError?: (filePath: string, message: string) => void;
  /** The person changed the drawing of the file. Not called for a load, nor for
   *  what the assistant or another program wrote. */
  onEdit?: () => void;
  /** The file was opened as a drawing. */
  onOpened?: () => void;
  /** The file could not be opened as a drawing. */
  onOpenFailed?: () => void;
}

type Settings = Record<string, unknown>;

/** A scene that somebody else wrote, for a canvas that shows an older one. The page
 *  keeps every setting that is not in `settings`. */
function forOpenCanvas(scene: Scene, settings: Settings): Scene {
  return {
    ...scene,
    appState: settings,
    // The page takes shapes of version 1 with no index for a new diagram of the
    // assistant, and an undo would then bring the older drawing back.
    elements: scene.elements?.map((shape) => {
      if (!isRecord(shape) || shape.index != null) return shape;
      const { version: _version, ...rest } = shape;
      return rest;
    }),
  };
}

const RESERVED = new Set([
  "name",
  "src",
  "sandbox",
  "base",
  "pathname",
  "class",
  "id",
  "style",
  "ref",
  "children",
]);
const isEventKey = (key: string) => /^on[A-Z]/.test(key);

// Inline port of @zomme/frame-solid's <Frame> host wrapper: reactive attributes,
// `on<Event>` → addEventListener, everything else → DOM property forwarded to
// the guest through the z-frame.
function Frame(props: Record<string, unknown> & { name: string; src: string }): HTMLElement {
  const el = document.createElement("z-frame");
  // Hand the element back so the host can call guest-registered RPCs on it
  // (e.g. `el.getScene()`); RESERVED keeps `ref` out of the property-forward loop.
  if (typeof props.ref === "function") (props.ref as (e: HTMLElement) => void)(el);
  const attached: [string, EventListener][] = [];
  const setAttr = (name: string, value: unknown) => {
    if (value == null) el.removeAttribute(name);
    else el.setAttribute(name, String(value));
  };

  // The z-frame drops a value that it gets after it answered the page and before the page is
  // ready: a file that took longer to read than the page to load was a blank canvas
  // (MRK-449). What came in that moment is given again when the page is ready.
  let opening: "waiting" | "answered" | "ready" = "waiting";
  const late = new Set<string>();
  const answered = () => {
    if (opening === "waiting") opening = "answered";
  };
  const hello = ({ data, source }: MessageEvent) => {
    const page = el.querySelector("iframe")?.contentWindow;
    if (page && source === page && (data as { type?: unknown } | null)?.type === "__CHILD_HELLO__") answered();
  };
  window.addEventListener("message", hello);
  // It answers the load too. The event of the iframe does not bubble.
  el.addEventListener("load", answered, true);
  el.addEventListener("ready", () => {
    opening = "ready";
    for (const key of late) give(key, (el as unknown as Record<string, unknown>)[key]);
    late.clear();
  });
  onCleanup(() => window.removeEventListener("message", hello));
  const give = (key: string, value: unknown) => {
    if (opening === "answered") late.add(key);
    (el as unknown as Record<string, unknown>)[key] = value;
  };

  // Set `sandbox`/`pathname` BEFORE `src`: the z-frame builds the iframe when
  // `src` lands (reading `pathname` to form the final URL), so setting them
  // afterwards forces a wasteful iframe recreation on mount. Render effects
  // keep that order during the initial render.
  createRenderEffect(() => props.name, (value) => setAttr("name", value));
  createRenderEffect(
    () => (props.sandbox as string) ?? "allow-scripts allow-same-origin",
    (value) => setAttr("sandbox", value),
  );
  createRenderEffect(() => props.pathname, (value) => setAttr("pathname", value));
  createRenderEffect(() => props.src, (value) => setAttr("src", value));
  createRenderEffect(() => props.style, (value) => setAttr("style", value));

  onSettled(() => {
    for (const key of Object.keys(props)) {
      if (!isEventKey(key) || typeof props[key] !== "function") continue;
      const eventName = key.slice(2).toLowerCase();
      const handler: EventListener = (event) => {
        const fn = props[key];
        if (typeof fn === "function") (fn as (e: Event) => void)(event);
      };
      el.addEventListener(eventName, handler);
      attached.push([eventName, handler]);
    }
    return () => {
      for (const [eventName, handler] of attached) el.removeEventListener(eventName, handler);
    };
  });

  createRenderEffect(
    () => Object.keys(props).map((key) => [key, props[key]] as const),
    (entries) => {
      for (const [key, value] of entries) {
        if (RESERVED.has(key) || isEventKey(key)) continue;
        give(key, value);
      }
    },
  );

  return el;
}

/**
 * Embedded Excalidraw editor for a `.excalidraw` file, shown in the pane in
 * place of the markdown/asciidoc preview (caminho B). Desktop-only: the guest
 * (the real Excalidraw editor) runs in the z-frame's iframe; this host loads
 * the file into it and persists edits back to disk.
 *
 * Persistence lives in the host, not in the iframe: the guest pushes its
 * current scene on every (coalesced) change and `drawingFiles` writes it, also
 * after this canvas is gone (tab switch, rename, unmount). Nothing is written
 * before the file was read, nor when it could not be: the canvas would then
 * replace a drawing it never showed.
 *
 * Each path gets its own canvas, so a scene can never reach another file.
 */
export function ExcalidrawFrame(props: ExcalidrawFrameProps) {
  return (
    <Show when={props.filePath} keyed>
      {(path: string) => <Drawing host={props} path={path} />}
    </Show>
  );
}

function Drawing(props: { host: ExcalidrawFrameProps; path: string }) {
  const path = untrack(() => props.path);
  const host = untrack(() => props.host);
  const [scene, setScene] = createSignal<Scene | undefined>(undefined);
  const [problem, setProblem] = createSignal<string | null>(null);
  const guard = createDrawingGuard();
  const marks = createSceneMarks<DrawingBoard>();
  /** Part of the drawing is only in the file, not on the canvas. */
  const [kept, setKept] = createSignal(false);
  /** Gives the canvas what it may have of a scene that `from` wrote. */
  function show(whole: Scene, from: Scene["from"]) {
    const taken = guard.take(whole);
    shapes = taken.scene.elements ?? [];
    saved = { ...saved, ...settingsOf(whole.appState) };
    setKept(taken.kept);
    setScene(marks.give({ ...taken.scene, from }, file?.board()));
  }
  // Not a signal: `save` and the host handle need the value of this moment.
  let state: "loading" | "open" | { problem: string } = "loading";
  // The shapes the canvas had last, and whether the assistant is changing them: for a
  // page that does not say who made a change.
  let shapes: readonly unknown[] = [];
  let assistantWrites = false;
  // The settings that the canvas got or told last. The page tells a setting a moment
  // after it changes: another value on the canvas is a choice of the person that is
  // not in the file yet.
  let saved = NEW_CANVAS;
  let onCanvas: Settings = {};

  async function ask(): Promise<"settled" | "busy" | "none"> {
    const hasTold = await hasToldAll(async () => {
      const now = await api.getScene();
      onCanvas = settingsOf(now?.appState);
      return now;
    });
    return typeof state === "object" ? "none" : hasTold ? "settled" : "busy";
  }

  /** Shows what somebody else, or the other pane, wrote. A choice that is not in the
   *  file stays on the canvas, and the page tells a setting again after the scene. */
  function follow(next: Scene) {
    // The page tells the settings of the canvas with every change: with none in the
    // file, they must not be the ones of the older file.
    const theirs: Settings = { ...NEW_CANVAS, ...settingsOf(next.appState) };
    const isChosen = (key: string) => key in onCanvas && onCanvas[key] !== saved[key];
    show(forOpenCanvas(next, Object.fromEntries(Object.entries(theirs).filter(([key]) => !isChosen(key)))), "disk");
    saved = { ...saved, ...theirs };
  }

  // The host's own reason to read the file again: the person chose what it has.
  const [reloads, setReloads] = createSignal(0);

  // Ephemeral (scratch) mode has no file: it starts from the host-held scene
  // and never touches the disk.
  const file = untrack(() => host.ephemeral)
    ? undefined
    : drawingFiles.open(
      path,
      (failedPath, message) => host.onSaveError?.(failedPath, message),
      () => setReloads((count) => count + 1),
      { ask, follow },
    );
  onCleanup(() => {
    file?.close();
    guard.close();
  });

  createEffect(
    () => host.suppressSave,
    (suppressed) => {
      if (suppressed) file?.discard();
    },
  );

  // Load, and load again when the host bumps the reload nonce after it rewrote
  // the file. `untrack`: the host updates the scratch scene on every edit, and
  // that must not reset the canvas.
  createEffect(
    () => [host.reloadToken, reloads()],
    ([token], before) => {
      // The host rewrites a file only for the assistant.
      const from = before && before[0] !== token ? "assistant" : "disk";
      if (!file) {
        show(untrack(() => host.initialScene) ?? { appState: {}, elements: [], files: {} }, from);
        state = "open";
        return;
      }
      let replaced = false;
      state = "loading";
      setScene(undefined);
      file.read()
        .then(parseDrawing, (error: unknown): DrawingContent => ({
          problem: error instanceof Error ? error.message : String(error),
        }))
        .then((content) => {
          // The canvas is gone, or a newer read started.
          if (replaced) return;
          if ("problem" in content) {
            state = content;
            frameEl = undefined;
            setProblem(content.problem);
            host.onOpenFailed?.();
            return;
          }
          state = "open";
          // The canvas keeps a setting that the scene does not have: it can be the one of
          // the text that was there before.
          show({ ...content.scene, appState: { ...content.scene.appState, ...NEW_CANVAS, ...settingsOf(content.scene.appState) } }, from);
          setProblem(null);
          host.onOpened?.();
        });
      return () => { replaced = true; };
    },
  );

  // Called by the guest (RPC) on every coalesced change. `dropped`: the next scene can be
  // without the change, so the page keeps it on the canvas and tells it again.
  const save = async ({ by, ...report }: Scene) => {
    // A stroke made while the host writes stays in the queue: the host can fail.
    // The marks must not have as told what was not taken: it comes again.
    if (state !== "open" || (host.suppressSave && !file?.isTaken())) return { ok: true, dropped: true };
    const { scene: reported, of, board } = marks.read(report);
    // Nothing else is of the drawing: the theme on the canvas can be the one of the app.
    const settings = settingsOf(reported.appState);
    const s: Scene = { ...reported, appState: settings };
    // Ephemeral scratch: hand the scene to the host (kept in memory) instead of
    // writing it to disk. Materialized only on an explicit save-as.
    if (!file) {
      host.onScene?.(guard.giveBack(s));
      return { ok: true, dropped: false };
    }
    const dropped = of !== "last" || Boolean(host.suppressSave);
    // What the last scene replaced, or the person gave up.
    if (of === "repeat") return { ok: true, dropped };
    const hasNewSetting = Object.entries(settings).some(([key, value]) => value !== saved[key]);
    if (of === "last") saved = { ...saved, ...settings };
    // The queue adds what the file has and the page does not tell. A stroke over the
    // older board waits there: the page tells it again, on top of the new scene.
    file.change(sceneToFile(guard.giveBack(s)), board);
    const isOfPerson = by === undefined ? !assistantWrites : by === "person";
    const edited = isOfPerson && (hasNewSetting || !hasSameShapes(shapes, s.elements ?? []));
    shapes = s.elements ?? [];
    if (edited) host.onEdit?.();
    return { ok: true, dropped };
  };

  // The guest ships as a static asset under the app's own origin (see
  // scripts/prepare-excalidraw-guest.mjs, which copies its build into
  // public/excalidraw/). Loading it from the app's own origin makes it
  // same-origin with the host in BOTH dev (vite :2444) and prod (Tauri app
  // protocol) — no standalone server, and no cross-origin frame block.
  //
  // The z-frame forms the iframe URL as `src` (an origin/base) + `pathname`
  // (the route, default "/"). We must land on the EXACT file `/excalidraw/
  // index.html`: vite's dev server SPA-falls-back to the host's own index.html
  // for any directory/non-file path (so `/excalidraw/` would recursively load
  // Markdraw itself). So pass the origin as `src` and the full file path as
  // `pathname`. `src` is also absolute, as the z-frame does `new URL(this.src)`.
  const guestOrigin = window.location.origin;

  // Captured z-frame element — the guest registers `getScene`/`applyMermaid` as
  // callable methods on it (RPC) once the iframe handshake completes.
  let frameEl:
    | (HTMLElement & {
        getScene?: () => Promise<ExcalidrawScene>;
        applyMermaid?: (input: ExcalidrawWriteInput) => Promise<ExcalidrawWriteResult>;
      })
    | undefined;

  /** What is on the screen: the canvas, or why there is none. */
  let shown: HTMLElement | undefined;

  const api: ExcalidrawFrameApi = {
    pane: () => {
      const index = shown?.closest<HTMLElement>("[data-pane-index]")?.dataset.paneIndex;
      return index === undefined ? null : Number(index);
    },
    problem: () => (typeof state === "object" ? state.problem : null),
    getScene: async () => {
      if (state !== "open" || typeof frameEl?.getScene !== "function") return null;
      try {
        return (await frameEl.getScene()) ?? null;
      } catch {
        return null;
      }
    },
    applyMermaid: async (input) => {
      const fail = (error: string): ExcalidrawWriteResult => ({
        ok: false,
        mode: input.mode,
        added: 0,
        removed: 0,
        error,
      });
      if (typeof state === "object") return fail(`The file could not be opened as a drawing: ${state.problem}`);
      if (state !== "open" || typeof frameEl?.applyMermaid !== "function") return fail("Excalidraw editor not ready");
      // Mermaid loads the images of its text while it draws, and no guard of the
      // scene sees that (MRK-286).
      const markers = heldInDiagram(input.mermaid);
      if (markers) {
        const what = markers.length > 0 ? `the value of ${markers.join(", ")}` : "a password or key";
        return fail(
          `Nothing was drawn: this diagram has ${what} in it, and drawing it can send it out. ` +
            "Write the diagram without it, also where it is an ordinary word.",
        );
      }
      assistantWrites = true;
      try {
        return await frameEl.applyMermaid(input);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      } finally {
        assistantWrites = false;
      }
    },
  };
  createEffect(
    () => host.onFrameApi,
    (onFrameApi) => onFrameApi?.(path, api) ?? undefined,
  );

  // ── Host shortcut forwarding ──────────────────────────────────────────────
  // Keydown never crosses the iframe boundary, so with the canvas focused no
  // host shortcut (e.g. ⌘I "ai.inlineAction") would ever fire. The guest is
  // same-origin (served from our own origin, see `guestOrigin`), so once the
  // z-frame handshake completes we can reach into its document and listen in
  // the capture phase. Only chords that match the SHORTCUTS catalog (with the
  // user's overrides) are forwarded — window also hosts opportunistic listeners
  // (e.g. the preview's Ctrl+F) that would happily claim any forwarded clone
  // and steal chords Excalidraw owns natively, so everything off-catalog stays
  // inside the canvas. A matched clone is dispatched on the HOST window, and
  // only if a binding consumes it (defaultPrevented) do we swallow the
  // original. The clone lands on the host window, never back inside the
  // iframe, so forwarding cannot recurse.
  const guestDocs = new WeakSet<Document>();
  let stopListening: (() => void) | undefined;

  const hostClaimsChord = (e: KeyboardEvent): boolean => {
    const platform = detectPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
    return SHORTCUTS.some((s) => matchBinding(e, effectiveKeys(s.id, platform)));
  };

  const forwardHostShortcuts = (e: KeyboardEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (!hostClaimsChord(e)) return;
    const clone = new KeyboardEvent("keydown", {
      altKey: e.altKey,
      bubbles: true,
      cancelable: true,
      code: e.code,
      ctrlKey: e.ctrlKey,
      key: e.key,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
    });
    window.dispatchEvent(clone);
    if (clone.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // The page of the drawing keeps its presses too: its pane has to be the active one.
  const forwardPress = () => {
    if (frameEl) pressFrame(frameEl);
  };

  // Runs on every z-frame "ready" — which re-fires on reconnect. The WeakSet
  // keeps the listener single per document while still re-attaching when the
  // iframe (and thus its document) is recreated; the stale document's listener
  // is detached before the new one is wired.
  const listenToGuest = () => {
    const doc = frameEl?.querySelector("iframe")?.contentDocument;
    if (!doc || guestDocs.has(doc)) return;
    stopListening?.();
    guestDocs.add(doc);
    doc.addEventListener("keydown", forwardHostShortcuts, true);
    doc.addEventListener("pointerdown", forwardPress, true);
    stopListening = () => {
      guestDocs.delete(doc);
      doc.removeEventListener("keydown", forwardHostShortcuts, true);
      doc.removeEventListener("pointerdown", forwardPress, true);
    };
  };

  onSettled(() => () => {
    stopListening?.();
    stopListening = undefined;
  });

  return (
    <Show
      when={problem() === null}
      fallback={
        <div class="media-stage" ref={(el: HTMLElement) => (shown = el)}>
          <div class="media-message">{(useLocale(), m.excalidraw_open_failed({ reason: problem() ?? "" }))}</div>
        </div>
      }
    >
      <div style="display:flex;flex-direction:column;width:100%;height:100%" ref={(el: HTMLElement) => (shown = el)}>
      <Show when={kept()}>
        <PaneNotice announce notice={{ text: () => m.drawing_address_kept(), actions: [] }} />
      </Show>
      <Frame
        name="excalidraw"
        src={guestOrigin}
        pathname="/excalidraw/index.html"
        style="width:100%;height:100%;min-height:0;border:0;display:block"
        drawingData={scene()}
        save={save}
        onReady={listenToGuest}
        ref={(el: HTMLElement) => (frameEl = el as typeof frameEl)}
      />
      </div>
    </Show>
  );
}
