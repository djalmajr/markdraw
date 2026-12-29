// MRK-249: an open drawing shows what another program wrote in its file, and a stroke
// made at the same moment is never lost.
//
// The model drives the REAL queue of the drawings and the REAL question to the page
// (`createDrawingFiles` and `hasToldAll`, apps/desktop/src/components/drawing-files.ts),
// and the REAL marks that tell which scene a report is of (`createSceneMarks`, there too).
// The doubles are the disk, in memory, and the page of the board, which does what the
// guest does (frame repo, app-excalidraw/src/App.tsx): it tells a change 80 ms after
// it, at once when a pointer goes up, and once more 1 s after a load, and answers in
// order. A scene of the app takes some time to reach the board, and what the page tells
// until then is of the board before it. A stroke adds a shape, or moves, recolours or edits one that is there. The mounted component is in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts.
//
// Run with `--conditions browser` (see duplicate-tab-ids.tear.ts).
//
// Invariants:
// 1. board-taken-with-a-stroke: the board gets a file only when the page told every
//    stroke, none waits for the disk, and no pointer is down.
// 2. stroke-lost: each stroke is on the board, on the disk or waits in the app, until the person gives it
//    up ("Use the one on disk").
// 3. silent-overwrite: a save by itself only replaces a text that the board showed, or
//    that the app wrote.
// 4. own-save-reloads: the board never gets the text that it shows.
// 5. board-is-behind: once everything ended with no choice open, the board shows the disk.
// 6. notice-without-a-stroke: the notice only comes when the person drew something.
// 7. notice-with-nothing-unsaved: and only when the board has something that was not saved.
// 8. assistant-done-lost: what the assistant answered as done is in the file,
//    until somebody changes it after that.
// 9. assistant-pending-wrote / close-read-during-takeover: the app writes nothing, and a
//    close reads nothing, while the assistant has the file. Another program can write at
//    that moment: its text goes, for the assistant looked at the file just before.
// 10. old-name-back: after a rename, no change waits under the old name.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { VirtualHostClock } from "@anomaly/tear/host";
import { createDrawingFiles, createSceneMarks, hasToldAll, type DrawingBoard, type DrawingFile } from "../../../apps/desktop/src/components/drawing-files.ts";
import { writeGeneratedDrawing } from "../../../apps/desktop/src/components/generate-drawing.ts";

const PATH = "/ws/one.excalidraw";
const MAX_STEPS = 95;
/** All its fields are there from the start, as in the real page. */
interface Shape { id: string; x: number; strokeColor: string; text: string }
const shape = (id: string): Shape => ({ id, x: 0, strokeColor: "#1e1e1e", text: "" });
const text = (shapes: readonly Shape[]) => JSON.stringify({ type: "excalidraw", elements: shapes });
const shapesIn = (content: string): Shape[] => (JSON.parse(content) as { elements: Shape[] }).elements;
type Scene = Parameters<ReturnType<typeof createSceneMarks>["give"]>[0];
const has = (shapes: readonly Shape[], one: string) => shapes.some((other) => JSON.stringify(other) === one);

type Act =
  | { op: "stroke" }
  /** The person changes the last shape of the board. */
  | { op: "edit"; field: "x" | "strokeColor" | "text" }
  | { op: "pointerDown" }
  /** With a shape drawn, or after a click that drew nothing. */
  | { op: "pointerUp"; draws: boolean }
  /** Another program writes a new drawing, or cuts the file. */
  | { op: "outside" }
  | { op: "cut" }
  /** The watcher tells of the changes so far. */
  | { op: "event" }
  | { op: "wait"; ms: number }
  /** How long the next scenes take to reach the board. */
  | { op: "slow"; ms: number }
  | { op: "keepMine" }
  | { op: "useDisk" }
  /** The assistant writes, by the real `writeGeneratedDrawing`, over the model disk. */
  | { op: "assist"; mode: "replace-all" | "append"; outcome: "land" | "fail" | "later" }
  /** The pending assistant write lands. */
  | { op: "assistLand" }
  /** The disk refuses the next writes of the queue, or takes them again. */
  | { op: "refuse" }
  | { op: "accept" }
  | { op: "rename" }
  | { op: "close" }
  | { op: "settle" };

