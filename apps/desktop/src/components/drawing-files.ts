// Every read and write of an open `.excalidraw` file goes through here
// (MRK-185). The changes of a drawing outlive its canvas: a tab switch, a
// rename and the exit of the app all remove the canvas while a change may still
// wait for the disk. Changes are kept per path, so each one is written once, in
// order, and to the name the file has at that moment.
//
// Nothing is written over what somebody else wrote (MRK-198): the file is read
// just before each write, and compared with the text the canvas was opened with
// or that the app wrote since. A change that would replace another text is held
// until the person chooses, or until the file has the old text again.
//
// A change stays here until it is on the disk, or the person gives it up by name:
// "Discard", "Quit", "Use the one on disk", or the delete of the file (MRK-199).
// The end of its canvas does not forget it.
//
// The page of the drawing tells only a part of the file (MRK-294). The rest comes
// from the text the file has at the moment of the write.
//
// While the assistant writes a file, the changes of the person wait here: they are
// saved if it fails, and dropped if it wrote (MRK-311). What acts on a file waits
// for the writes that are going on, up to a limit, and does nothing after it.
//
// With nothing unsaved, a canvas shows what somebody else writes in its file
// (MRK-249), once its page says that the person did nothing it has not told.
//
// A file can have a canvas in each pane (MRK-351). What one tells is joined with what the
// app has from the other (drawing-join.ts), and the other canvas follows the save. While
// a change is held or refused by the disk, both show that change.
//
// A link of the disk gives one file two names (MRK-363, MRK-374, MRK-433). The
// names are one file when the disk says so — `real` gives one real path, or the
// disk itself says two names are one file — and then they are one drawing: a
// write by one name joins with the text the other name wrote, a turn of the
// host covers every name, and the canvases of the other names follow a write.
// When the disk does not tell, or says two files, each name stays a file of its
// own, as with any other program. A join needs the last text this app wrote by
// another name, with the disk saying that name is this file, compared whole.
// A hard link is not followed: only a link the disk resolves through `real` or
// `sameFile` can join two names.
import { createSignal } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import type { FSEntry } from "@markdraw/core/types.ts";
import { nameRefusalOf } from "@markdraw/core/entry-name.ts";
import { sceneIntoFile } from "@markdraw/diagram/scene.ts";
import * as m from "@markdraw/i18n";
import { hasSameShapes, isRecord, isSameScene, joinDrawings, NEW_CANVAS, settingsOf } from "./drawing-join.ts";
import type { Scene } from "./excalidraw-frame.tsx";
import { readFileOnDisk, type FileOnDisk } from "../lib/file-on-disk.ts";
import { entryGoneText, isGoneError, NO_ANSWER, saveFailureReasonText } from "../lib/save-failure.ts";

