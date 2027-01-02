// The join of two canvases of one drawing (MRK-351). Each canvas tells its whole scene,
// with no word on what changed or was deleted, so three scenes are compared: what the
// canvas had (`base`), what it tells now (`mine`), and what the app has (`theirs`).
//
// A shape that only one side changed is the one of that side. When both changed it, the
// rule is the one of Excalidraw (`reconcileElements`, 0.18.1): the higher `version`, and
// with the same one, the lower `versionNonce`. That function is in the page of the
// drawing, not here, and it needs the deleted shapes, which the page does not tell.
// A deleted shape stays deleted, also when the other side changed it.

type Fields = Record<string, unknown>;
interface Parts { elements: Fields[]; appState: Fields; files: Fields }

export const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the canvas fills in or counts by itself, with nobody drawing: `status` is
 *  whether a picture could be shown. The page of the drawing has the same list. */
const BOOKKEEPING = new Set(["index", "lastCommittedPoint", "status", "updated", "version", "versionNonce"]);

const plain = (value: unknown) => JSON.stringify(Array.isArray(value) && value.length === 0 ? null : value ?? null);

/** Do the two lists hold the same shapes? `before` can come from a file, which may
 *  leave out what the canvas then completes. */
export function hasSameShapes(before: readonly unknown[], after: readonly unknown[]): boolean {
  const kept = before.filter((shape) => !(isRecord(shape) && shape.isDeleted));
  return kept.length === after.length && kept.every((shape, at) => {
    const now = after[at];
    return isRecord(shape) && isRecord(now) && Object.keys(shape).every((key) =>
      BOOKKEEPING.has(key) || !(key in now) || plain(shape[key]) === plain(now[key]));
  });
}

/** Also what only one of them says counts: nothing that a person did is taken for the same. */
const isSameShape = (a: Fields, b: Fields) =>
  a === b || [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => BOOKKEEPING.has(key) || plain(a[key]) === plain(b[key]));

/** The parts of the text of a drawing, or null when it is not one. */
function partsOf(text: string): Parts | null {
  if (text.trim() === "") return { elements: [], appState: {}, files: {} };
  try {
    const drawing: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!isRecord(drawing)) return null;
    const { elements, appState, files } = drawing;
    return {
      elements: (Array.isArray(elements) ? elements : []).filter(isRecord).filter(({ isDeleted }) => !isDeleted),
      appState: isRecord(appState) ? appState : {},
      files: isRecord(files) ? files : {},
    };
  } catch {
    return null;
  }
}

/** The settings that are of the drawing, with what a new canvas of Excalidraw has. The
 *  others that a file can have (scroll, zoom, theme, selection) are the view of the person. */
export const NEW_CANVAS: Fields = { viewBackgroundColor: "#ffffff", gridSize: 20, gridStep: 5, gridModeEnabled: false };

/** The settings of the drawing that are in `appState`. One that no canvas can have, as
 *  the `null` grid of an older file, says nothing. */
export const settingsOf = (appState: Fields = {}): Fields =>
  Object.fromEntries(Object.entries(appState).filter(([key, value]) =>
    Object.hasOwn(NEW_CANVAS, key) && typeof value === typeof NEW_CANVAS[key]));

/** The page always tells the settings of the drawing, and a file can leave them out. */
const settingOf = (appState: Fields, key: string) =>
  Object.hasOwn(NEW_CANVAS, key) ? { ...NEW_CANVAS, ...settingsOf(appState) }[key] : appState[key];

/** Do two texts show the same on a canvas? Any other setting that only one of them has is
 *  of the file: the page does not tell it. */
export function isSameScene(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  const [one, two] = [a, b].map((text) => (text === undefined ? null : partsOf(text)));
  if (!one || !two || one.elements.length !== two.elements.length) return false;
  const keys = Object.keys(one.appState).filter((key) => key in two.appState);
  return one.elements.every((shape, at) => isSameShape(shape, two.elements[at]!))
    && [...keys, ...Object.keys(NEW_CANVAS)].every((key) => plain(settingOf(one.appState, key)) === plain(settingOf(two.appState, key)))
    && plain(Object.keys(one.files).sort()) === plain(Object.keys(two.files).sort());
}