interface App {
  clock: VirtualHostClock;
  files: ReturnType<typeof createDrawingFiles>;
  file: DrawingFile;
  disk: string;
  board: Shape[];
  /** What the page told last, or got. */
  told: Shape[];
  isDown: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** The page tells again what it told since the last load. */
  repeat?: ReturnType<typeof setTimeout>;
  loadedAt: number;
  delay: number;
  marks: ReturnType<typeof createSceneMarks<DrawingBoard>>;
  /** The pictures of the board. */
  pictures: Record<string, unknown>;
  /** The scene that is on its way to the board. */
  coming?: { scene: Scene; timer: ReturnType<typeof setTimeout> };
  /** What was told before each report of the last moments. */
  sent: { at: number; before: Shape[] }[];
  /** The shapes as the person left them, as text. */
  strokes: string[];
  /** The last text that the board showed and the file had. */
  saved: string;
  /** Texts that the app may replace. */
  known: Set<string>;
  count: number;
  hasDrawn: boolean;
  settled: boolean;
  chosen: boolean;
  problems: string[];
  /** The name the file has now. */
  path: string;
  /** How many reads the queue made of the disk. */
  reads: number;
  /** The queue's writes are refused by the disk. */
  refusing: boolean;
  /** The assistant write that waits for `assistLand`. */
  assistPending: { mode: "replace-all" | "append"; id: string; gate: ReturnType<typeof Promise.withResolvers<void>>; promise?: Promise<unknown> } | null;
  /** The last assistant answer that said done, and whether the disk changed since. */
  lastAssistant: { mode: "replace-all" | "append"; id: string } | null;
  changedAfterAssistant: boolean;
  /** The strokes that were there when the assistant began. */
  beforeAssist: string[];
  /** Texts the queue handed to the disk, and texts the assistant tried. */
  tried: string[];
  hostTried: string[];
  /** Who wrote the text the disk has now. */
  diskSource: "queue" | "outside" | "assistant";
  /** The disk at the start of the pending assistant write. */
  diskAtAssist: string | null;
  closed: boolean;
  closedDuringAssist: boolean;
  readsAtClose: number;
  /** Saves stay suppressed until the canvas settles after a generation. */
  suppressing: boolean;
  /** Shows `shapes` on the board, as the frame reload does after a generation. */
  show: (shapes: Shape[]) => void;
  /** The frame reload after a generation: the board becomes the file. */
  reload: () => void;
}
interface Snap {
  disk: string;
  board: Shape[];
  strokes: string[];
  /** The shapes that wait in the app for the disk or for the person. */
  waiting: Shape[];
  isUnsaved: boolean;
  isDown: boolean;
  isHeld: boolean;
  settled: boolean;
  hasDrawn: boolean;
  problems: string[];
  path: string;
  paths: string[];
  reads: number;
  assistPending: boolean;
  diskAtAssist: string | null;
  closedDuringAssist: boolean;
  readsAtClose: number;
  lastAssistant: { mode: "replace-all" | "append"; id: string } | null;
  changedAfterAssistant: boolean;
  beforeAssist: string[];
  closed: boolean;
  refusing: boolean;
}

/** A report of the page, as `save` of the drawing takes it (excalidraw-frame.tsx). */
function report(app: App) {
  // While a generation reloads the canvas, the frame drops its reports
  // (setExcalidrawSavesSuppressed, app.tsx); the first one is the reload's
  // own echo, after which the canvas has settled.
  if (app.suppressing) { app.suppressing = false; return; }
  const { scene, of, board } = app.marks.read({ elements: app.board, files: app.pictures });
  if (of !== "repeat") app.file.change(text(scene.elements as Shape[]), board);
}

/** `send` of the guest. */
function tell(app: App) {
  clearTimeout(app.timer);
  app.sent = [...app.sent.filter(({ at }) => at > Date.now() - 300), { at: Date.now(), before: app.told }];
  app.told = app.board;
  report(app);
  clearTimeout(app.repeat);
  const left = app.loadedAt + 1_000 - Date.now();
  if (left > 0) app.repeat = setTimeout(() => report(app), left);
}

async function endTask() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

