// MRK-351: the same drawing open in both panes stays one drawing.
//
// The model drives the REAL queue (`createDrawingFiles`), the REAL question to the page
// (`hasToldAll`) and the REAL marks (`createSceneMarks`), all of
// apps/desktop/src/components/drawing-files.ts, and through them the REAL join
// (drawing-join.ts). The doubles are the disk, in memory, and the two pages. Each page does
// what the guest does (frame repo, app-excalidraw/src/App.tsx and scene.ts): it tells a
// change 80 ms after it, at once when the pointer goes up, and once more 1 s after a load;
// a scene takes some time to reach it, and `mergeScene` puts it on the canvas, which
// forgets the steps of the undo. The mounted component is in
// packages/ui/src/composables/desktop-drawing-files.vtest.ts.
//
// Run with `--conditions browser` (see duplicate-tab-ids.tear.ts).
//
// Invariants:
// 1. boards-differ: once everything ended, both boards show the same drawing, and with no
//    choice open it is the one of the file.
// 2. stroke-lost: each stroke that nobody took away is then in the file, or waits for the
//    choice of the person.
// 3. came-back: a shape that a person deleted, or undid, is in neither.
// 4. move-lost: a shape that only one pane moved or took away is where that pane left it.
// 5. silent-overwrite: a save by itself only replaces a text that a board got or the app wrote.
// 6. endless-writes: with nobody drawing, nothing is written and no board gets a scene.
// 7. question-without-a-reason: the notice only comes when another program wrote.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { VirtualHostClock } from "@anomaly/tear/host";
import { createDrawingFiles, createSceneMarks, hasToldAll, type DrawingBoard, type DrawingFile } from "../../../apps/desktop/src/components/drawing-files.ts";

const PATH = "/ws/one.excalidraw";
const MAX_STEPS = 80;
interface Shape { id: string; x: number; version: number; versionNonce: number }
const text = (shapes: readonly Shape[]) => JSON.stringify({ type: "excalidraw", elements: shapes });
const shapesIn = (content: string): Shape[] => (JSON.parse(content) as { elements: Shape[] }).elements;
/** What the page compares: not what Excalidraw counts by itself. */
const plain = (shapes: readonly Shape[]) => shapes.map(({ id, x }) => `${id}@${x}`).join();
type Marks = ReturnType<typeof createSceneMarks<DrawingBoard>>;
type Scene = Parameters<Marks["give"]>[0];

type Pane = 0 | 1;
type Act =
  | { op: "stroke" | "move" | "erase" | "undo" | "down" | "up"; pane: Pane }
  | { op: "outside" | "event" | "keepMine" | "useDisk" | "settle" }
  | { op: "wait"; ms: number }
  /** How long the next scenes take to reach the boards. */
  | { op: "slow"; ms: number };

interface Page {
  file: DrawingFile;
  marks: Marks;
  shapes: Shape[];
  pictures: Record<string, unknown>;
  told: Shape[];
  /** What was told before each report of the last moments. */
  sent: { at: number; before: Shape[] }[];
  /** `isDue`: the shape was a stroke that must not be lost. */
  steps: { op: "add" | "move" | "erase"; shape: Shape; isDue?: boolean }[];
  isDown: boolean;
  loadedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  repeat?: ReturnType<typeof setTimeout>;
  coming?: ReturnType<typeof setTimeout>;
}
interface App {
  clock: VirtualHostClock;
  files: ReturnType<typeof createDrawingFiles>;
  disk: string;
  pages: Page[];
  delay: number;
  count: number;
  writes: number;
  given: number;
  /** The strokes that must be somewhere, and the shapes that must not. */
  drawn: Set<string>;
  gone: Set<string>;
  /** The panes that took each shape away. When both did, an undo in one can bring it
   *  back or not: that depends on who told it first. */
  takenBy: Map<string, Set<Pane>>;
  /** Every shape that the app was told of. */
  heard: Set<string>;
  /** What was in the file when another program wrote it, or was given up. */
  replaced: Set<string>;
  /** Where each moved shape was left, and by which panes. */
  moved: Map<string, { x: number; panes: Set<Pane> }>;
  known: Set<string>;
  hasOutside: boolean;
  chosen: boolean;
  settled: boolean;
  problems: string[];
}
interface Snap {
  disk: string;
  boards: Shape[][];
  steps: number[];
  isDown: boolean[];
  waiting: Shape[] | null;
  isHeld: boolean;
  hasOutside: boolean;
  settled: boolean;
  drawn: string[];
  gone: string[];
  moved: { id: string; x: number }[];
  problems: string[];
}

