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
import { createSignal } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import type { FSEntry } from "@markdraw/core/types.ts";
import { sceneIntoFile } from "@markdraw/diagram/scene.ts";
import type { Scene } from "./excalidraw-frame.tsx";
import { readFileOnDisk, type FileOnDisk } from "../lib/file-on-disk.ts";
import { joinRelative } from "../lib/fs-paths.ts";
import { NO_ANSWER } from "../lib/save-failure.ts";

const WRITE_DELAY_MS = 400;
const RETRY_DELAY_MS = 400;
/** Longer than the 80 ms the drawing page waits before it reports a change. */
const PAGE_DELAY_MS = 120;
const QUIT_LIMIT_MS = 2_000;
/** From a write that failed to the next try of the same change. */
const FAILED_RETRY_MS = 5_000;
/** A write that takes longer is not an ordinary one. */
const LATE_MS = 1_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type DrawingContent = { scene: Scene } | { problem: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/** The file behind one canvas. It follows the file when it is renamed. */
export interface DrawingFile {
  /** The text of the file, or the change that is still on its way to it. */
  read: () => Promise<string>;
  /** Writes `scene`, the text of a drawing with only what the canvas told, after a
   *  short delay; a newer change replaces it. */
  change: (scene: string) => void;
  /** Forgets a change that was not written yet. One that the disk refused stays
   *  in memory, but is not written by itself. */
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
  /** The canvas it came from: `seen` is the text it was drawn over. */
  source: OpenDrawing;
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
  /** The text of the file when the canvas read it, or the last one the app wrote
   *  over that. */
  seen?: string;
  /** Reads the file into the canvas again. */
  reload: () => void;
}

/** A rename, move or delete that is running. */
interface Relocation {
  from: string;
  /** Null when the file is being deleted. */
  to: string | null;
  done: Promise<void>;
}

const isWithin = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

export function createDrawingFiles(disk: {
  read: (path: string) => Promise<string>;
  write: (path: string, content: string) => Promise<unknown>;
  /** The text to write: `scene`, with what `base` has besides it. Without this,
   *  a change is the whole text. */
  into?: (base: string, scene: string) => string;
}) {
  const changes = new Map<string, Change>();
  const open = new Set<OpenDrawing>();
  const relocations = new Set<Relocation>();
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

  function forget(change: Change) {
    clearTimeout(change.timer);
    if (!isCurrent(change)) return;
    changes.delete(change.path);
    publish();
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

  /** What to do with a change when the file has `found`. */
  function verdictOf(change: Change, found: FileOnDisk): "write" | "same" | "hold" {
    // Deleted by somebody else: `write` tells whether the file is made again.
    if ("error" in found) return found.missing ? "write" : "hold";
    if (isSameDrawing(found.raw, contentOf(change))) return "same";
    const { seen } = change.source;
    // Never undefined in the app: a canvas reports no change before its read.
    const ours = seen === undefined || isSameDrawing(found.raw, seen)
      || change.tried.some((text) => text.startsWith(found.raw));
    return ours ? "write" : "hold";
  }

  /** Also takes what the change has to keep from the file. A blank or broken text
   *  has nothing to keep: it can be a write that was cut.
   *  A read that was refused says nothing about the text of the file. */
  async function readDisk(change: Change): Promise<FileOnDisk> {
    const found = await readFileOnDisk(change.path, disk.read);
    if ("error" in found && !found.missing && !found.notText) throw found.error;
    // Only what is there now can still be ours: the same text may come back later
    // from somebody else.
    const raw = "raw" in found ? found.raw : null;
    change.tried = raw !== null && change.tried.some((text) => text.startsWith(raw)) ? [raw] : [];
    if (raw !== null && raw !== change.base && raw.trim() !== "" && "scene" in parseDrawing(raw)) setBase(change, raw);
    return found;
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
  }

  /** The file has `content` now, for every canvas that knew the text it replaced;
   *  for all of them when the person chose it. */
  function landed(change: Change, content: string) {
    landings += 1;
    drawnHere.add(change.path);
    const before = change.source.seen;
    for (const file of open) {
      if (file.path === change.path && (change.chosen || before === undefined || file.seen === before)) file.seen = content;
    }
    change.source.seen = content;
    change.tried = [];
    change.failed = false;
    change.chosen = false;
    if (change.held) publish();
    change.held = false;
  }

  async function write(change: Change) {
    for (let retries = 1; ; retries -= 1) {
      let { order } = change;
      try {
        if (change.chosen) {
          // Written whatever the file has, also when it cannot be read.
          await readDisk(change).catch(() => {});
          if (!isCurrent(change)) return;
          if (!change.dirty) {
            change.chosen = false;
            return;
          }
        } else {
          const found = await readDisk(change);
          // Dropped by the host during the read, or accepted as lost.
          if (!isCurrent(change) || !change.dirty || change.refused) return;
          if ("error" in found && found.missing && !change.makes) {
            // The strokes stay, and are tried again: the file may come back.
            change.dirty = false;
            change.failed = true;
            return tryLater(change);
          }
          const verdict = verdictOf(change, found);
          if (verdict === "hold") return hold(change);
          if (verdict === "same") {
            landed(change, contentOf(change));
            return forget(change);
          }
        }
        const content = contentOf(change);
        ({ order } = change);
        change.dirty = false;
        change.tried.push(content);
        await disk.write(change.path, content);
        landed(change, content);
        if (!change.dirty) forget(change);
        return;
      } catch (error) {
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
      change.writing = undefined;
    });
    await change.writing;
  }

  async function relocated(change: Change): Promise<void> {
    for (let moving = relocationOf(change.path); moving; moving = relocationOf(change.path)) await moving.done;
  }

  /** Like `writeNow`, but a file on its way to another name is written there. */
  async function save(change: Change): Promise<void> {
    await relocated(change);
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
    await relocated(change);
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
    for (const change of changes.values()) {
      if (matches(change.path)) void (change.held && !change.waits ? saveAgain(change) : check(change));
    }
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
    await relocated(change);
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
    await relocated(change);
    // The file can change while the question is open.
    const after = await problem();
    while (change.writing) await change.writing;
    if (!isCurrent(change) || !change.held) return null;
    if (after !== null) return after;
    forget(change);
    for (const file of open) if (file.path === change.path) file.reload();
    return null;
  }

  /** Before the host replaces the whole file: is there a text of somebody else
   *  that no canvas shows? The canvases read it then, so a second call says no. */
  async function hasUnseenText(path: string): Promise<boolean> {
    const found = await readFileOnDisk(path, disk.read);
    if ("error" in found) return false;
    const behind = [...open].filter((file) =>
      file.path === path && file.seen !== undefined && !isSameDrawing(file.seen, found.raw));
    // One with a change of its own keeps it: the next write holds it.
    if (!changes.has(path)) for (const file of behind) file.reload();
    return behind.length > 0;
  }

  function openFile(path: string, onError: Change["onError"], reload: () => void = () => {}): DrawingFile {
    const file: OpenDrawing = { path, reload };
    open.add(file);
    return {
      async read() {
        // A rename that carries a change writes it when it ends; until then the
        // new name still has the old drawing.
        const carrier = [...relocations].find(({ from, to }) =>
          to !== null && isWithin(file.path, to) && changes.has(from + file.path.slice(to.length)));
        await carrier?.done;
        for (;;) {
          const change = changes.get(file.path);
          if (change) {
            file.seen = change.source.seen;
            return contentOf(change);
          }
          const landing = landings;
          const text = await disk.read(file.path);
          // Another canvas wrote meanwhile: this may be the text from before.
          if (landing !== landings) continue;
          file.seen = text;
          return text;
        }
      },
      change(scene) {
        if (!open.has(file)) return;
        const order = ++lastOrder;
        let change = changes.get(file.path);
        if (!change) {
          change = {
            path: file.path, scene, order, dirty: true, failed: false, source: file, held: false, chosen: false, makes: true, late: false, cameBack: false, waits: false, tried: [], onError,
          };
          changes.set(file.path, change);
        }
        Object.assign(change, { scene, content: undefined, order, dirty: true, makes: true, refused: false, waits: false, source: file, onError });
        // While it is held, the text to keep is the one of somebody else.
        if (!change.held) setBase(change, file.seen);
        clearTimeout(change.timer);
        publish();
        const pending = change;
        change.timer = setTimeout(() => void save(pending), WRITE_DELAY_MS);
      },
      discard() {
        const change = changes.get(file.path);
        if (!change) return;
        clearTimeout(change.timer);
        if (change.failed || change.held) change.dirty = false;
        else forget(change);
      },
      close() {
        if (!open.delete(file)) return;
        const change = changes.get(file.path);
        if (change && !change.waits) void saveAgain(change);
      },
    };
  }

  /**
   * Runs `action`, which renames, moves (`to`) or deletes (`to` null) the file
   * or folder at `from`. What is pending is written before it, and a change
   * made while it runs goes to the new name. After a delete nothing is written.
   */
  async function relocate<T>(from: string, to: string | null, action: () => Promise<T>): Promise<T> {
    const overlaps = (path: string | null) =>
      path !== null && [from, to].some((other) => other !== null && (isWithin(path, other) || isWithin(other, path)));
    for (;;) {
      const running = [...relocations].find((other) => overlaps(other.from) || overlaps(other.to));
      if (!running) break;
      await running.done;
    }
    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const relocation = { from, to, done };
    relocations.add(relocation);
    const affected = () => [...changes.values()].filter(({ path }) => isWithin(path, from));
    try {
      await Promise.all(affected().map(writeNow));
      const result = await action();
      for (const change of affected()) {
        forget(change);
        if (to === null) continue;
        change.path = to + change.path.slice(from.length);
        change.dirty = !change.waits;
        // Two canvases can change the file while it moves, one under each name.
        // The newer change stays.
        const other = changes.get(change.path);
        if (other && other.order > change.order) continue;
        changes.set(change.path, change);
      }
      for (const file of open) {
        if (!isWithin(file.path, from)) continue;
        if (to === null) open.delete(file);
        else file.path = to + file.path.slice(from.length);
      }
      return result;
    } finally {
      relocations.delete(relocation);
      const kept = [...changes.values()].filter(({ path }) => isWithin(path, to ?? from) || isWithin(path, from));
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

  /** The host took the file over (`discard`), and wrote nothing: a change that the
   *  disk refused before is tried again. */
  function handBack(path: string): void {
    const change = changes.get(path);
    if (change?.failed && !change.waits) tryLater(change);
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
      do await (isAnswer ? saveFile(path) : saveOpen(path));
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
  async function saveFile(path: string): Promise<void> {
    const change = changes.get(path);
    if (change) change.makes = true;
    await saveOpen(path);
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
    (version(), [...changes.values()].map(({ path, scene, source, cameBack, late }) => {
      const moving = [...relocations].find(({ from, to }) => to !== null && isWithin(path, from));
      return { path, to: moving && moving.to + path.slice(moving.from.length), scene, seen: source.seen ?? "", cameBack, late };
    }));

  /** Something that the person drew in this page is in the file, or on its way. */
  const isDrawnHere = (path: string): boolean => changes.has(path) || drawnHere.has(path);

  /** A change of a page that ended is here again, also on the canvas that shows its
   *  file. The person is asked if the file has another text. */
  async function giveBack(path: string, scene: string, seen: string, onError: Change["onError"]): Promise<void> {
    if (changes.has(path)) return;
    const change: Change = {
      path, scene, order: ++lastOrder, dirty: false, failed: true, source: { path, seen, reload: () => {} }, held: false, chosen: false, makes: false, late: true, cameBack: true, waits: true, tried: [], onError,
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
    if (change) forget(change);
    drawnHere.delete(path);
  }

  return {
    open: openFile, changedOnDisk, giveBack, handBack, hasUnseenText, heldChanges, isDrawnHere, isHeld, isUnsaved, keep, refuse, relocate,
    replaced, resume, saveAll, saveFile, silence, tellAgain, trySave, unsaved, unsavedChanges, useDisk, waiting,
  };
}

/** The files of the drawings open in this window. */
export const drawingFiles = createDrawingFiles({
  read: (path) => invoke<string>("read_file", { path }),
  write: (path, content) => invoke("write_file", { path, content }),
  into: (base, scene) => sceneIntoFile(base, JSON.parse(scene)),
});

/** Ends the process with the last change of every drawing on disk. A write
 *  that hangs delays the exit by two seconds at most. */
export async function quitAfterSavingDrawings(exit: (code: number) => Promise<void>): Promise<void> {
  await drawingFiles.saveAll(QUIT_LIMIT_MS);
  await exit(0);
}

/** The rename, move and delete of the file tree, with the open drawings
 *  following the file (or folder) they act on. */
export function withOpenDrawings(deps: {
  rootPaths: () => Map<string, string>;
  folder: {
    handleRename: (entry: FSEntry, rootId: string, newName: string) => Promise<void>;
    handleMove: (entry: FSEntry, targetDirRel: string, rootId: string, targetRootId?: string) => Promise<void>;
    handleDelete: (entry: FSEntry, rootId: string) => Promise<void>;
  };
}) {
  const { folder } = deps;
  const absolute = (rootId: string, path: string) => `${deps.rootPaths().get(rootId)}/${path}`;
  return {
    rename(entry: FSEntry, rootId: string, newName: string): Promise<void> {
      const folderPath = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
      return drawingFiles.relocate(absolute(rootId, entry.path), absolute(rootId, folderPath + newName), () =>
        folder.handleRename(entry, rootId, newName));
    },
    move(entry: FSEntry, targetDirRel: string, rootId: string, targetRootId: string = rootId): Promise<void> {
      const target = absolute(targetRootId, joinRelative(targetDirRel, entry.name));
      return drawingFiles.relocate(absolute(rootId, entry.path), target, () =>
        folder.handleMove(entry, targetDirRel, rootId, targetRootId));
    },
    delete(entry: FSEntry, rootId: string): Promise<void> {
      return drawingFiles.relocate(absolute(rootId, entry.path), null, () => folder.handleDelete(entry, rootId));
    },
  };
}