const appHost = host<App, Act, void, Snap>({
  clock: "virtual",
  open: async (ctx) => {
    const start = [shape("start")];
    const app = {
      clock: ctx.clock!, disk: text(start), board: start, told: start, isDown: false, loadedAt: 0, saved: text(start),
      delay: 0, marks: createSceneMarks<DrawingBoard>(), pictures: {}, sent: [],
      strokes: [], known: new Set([text(start)]), count: 0, hasDrawn: false, settled: false, chosen: false, problems: [],
      path: PATH, reads: 0, refusing: false, assistPending: null, lastAssistant: null, changedAfterAssistant: false,
      beforeAssist: [], tried: [], hostTried: [], diskSource: "outside",
      diskAtAssist: null, closed: false, closedDuringAssist: false, readsAtClose: 0, suppressing: false, show: () => {}, reload: () => {},
    } as unknown as App;
    app.files = createDrawingFiles({
      read: async () => { app.reads += 1; return app.disk; },
      write: async (_path, content) => {
        // The queue records what it hands to the disk before the disk
        // answers (change.tried, drawing-files.ts).
        app.tried.push(content);
        if (app.refusing) throw "No space left";
        // A cut of a text the queue tried to write is still its text:
        // verdictOf allows it only for a `tried` prefix. A cut is 12
        // characters, a prefix of every text, so the source of the text
        // that was cut tells whose it is.
        const isOurs = app.disk === app.saved
          || (app.disk !== "" && ((app.diskSource === "queue" && app.tried.some((one) => one.startsWith(app.disk)))
            || app.hostTried.some((one) => one.startsWith(app.disk))));
        if (!app.chosen && !isOurs) app.problems.push(`silent-overwrite: ${app.disk} by ${content}`);
        app.known.add(content);
        app.disk = content;
        app.diskSource = "queue";
        app.saved = content;
      },
    });
    /** The board takes a scene, as `applyWaiting` and `mergeScene` of the guest do: what
     *  the person did and the app may not have stays on top of it, and is told again. */
    const take = (scene: Scene) => {
      app.coming = undefined;
      const shapes = scene.elements as Shape[];
      const known = app.sent.find(({ at }) => at > Date.now() - 300)?.before ?? app.told;
      const own = new Map(app.board.map((one) => [one.id, one]));
      const merged = shapes.map((one) => (has(known, JSON.stringify(one)) && own.get(one.id)) || one);
      const added = app.board.filter(({ id }) => !known.some((one) => one.id === id) && !shapes.some((one) => one.id === id));
      const before = app.told;
      app.board = [...merged, ...added];
      // The page can drop a change of a shape that the file has no more before it tells it:
      // the app never knows.
      app.strokes = app.strokes.filter((one) => has(before, one) || has(app.board, one));
      app.known.add(text(shapes));
      app.saved = text(shapes);
      app.told = shapes;
      app.pictures = { ...scene.files };
      app.sent = [];
      app.loadedAt = Date.now();
      clearTimeout(app.repeat);
      clearTimeout(app.timer);
      if (text(app.board) !== text(shapes)) app.timer = setTimeout(() => tell(app), 80);
    };
    const show = (shapes: Shape[]) => {
      const scene = app.marks.give({ elements: shapes }, app.file.board());
      clearTimeout(app.coming?.timer);
      if (app.delay === 0) take(scene);
      else app.coming = { scene, timer: setTimeout(() => take(scene), app.delay) };
    };
    app.show = show;
    app.reload = () => {
      void app.file.read().then((content) => {
        const shapes = shapesIn(content);
        clearTimeout(app.timer);
        clearTimeout(app.repeat);
        clearTimeout(app.coming?.timer);
        app.coming = undefined;
        app.board = shapes;
        app.told = shapes;
        // The scene has the mark of the board of this read, as `show` of the frame gives it.
        app.pictures = { ...app.marks.give({ elements: shapes }, app.file.board()).files };
        app.loadedAt = Date.now();
        // The canvas has settled: saves are on again (drawingCanvases.ready).
        app.suppressing = false;
      });
    };
    const sceneOf = async () => ({ elements: app.board, appState: { cursorButton: app.isDown ? "down" : "up" } });
    app.file = app.files.open(PATH, () => {}, () => {
      // "Use the one on disk" gives up the strokes that the page told.
      app.strokes = app.strokes.filter((one) => has(app.board, one) && !has(app.told, one));
      // A cut file is not a drawing: the frame shows the failure, and the
      // board keeps what it has.
      void app.file.read().then((content) => {
        try { show(shapesIn(content)); } catch { /* not a drawing */ }
      });
    }, {
      ask: async () => ((await hasToldAll(sceneOf)) ? "settled" : "busy"),
      follow: (scene) => {
        const shapes = scene.elements as Shape[];
        const isTold = text(app.board) === text(app.told);
        if (!isTold || app.isDown || app.files.isUnsaved(app.path)) app.problems.push(`board-taken-with-a-stroke: ${text(app.board)}`);
        const last = (app.coming?.scene.elements as Shape[] | undefined) ?? app.board;
        if (text(shapes) === text(last)) app.problems.push(`own-save-reloads: ${text(shapes)}`);
        // From here on, what was drawn before was on the disk, and another program took it away.
        app.strokes = [];
        show(shapes);
      },
    });
    await app.file.read();
    app.pictures = { ...app.marks.give({ elements: start }, app.file.board()).files };
    return app;
  },
  act: async (app, a) => {
    app.settled = false;
    // What is only on the disk goes by the hand of the other program.
    if (a.op === "outside" || a.op === "cut") {
      app.changedAfterAssistant = true;
      const saved = app.disk.endsWith("}") ? shapesIn(app.disk) : [];
      app.strokes = app.strokes.filter((one) => has(app.board, one) || !has(saved, one));
    }
    const draw = () => {
      const drawn = shape(`mine-${++app.count}`);
      app.board = [...app.board, drawn];
      app.strokes.push(JSON.stringify(drawn));
      app.hasDrawn = true;
    };
    const tellSoon = () => {
      clearTimeout(app.timer);
      app.timer = setTimeout(() => tell(app), 80);
    };
    switch (a.op) {
      case "stroke":
        draw();
        tellSoon();
        break;
      case "edit": {
        const last = app.board.at(-1)!;
        const value = ++app.count;
        const next: Shape = { ...last, [a.field]: a.field === "x" ? value : `${a.field}-${value}` };
        app.board = [...app.board.slice(0, -1), next];
        // The shape as it was is gone by the hand of the person.
        app.strokes = [...app.strokes.filter((one) => one !== JSON.stringify(last)), JSON.stringify(next)];
        app.hasDrawn = true;
        tellSoon();
        break;
      }
      case "pointerDown":
        app.isDown = true;
        break;
      case "pointerUp":
        app.isDown = false;
        if (a.draws) {
          draw();
          tell(app);
        }
        break;
      case "outside":
        app.disk = text([shape(`theirs-${++app.count}`)]);
        app.diskSource = "outside";
        if (app.assistPending) app.diskAtAssist = app.disk;
        break;
      case "cut":
        // A cut keeps the source of the text it truncates.
        app.disk = app.disk.slice(0, 12);
        break;
      case "event":
        app.files.changedOnDisk((path) => path === app.path);
        break;
      case "wait":
        await app.clock.advanceMs(a.ms);
        break;
      case "slow":
        app.delay = a.ms;
        break;
      case "keepMine":
        app.chosen = true;
        await app.files.keep(app.path);
        app.chosen = false;
        break;
      case "useDisk":
        await app.files.useDisk(app.path, async () => true);
        break;
      case "assist": {
        if (app.assistPending || app.closed) break;
        const id = `gen-${++app.count}`;
        const gate = Promise.withResolvers<void>();
        // Only what waits in the queue: an untold stroke is not in the queue
        // yet, and a saved one may already have been replaced by another
        // program. `append` composes over the queue's unsaved change.
        const waiting = app.files.unsavedChanges().flatMap(({ scene }) => shapesIn(scene));
        app.beforeAssist = app.strokes.filter((one) => has(waiting, one));
        app.changedAfterAssistant = true;
        // As `generateExcalidrawDiagram` does: a change on its way goes first.
        // While the disk refuses, that flush cannot land: the change stays
        // unsaved for `look` to take (the real `saveFile` gives up after a
        // limit and the write goes on in the background).
        if (!app.refusing) await app.files.saveFile(app.path);
        app.diskAtAssist = app.disk;
        const result = writeGeneratedDrawing(
          { absPath: app.path, rel: "one.excalidraw", root: "/ws" },
          { elements: [{ id, x: 0, y: 0, width: 1, height: 1 }] },
          a.mode,
          {
            createFile: async () => { throw "exists"; },
            readFileByPath: async () => app.disk,
            writeFile: async (_path, content) => {
              app.hostTried.push(content);
              // Only now is the write in flight: `later` waits for `assistLand`.
              if (a.outcome === "later") app.assistPending = { mode: a.mode, id, gate };
              if (a.outcome === "later") await gate.promise;
              if (a.outcome === "fail") throw "No space left";
              app.disk = content;
              app.diskSource = "assistant";
              app.saved = content;
              app.known.add(content);
            },
          },
          app.files,
        );
        if (a.outcome === "later") {
          await endTask();
          if (!app.assistPending) {
            // `writeFile` was never reached: the write ended before the gate.
            const done = await result;
            if (done.ok) {
              // `append` composes over the change of the person: the strokes
              // that were there stay. Only ones drawn during the write may go.
              app.strokes = a.mode === "append" ? app.strokes.filter((one) => app.beforeAssist.includes(one)) : [];
              app.lastAssistant = { mode: a.mode, id };
              app.changedAfterAssistant = false;
              app.suppressing = true;
          app.reload();
            }
            break;
          }
          app.assistPending.promise = result;
          break;
        }
        const done = await result;
        app.assistPending = null;
        app.diskAtAssist = null;
        if (done.ok) {
          // `append` keeps the strokes that were there; only ones drawn
          // during the write may go. `replace-all` may take them all.
          app.strokes = a.mode === "append" ? app.strokes.filter((one) => app.beforeAssist.includes(one)) : [];
          app.lastAssistant = { mode: a.mode, id };
          app.changedAfterAssistant = false;
          // The app reloads the canvas after a generation (app.tsx): the
          // read sets the board, and the scene is shown from it.
          app.suppressing = true;
          app.reload();
        }
        break;
      }
      case "assistLand": {
        const pending = app.assistPending;
        if (!pending) break;
        pending.gate.resolve();
        const done = await pending.promise!;
        app.assistPending = null;
        app.diskAtAssist = null;
        if (done.ok) {
          app.strokes = pending.mode === "append" ? app.strokes.filter((one) => app.beforeAssist.includes(one)) : [];
          app.lastAssistant = { mode: pending.mode, id: pending.id };
          app.changedAfterAssistant = false;
          app.suppressing = true;
          app.reload();
        }
        break;
      }
      case "refuse":
        app.refusing = true;
        break;
      case "accept":
        app.refusing = false;
        break;
      case "rename":
        await app.files.relocate([{ from: app.path, to: "/ws/two.excalidraw" }], async () => {});
        app.path = "/ws/two.excalidraw";
        break;
      case "close":
        app.file.close();
        await endTask();
        app.closed = true;
        app.readsAtClose = app.reads;
        app.closedDuringAssist = app.assistPending !== null;
        break;
      case "settle":
        app.isDown = false;
        app.files.changedOnDisk((path) => path === app.path);
        // Longer than every delay of the queue and of the page.
        for (let i = 0; i < 60; i += 1) {
          await app.clock.advanceMs(50);
          await endTask();
        }
        app.settled = true;
        break;
    }
    await endTask();
  },
  observe: (app) => ({
    disk: app.disk, board: [...app.board], strokes: [...app.strokes], waiting: app.files.unsavedChanges().flatMap(({ scene }) => shapesIn(scene)),
    // A stroke that the board does not show any more was not saved either.
    isUnsaved: text(app.board) !== app.saved || app.strokes.some((one) => !has(app.board, one)), isDown: app.isDown, isHeld: app.files.isHeld(app.path),
    settled: app.settled, hasDrawn: app.hasDrawn, problems: [...app.problems],
    path: app.path, paths: app.files.unsavedChanges().map(({ path }) => path), reads: app.reads,
    assistPending: app.assistPending !== null, diskAtAssist: app.diskAtAssist,
    closedDuringAssist: app.closedDuringAssist, readsAtClose: app.readsAtClose,
    lastAssistant: app.lastAssistant, changedAfterAssistant: app.changedAfterAssistant, closed: app.closed,
    refusing: app.refusing, beforeAssist: [...app.beforeAssist],
  }),
  close: (app) => {
    clearTimeout(app.timer);
    clearTimeout(app.repeat);
    clearTimeout(app.coming?.timer);
    app.file.close();
  },
});