function report(app: App, page: Page) {
  for (const { id } of page.shapes) app.heard.add(id);
  const { scene, of, board } = page.marks.read({ elements: page.shapes, files: page.pictures });
  if (of !== "repeat") page.file.change(text(scene.elements as Shape[]), board);
}

/** `send` of the guest. */
function tell(app: App, page: Page) {
  clearTimeout(page.timer);
  if (plain(page.shapes) === plain(page.told)) return;
  page.sent = [...page.sent.filter(({ at }) => at > Date.now() - 300), { at: Date.now(), before: page.told }];
  page.told = page.shapes;
  report(app, page);
  clearTimeout(page.repeat);
  const left = page.loadedAt + 1_000 - Date.now();
  if (left > 0) page.repeat = setTimeout(() => report(app, page), left);
}

function tellSoon(app: App, page: Page) {
  clearTimeout(page.timer);
  page.timer = setTimeout(() => tell(app, page), 80);
}

/** `applyWaiting` and `mergeScene` of the guest. */
function take(app: App, page: Page, scene: Scene) {
  const pushed = scene.elements as Shape[];
  const known = new Map((page.sent.find(({ at }) => at > Date.now() - 300)?.before ?? page.told).map((one) => [one.id, plain([one])]));
  const mine = new Map(page.shapes.map((one) => [one.id, one]));
  const merged: Shape[] = [];
  for (const one of pushed) {
    const own = mine.get(one.id);
    mine.delete(one.id);
    if (known.get(one.id) !== plain([one])) merged.push(one);
    else if (own) merged.push(own);
  }
  for (const [id, one] of mine) if (!known.has(id)) merged.push(one);
  // What the person did in the last 80 ms, before the page told it, can stop here: with a
  // shape that the new scene does not have, or one that the page told in the last 300 ms.
  // The app never knows (it would need a change of the guest).
  for (const one of page.told) {
    const [own, now] = [page.shapes, merged].map((list) => list.find(({ id }) => id === one.id));
    if (!own && (now || !pushed.some(({ id }) => id === one.id))) app.gone.delete(one.id);
    if (own && own.x !== one.x && own.x !== now?.x) app.moved.get(one.id)?.panes.add(0).add(1);
  }
  if (plain(merged) !== plain(page.shapes)) page.steps = [];
  page.shapes = merged;
  page.told = pushed;
  page.pictures = { ...scene.files };
  page.sent = [];
  page.loadedAt = Date.now();
  clearTimeout(page.repeat);
  clearTimeout(page.timer);
  if (plain(merged) !== plain(pushed)) tellSoon(app, page);
}

async function endTask() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

