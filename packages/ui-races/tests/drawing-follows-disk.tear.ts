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
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { VirtualHostClock } from "@anomaly/tear/host";
import { createDrawingFiles, createSceneMarks, hasToldAll, type DrawingFile } from "../../../apps/desktop/src/components/drawing-files.ts";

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
  marks: ReturnType<typeof createSceneMarks>;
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
}

/** A report of the page, as `save` of the drawing takes it (excalidraw-frame.tsx). */
function report(app: App) {
  const { scene, of } = app.marks.read({ elements: app.board, files: app.pictures });
  // The notice is open for a stroke that the page dropped, and the person draws on over
  // the board without it: only what is on the board is saved.
  if (of === "last" && app.files.isHeld(PATH)) app.strokes = app.strokes.filter((one) => has(app.board, one));
  if (of !== "repeat") app.file.change(text(scene.elements as Shape[]), of === "older");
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
      delay: 0, marks: createSceneMarks(), pictures: {}, sent: [],
      strokes: [], known: new Set([text(start)]), count: 0, hasDrawn: false, settled: false, chosen: false, problems: [],
    } as unknown as App;
    app.files = createDrawingFiles({
      read: async () => app.disk,
      write: async (_path, content) => {
        if (!app.chosen && !app.known.has(app.disk)) app.problems.push(`silent-overwrite: ${app.disk} by ${content}`);
        app.known.add(content);
        app.disk = content;
        app.saved = content;
      },
    });
    app.marks.give({ elements: start });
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
      const scene = app.marks.give({ elements: shapes });
      clearTimeout(app.coming?.timer);
      if (app.delay === 0) take(scene);
      else app.coming = { scene, timer: setTimeout(() => take(scene), app.delay) };
    };
    const sceneOf = async () => ({ elements: app.board, appState: { cursorButton: app.isDown ? "down" : "up" } });
    app.file = app.files.open(PATH, () => {}, () => {
      // "Use the one on disk" gives up the strokes that the page told.
      app.strokes = app.strokes.filter((one) => has(app.board, one) && !has(app.told, one));
      void app.file.read().then((content) => show(shapesIn(content)));
    }, {
      ask: async () => ((await hasToldAll(sceneOf)) ? "settled" : "busy"),
      follow: (scene) => {
        const shapes = scene.elements as Shape[];
        const isTold = text(app.board) === text(app.told);
        if (!isTold || app.isDown || app.files.isUnsaved(PATH)) app.problems.push(`board-taken-with-a-stroke: ${text(app.board)}`);
        const last = (app.coming?.scene.elements as Shape[] | undefined) ?? app.board;
        if (text(shapes) === text(last)) app.problems.push(`own-save-reloads: ${text(shapes)}`);
        // From here on, what was drawn before was on the disk, and another program took it away.
        app.strokes = [];
        show(shapes);
      },
    });
    await app.file.read();
    return app;
  },
  act: async (app, a) => {
    app.settled = false;
    // What is only on the disk goes by the hand of the other program.
    if (a.op === "outside" || a.op === "cut") {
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
        break;
      case "cut":
        app.disk = app.disk.slice(0, 12);
        break;
      case "event":
        app.files.changedOnDisk((path) => path === PATH);
        break;
      case "wait":
        await app.clock.advanceMs(a.ms);
        break;
      case "slow":
        app.delay = a.ms;
        break;
      case "keepMine":
        app.chosen = true;
        await app.files.keep(PATH);
        app.chosen = false;
        break;
      case "useDisk":
        await app.files.useDisk(PATH, async () => true);
        break;
      case "settle":
        app.isDown = false;
        app.files.changedOnDisk((path) => path === PATH);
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
    isUnsaved: text(app.board) !== app.saved || app.strokes.some((one) => !has(app.board, one)), isDown: app.isDown, isHeld: app.files.isHeld(PATH),
    settled: app.settled, hasDrawn: app.hasDrawn, problems: [...app.problems],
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
];

export default test<Act, null, { app: typeof appHost }>({
  id: "drawing-follows-disk: the board shows the file, and no stroke is lost [MRK-249]",
  maxSteps: MAX_STEPS,
  hosts: { app: appHost },
  state: () => null,
  choices(w): Choice<Act>[] {
    if (w.step >= 1 && w.step <= FIRST.length) return [choice<Act>(FIRST[w.step - 1]!, 1)];
    if (w.step >= MAX_STEPS) return [choice<Act>({ op: "settle" })];
    const s = w.snapshots.app;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "outside" }, 4), choice<Act>({ op: "cut" }, 1), choice<Act>({ op: "event" }, 6), choice<Act>({ op: "settle" }, 2),
      ...[10, 40, 80, 130, 400].map((ms) => choice<Act>({ op: "wait", ms }, 3)),
      ...[0, 4, 40, 600].map((ms) => choice<Act>({ op: "slow", ms }, 1)),
    ];
    if (s.isDown) out.push(choice<Act>({ op: "pointerUp", draws: true }, 4), choice<Act>({ op: "pointerUp", draws: false }, 4));
    else {
      out.push(choice<Act>({ op: "stroke" }, 2), choice<Act>({ op: "pointerDown" }, 3));
      for (const field of ["x", "strokeColor", "text"] as const) out.push(choice<Act>({ op: "edit", field }, 1));
    }
    if (s.isHeld) out.push(choice<Act>({ op: "keepMine" }, 3), choice<Act>({ op: "useDisk" }, 3));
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
    if (s.settled && !s.isHeld && isText) assert(text(s.board) === text(shapesIn(s.disk)), "board-is-behind", shown);
  },
});