/** The orders that the search must always meet, each one from the state the last one left. */
const FIRST: Act[] = [
  { op: "outside" }, { op: "event" }, { op: "settle" },
  // The stroke is there before the question to the page.
  { op: "stroke" }, { op: "outside" }, { op: "event" }, { op: "settle" }, { op: "useDisk" }, { op: "settle" },
  // It comes in the middle of it.
  { op: "outside" }, { op: "event" }, { op: "wait", ms: 60 }, { op: "stroke" }, { op: "settle" }, { op: "keepMine" }, { op: "settle" },
  // The same two orders, with a shape that is there.
  { op: "edit", field: "x" }, { op: "outside" }, { op: "event" }, { op: "settle" }, { op: "useDisk" }, { op: "settle" },
  { op: "outside" }, { op: "event" }, { op: "wait", ms: 60 }, { op: "edit", field: "x" }, { op: "settle" }, { op: "useDisk" }, { op: "settle" },
  // A stroke is saved, another program writes, and the page tells the stroke again.
  { op: "outside" }, { op: "event" }, { op: "wait", ms: 130 }, { op: "stroke" }, { op: "wait", ms: 600 }, { op: "outside" }, { op: "wait", ms: 400 },
  { op: "event" }, { op: "settle" },
  // The same, and the page tells the stroke again while the new scene is on its way.
  { op: "outside" }, { op: "event" }, { op: "wait", ms: 130 }, { op: "stroke" }, { op: "wait", ms: 600 }, { op: "slow", ms: 40 }, { op: "outside" },
  { op: "wait", ms: 260 }, { op: "event" }, { op: "settle" },
  // A new stroke in that time, with a page that takes long.
  { op: "slow", ms: 600 }, { op: "outside" }, { op: "event" }, { op: "wait", ms: 130 }, { op: "stroke" }, { op: "settle" }, { op: "useDisk" }, { op: "settle" },
  { op: "slow", ms: 0 },
  // The assistant writes: lands, fails, and lands later with a stroke during it.
  { op: "stroke" }, { op: "assist", mode: "append", outcome: "land" }, { op: "settle" },
  { op: "stroke" }, { op: "assist", mode: "replace-all", outcome: "fail" }, { op: "settle" },
  { op: "stroke" }, { op: "assist", mode: "append", outcome: "later" }, { op: "wait", ms: 600 }, { op: "stroke" }, { op: "assistLand" }, { op: "settle" },
  // Another program writes at the same moment.
  { op: "assist", mode: "append", outcome: "later" }, { op: "outside" }, { op: "event" }, { op: "stroke" }, { op: "wait", ms: 600 }, { op: "assistLand" }, { op: "settle" },
  // The disk refuses, then takes again; the file is renamed.
  { op: "refuse" }, { op: "stroke" }, { op: "wait", ms: 600 }, { op: "accept" }, { op: "settle" },
  { op: "rename" }, { op: "settle" },
];