const appHost = host<App, Act, void, Snap>({
  clock: "virtual",
  open: async (ctx) => {
    const start: Shape[] = ["start", "other"].map((id) => ({ id, x: 0, version: 1, versionNonce: 1 }));
    const app: App = {
      clock: ctx.clock!, disk: text(start), pages: [], delay: 0, count: 0, writes: 0, given: 0, drawn: new Set(["start", "other"]), gone: new Set(), replaced: new Set(), heard: new Set(), takenBy: new Map(),
      moved: new Map(), known: new Set([text(start)]), hasOutside: false, chosen: false, settled: false, problems: [],
      files: createDrawingFiles({
        read: async () => app.disk,
        write: async (_path, content) => {
          if (!app.chosen && !app.known.has(app.disk)) app.problems.push(`silent-overwrite: ${app.disk} by ${content}`);
          app.known.add(content);
          app.disk = content;
          app.writes += 1;
        },
      }),
    };
    for (let at = 0; at < 2; at += 1) {
      const show = (shapes: Shape[]) => {
        app.given += 1;
        const scene = page.marks.give({ elements: shapes }, page.file.board());
        app.known.add(text(shapes));
        clearTimeout(page.coming);
        if (app.delay === 0) take(app, page, scene);
        else page.coming = setTimeout(() => take(app, page, scene), app.delay);
      };
      const sceneOf = async () => ({ elements: page.shapes, appState: { cursorButton: page.isDown ? "down" : "up" } });
      const page: Page = {
        marks: createSceneMarks<DrawingBoard>(), shapes: start, pictures: {}, told: start, sent: [], steps: [], isDown: false, loadedAt: 0,
        file: app.files.open(PATH, () => {}, () => { void page.file.read().then((content) => show(shapesIn(content))); }, {
          ask: async () => ((await hasToldAll(sceneOf)) ? "settled" : "busy"),
          follow: (scene) => show(scene.elements as Shape[]),
        }),
      };
      await page.file.read();
      page.pictures = { ...page.marks.give({ elements: start }, page.file.board()).files };
      app.pages.push(page);
    }
    return app;
  },
  act: async (app, a) => {
    app.settled = false;
    const page = "pane" in a ? app.pages[a.pane]! : app.pages[0]!;
    const next = (one: Shape, x = one.x): Shape => ({ ...one, x, version: one.version + 1, versionNonce: (++app.count * 7919) % 1_000 });
    const leaveAt = (id: string, x: number) => {
      const panes = app.moved.get(id)?.panes ?? new Set<Pane>();
      if ("pane" in a) panes.add(a.pane);
      app.moved.set(id, { x, panes });
    };
    /** Which move is the last one is no more of one pane alone. */
    const forgetMoves = () => {
      for (const { panes } of app.moved.values()) panes.add(0).add(1);
    };
    const add = (shape: Shape) => {
      page.shapes = [...page.shapes, shape];
      app.drawn.add(shape.id);
      app.gone.delete(shape.id);
    };
    const remove = (id: string) => {
      page.shapes = page.shapes.filter((one) => one.id !== id);
      app.drawn.delete(id);
      // On top of a new scene, and taken away in the 80 ms before the page tells it again:
      // the page then has nothing to tell, and the app only knows the first report.
      if (!app.heard.has(id) || page.told.some((one) => one.id === id)) app.gone.add(id);
      const panes = app.takenBy.get(id) ?? new Set<Pane>();
      if ("pane" in a) panes.add(a.pane);
      app.takenBy.set(id, panes);
    };
    const move = (id: string, x: number) => {
      page.shapes = page.shapes.map((one) => (one.id === id ? next(one, x) : one));
      leaveAt(id, x);
    };
    switch (a.op) {
      case "stroke": {
        const shape: Shape = { id: `s${++app.count}`, x: 0, version: 1, versionNonce: app.count };
        add(shape);
        page.steps.push({ op: "add", shape });
        tellSoon(app, page);
        break;
      }
      case "move": {
        const shape = page.shapes[0]!;
        page.steps.push({ op: "move", shape });
        move(shape.id, ++app.count);
        tellSoon(app, page);
        break;
      }
      case "erase": {
        const shape = page.shapes.at(-1)!;
        page.steps.push({ op: "erase", shape, isDue: app.drawn.has(shape.id) });
        remove(shape.id);
        tellSoon(app, page);
        break;
      }
      case "undo": {
        const { op, shape, isDue } = page.steps.pop()!;
        const isThere = page.shapes.some(({ id }) => id === shape.id);
        if (op === "add" && isThere) remove(shape.id);
        if (op === "move" && isThere) move(shape.id, shape.x);
        if (op === "erase" && !isThere) {
          add(next(shape));
          // It is as it was in a file that another program replaced, or was given up: no news.
          if (!isDue || app.replaced.has(shape.id)) app.drawn.delete(shape.id);
        }
        tellSoon(app, page);
        break;
      }
      case "down":
        page.isDown = true;
        break;
      case "up": {
        page.isDown = false;
        const shape: Shape = { id: `s${++app.count}`, x: 0, version: 1, versionNonce: app.count };
        add(shape);
        page.steps.push({ op: "add", shape });
        tell(app, page);
        break;
      }
      case "outside": {
        // What is in the file goes by the hand of the other program.
        for (const { id } of shapesIn(app.disk)) {
          app.drawn.delete(id);
          app.replaced.add(id);
        }
        forgetMoves();
        app.hasOutside = true;
        app.disk = text([{ id: `theirs${++app.count}`, x: 0, version: 1, versionNonce: 1 }]);
        break;
      }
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
      case "useDisk": {
        // Gives up what the app was ever told. What a page did not tell yet stays.
        for (const id of app.heard) {
          app.drawn.delete(id);
          app.replaced.add(id);
        }
        forgetMoves();
        app.gone.clear();
        await app.files.useDisk(PATH, async () => true);
        break;
      }
      case "settle": {
        for (const one of app.pages) one.isDown = false;
        app.files.changedOnDisk((path) => path === PATH);
        const pass = async (ms: number) => {
          for (let i = 0; i < ms / 50; i += 1) {
            await app.clock.advanceMs(50);
            await endTask();
          }
        };
        await pass(5_000);
        const { given, writes } = app;
        // Our own writes wake the watcher too.
        app.files.changedOnDisk((path) => path === PATH);
        await pass(2_500);
        if (app.writes !== writes || app.given !== given) app.problems.push(`endless-writes: ${app.writes - writes} writes, ${app.given - given} scenes`);
        app.settled = true;
        break;
      }
    }
    await endTask();
  },
  observe: (app) => {
    const isClear = (id: string) => (app.takenBy.get(id)?.size ?? 0) < 2;
    const waiting = app.files.unsavedChanges()[0]?.scene;
    return {
      disk: app.disk, boards: app.pages.map(({ shapes }) => [...shapes]), steps: app.pages.map(({ steps }) => steps.length), isDown: app.pages.map(({ isDown }) => isDown),
      waiting: waiting === undefined ? null : shapesIn(waiting), isHeld: app.files.isHeld(PATH), hasOutside: app.hasOutside, settled: app.settled,
      drawn: [...app.drawn].filter(isClear), gone: [...app.gone].filter(isClear), moved: [...app.moved].filter(([id, { panes }]) => new Set([...panes, ...(app.takenBy.get(id) ?? [])]).size === 1).map(([id, { x }]) => ({ id, x })), problems: [...app.problems],
    };
  },
  close: (app) => {
    for (const page of app.pages) {
      for (const timer of [page.timer, page.repeat, page.coming]) clearTimeout(timer);
      page.file.close();
    }
  },
});