const WRITE_DELAY_MS = 400;
const RETRY_DELAY_MS = 400;
/** Longer than the 80 ms the drawing page waits before it reports a change. */
const PAGE_DELAY_MS = 120;
const QUIT_LIMIT_MS = 2_000;
/** From a write that failed to the next try of the same change. */
const FAILED_RETRY_MS = 5_000;
/** A write that takes longer is not an ordinary one. */
const LATE_MS = 1_000;
/** How long an action on a file waits for a write of it. */
const ACTION_LIMIT_MS = 2_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether `work` ends in the time an action waits. */
async function endsInTime(work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ACTION_LIMIT_MS); });
  try {
    return await Promise.race([work.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The rename, move or delete did not happen: a write of the drawing at `path` did
 *  not end, and could still land, or another one that acts on `path` did not
 *  (`hasOther`). */
class DrawingBusyError extends Error {
  constructor(readonly path: string, readonly hasOther = false) {
    super(NO_ANSWER);
  }
}

export type DrawingContent = { scene: Scene } | { problem: string };

export { hasSameShapes, isRecord };

/** Some programs write an empty map as an empty list. */
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

/** The scene in the text of a `.excalidraw` file, or why it is not a drawing.
 *  A file with no text is a new, blank drawing. */
export function parseDrawing(text: string): DrawingContent {
  if (text.trim() === "") return { scene: { appState: {}, elements: [], files: {} } };
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    return { problem: messageOf(error) };
  }
  if (!isRecord(json)) return { problem: "the content is not a JSON object" };
  const { elements, type } = json;
  const appState = isEmptyList(json.appState) ? {} : json.appState;
  const files = isEmptyList(json.files) ? {} : json.files;
  // Excalidraw's own files may leave `elements` out, but then say their type.
  const list = elements == null && type === "excalidraw" ? [] : elements;
  // A null between the shapes holds nothing. A list of only nulls has no shapes.
  const shapes = Array.isArray(list) && list.some(isRecord) ? list.filter((shape) => shape !== null) : list;
  if (!Array.isArray(shapes) || !shapes.every(isRecord)) {
    return { problem: '"elements" is not a list of shapes' };
  }
  if (appState != null && !isRecord(appState)) return { problem: '"appState" is not an object' };
  if (files != null && !isRecord(files)) return { problem: '"files" is not an object' };
  return { scene: { appState: appState ?? {}, elements: shapes, files: files ?? {} } };
}

/** What canvases did not get, as JSON, by the code that is in its place. */
type Kept = Map<string, string>;
/** Of the drawings that are open. It stays as long as they are. */
const keptOpen = new Set<Kept>();
/** Of the ones closed last, oldest first: a shape can still be in the clipboard. */
const keptClosed: Kept[] = [];
/** How many characters the closed ones hold. The last one always stays. */
const KEPT_LIMIT = 10_000_000;
// No file can have a shape with the same code.
const KEPT_NAME = crypto.randomUUID();
let keptCount = 0;

const sizeOf = (kept: Kept) => [...kept].reduce((size, [code, json]) => size + code.length + json.length, 0);

/** The rest of a picture says when it was used, and can differ for the same one. */
const isSamePicture = (a: unknown, b: unknown) =>
  isRecord(a) && isRecord(b) && typeof a.dataURL === "string" ? a.dataURL === b.dataURL : JSON.stringify(a) === JSON.stringify(b);

/** Keeps from the canvas what it would load from an address (MRK-286): a picture
 *  that is not in the file itself, and a generated frame, which is a whole page.
 *  One for each canvas, since it can report an older scene late. A shape can be
 *  copied from one to another: its code tells what it is, whichever drawing it
 *  came from. */
export function createDrawingGuard() {
  let files: Record<string, unknown> = {};
  const kept: Kept = new Map();
  const codes = new Map<string, string>();
  keptOpen.add(kept);
  const isInTheFile = (picture: unknown) =>
    isRecord(picture) && typeof picture.dataURL === "string" && picture.dataURL.startsWith("data:image/");

  function keep(value: unknown): string {
    const json = JSON.stringify(value);
    // A drawing that is read again adds nothing.
    const code = codes.get(json) ?? `${KEPT_NAME}-${keptCount++}`;
    codes.set(json, code);
    kept.set(code, json);
    return code;
  }

  /** What is behind a code, also of another drawing: from then on it is of this
   *  one too, and stays when the other is closed. */
  function find(code: unknown): unknown {
    if (typeof code !== "string" || !code.startsWith(KEPT_NAME)) return undefined;
    const json = kept.get(code) ?? [...keptOpen, ...keptClosed].find((other) => other.has(code))?.get(code);
    if (json === undefined) return undefined;
    kept.set(code, json);
    return JSON.parse(json);
  }

  return {
    /** The scene for the canvas, and whether something was kept from it. */
    take(scene: Scene): { scene: Scene; kept: boolean } {
      const pictures = Object.entries(scene.files ?? {});
      files = Object.fromEntries(pictures.filter(([, picture]) => !isInTheFile(picture)));
      let hasKept = Object.keys(files).length > 0;
      const elements = scene.elements?.map((shape) => {
        if (!isRecord(shape)) return shape;
        const { customData, fileId } = shape;
        let next = shape;
        // Two drawings can have two pictures with one id.
        if (typeof fileId === "string" && Object.hasOwn(files, fileId)) {
          next = { ...next, fileId: keep({ id: fileId, picture: files[fileId] }) };
        }
        if (isRecord(customData) && customData.generationData != null) {
          hasKept = true;
          const code = keep({ frame: customData.generationData });
          // The canvas shows an error in the frame, and keeps these fields.
          next = { ...next, customData: { ...customData, generationData: { status: "error", code, message: "—" } } };
        }
        return next;
      });
      if (!hasKept) return { scene, kept: false };
      return { scene: { ...scene, elements, files: Object.fromEntries(pictures.filter(([id]) => !(id in files))) }, kept: true };
    },
    /** The scene for the file: what the canvas has, with what was kept from it. */
    giveBack(scene: Scene): Scene {
      const all: Record<string, unknown> = { ...scene.files, ...files };
      const elements = scene.elements?.map((shape) => {
        if (!isRecord(shape)) return shape;
        const { customData, fileId } = shape;
        let next = shape;
        const image = find(fileId);
        if (isRecord(image) && typeof image.id === "string") {
          // The id is of another picture here: this one keeps the code as its id.
          if (!Object.hasOwn(all, image.id)) all[image.id] = image.picture;
          const taken = !isSamePicture(all[image.id], image.picture);
          const id = taken ? String(fileId) : image.id;
          if (taken) all[id] = isRecord(image.picture) ? { ...image.picture, id } : image.picture;
          next = { ...next, fileId: id };
        }
        const frame = isRecord(customData) && isRecord(customData.generationData) ? find(customData.generationData.code) : undefined;
        if (isRecord(frame) && "frame" in frame) {
          next = { ...next, customData: { ...(customData as object), generationData: frame.frame } };
        }
        return next;
      });
      return { ...scene, ...(elements ? { elements } : {}), files: all };
    },
    /** The canvas is gone. */
    close(): void {
      if (!keptOpen.delete(kept) || kept.size === 0) return;
      keptClosed.push(kept);
      let size = keptClosed.reduce((sum, one) => sum + sizeOf(one), 0);
      while (keptClosed.length > 1 && size > KEPT_LIMIT) size -= sizeOf(keptClosed.shift()!);
    },
  };
}

/** Do two texts hold the same drawing? Another program may only change the
 *  spaces or the line ends of the JSON. */
function isSameDrawing(a: string, b: string): boolean {
  if (a === b) return true;
  const plain = (text: string) => JSON.stringify(JSON.parse(text.replace(/^\uFEFF/, "")));
  try {
    return plain(a) === plain(b);
  } catch {
    return false;
  }
}

/** How the names of the marks start. No file can have a picture with one. */
const MARK = `scene-${crypto.randomUUID()}-`;

/** Names of marks in turn: the page never forgets a picture, and lists the ones that left. */
const MARKS = 8;

/** Tells which scene of the app a report of the page is of. The page takes some time to
 *  show a scene, and what it tells until then is of the board before it. The mark is a
 *  picture that no shape uses: the page takes the pictures together with the shapes, and
 *  tells the ones of its last scene in each report. One for each canvas. */
export function createSceneMarks<Board = undefined>() {
  let scenes = 0;
  /** The last scenes, the oldest first. */
  let given: { mark: string; board?: Board }[] = [];
  /** The mark of the last scene, until a report has it. */
  let awaited: string | undefined;
  let told: { settings: string; marks: string; shapes: readonly unknown[] } | undefined;
  return {
    /** The scene for the page, where it becomes `board`. */
    give(scene: Scene, board?: Board): Scene {
      awaited = `${MARK}${scenes % MARKS}`;
      scenes += 1;
      given = [...given.slice(1 - MARKS), { mark: awaited, board }];
      return { ...scene, files: { ...scene.files, [awaited]: { id: awaited, mimeType: "image/png", dataURL: "data:image/png;base64," } } };
    },
    /** The report without the marks, and what it is of: the "last" scene, or a `board`
     *  before it. "repeat": of that board, and the page told all of it already. */
    read(report: Scene): { scene: Scene; of: "last" | "older" | "repeat"; board?: Board } {
      const pictures = Object.entries(report.files ?? {});
      const found = pictures.filter(([id]) => id.startsWith(MARK)).map(([id]) => id);
      const scene = found.length === 0 ? report : { ...report, files: Object.fromEntries(pictures.filter(([id]) => !found.includes(id))) };
      const before = told;
      const settings = JSON.stringify({ ...NEW_CANVAS, ...settingsOf(report.appState) });
      told = { settings, marks: found.join(), shapes: report.elements ?? [] };
      // A page that had a mark and has none now changed all its pictures by itself: the
      // person opened a file on it, or the assistant drew a whole new diagram.
      const isOwn = found.length === 0 && before?.marks !== "";
      if (awaited === undefined || found.includes(awaited) || isOwn) {
        awaited = undefined;
        return { scene, of: "last", board: given.at(-1)?.board };
      }
      const isRepeat = before?.marks === told.marks && before.settings === settings && hasSameShapes(before.shapes, told.shapes);
      const board = (given.findLast(({ mark }) => found.includes(mark)) ?? given.at(-2) ?? given.at(-1))?.board;
      return { scene, of: isRepeat ? "repeat" : "older", board };
    },
  };
}

/** What the person has in hand on the canvas, by the names of Excalidraw: a pointer
 *  that is down, a shape or a line that is not finished, a text that is being typed. */
function isInHand(appState: object | undefined): boolean {
  const { cursorButton, editingTextElement, multiElement, newElement } = (appState ?? {}) as Record<string, unknown>;
  return cursorButton === "down" || Boolean(editingTextElement || multiElement || newElement);
}

/** Whether the page of a drawing told everything that the person did. It tells a change
 *  up to 80 ms after it, and what it sends comes in order: with the same shapes before
 *  and after a longer wait, the app has them all. `sceneOf` asks the page for them. */
export async function hasToldAll(sceneOf: () => Promise<{ appState?: object; elements?: readonly unknown[] } | null>): Promise<boolean> {
  const before = await sceneOf();
  if (!before || isInHand(before.appState)) return false;
  await delay(PAGE_DELAY_MS);
  const now = await sceneOf();
  return now !== null && !isInHand(now.appState) && hasSameShapes(before.elements ?? [], now.elements ?? []);
}

/** The canvas of a file, for what somebody else wrote in it. */
export interface DrawingCanvas {
  /** Whether the page told everything the person did: "busy" when it did not, or when
   *  the person is in the middle of something. "none": no drawing is on the screen. */
  ask: () => Promise<"settled" | "busy" | "none">;
  /** Shows `scene` in place of what the canvas has. The view stays. */
  follow: (scene: Scene) => void;
}

/** What a canvas shows since the app gave it a scene. */
export interface DrawingBoard {
  /** The text of the file when the canvas got it, or the last one the app wrote over
   *  that. A save by itself only replaces this one. */
  seen?: string;
  /** The last scene that the canvas got or told: what it does next is compared with it. */
  told?: string;
  /** The text of the file that the canvas shows. Another canvas can have written since. */
  shown?: string;
}

/** The file behind one canvas. It follows the file when it is renamed. */
export interface DrawingFile {
  /** The text of the file, or the change that is still on its way to it. */
  read: () => Promise<string>;
  /** What the last text for the canvas made of it. */
  board: () => DrawingBoard;
  /** Writes `scene`, the text of a drawing with only what the canvas told, after a
   *  short delay, together with what the other canvas told. With nothing unsaved, a scene
   *  that was saved already is no change. `over`: the board it was drawn over, when the
   *  canvas got another text since. It never replaces that text by itself. */
  change: (scene: string, over?: DrawingBoard) => void;
  /** Whether the host is writing the file: a change waits for the end of that. */
  isTaken: () => boolean;
  /** Forgets a change that was not written yet. One that the disk refused stays
   *  in memory, but is not written by itself. While the file is taken, every change
   *  stays: `takeOver` says what becomes of it. */
  discard: () => void;
  /** The canvas is gone: writes what is pending at once. What the disk refuses
   *  waits here, and is tried again. */
  close: () => void;
}

interface Change {
  path: string;
  /** What the canvas told. */
  scene: string;
  /** The last text of the file that is a drawing: what the canvas did not tell
   *  comes from it. */
  base?: string;
  /** `scene` in `base`, once somebody asked for it. */
  content?: string;
  /** Place of `scene` among all the changes: a higher one is newer. */
  order: number;
  /** `scene` was not handed to the disk yet. */
  dirty: boolean;
  failed: boolean;
  /** The board it came from: `seen` is the text it was drawn over. */
  over: DrawingBoard;
  /** What each board had told before its part of this change, for when it is dropped. */
  before: Map<DrawingBoard, string | undefined>;
  /** The file has the text of somebody else, and the person has not chosen. */
  held: boolean;
  /** The person chose this change: it is written over whatever the file has. */
  chosen: boolean;
  /** What the disk said to the last write that failed. */
  failure?: string;
  /** Nobody was told about that failure yet. */
  untold?: boolean;
  /** The last failure that the host was told about. */
  told?: string;
  /** The write that runs is the next try by itself: it says nothing twice. */
  retrying?: boolean;
  /** The person asked for the next write: it makes the file again if somebody
   *  deleted it. After a write that failed, only another gesture does. */
  makes: boolean;
  /** It did not reach the disk as an ordinary change does: refused, held, or its
   *  write takes long. Its tabs must stay (unsaved-back.ts). */
  late: boolean;
  /** The person accepted to lose this change, and the app may still end: nothing
   *  writes it by itself. A new stroke, or `resume`, ends that. */
  refused?: boolean;
  /** A page that ended had it. */
  cameBack: boolean;
  /** It came back, and the person neither changed nor saved it since: nothing
   *  writes it by itself, and nothing forgets it. */
  waits: boolean;
  /** What was handed to the disk without a good answer: the file may have it, or
   *  only its start. */
  tried: string[];
  /** The next write: of a new stroke, or the next try after one that failed. */
  timer?: ReturnType<typeof setTimeout>;
  writing?: Promise<void>;
  onError: (path: string, message: string) => void;
}

interface OpenDrawing {
  path: string;
  /** What the canvas got last. */
  board: DrawingBoard;
  /** Also the ones before it: a report of the page can still be of one. */
  boards: DrawingBoard[];
  /** Reads the file into the canvas again. */
  reload: () => void;
  canvas?: DrawingCanvas;
  /** How many times the watcher named the file. */
  events: number;
  /** `follow` is at work, and sees the events that come meanwhile. */
  following: boolean;
}

/** One name of a file or folder that a rename, a move or a delete takes away. Each
 *  open folder that has the file can give it another one. */
export interface LeavingName {
  from: string;
  /** Null when the file is being deleted. */
  to: string | null;
}

/** A name of a rename, move or delete that is running. */
interface Relocation extends LeavingName {
  done: Promise<void>;
}

/** The host is writing a file, in place of the canvases. */
interface Takeover {
  path: string;
  /** The names of the file: `path`, the one it has until a move to `path` ends, and
   *  every other live name that the disk says is of this file. Until the disk
   *  answers, `names` also holds every live name that may be of this file: a
   *  write under such a name waits for the answer, and then only for this turn
   *  when the answer says it is this file. */
  names: string[];
  /** What the canvases of each name showed when the host asked for the file,
   *  and what they saved since (`landed` adds). A canvas can read another
   *  text while the host waits: the one who asked did not know it, and
   *  `compare` uses only this snapshot, for the names that stay. */
  known: Map<string, string[]>;
  done: Promise<void>;
  /** Resolves when `names` has been pruned to the names that are of this file. */
  identityDone: Promise<void>;
  /** Whether `names` has been pruned yet. */
  namesSettled: boolean;
  /** The changes `look` gave the host, with what they were then: only those,
   *  unchanged, are dropped when the host writes. A stroke drawn after `look`
   *  is saved after, joined with what the host wrote. */
  included?: Map<Change, { order: number; scene: string }>;
}

/** What the host does with a file that it took over. */
export interface HostTakeover {
  ready: Promise<boolean>;
  /** `read` gives the text of the file, or null when there is none that can be read.
   *  Resolves to the text to start from, with the change of the person, or to why the
   *  host must not write; "silent" when the disk did not answer in time. */
  look: (read: () => Promise<string | null>, replaces: boolean) => Promise<{ text: string | null; isMissing: boolean } | "silent" | "held" | "unseen">;
  end: (result: { wrote: boolean; tried?: string }) => void;
}

const isWithin = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

export function createDrawingFiles(disk: {
  read: (path: string) => Promise<string>;
  write: (path: string, content: string) => Promise<unknown>;
  /** The text to write: `scene`, with what `base` has besides it. Without this,
   *  a change is the whole text. */
  into?: (base: string, scene: string) => string;
  /** Where the file really is, also when it is gone; null when nobody can tell. */
  real?: (path: string) => Promise<string | null>;
  /** Names that differ only by capitals are one file: Windows and macOS. */
  caseInsensitive?: boolean;
  /** Do the two real paths name one file on this disk, whatever their capitals? */
  sameFile?: (a: string, b: string) => Promise<boolean>;
}) {
  const changes = new Map<string, Change>();
  const open = new Set<OpenDrawing>();
  const relocations = new Set<Relocation>();
  const takeovers = new Set<Takeover>();
  /** The writes that the disk did not answer yet, also of changes that were given up. */
  const running = new Set<{ path: string; done: Promise<void> }>();
  /** Who read a text and is about to write over it, with that text: null when there was
   *  no file. */
  interface Writer { path: string; raw: string | null; done: Promise<void>; finish: () => void }
  const writers = new Map<object, Writer>();
  /** For each read that `takeText` waits for, the ones that ended meanwhile. */
  const reads = new Set<Writer[]>();
  /** What the host tried to write in a file, without a good answer: the file may
   *  have it, or only its start. */
  const hostTried = new Map<string, string>();
  /** What the host wrote last in a file: a canvas that does not show it yet is not
   *  behind somebody else. */
  const hostWrote = new Map<string, string>();
  /** The last text this app put on the disk, one for each name, newest last,
   *  at most 8 names in all. A text found in a file is joined only when it is
   *  the last text of another name of the same file (see `joinWithDisk`).
   *  They stay when a name is closed, and go when no drawing is open and
   *  nothing waits. */
  const WRITTEN_LIMIT = 8;
  const writtenByApp = new Map<string, string>();
  /** Whether two names are of two files, as the disk last said. Kept only for
   *  answers the disk gave (a real path, or `sameFile`); forgotten on any
   *  rename or move, and when a name is closed, because a link can change. */
  const identityCache = new Map<string, boolean>();
  const identityKey = (a: string, b: string) => [a, b].sort().join("\0");
  function forgetIdentities(path: string) {
    for (const key of [...identityCache.keys()]) {
      if (key.split("\0").includes(path)) identityCache.delete(key);
    }
  }
  /** Forget answers about any name under `from` (and, after a move, `to`). */
  function forgetIdentitiesUnder(from: string, to: string | null) {
    for (const key of [...identityCache.keys()]) {
      const [a, b] = key.split("\0");
      if (isWithin(a!, from) || isWithin(b!, from) || (to !== null && (isWithin(a!, to) || isWithin(b!, to)))) identityCache.delete(key);
    }
  }
  function rememberWritten(path: string, content: string) {
    writtenByApp.delete(path);
    writtenByApp.set(path, content);
    while (writtenByApp.size > WRITTEN_LIMIT) {
      const oldest = writtenByApp.keys().next().value;
      if (oldest === undefined) break;
      writtenByApp.delete(oldest);
    }
  }
  /** Forget written texts when no drawing is open and nothing waits. */
  function maybeForgetWritten() {
    if (open.size === 0 && changes.size === 0 && running.size === 0 && takeovers.size === 0) writtenByApp.clear();
  }
  /** Every path that is live: a canvas, a change, or a write on its way. */
  function livePaths(): string[] {
    const paths = new Set<string>();
    for (const file of open) paths.add(file.path);
    for (const path of changes.keys()) paths.add(path);
    for (const { path } of running) paths.add(path);
    for (const takeover of takeovers) paths.add(takeover.path);
    return [...paths];
  }
  let lastOrder = 0;
  /** Questions that are open, or about to be: see `silence`. */
  let quiet = 0;
  let telling = false;
  /** Writes that reached the disk. */
  let landings = 0;
  /** The files that have what was drawn in this page. */
  const drawnHere = new Set<string>();
  // `held` changes outside of any computation; this tells the readers.
  const [version, setVersion] = createSignal(0);
  const publish = () => queueMicrotask(() => setVersion((value) => value + 1));

  const isCurrent = (change: Change) => changes.get(change.path) === change;
  // The new name waits too: a change under it may be older than the one that is
  // still under the old name, or newer.
  const relocationOf = (path: string) =>
    [...relocations].find(({ from, to }) => isWithin(path, from) || (to !== null && isWithin(path, to)));

  const takeoverOf = (path: string) => [...takeovers].find((takeover) => takeover.names.includes(path));

  /** Ends with the last write of the files that `matches` accepts. */
  async function writesEnd(matches: (path: string) => boolean): Promise<void> {
    for (;;) {
      const write = [...running].find(({ path }) => matches(path));
      if (!write) return;
      await write.done;
      running.delete(write);
    }
  }

  async function handToDisk(path: string, content: string): Promise<void> {
    const work = disk.write(path, content);
    const write = { path, done: work.then(() => {}, () => {}) };
    running.add(write);
    try {
      await work;
      rememberWritten(path, content);
    } finally {
      running.delete(write);
    }
  }

  /** A text holding only the shapes both texts have, taken from `b`. A shape that
   *  only one text has is new there, not erased by the other one. The rest of the file
   *  is the one of `a`, the older text: what is not the same in `b` changed since then. */
  function commonBase(a: string, b: string): string | undefined {
    const one = parseDrawing(a);
    const two = parseDrawing(b);
    if (!("scene" in one) || !("scene" in two)) return undefined;
    const ids = new Set((one.scene.elements ?? []).map((shape) => (isRecord(shape) ? shape.id : undefined)));
    const elements = (two.scene.elements ?? []).filter((shape) => isRecord(shape) && ids.has(shape.id));
    return JSON.stringify({ type: "excalidraw", elements, appState: one.scene.appState, files: one.scene.files });
  }

  /** Whether two names are of two files, and whether the disk said so. When
   *  the disk does not tell, a link most often goes to a folder, and the file
   *  has the same name in both: that guess is not definitive, and a turn does
   *  not claim the other name on it. */
  async function areTwoFilesChecked(a: string, b: string): Promise<{ two: boolean; definitive: boolean }> {
    if (a === b) return { two: false, definitive: true };
    const key = identityKey(a, b);
    const cached = identityCache.get(key);
    if (cached !== undefined) return { two: cached, definitive: true };
    let real: (string | null)[] = [];
    const ask = async (path: string) => await disk.real?.(path).catch(() => null) ?? null;
    await endsInTime(Promise.all([ask(a), ask(b)]).then((found) => { real = found; }));
    const isTold = real.length === 2 && !real.includes(null);
    const [one, two] = isTold ? real : [a, b].map((path) => path.slice(path.lastIndexOf("/") + 1));
    // On a case-sensitive disk (Linux) names that differ only by capitals are
    // two files; on Windows and macOS they are one.
    const apart = disk.caseInsensitive ? one!.toLowerCase() !== two!.toLowerCase() : one !== two;
    // On Linux, an exFAT or SMB folder has one file behind such a pair: ask the disk,
    // and there only. What it does not answer keeps the two files of today.
    if (!apart || !isTold || !disk.sameFile || one!.toLowerCase() !== two!.toLowerCase()) {
      // Only an answer the disk gave is kept: without `real`, the names alone
      // say nothing about a link.
      if (isTold) identityCache.set(key, apart);
      return { two: apart, definitive: isTold };
    }
    let oneFile = false;
    let answered = false;
    let errored = false;
    await endsInTime(disk.sameFile(one!, two!).then((found) => { oneFile = found; answered = true; }, () => { errored = true; }));
    // An error is an answer that these are two files, kept while the names
    // are open; a timeout keeps nothing, and asks again.
    if (answered || errored) identityCache.set(key, !oneFile);
    return { two: !oneFile, definitive: answered || errored };
  }

  async function areTwoFiles(a: string, b: string): Promise<boolean> {
    return (await areTwoFilesChecked(a, b)).two;
  }

  /** Starts pruning `takeover.names` to the names the disk says are of the
   *  file, keeping the relocation counterpart without asking. Resolves in the
   *  time of one question to the disk. */
  function resolveNames(takeover: Takeover, always: readonly string[]): Promise<void> {
    const candidates = takeover.names.filter((name) => name !== takeover.path && !always.includes(name));
    const before = new Set(takeover.names);
    // Asked again for each turn: a link can lead to another file by now, and the
    // host drops the changes of every name of its file.
    forgetIdentities(takeover.path);
    return (async () => {
      const kept = await Promise.all(candidates.map(async (name) => {
        const { two, definitive } = await areTwoFilesChecked(takeover.path, name);
        return [name, definitive && !two] as const;
      }));
      takeover.names = [takeover.path, ...always, ...kept.filter(([, isOne]) => isOne).map(([name]) => name)];
      takeover.namesSettled = true;
      // A name let go is of another file: what waited for it is done. Give
      // its change back, and let its canvases look again.
      for (const name of before) {
        if (takeover.names.includes(name)) continue;
        if (changes.has(name)) handBack(name);
        for (const file of canvasesOf(name)) void follow(file);
      }
    })();
  }

  /** `read` gives the text of `path`, and `writer` is about to write over it. While
   *  another one is about to write over the same text of the same file by another name, it
   *  waits and reads again. The one who waits has no text of its own, so two never wait
   *  for each other. `leaveText` ends it. */
  async function takeText<T>(writer: object, path: string, read: () => Promise<T>, rawOf: (found: T) => string | null | undefined): Promise<T> {
    leaveText(writer);
    /** The names of other files. */
    const others = new Set([path]);
    for (;;) {
      // The answer of the disk can be of before the write of one that ended meanwhile.
      const ended: Writer[] = [];
      reads.add(ended);
      const found = await read().finally(() => reads.delete(ended));
      const raw = rawOf(found);
      if (raw === undefined) return found;
      const other = [...ended, ...writers.values()].find((one) => !others.has(one.path) && one.raw === raw);
      if (!other) {
        let finish = () => {};
        const done = new Promise<void>((resolve) => { finish = resolve; });
        writers.set(writer, { path, raw, done, finish });
        return found;
      }
      if (await areTwoFiles(path, other.path)) others.add(other.path);
      else await other.done;
    }
  }

  function leaveText(writer: object) {
    const own = writers.get(writer);
    if (!own) return;
    writers.delete(writer);
    for (const ended of reads) ended.push(own);
    own.finish();
  }

  function forget(change: Change) {
    clearTimeout(change.timer);
    if (!isCurrent(change)) return;
    changes.delete(change.path);
    publish();
    maybeForgetWritten();
  }

  /** Forgets a change that did not reach the file: told again, it is one again. */
  function drop(change: Change) {
    for (const [board, told] of change.before) board.told = told;
    forget(change);
  }

  const canvasesOf = (path: string) => [...open].filter((file) => file.path === path);

  /** The canvas of `file` gets `text`, over a file that has `seen`. */
  function setBoard(file: OpenDrawing, text: string, seen: string | undefined) {
    file.board = { seen, told: text, shown: text };
    file.boards = [...file.boards.slice(1 - MARKS), file.board];
  }

  /** A change that waits for the person or for the disk is on both canvases of the file.
   *  One alone stays as it is. */
  function share(path: string) {
    const files = canvasesOf(path);
    if (files.length > 1) for (const file of files) void follow(file);
  }

  /** The whole text that a change writes. */
  function contentOf(change: Change): string {
    const { base, scene } = change;
    return change.content ??= base === undefined || !disk.into ? scene : disk.into(base, scene);
  }

  function setBase(change: Change, base: string | undefined) {
    if (base === change.base) return;
    change.base = base;
    change.content = undefined;
  }

  /** Tells the host about the failures that nobody heard of, one at a time: its
   *  message is a question like the others, and holds the next one. */
  function tell(): void {
    if (quiet > 0 || telling) return;
    const change = [...changes.values()].find(({ failed, untold }) => failed && untold);
    if (!change) return;
    change.untold = false;
    change.told = change.failure;
    telling = true;
    change.onError(change.path, change.failure ?? "");
    queueMicrotask(() => {
      telling = false;
      tell();
    });
  }

  /** When a write would be held because the file has the last text this app
   *  wrote by another name of the same file, join the change with that text,
   *  from the text the change was drawn over, and write the joined one. The
   *  name must be another one, the disk must say it is of this file, and the
   *  text is compared whole. Only the newest text of the file counts, by any
   *  of its names: an older one was put back by another program (a checkout),
   *  and what it does not have was not erased by a person here. A copy of one
   *  drawing over another is not this file. A text of another program stays a
   *  question, and so does one that the disk does not tell about. */
  async function joinWithDisk(change: Change, found: FileOnDisk): Promise<boolean> {
    if ("error" in found || change.over.seen === undefined) return false;
    for (const [name, text] of [...writtenByApp].reverse()) {
      const { two, definitive } = await areTwoFilesChecked(change.path, name);
      if (definitive && two) continue;
      if (!definitive || name === change.path || text !== found.raw) return false;
      const joined = joinDrawings(change.over.seen, change.scene, found.raw);
      change.scene = joined.scene;
      // `verdictOf` may already have cached the unjoined content.
      change.content = undefined;
      setBase(change, found.raw);
      return true;
    }
    return false;
  }

  /** What to do with a change when the file has `found`. */
  function verdictOf(change: Change, found: FileOnDisk): "write" | "same" | "hold" {
    // Deleted by somebody else: `write` tells whether the file is made again.
    if ("error" in found) return found.missing ? "write" : "hold";
    if (isSameDrawing(found.raw, contentOf(change))) return "same";
    const { seen } = change.over;
    // Never undefined in the app: a canvas reports no change before its read.
    const ours = seen === undefined || isSameDrawing(found.raw, seen)
      || change.tried.some((text) => text.startsWith(found.raw))
      || hostTried.get(change.path)?.startsWith(found.raw);
    return ours ? "write" : "hold";
  }

  /** Also takes what the change has to keep from the file. A blank or broken text
   *  has nothing to keep: it can be a write that was cut.
   *  A read that was refused says nothing about the text of the file. */
  async function readDisk(change: Change): Promise<FileOnDisk> {
    const found = await readFileOnDisk(change.path, disk.read);
    if ("error" in found && !found.missing && !found.notText) throw found.error;
    learn(change, "raw" in found ? found.raw : null);
    return found;
  }

  /** `readDisk`, for a change that is written next. */
  const takeDisk = (change: Change): Promise<FileOnDisk> => takeText(change, change.path, () => readDisk(change), (found) =>
    "raw" in found ? found.raw : found.missing ? null : undefined);

  /** The file of `change` has `raw`, or no text. */
  function learn(change: Change, raw: string | null) {
    // Only what is there now can still be ours: the same text may come back later
    // from somebody else.
    if (raw === null || !hostTried.get(change.path)?.startsWith(raw)) hostTried.delete(change.path);
    change.tried = raw !== null && change.tried.some((text) => text.startsWith(raw)) ? [raw] : [];
    if (raw !== null && raw !== change.base && raw.trim() !== "" && "scene" in parseDrawing(raw)) setBase(change, raw);
  }

  function setLate(change: Change) {
    if (change.late) return;
    change.late = true;
    publish();
  }

  function hold(change: Change) {
    change.late = true;
    change.dirty = false;
    change.failed = false;
    change.held = true;
    publish();
    share(change.path);
  }

  /** The canvases of the other names of a file follow a write, as the
   *  second canvas of one name does. Only names the disk says are of the
   *  file: `follow` itself leaves a canvas with a change of its own. */
  async function followSiblings(path: string): Promise<void> {
    const seen = new Set<string>();
    for (const file of [...open]) {
      if (file.path === path || seen.has(file.path)) continue;
      seen.add(file.path);
      if (!(await areTwoFiles(path, file.path))) void follow(file);
    }
  }

  /** The file has `content` now, with `scene`, for every canvas that knew the text it replaced;
   *  for all of them when the person chose it. */
  function landed(change: Change, content: string, scene: string) {
    landings += 1;
    drawnHere.add(change.path);
    hostTried.delete(change.path);
    hostWrote.delete(change.path);
    for (const { known, names } of takeovers) {
      if (names.includes(change.path)) {
        const list = known.get(change.path) ?? [];
        list.push(content);
        known.set(change.path, list);
      }
    }
    const before = change.over.seen;
    for (const file of canvasesOf(change.path)) {
      for (const board of file.boards) if (change.chosen || before === undefined || board.seen === before) board.seen = content;
    }
    change.over.seen = content;
    for (const file of canvasesOf(change.path)) {
      if (isSameScene(file.board.told, scene)) file.board.shown = content;
      // The next save shows it, with what is new by now.
      else if (!change.dirty) void follow(file);
    }
    change.tried = [];
    change.failed = false;
    change.chosen = false;
    if (change.held) publish();
    change.held = false;
    void followSiblings(change.path);
  }

  async function write(change: Change) {
    for (let retries = 1; ; retries -= 1) {
      let { order } = change;
      let sent: Change["before"] = new Map();
      try {
        if (change.chosen) {
          // Written whatever the file has, also when it cannot be read.
          await takeDisk(change).catch(() => {});
          if (!isCurrent(change)) return;
          if (!change.dirty) {
            change.chosen = false;
            return;
          }
          // The host took the file during the read: as below.
          if (takeoverOf(change.path)) return;
        } else {
          const found = await takeDisk(change);
          // Dropped by the host during the read, or accepted as lost. The end of a
          // takeover (`handBack`) writes what waits.
          if (!isCurrent(change) || !change.dirty || change.refused || takeoverOf(change.path)) return;
          if ("error" in found && found.missing && !change.makes) {
            // The strokes stay, and are tried again: the file may come back.
            change.dirty = false;
            change.failed = true;
            return tryLater(change);
          }
          const verdict = verdictOf(change, found);
          if (verdict === "hold") {
            // Another name of the same file wrote this text: join with it.
            if (!(await joinWithDisk(change, found))) return hold(change);
          } else if (verdict === "same") {
            change.dirty = false;
            landed(change, contentOf(change), change.scene);
            return forget(change);
          }
        }
        const content = contentOf(change);
        const { scene } = change;
        ({ order, before: sent } = change);
        change.before = new Map();
        change.dirty = false;
        change.tried.push(content);
        await handToDisk(change.path, content);
        landed(change, content, scene);
        if (!change.dirty) forget(change);
        return;
      } catch (error) {
        change.before = new Map([...change.before, ...sent]);
        setLate(change);
        // `resume` tries again.
        if (change.refused) {
          change.dirty = true;
          return;
        }
        // Retry once: the common cause on Windows is a short lock (antivirus or
        // OneDrive scanning a new file). Then tell the host.
        if (retries > 0) {
          change.dirty = true;
          await delay(RETRY_DELAY_MS);
          if (!isCurrent(change) || !change.dirty) return;
          continue;
        }
        if (!isCurrent(change)) return;
        // Of a stroke made meanwhile.
        change.dirty = change.order !== order;
        change.makes = change.dirty;
        // The notice is there already, and stays.
        if (change.held && !change.chosen) return;
        change.chosen = false;
        change.failed = true;
        const message = messageOf(error);
        change.failure = message;
        console.error(`[excalidraw] failed to save ${change.path}: ${message}`);
        tryLater(change);
        share(change.path);
        if (!change.retrying || change.told !== message) change.untold = true;
        tell();
        return;
      }
    }
  }

  /** Writes `change` now, after the write that is already running. One write at
   *  a time per file: an older one can never land after a newer one. */
  async function writeNow(change: Change): Promise<void> {
    while (change.writing) await change.writing;
    if (!change.dirty || !isCurrent(change)) return;
    clearTimeout(change.timer);
    const late = setTimeout(() => setLate(change), LATE_MS);
    change.writing = write(change).finally(() => {
      clearTimeout(late);
      leaveText(change);
      change.writing = undefined;
    });
    await change.writing;
  }

  /** Ends when nobody else acts on the file: no rename, move or delete, and no write
   *  of the host. A turn whose names are not settled yet is waited for only
   *  until the disk answers which names are of the file: a name that is of
   *  another file is let go then, and a name of this file waits for the turn. */
  async function released(change: Change): Promise<void> {
    for (;;) {
      const relocation = relocationOf(change.path);
      if (relocation) {
        await relocation.done;
        continue;
      }
      const takeover = takeoverOf(change.path);
      if (!takeover) return;
      if (!takeover.namesSettled) {
        await takeover.identityDone;
        continue;
      }
      await takeover.done;
    }
  }

  /** Like `writeNow`, but a file on its way to another name is written there, and
   *  one that the host writes is written after it. */
  async function save(change: Change): Promise<void> {
    await released(change);
    await writeNow(change);
  }

  /** Also a change that the disk refused, or that was held: the file may have
   *  changed since. */
  function saveAgain(change: Change): Promise<void> {
    change.waits = false;
    if (change.failed || change.held) change.dirty = true;
    return save(change);
  }

  function tryLater(change: Change): void {
    clearTimeout(change.timer);
    change.timer = setTimeout(() => void retry(change), FAILED_RETRY_MS);
  }

  async function retry(change: Change): Promise<void> {
    change.retrying = true;
    await saveAgain(change);
    change.retrying = false;
  }

  /** Holds a change that waits, if the file has the text of somebody else. It
   *  writes nothing: our own writes bring us here too, and the person may be
   *  drawing. One that came back also learns that the file has it, or has again the
   *  text it was drawn over. */
  async function check(change: Change): Promise<void> {
    await released(change);
    while (change.writing) await change.writing;
    if (!isCurrent(change)) return;
    change.writing = readDisk(change).then((found) => {
      if (!isCurrent(change)) return;
      const verdict = verdictOf(change, found);
      if (verdict === "hold") return hold(change);
      if (!change.waits) return;
      if (verdict === "same") return forget(change);
      if (!change.held) return;
      change.held = false;
      change.failed = true;
      publish();
    }, () => {}).finally(() => { change.writing = undefined; });
    await change.writing;
  }

  /** The watcher saw changes in the files that `matches` accepts. */
  function changedOnDisk(matches: (path: string) => boolean): void {
    const looks = new Map<string, Promise<void>>();
    for (const change of changes.values()) {
      if (matches(change.path)) looks.set(change.path, change.held && !change.waits ? saveAgain(change) : check(change));
    }
    for (const file of open) {
      // A change that was being written can be over after the look.
      if (matches(file.path)) void Promise.resolve(looks.get(file.path)).then(() => follow(file));
    }
    // A watcher names the file by one spelling: the canvases of the other
    // names of the same file follow it too.
    const named = [...changes.keys(), ...[...open].map((file) => file.path)].filter(matches);
    if (named.length > 0) {
      void (async () => {
        for (const file of [...open]) {
          if (matches(file.path)) continue;
          for (const name of named) {
            if (!(await areTwoFiles(name, file.path))) {
              void follow(file);
              break;
            }
          }
        }
      })();
    }
  }

  /** Whether `text`, of a canvas, is not `raw`, which the file has. */
  const isBehind = (text: string | undefined, raw: string) => text !== undefined && !isSameDrawing(text, raw);

  /** What a canvas told last can also differ: the other one had its way with the shape. */
  const isBoardBehind = ({ board: { shown, told } }: OpenDrawing, raw: string) =>
    isBehind(shown, raw) || (told !== undefined && !isSameScene(told, raw));

  /** Shows in a canvas what somebody else, or the other canvas, wrote in its file. */
  async function follow(file: OpenDrawing): Promise<void> {
    file.events += 1;
    if (file.following) return;
    file.following = true;
    try {
      for (;;) {
        const { events } = file;
        const isBusy = await followOnce(file);
        if (!open.has(file) || (!isBusy && file.events === events)) return;
        if (isBusy) await delay(RETRY_DELAY_MS);
      }
    } finally {
      file.following = false;
    }
  }

  /** Resolves to true when the canvas cannot take the text of the file yet. */
  async function followOnce(file: OpenDrawing): Promise<boolean> {
    const { canvas, events, path } = file;
    if (!canvas) return false;
    const waiting = changes.get(path);
    if (waiting && isStuck(waiting) && canvasesOf(path).length > 1) return followChange(file, canvas, waiting);
    const landing = landings;
    let found = await readFileOnDisk(path, disk.read);
    if ("error" in found && !found.missing && !found.notText) {
      // As in `write`: a short lock.
      await delay(RETRY_DELAY_MS);
      found = await readFileOnDisk(path, disk.read);
    }
    // A blank file can be a write that is not over.
    if ("error" in found || found.raw.trim() === "") return false;
    const { raw } = found;
    const content = parseDrawing(raw);
    if ("problem" in content || !isBoardBehind(file, raw)) return false;
    // The host tells the canvases about what it wrote.
    if (hostWrote.get(path) === raw) return false;
    const answer = await canvas.ask();
    // What becomes of a change of the person is not decided here.
    if (!open.has(file) || changes.has(file.path) || answer === "none") return false;
    if (answer === "busy") return true;
    // Another text can be there by now: `follow` looks again.
    if (file.events !== events) return false;
    if (landings !== landing || takeoverOf(file.path)) return true;
    hostWrote.delete(path);
    setBoard(file, raw, raw);
    canvas.follow(content.scene);
    return false;
  }

  /** It waits for the person, or for a disk that refused it. */
  const isStuck = ({ failed, held, waits }: Change) => (failed || held) && !waits;

  /** `followOnce`, for a change that is not in the file: this canvas may not have all of it. */
  async function followChange(file: OpenDrawing, canvas: DrawingCanvas, change: Change): Promise<boolean> {
    if (file.board.told === undefined || isSameScene(file.board.told, change.scene)) return false;
    const { order } = change;
    const answer = await canvas.ask();
    if (!open.has(file) || answer === "none") return false;
    // `follow` looks again: at the file, or at the change of this moment.
    if (answer === "busy" || !isCurrent(change) || change.order !== order || !isStuck(change) || takeoverOf(file.path)) return true;
    const text = contentOf(change);
    const content = parseDrawing(text);
    if ("problem" in content) return false;
    setBoard(file, text, change.over.seen);
    canvas.follow(content.scene);
    return false;
  }

  /** Whether the change of a file waits for the choice of the person. */
  const isHeld = (path: string): boolean => (version(), changes.get(path)?.held ?? false);

  /** `content` also has what the file has now; `scene` is only what the person drew. */
  const heldChanges = (): { path: string; content: string; scene: string }[] =>
    [...changes.values()].filter(({ held }) => held).map((change) => ({ path: change.path, content: contentOf(change), scene: change.scene }));

  /** "Keep mine": writes the drawing over whatever the file has now. */
  async function keep(path: string): Promise<void> {
    const change = changes.get(path);
    if (!change?.held) return;
    await released(change);
    while (change.writing) await change.writing;
    if (!isCurrent(change) || !change.held) return;
    change.chosen = true;
    change.refused = false;
    change.waits = false;
    change.dirty = true;
    await writeNow(change);
  }

  /** "Use the one on disk": shows the file in every canvas and drops the change,
   *  if `ask` answers yes. Returns why the file cannot be shown; the change stays
   *  then. */
  async function useDisk(path: string, ask: () => Promise<boolean>): Promise<string | null> {
    const change = changes.get(path);
    if (!change?.held) return null;
    const problem = async () => {
      const content = await disk.read(change.path).then(parseDrawing, (error: unknown) => ({ problem: messageOf(error) }));
      return "problem" in content ? content.problem : null;
    };
    const before = await problem();
    if (before !== null) return before;
    if (!(await ask())) return null;
    // Nothing writes it by itself from now on, also when the assistant gives the file back.
    change.refused = true;
    await released(change);
    // The file can change while the question is open.
    const after = await problem();
    while (change.writing) await change.writing;
    if (!isCurrent(change) || !change.held) return null;
    if (after !== null) {
      change.refused = false;
      return after;
    }
    drop(change);
    for (const file of canvasesOf(change.path)) file.reload();
    return null;
  }

  /** The host has the file, which has `raw` now, and is about to write it: whether that
   *  would replace the text of somebody else. By the rule of a save, when the person
   *  has a change: "held" then, and they choose. Without a change, only a host that
   *  `replaces` the drawing loses a text that a canvas does not show, or did not when
   *  the host asked: "unseen", and the canvases read it, so a second call goes on. */
  async function compare(takeover: Takeover, raw: string, replaces: boolean): Promise<"ours" | "held" | "unseen"> {
    for (const name of takeover.names) if (hostWrote.get(name) !== raw) hostWrote.delete(name);
    const found = takeover.names.map((name) => changes.get(name)).filter((change): change is Change => change !== undefined);
    if (found.length > 0) {
      let held = false;
      for (const change of found) {
        learn(change, raw);
        if (!change.chosen && verdictOf(change, { raw, text: raw }) === "hold") {
          // Another name wrote this text: join as in a save, in place of
          // the answer "held" (E9).
          if (!(await joinWithDisk(change, { raw, text: raw }))) {
            hold(change);
            held = true;
          }
        }
        // The file has the old text again: if the host fails, the change is saved.
        if (change.held) change.dirty = true;
      }
      return held ? "held" : "ours";
    }
    if (!replaces || takeover.names.some((name) => hostWrote.has(name) || hostTried.get(name)?.startsWith(raw))) return "ours";
    const behind = takeover.names.flatMap((name) => canvasesOf(name)).filter(({ board }) => isBehind(board.seen, raw));
    for (const file of behind) file.reload();
    // Only what the canvases showed when the turn was asked, and what they
    // saved since: a text read in between is not known to the host.
    const known = takeover.names.flatMap((name) => takeover.known.get(name) ?? []);
    const isNew = known.length > 0 && !known.some((text) => isSameDrawing(text, raw));
    return isNew || behind.length > 0 ? "unseen" : "ours";
  }

  /** The unsaved text of every name of a turn, joined when more than one
   *  name has a change. Starts from the text the file has, joins each change
   *  over it, and puts the result into that text, so what the file has
   *  besides what the pages told (MRK-294) is kept. */
  function unsavedOf(takeover: Takeover, raw: string | null): string | undefined {
    const found = takeover.names.map((name) => changes.get(name)).filter((change): change is Change => change !== undefined);
    if (found.length === 0) return undefined;
    if (found.length === 1) return contentOf(found[0]!);
    let text = raw ?? found[0]!.over.seen ?? contentOf(found[0]!);
    for (const change of found) {
      text = joinDrawings(change.over.seen ?? text, change.scene, text).scene;
    }
    return raw !== null && disk.into ? disk.into(raw, text) : text;
  }

  const isUntried = ({ dirty, failed, held, tried, waits, writing }: Change) =>
    dirty && !failed && !held && !waits && !writing && tried.length === 0;

  const isSameText = (a: string | undefined, b: string | undefined) => a === b || (a !== undefined && b !== undefined && isSameDrawing(a, b));

  /** What the file gets when a canvas tells `scene`, drawn on `over`, and `change` waits:
   *  with what the other canvas did, and the board whose text it may replace. Null when
   *  the canvas told nothing that the app does not have. */
  function join(change: Change | undefined, scene: string, over: DrawingBoard): { scene: string; over: DrawingBoard } | null {
    const { seen, shown, told } = over;
    if (change && !isSameText(change.over.seen, seen)) {
      // `scene` is on the text of somebody else, and the change is not. It takes the place
      // of the change only with all of it: the page told its last stroke again.
      const before = change.over.seen;
      const all = before === undefined ? { scene, isLossy: false } : joinDrawings(before, change.scene, scene);
      if (!all.isLossy && isSameScene(all.scene, scene)) return { scene, over };
      if (told === undefined) return { scene, over };
      return isSameScene(told, scene) ? null : { scene: joinDrawings(told, scene, change.scene).scene, over: change.over };
    }
    const theirs = change ? change.scene : seen;
    const isAlone = !change && shown === seen;
    if (isAlone || told === undefined || theirs === undefined || isSameScene(told, theirs)) return { scene, over };
    return isSameScene(told, scene) ? null : { scene: joinDrawings(told, scene, theirs).scene, over };
  }

  function openFile(path: string, onError: Change["onError"], reload: () => void = () => {}, canvas?: DrawingCanvas): DrawingFile {
    const board: DrawingBoard = {};
    const file: OpenDrawing = { path, reload, canvas, board, boards: [board], events: 0, following: false };
    open.add(file);
    return {
      board: () => file.board,
      async read() {
        // A rename that carries a change writes it when it ends; until then the
        // new name still has the old drawing.
        const carrier = [...relocations].find(({ from, to }) =>
          to !== null && isWithin(file.path, to) && changes.has(from + file.path.slice(to.length)));
        await carrier?.done;
        for (;;) {
          const change = changes.get(file.path);
          if (change) {
            const content = contentOf(change);
            setBoard(file, content, change.over.seen);
            return content;
          }
          const landing = landings;
          const text = await disk.read(file.path);
          // Another canvas wrote meanwhile: this may be the text from before.
          if (landing !== landings) continue;
          setBoard(file, text, text);
          return text;
        }
      },
      change(scene, over = file.board) {
        if (!open.has(file)) return;
        let change = changes.get(file.path);
        const joined = join(change, scene, over);
        if (!joined) return;
        const { scene: next, over: from } = joined;
        // The page tells a stroke again up to 1 s after a load. Compared with what was
        // saved, not with what was told: the host may have dropped the first one.
        if (!change && over.seen !== undefined && (disk.into?.(over.seen, next) ?? next) === over.seen) {
          over.told = scene;
          // The other canvas had its way with a shape: this one shows it too.
          if (next !== scene) void follow(file);
          return;
        }
        // Undone before any write of it: nothing is left to save, or to ask about.
        if (change && from === over && isUntried(change) && isSameScene(next, over.seen)) {
          forget(change);
          over.told = scene;
          for (const other of canvasesOf(file.path)) void follow(other);
          return;
        }
        const order = ++lastOrder;
        if (!change) {
          change = {
            path: file.path, scene: next, order, dirty: true, failed: false, over, before: new Map(), held: false, chosen: false, makes: true, late: false, cameBack: false, waits: false, tried: [], onError,
          };
          changes.set(file.path, change);
        }
        if (!change.before.has(over)) change.before.set(over, over.told);
        over.told = scene;
        Object.assign(change, { scene: next, content: undefined, order, dirty: true, makes: true, refused: false, waits: false, over: from, onError });
        // While it is held, the text to keep is the one of somebody else.
        if (!change.held) setBase(change, from.seen);
        clearTimeout(change.timer);
        publish();
        const pending = change;
        change.timer = setTimeout(() => void save(pending), WRITE_DELAY_MS);
      },
      // Only the host's own name, or a name the disk has settled: a "maybe"
      // says nothing about another file yet.
      isTaken: () => [...takeovers].some((takeover) => takeover.path === file.path || (takeover.namesSettled && takeover.names.includes(file.path))),
      discard() {
        const change = changes.get(file.path);
        if (!change || [...takeovers].some((takeover) => takeover.path === file.path || (takeover.namesSettled && takeover.names.includes(file.path)))) return;
        clearTimeout(change.timer);
        if (change.failed || change.held) change.dirty = false;
        else drop(change);
      },
      close() {
        if (!open.delete(file)) return;
        const change = changes.get(file.path);
        if (change && !change.waits) void saveAgain(change);
        // The answers about this name go, also with a change on its way: the
        // write re-asks the disk. What was written stays, for the other name.
        forgetIdentities(file.path);
        maybeForgetWritten();
      },
    };
  }

  /** Ends with a rename, move or delete that is running on one of `names`; undefined
   *  when there is none. Rejects when that one does not end in time. */
  function othersEnd(names: readonly LeavingName[]): Promise<void> | undefined {
    const isShared = (path: string | null) => path !== null && names.some(({ from, to }) =>
      [from, to].some((name) => name !== null && (isWithin(path, name) || isWithin(name, path))));
    const other = [...relocations].find(({ from, to }) => isShared(from) || isShared(to));
    return other && endsInTime(other.done).then((ended) => {
      if (!ended) throw new DrawingBusyError(names[0]!.from, true);
    });
  }

  /**
   * Runs `action`, which renames, moves or deletes one file or folder. `names` are
   * all the names it has. They are taken together, or none is: two actions on one
   * file never hold a name each and wait for the other. What is pending is written
   * before it, and a change made while it runs, by any of the names, goes to the new
   * one. After a delete nothing is written.
   * `action` must not ask the disk about anything else, nor call this again.
   * Rejects without running `action` when a write, or another action on the file,
   * does not end in time: it could still land, under a name that the file has no more.
   */
  async function relocate<T>(names: readonly LeavingName[], action: () => Promise<T>): Promise<T> {
    for (let others = othersEnd(names); others; others = othersEnd(names)) await others;
    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const own = names.map((name): Relocation => ({ ...name, done }));
    for (const relocation of own) relocations.add(relocation);
    const nameOf = (path: string) => names.find(({ from }) => isWithin(path, from));
    const affected = () => [...changes.values()].filter(({ path }) => nameOf(path));
    const isTouched = (path: string) => nameOf(path) !== undefined || names.some(({ to }) => to !== null && isWithin(path, to));
    // Only the ones from before: a later one waits for this relocation.
    const taken = [...takeovers].filter(({ names }) => names.some((name) => isTouched(name)));
    const written = async () => {
      // A turn not settled yet waits only until the disk answers which names
      // are of its file; a name of another file is let go.
      await Promise.all(taken.map((takeover) => takeover.identityDone));
      await Promise.all(taken.filter((takeover) => takeover.names.some((name) => isTouched(name))).map(({ done }) => done));
      await Promise.all(affected().map(writeNow));
      await writesEnd(isTouched);
    };
    try {
      if (!(await endsInTime(written()))) {
        // One that only waits for the person is not the one that holds this up.
        const saving = affected().filter(({ writing }) => writing);
        const busy = [...running, ...taken.filter((takeover) => takeovers.has(takeover)), ...saving, ...affected()];
        throw new DrawingBusyError(busy.find(({ path }) => isTouched(path))?.path ?? names[0]!.from);
      }
      const result = await action();
      for (const change of affected()) {
        forget(change);
        const { from, to } = nameOf(change.path)!;
        if (to === null) continue;
        change.path = to + change.path.slice(from.length);
        change.dirty = !change.waits;
        // Two canvases can change the file while it moves, one under each name.
        // The newer change stays, with what the older one has besides.
        const other = changes.get(change.path);
        const [older, newer] = other && other.order > change.order ? [change, other] : [other, change];
        // Each one can be over another text of the file, when it had two names.
        if (older?.over.seen !== undefined) {
          // The bases differ when one name saved a stroke after the other was
          // drawn: from the older base that stroke looks erased. Start only from
          // the shapes both bases have, so it counts as new.
          const base = newer.over.seen !== undefined && !isSameDrawing(older.over.seen, newer.over.seen)
            ? commonBase(older.over.seen, newer.over.seen) ?? older.over.seen
            : older.over.seen;
          newer.scene = joinDrawings(base, newer.scene, older.scene).scene;
          newer.content = undefined;
          newer.before = new Map([...newer.before, ...older.before]);
        }
        changes.set(change.path, newer);
      }
      for (const file of open) {
        const name = nameOf(file.path);
        if (!name) continue;
        if (name.to === null) open.delete(file);
        else file.path = name.to + file.path.slice(name.from.length);
      }
      // What was written under the old names, in the order it was written.
      const texts = [...writtenByApp];
      writtenByApp.clear();
      for (const [path, content] of texts) {
        const name = nameOf(path);
        if (!name) rememberWritten(path, content);
        else if (name.to !== null) rememberWritten(name.to + path.slice(name.from.length), content);
      }
      return result;
    } finally {
      for (const relocation of own) relocations.delete(relocation);
      for (const { from, to } of names) forgetIdentitiesUnder(from, to);
      const kept = [...changes.values()].filter(({ path }) => isTouched(path));
      for (const change of kept) void writeNow(change);
      finish();
    }
  }

  /** Writes every pending change, and waits for the ones being written, for at
   *  most `limitMs`. */
  async function saveAll(limitMs: number): Promise<void> {
    const work = async () => {
      if (open.size > 0) await delay(PAGE_DELAY_MS);
      await Promise.all([...changes.values()].filter(({ refused }) => !refused).map(saveAgain));
    };
    await Promise.race([work(), delay(limitMs)]);
  }

  // The exit of the app (quit.ts). It creates and ends each of these states.

  /** The host took the file over, and wrote nothing: what the person drew before and
   *  meanwhile is saved. What the disk refused is tried again. */
  function handBack(path: string): void {
    const change = changes.get(path);
    if (!change || change.waits) return;
    if (change.dirty) void save(change);
    else if (change.failed) tryLater(change);
  }

  /** The host is about to write the file. From now to `end`, no change is written
   *  over it, and none is forgotten. `ready` tells whether the writes from before
   *  ended in time: if not, one can still land, and the host must not write.
   *  `look` comes next, right before the host writes: see `compare`.
   *  `end` gets what became of it: `wrote` drops the changes, which the canvas does
   *  not show any more. `tried` is the text that the host handed to the disk. */
  function takeOver(path: string): HostTakeover {
    // Only the ones from before: a later one waits for this one.
    const move = relocationOf(path);
    const earlier = [...takeovers, move];
    const always = move?.to && isWithin(path, move.to) ? [move.from + path.slice(move.to.length)] : [];
    const names = [path, ...always, ...livePaths().filter((name) => name !== path && !always.includes(name))];
    const known = new Map<string, string[]>();
    for (const { path: name, board: { seen } } of open) {
      if (seen === undefined) continue;
      const list = known.get(name) ?? [];
      list.push(seen);
      known.set(name, list);
    }
    let finish = () => {};
    const takeover: Takeover = {
      path, names, known, done: new Promise((resolve) => { finish = resolve; }), identityDone: Promise.resolve(), namesSettled: false,
    };
    takeover.identityDone = resolveNames(takeover, always);
    const before = async () => {
      await takeover.identityDone;
      // Wait for the answer about the names first, then only for the earlier
      // turns of this file: a long turn on another file must not refuse this
      // one. `earlier` was taken before this turn was added.
      const earlierTurns = earlier.filter((other): other is Takeover => other !== undefined && "names" in other);
      await Promise.all(earlierTurns.map((other) => other.identityDone));
      const overlapping = earlier.filter((other) => other !== undefined && (other === move || ("names" in other && other.names.some((name) => takeover.names.includes(name)))));
      await Promise.all(overlapping.map((other) => other?.done));
      await writesEnd((other) => takeover.names.includes(other));
    };
    takeovers.add(takeover);
    return {
      ready: endsInTime(before()),
      async look(read, replaces) {
        await takeover.identityDone;
        let raw: string | null = null;
        const work = takeText(takeover, path, read, (text) => text).then((text) => {
          raw = text;
          // Too late: the host does not write.
          if (!takeovers.has(takeover)) leaveText(takeover);
        });
        if (!(await endsInTime(work))) return "silent";
        const found = raw === null ? "ours" : await compare(takeover, raw, replaces);
        if (found === "ours") {
          takeover.included = new Map(takeover.names.flatMap((name) => {
            const change = changes.get(name);
            return change ? [[change, { order: change.order, scene: change.scene }] as const] : [];
          }));
          return { text: unsavedOf(takeover, raw) ?? raw, isMissing: raw === null };
        }
        return found;
      },
      end({ wrote, tried }) {
        if (!takeovers.has(takeover)) return;
        // At once when the names are settled, as before. Only a turn ended
        // before the disk answered waits for that answer, so a change under
        // another file is never dropped as if it were this one.
        const apply = () => {
          if (!takeovers.delete(takeover)) return;
          leaveText(takeover);
          if (wrote) {
            // By this name only: to a change under another one it is the text of another name.
            if (tried !== undefined) rememberWritten(path, tried);
            for (const name of takeover.names) {
              if (tried !== undefined) hostWrote.set(name, tried);
              const change = changes.get(name);
              const seen = change ? takeover.included?.get(change) : undefined;
              if (!change || name === path || (seen && seen.order === change.order && seen.scene === change.scene)) {
                replaced(name);
              } else if (change) {
                // Drawn after `look`, so the host did not write it: save it
                // after, joined with what the host wrote.
                handBack(name);
              }
            }
            // The canvases of the other names follow the host's write.
            for (const name of takeover.names) {
              if (name === path) continue;
              hostWrote.delete(name);
              for (const file of canvasesOf(name)) void follow(file);
            }
          } else {
            if (tried !== undefined) for (const name of takeover.names) hostTried.set(name, tried);
            for (const name of takeover.names) handBack(name);
          }
          finish();
        };
        if (takeover.namesSettled) apply();
        else void takeover.identityDone.then(apply);
      },
    };
  }

  /** Takes the turn on a file, from now to `end`, for a host that writes it
   *  through its own path — the assistant editing the file's text (MRK-328).
   *  As long as an action on a file waits (`ACTION_LIMIT_MS`) it waits for
   *  the writes running before it — a generation of a diagram — and then
   *  holds: a generation that starts meanwhile waits for the turn to be given
   *  back, as does a change of the canvas. Resolves to nothing when a write
   *  that was running did not end in time and its text can still land over a
   *  newer one: then nothing may be written, and the turn was never taken.
   *  Unlike `takeOver` this turn composes nothing: what the canvases hold
   *  waits for it and is written after, as today. */
  async function holdQuiet(path: string): Promise<{ end: () => void } | undefined> {
    // Take the turn at once, with every live name as a maybe: writes under a
    // name that may be this file wait for the disk's answer, and only then
    // for the turns already running on this file. The earlier turns are
    // taken before this one is added, so two calls at once do not wait for
    // each other: each waits only for the ones that were there before it.
    const earlier = [...takeovers];
    let finish = () => {};
    const hold: Takeover = {
      path, names: [path, ...livePaths().filter((name) => name !== path)], known: new Map(),
      done: new Promise<void>((resolve) => { finish = resolve; }), identityDone: Promise.resolve(), namesSettled: false,
    };
    hold.identityDone = resolveNames(hold, []);
    takeovers.add(hold);
    await hold.identityDone;
    await Promise.all(earlier.map((other) => other.identityDone));
    const blockers = earlier.filter((other) => other.names.some((name) => hold.names.includes(name)));
    const end = () => {
      if (!takeovers.delete(hold)) return;
      // A write that was reading the file when the turn began gave up for it.
      for (const name of hold.names) handBack(name);
      finish();
    };
    if (blockers.length > 0 && !(await endsInTime(Promise.all(blockers.map((other) => other.done))))) {
      end();
      return undefined;
    }
    return { end };
  }

  /** Every change that is not on the disk: it waits, is being written, was refused
   *  by the disk or is held. `isNew` when no write of it was tried. */
  const unsavedChanges = () => [...changes.values()].map((change) => ({
    path: change.path, content: contentOf(change), scene: change.scene,
    isNew: change.dirty && !change.refused && !change.writing,
  }));

  /** Whether a file has a change that is not on the disk. */
  const isUnsaved = (path: string): boolean => changes.has(path);

  /** Saves a file for a close, which asks about what it could not save. It waits
   *  `limitMs` at most, and resolves to what went wrong. `isAnswer`: the person
   *  chose "Save and close", which also makes again a file that is gone. */
  async function trySave(path: string, limitMs: number, isAnswer: boolean): Promise<string | undefined> {
    let over = false;
    const save = async () => {
      // Again for a stroke made during the write.
      do await (isAnswer ? saveAsked(path) : saveOpen(path));
      while (!over && changes.get(path)?.dirty);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([save(), new Promise((resolve) => { timer = setTimeout(resolve, limitMs); })]);
    } finally {
      over = true;
      clearTimeout(timer);
    }
    const change = changes.get(path);
    if (!change) return undefined;
    // One that is still being written may have failed before.
    return change.failed && change.failure && !change.writing ? change.failure : NO_ANSWER;
  }

  /** A write that fails opens no message, which would take the place of a question,
   *  until the function it returns runs. That one tells what is still unsaved then,
   *  but for the files in `asked`: the question named them. */
  function silence(): (asked?: Iterable<string>) => void {
    quiet += 1;
    let over = false;
    return (asked = []) => {
      if (over) return;
      over = true;
      for (const path of asked) {
        const change = changes.get(path);
        if (change) change.untold = false;
      }
      quiet -= 1;
      tell();
    };
  }

  /** The person accepted to lose `scene`. A write that is running may still land. */
  function refuse(path: string, scene: string): void {
    const change = changes.get(path);
    if (change?.scene !== scene) return;
    clearTimeout(change.timer);
    change.refused = true;
    // `resume` writes it.
    if (change.failed) Object.assign(change, { failed: false, dirty: true });
  }

  /** The app stays: what was refused, by the person or by the disk, is saved after
   *  all, as soon as the disk takes it. */
  function resume(): void {
    for (const change of changes.values()) {
      if (!change.refused && !change.failed) continue;
      change.refused = false;
      void saveAgain(change);
    }
  }

  /** Writes the pending change of one file, if there is one, also when its last
   *  write failed. */
  async function saveOpen(path: string): Promise<void> {
    const change = changes.get(path);
    if (!change) return;
    change.refused = false;
    await saveAgain(change);
  }

  /** Like `saveOpen`, for a person who asks for this file: it is made again if it
   *  is gone. */
  async function saveAsked(path: string): Promise<void> {
    const change = changes.get(path);
    if (change) change.makes = true;
    await saveOpen(path);
  }

  /** `saveAsked`, for a caller that goes on after the limit. The write goes on too. */
  async function saveFile(path: string): Promise<void> {
    await endsInTime(saveAsked(path));
  }

  /** Another question took the place of the message about the failure of a file. */
  function tellAgain(path: string): void {
    const change = changes.get(path);
    if (!change?.failed) return;
    change.untold = true;
    // If the question names the file, the next try that fails tells it.
    change.told = undefined;
    tell();
  }

  /** The change of a file that is not on disk yet, if there is one. */
  const unsaved = (path: string): string | undefined => {
    const change = changes.get(path);
    return change && contentOf(change);
  };

  /** Every change that is not on disk yet: only what the person drew, and the text
   *  it was drawn over, which has the rest. `to` is the name that its file is
   *  getting: a tab can have it already. */
  const waiting = (): { path: string; to?: string; scene: string; seen: string; cameBack: boolean; late: boolean }[] =>
    (version(), [...changes.values()].map(({ path, scene, over, cameBack, late }) => {
      const moving = [...relocations].find(({ from, to }) => to !== null && isWithin(path, from));
      return { path, to: moving && moving.to + path.slice(moving.from.length), scene, seen: over.seen ?? "", cameBack, late };
    }));

  /** Something that the person drew in this page is in the file, or on its way. */
  const isDrawnHere = (path: string): boolean => changes.has(path) || drawnHere.has(path);

  /** A change of a page that ended is here again, also on the canvas that shows its
   *  file. The person is asked if the file has another text. */
  async function giveBack(path: string, scene: string, seen: string, onError: Change["onError"]): Promise<void> {
    if (changes.has(path)) return;
    const change: Change = {
      path, scene, order: ++lastOrder, dirty: false, failed: true, over: { seen }, before: new Map(), held: false, chosen: false, makes: false, late: true, cameBack: true, waits: true, tried: [], onError,
    };
    if ("scene" in parseDrawing(seen)) setBase(change, seen);
    changes.set(path, change);
    publish();
    for (const file of open) if (file.path === path) file.reload();
    await check(change);
  }

  /** The host replaced the file, or the person gave the change up: it is not
   *  written any more. */
  function replaced(path: string): void {
    const change = changes.get(path);
    if (change) drop(change);
    drawnHere.delete(path);
    hostTried.delete(path);
  }

  return {
    open: openFile, changedOnDisk, giveBack, handBack, heldChanges, isDrawnHere, isHeld, isUnsaved, keep, othersEnd, refuse, relocate,
    replaced, resume, saveAll, saveFile, silence, takeOver, tellAgain, trySave, holdQuiet, unsaved, unsavedChanges, useDisk, waiting,
  };
}

/** The files of the drawings open in this window. */
export const drawingFiles = createDrawingFiles({
  read: (path) => invoke<string>("read_file", { path }),
  write: (path, content) => invoke("write_file", { path, content }),
  into: (base, scene) => sceneIntoFile(base, JSON.parse(scene)),
  real: async (path) => {
    const found = await invoke<{ path: string; looked: boolean } | null | undefined>("reply_link_destination", { roots: [path], base: 0, links: [path], approved: [] });
    return found?.looked ? found.path : null;
  },
  sameFile: (a, b) => invoke<boolean>("are_one_file", { a, b }),
  caseInsensitive: typeof navigator !== "undefined" && (navigator.platform.startsWith("Win") || navigator.platform.startsWith("Mac")),
});

/** Ends the process with the last change of every drawing on disk. A write
 *  that hangs delays the exit by two seconds at most. */
export async function quitAfterSavingDrawings(exit: (code: number) => Promise<void>): Promise<void> {
  await drawingFiles.saveAll(QUIT_LIMIT_MS);
  await exit(0);
}

/** Tells the person that a write of the drawing at `path` did not end, so what they or
 *  the assistant asked for did not happen. */
export async function tellNoAnswer(path: string): Promise<void> {
  await tellNotDone(m.save_failed, path, m.save_failed_no_answer());
}

async function tellNotDone(title: (inputs: { name: string }) => string, path: string, description: string): Promise<void> {
  // Not at the top: Bun cannot load the components of the page, and its tests import
  // this module.
  const { showToast } = await import("@markdraw/ui/components/ui/toast.tsx");
  const name = path.slice(path.lastIndexOf("/") + 1);
  showToast({ title: title({ name }), description, variant: "error", duration: 8000 });
}

/** The rename, move and delete of the file tree. The person hears of each one that did
 *  not happen: another one can have taken the file first, from another open folder. */
export function withOpenDrawings(deps: {
  folder: {
    handleRename: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
    handleMove: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => Promise<void>;
    handleDelete: (entry: FSEntry, rootId: string) => Promise<void>;
  };
}) {
  const { folder } = deps;
  const reasonOf = (error: unknown, { name }: FSEntry): string | null => {
    if (error instanceof DrawingBusyError) return error.hasOther ? m.tree_still_busy() : m.save_failed_no_answer();
    if (isGoneError(error)) return entryGoneText(name);
    // What the app itself refuses, as a folder dropped on itself, is no news. The disk
    // refuses that one when the folder is dropped by another open folder.
    if (typeof error !== "string" || error === "cannot move a folder into itself") return null;
    if (nameRefusalOf(error, name).reason === "exists") return m.tree_exists_there({ name });
    return saveFailureReasonText(error, navigator.platform);
  };
  /** The tree says nothing when a move or a delete fails. The field of a rename does. */
  const telling = async (title: typeof m.tree_move_failed, entry: FSEntry, action: Promise<void>): Promise<void> => {
    try {
      await action;
    } catch (error) {
      const reason = reasonOf(error, entry);
      if (reason) await tellNotDone(title, entry.path, reason);
      throw error;
    }
  };
  return {
    rename: folder.handleRename,
    move: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId: string = rootId): Promise<void> =>
      telling(m.tree_move_failed, entry, folder.handleMove(entry, targetDirRel, rootId, targetRootId)),
    delete: (entry: FSEntry, rootId: string): Promise<void> => telling(m.tree_delete_failed, entry, folder.handleDelete(entry, rootId)),
  };
}