export default test<Act, null, { app: typeof appHost }>({
  id: "drawing-follows-disk: the board shows the file, and no stroke is lost [MRK-249]",
  maxSteps: MAX_STEPS,
  hosts: { app: appHost },
  state: () => null,
  choices(w): Choice<Act>[] {
    if (w.step >= 1 && w.step <= FIRST.length) return [choice<Act>(FIRST[w.step - 1]!, 1)];
    if (w.step >= MAX_STEPS) return [choice<Act>(w.snapshots.app.assistPending ? { op: "assistLand" } : { op: "settle" })];
    const s = w.snapshots.app;
    // A closed tab draws no more: only the pending assistant write and the end.
    if (s.closed) return [choice<Act>({ op: "assistLand" }, 1), choice<Act>({ op: "wait", ms: 400 }, 1), choice<Act>({ op: "settle" }, 1)];
    if (s.assistPending) {
      return [
        choice<Act>({ op: "assistLand" }, 5),
        ...[10, 40, 80, 130, 400].map((ms) => choice<Act>({ op: "wait", ms }, 3)),
        choice<Act>({ op: "settle" }, 1),
        choice<Act>({ op: "close" }, 2),
        choice<Act>({ op: "outside" }, 2),
        choice<Act>({ op: "event" }, 3),
        ...(s.isDown ? [choice<Act>({ op: "pointerUp", draws: true }, 4), choice<Act>({ op: "pointerUp", draws: false }, 4)] : [choice<Act>({ op: "stroke" }, 3), choice<Act>({ op: "pointerDown" }, 2)]),
      ];
    }
    const out: Choice<Act>[] = [
      choice<Act>({ op: "outside" }, 4), choice<Act>({ op: "cut" }, 1), choice<Act>({ op: "event" }, 6), choice<Act>({ op: "settle" }, 2),
      choice<Act>({ op: "refuse" }, 1), choice<Act>({ op: "accept" }, 1), ...(!s.refusing ? [choice<Act>({ op: "rename" }, 1)] : []), choice<Act>({ op: "close" }, 1),
      ...[10, 40, 80, 130, 400].map((ms) => choice<Act>({ op: "wait", ms }, 3)),
      ...[0, 4, 40, 600].map((ms) => choice<Act>({ op: "slow", ms }, 1)),
      ...(["replace-all", "append"] as const).flatMap((mode) => ["land", "fail", "later"].map((outcome) => choice<Act>({ op: "assist", mode, outcome: outcome as "land" | "fail" | "later" }, 2))),
    ];
    if (s.isDown) out.push(choice<Act>({ op: "pointerUp", draws: true }, 4), choice<Act>({ op: "pointerUp", draws: false }, 4));
    else {
      out.push(choice<Act>({ op: "stroke" }, 2), choice<Act>({ op: "pointerDown" }, 3));
      for (const field of ["x", "strokeColor", "text"] as const) out.push(choice<Act>({ op: "edit", field }, 1));
    }
    // `keepMine` while the disk refuses waits on a retry timer the virtual
    // clock only moves on a `wait`/`settle`; `useDisk` still ends.
    if (s.isHeld && !s.refusing) out.push(choice<Act>({ op: "keepMine" }, 3));
    if (s.isHeld) out.push(choice<Act>({ op: "useDisk" }, 3));
    return out;
  },
  act(w, a) { w.hosts.app.send(a); },
  check(w) {
    const s = w.snapshots.app;
    const shown = JSON.stringify(s);
    assert(s.problems.length === 0, s.problems[0]?.split(":")[0] ?? "none", shown);
    const isText = s.disk.endsWith("}");
    for (const one of s.strokes) assert(has(s.board, one) || (isText && has(shapesIn(s.disk), one)) || has(s.waiting, one), "stroke-lost", `${one}: ${shown}`);
    assert(!s.isHeld || s.hasDrawn, "notice-without-a-stroke", shown);
    assert(!s.isHeld || s.isUnsaved, "notice-with-nothing-unsaved", shown);
    if (s.settled && !s.isHeld && !s.assistPending && !s.refusing && !s.closed && isText) assert(text(s.board) === text(shapesIn(s.disk)), "board-is-behind", shown);
    // The assistant: nothing writes over its pending write, and a close reads
    // nothing while it waits for the takeover.
    if (s.assistPending) assert(s.disk === s.diskAtAssist, "assistant-pending-wrote", shown);
    if (s.assistPending && s.closedDuringAssist) assert(s.reads <= s.readsAtClose, "close-read-during-takeover", shown);
    // What the assistant answered as done is in the file, until somebody
    // changes it after that. A `replace-all` may take the person's shapes.
    if (s.lastAssistant && !s.changedAfterAssistant && isText) assert(shapesIn(s.disk).some(({ id }) => id === s.lastAssistant!.id), "assistant-done-lost", shown);
    // `append` composes over the change of the person: a stroke that was
    // there when the assistant began is in the file after it answered done.
    if (s.lastAssistant?.mode === "append" && !s.changedAfterAssistant && isText) {
      for (const one of s.beforeAssist) assert(has(shapesIn(s.disk), one), "append-dropped-stroke", shown);
    }
    // One file only: every change waits under the name the file has now.
    assert(s.paths.every((path) => path === s.path), "old-name-back", shown);
  },
});