const byId = (shapes: readonly Fields[]) => new Map(shapes.map((shape) => [shape.id, shape]));

/** The rule of Excalidraw. Shapes with no version: the one that was told last. */
function newerOf(mine: Fields, theirs: Fields): Fields {
  const [a, b] = [Number(mine.version ?? 0), Number(theirs.version ?? 0)];
  if (a !== b) return a > b ? mine : theirs;
  return Number(mine.versionNonce ?? 0) <= Number(theirs.versionNonce ?? 0) ? mine : theirs;
}

/** `shapes` in the order of the side that moved some, or of `theirs`. What only the other
 *  side has goes before the shape that follows it there, or to the end. */
function inOrder(shapes: Map<unknown, Fields>, base: readonly Fields[], mine: readonly Fields[], theirs: readonly Fields[]): Fields[] {
  const ids = (list: readonly Fields[]) => list.map(({ id }) => id).filter((id) => shapes.has(id));
  const [before, own, other] = [ids(base), ids(mine), ids(theirs)];
  const inAll = new Set(before.filter((id) => own.includes(id) && other.includes(id)));
  const hasMoved = plain(own.filter((id) => inAll.has(id))) !== plain(before.filter((id) => inAll.has(id)));
  const [first, second] = hasMoved ? [own, other] : [other, own];
  const known = new Set(first);
  const waiting = new Map<unknown, unknown[]>();
  let run: unknown[] = [];
  for (const id of second) {
    if (!known.has(id)) run.push(id);
    else {
      waiting.set(id, run);
      run = [];
    }
  }
  return [...first.flatMap((id) => [...(waiting.get(id) ?? []), id]), ...run].map((id) => shapes.get(id)!);
}

/** `theirs` with what the canvas did since `base`. `isLossy`: a change of the canvas gave
 *  way to the other side. Texts that are not drawings cannot be joined: `mine` stays. */
export function joinDrawings(base: string, mine: string, theirs: string): { scene: string; isLossy: boolean } {
  const [before, own, other] = [partsOf(base), partsOf(mine), partsOf(theirs)];
  if (!before || !own || !other) return { scene: mine, isLossy: true };
  const [old, here, there] = [byId(before.elements), byId(own.elements), byId(other.elements)];
  const shapes = new Map<unknown, Fields>();
  let isLossy = false;
  for (const id of new Set([...there.keys(), ...here.keys()])) {
    const [was, a, b] = [old.get(id), here.get(id), there.get(id)];
    const isChanged = a !== undefined && was !== undefined && !hasSameShapes([was], [a]);
    if (!a || !b) {
      // Only one side has it: it is new there, or the other one deleted it.
      if (!was) shapes.set(id, (a ?? b)!);
      else if (isChanged) isLossy = true;
      continue;
    }
    // A page fills in the fields that the file leaves out, and that is no change of the person.
    const isOld = (now: Fields, there: Fields) => was !== undefined
      && (isSameShape(was, now) || (hasSameShapes([was], [now]) && !hasSameShapes([was], [there])));
    const isMineOld = isOld(a, b);
    const isTheirsOld = isOld(b, a);
    const one = isMineOld === isTheirsOld ? newerOf(a, b) : isMineOld ? b : a;
    shapes.set(id, one);
    if (one === b && (isChanged || !was) && !isSameShape(a, b)) isLossy = true;
  }
  const elements = inOrder(shapes, before.elements, own.elements, other.elements);

  const appState = { ...other.appState };
  for (const [key, value] of Object.entries(own.appState)) {
    const isChosen = plain(value) !== plain(settingOf(before.appState, key));
    if (isChosen || !(key in other.appState)) appState[key] = value;
  }

  // A picture goes when a side took it away, but never one that a shape uses.
  const used = new Set(elements.map(({ fileId }) => fileId));
  const files = Object.fromEntries(Object.entries({ ...other.files, ...own.files }).filter(([id]) =>
    used.has(id) || !(id in before.files) || (id in own.files && id in other.files)));
  return { scene: JSON.stringify({ ...JSON.parse(mine || "{}"), elements, appState, files }), isLossy };
}