const wait = (ms: number): Act => ({ op: "wait", ms });
const by = (op: "stroke" | "move" | "erase" | "undo" | "down" | "up", pane: Pane): Act => ({ op, pane });
const SETTLE: Act = { op: "settle" };
/** The orders that the search must always meet, each one from the state the last one left. */
const FIRST: Act[] = [
  // The defect of the card: a stroke is saved in one, and then the other one draws.
  by("stroke", 0), wait(600), by("stroke", 1), SETTLE,
  by("stroke", 0), by("stroke", 1), SETTLE,
  by("erase", 0), wait(90), by("stroke", 1), SETTLE,
  by("move", 0), wait(90), by("move", 1), SETTLE,
  by("stroke", 0), wait(90), by("stroke", 1), wait(90), by("undo", 0), SETTLE,
  // The scene of the other one is on its way.
  { op: "slow", ms: 40 }, by("stroke", 0), wait(610), by("stroke", 1), SETTLE,
  { op: "slow", ms: 600 }, by("stroke", 0), wait(610), by("stroke", 1), SETTLE, { op: "slow", ms: 0 },
  by("stroke", 0), wait(90), { op: "outside" }, SETTLE, by("stroke", 1), SETTLE, { op: "keepMine" }, SETTLE,
];

export default test<Act, null, { app: typeof appHost }>({
  id: "drawing-both-panes: the same drawing in both panes stays one [MRK-351]",
  maxSteps: MAX_STEPS,
  hosts: { app: appHost },
  state: () => null,
  choices(w): Choice<Act>[] {
    if (w.step >= 1 && w.step <= FIRST.length) return [choice<Act>(FIRST[w.step - 1]!, 1)];
    if (w.step >= MAX_STEPS) return [choice<Act>(SETTLE)];
    const s = w.snapshots.app;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "outside" }, 1), choice<Act>({ op: "event" }, 3), choice<Act>(SETTLE, 3),
      ...[10, 60, 90, 130, 420].map((ms) => choice<Act>(wait(ms), 3)),
      ...[0, 4, 40, 600].map((ms) => choice<Act>({ op: "slow", ms }, 1)),
    ];
    for (const pane of [0, 1] as const) {
      if (s.isDown[pane]) {
        out.push(choice<Act>(by("up", pane), 4));
        continue;
      }
      out.push(choice<Act>(by("stroke", pane), 3), choice<Act>(by("down", pane), 1));
      if (s.boards[pane]!.length > 0) out.push(choice<Act>(by("move", pane), 2), choice<Act>(by("erase", pane), 2));
      if (s.steps[pane]! > 0) out.push(choice<Act>(by("undo", pane), 3));
    }
    if (s.isHeld) out.push(choice<Act>({ op: "keepMine" }, 3), choice<Act>({ op: "useDisk" }, 3));
    return out;
  },
  act(w, a) { w.hosts.app.send(a); },
  check(w) {
    const s = w.snapshots.app;
    const shown = JSON.stringify(s);
    assert(s.problems.length === 0, s.problems[0]?.split(":")[0] ?? "none", shown);
    assert(!s.isHeld || s.hasOutside, "question-without-a-reason", shown);
    if (!s.settled) return;
    const [left, right] = s.boards as [Shape[], Shape[]];
    assert(plain(left) === plain(right), "boards-differ", shown);
    const now = s.isHeld ? s.waiting! : shapesIn(s.disk);
    assert(plain(left) === plain(now), "boards-differ", shown);
    for (const id of s.drawn) assert(now.some((one) => one.id === id), "stroke-lost", `${id}: ${shown}`);
    for (const id of s.gone) assert(!now.some((one) => one.id === id), "came-back", `${id}: ${shown}`);
    for (const { id, x } of s.moved) assert(!now.some((one) => one.id === id && one.x !== x), "move-lost", `${id}: ${shown}`);
  },
});
