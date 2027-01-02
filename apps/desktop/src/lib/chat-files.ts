// The chats live in files (MRK-264): one `<name>.json` for each chat and one for the
// index, in `<app_data_dir>/chats`, through the `chats_*` commands of `chats.rs`. This is
// the storage that core uses in the app (`setChatStorage`): a copy of the files in memory,
// so a reader never waits, and each change goes to its file.
//
// What keeps a chat from being lost:
// - `want` has the newest text of each file that is not on the disk yet (null: delete it).
//   Only `send` writes, one file at a time, and a name stays in `want` until the disk has
//   it. So the last thing that the person did is the one that counts.
// - A file that was not read (`frozen`) is never written. What the person writes in that
//   chat, or in all of them when the folder does not answer (`offline`), goes to
//   `localStorage`, as in older versions, and the next start puts it in the files.
// - A file with something that this version cannot read is set aside before the first write
//   over it (`asideFirst`).
// - A text of `localStorage` leaves it only after its file was read back (`owed`).
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { isLossyPersistedMessages, type ChatStorage } from "@markdraw/core/ai-chat-sessions.ts";

export const INDEX_KEY = "markdraw-ai-chat-sessions";
export const MESSAGES_KEY_PREFIX = "markdraw-ai-chat-msgs-";
const INDEX = "index";

/** `chats_write` answers it for a chat that the person deleted in the meantime. */
const GONE = "GONE";

export function isChatFileName(name: string): boolean {
  return name === INDEX || /^chat-[a-z0-9-]{1,80}$/.test(name);
}

/** The file of a key of the storage, or null when the key is not of a chat. */
export function fileNameForKey(key: string): string | null {
  if (key === INDEX_KEY) return INDEX;
  if (!key.startsWith(MESSAGES_KEY_PREFIX)) return null;
  const id = key.slice(MESSAGES_KEY_PREFIX.length);
  return id !== INDEX && isChatFileName(id) ? id : null;
}

/** `unreadable` has the names of the history, three at most; `unreadableMore` counts the others. */
export type ChatProblem =
  | { kind: "load"; unreadable: string[]; unreadableMore: number }
  | { kind: "write" };

export interface ChatFileStorageDeps {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** The `localStorage`, where older versions had the chats. */
  source?: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key"> & { readonly length: number };
  onProblem?: (problem: ChatProblem) => void;
  /** How long the whole read may take before the app opens without the rest. */
  readLimitMs?: number;
  readConcurrency?: number;
  now?: () => number;
}

export interface ChatLoadResult {
  /** The folder did not answer: this run keeps the chats in `localStorage`. */
  degraded: boolean;
  unreadable: string[];
}

export interface ChatFileStorage extends ChatStorage {
  load: () => Promise<ChatLoadResult>;
  /** Sends again what the disk does not have, and waits for it, `limitMs` at most. */
  flush: (limitMs?: number) => Promise<boolean>;
  isDegraded: () => boolean;
  pendingNames: () => string[];
  setProblemReporter: (reporter: (problem: ChatProblem) => void) => void;
}

/** The end of the page, or of the app: first what the open chats did not store yet,
 *  then what the disk does not have. */
export function createChatSave(
  sessions: { flushAll: () => void },
  files: Pick<ChatFileStorage, "flush"> | null,
): { flush: (limitMs?: number) => Promise<void> } {
  return {
    flush: async (limitMs) => {
      sessions.flushAll();
      await files?.flush(limitMs);
    },
  };
}

let activeStorage: ChatFileStorage | null = null;
export function installChatFileStorage(storage: ChatFileStorage): void {
  activeStorage = storage;
}
export function getChatFileStorage(): ChatFileStorage | null {
  return activeStorage;
}

type Messages = Record<string, unknown>[];
type Meta = Record<string, unknown> & { id: string };
interface Index { sessions: Meta[]; activeId: string | null }

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseMessages(text: string): Messages | null {
  const value = parsed(text);
  return Array.isArray(value) ? value : null;
}

/** The entries that have a name. What else is wrong with one is for `repaired`. */
function parseIndex(text: string | null | undefined): Index | null {
  const value = parsed(text ?? "") as { sessions?: unknown; activeId?: unknown } | null | undefined;
  if (!Array.isArray(value?.sessions)) return null;
  const sessions = value.sessions.filter((entry): entry is Meta => typeof entry?.id === "string");
  return { sessions, activeId: typeof value.activeId === "string" ? value.activeId : null };
}

function isPrefix(shorter: Messages, longer: Messages): boolean {
  return shorter.length <= longer.length && shorter.every((m, i) => JSON.stringify(m) === JSON.stringify(longer[i]));
}

function titleOf(messages: Messages): string {
  const first = messages.find((m) => m?.role === "user" && typeof m.content === "string");
  const line = String(first?.content ?? "").replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line;
}

function isMeta(m: Meta): boolean {
  return isChatFileName(m.id) && typeof m.title === "string"
    && typeof m.createdAt === "number" && typeof m.lastActiveAt === "number"
    && typeof m.isArchived === "boolean" && typeof m.isOpen === "boolean"
    && (m.isPinned === undefined || typeof m.isPinned === "boolean")
    && (m.mode === undefined || ["ask", "build", "plan"].includes(String(m.mode)));
}

/** A name that the same text always gives: a migration that stopped and starts again makes
 *  the same file, not one more. */
function nameFrom(text: string): string {
  const hash = (start: number) => {
    let h = start;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(36);
  };
  return `chat-moved-${hash(0x811c9dc5)}-${hash(0x1b873593)}-${text.length.toString(36)}`;
}

/** The answer, or an error when it takes more than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer")), Math.max(0, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

export function createChatFileStorage(deps: ChatFileStorageDeps = {}): ChatFileStorage {
  const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
    (deps.invoke ?? tauriInvoke)(cmd, args) as Promise<T>;
  const source = deps.source ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  const readLimitMs = deps.readLimitMs ?? 5_000;
  const readConcurrency = deps.readConcurrency ?? 4;
  const now = deps.now ?? Date.now;

  /** What the page reads, by file name. */
  const memory = new Map<string, string>();
  const want = new Map<string, string | null>();
  const frozen = new Set<string>();
  const asideFirst = new Set<string>();
  /** Entries of an index that the page does not get, for the next start. */
  const unseen = new Map<string, Meta>();
  /** The keys of `localStorage` that a file has to have before they leave. */
  const owed = new Map<string, string>();
  const busy = new Map<string, Promise<void>>();
  let offline = false;
  let loading: Promise<ChatLoadResult> | undefined;
  let toldWrite = false;
  let report = deps.onProblem;
  const untold: ChatProblem[] = [];

  function tell(problem: ChatProblem): void {
    if (report) report(problem);
    else untold.push(problem);
  }

  function tellWrite(): void {
    if (toldWrite) return;
    toldWrite = true;
    tell({ kind: "write" });
  }

  /** Sends what the file `name` has to get, after what is on its way to it. */
  function send(name: string): void {
    const run = (busy.get(name) ?? Promise.resolve()).then(() => sendNow(name)).catch(tellWrite).finally(() => {
      if (busy.get(name) === run) busy.delete(name);
    });
    busy.set(name, run);
  }

  async function sendNow(name: string): Promise<void> {
    if (asideFirst.has(name)) {
      await call("chats_set_aside", { name });
      asideFirst.delete(name);
    }
    const text = want.get(name);
    if (text === undefined) return;
    try {
      await (text === null ? call("chats_delete", { name }) : call("chats_write", { name, text }));
    } catch (error) {
      // The person deleted this chat: that is its end.
      if ((error instanceof Error ? error.message : String(error)).trim() !== GONE) throw error;
    }
    const key = owed.get(name);
    if (key !== undefined && text !== null && await within(call("chats_read", { name }), readLimitMs) !== text) throw new Error("not what was written");
    if (want.get(name) === text) want.delete(name);
    if (key !== undefined) leave(name, key);
  }

  /** The key leaves `localStorage`; the index when no chat is left there. */
  function leave(name: string, key: string): void {
    owed.delete(name);
    if (key !== INDEX_KEY) source?.removeItem(key);
    if (!owed.has(INDEX) && !frozen.has(INDEX) && ![...oldTexts().keys()].some((left) => left !== INDEX_KEY)) source?.removeItem(INDEX_KEY);
  }

  function put(name: string, text: string | null): void {
    want.set(name, text);
    // What failed before goes again with each change.
    for (const waiting of new Set([name, ...want.keys()])) if (waiting === name || !busy.has(waiting)) send(waiting);
  }

  /** Keeps a text that has no file in this run. */
  function putOld(name: string, text: string): void {
    const index = name === INDEX && unseen.size > 0 ? parseIndex(text) : null;
    if (index) text = JSON.stringify({ ...index, sessions: [...index.sessions, ...unseen.values()] });
    try {
      source?.setItem(name === INDEX ? INDEX_KEY : MESSAGES_KEY_PREFIX + name, text);
    } catch {
      tellWrite();
    }
  }

  function setItem(key: string, text: string): void {
    const name = fileNameForKey(key);
    if (name === null || memory.get(name) === text) return;
    memory.set(name, text);
    if (offline || frozen.has(name)) putOld(name, text);
    else put(name, text);
  }

  function removeItem(key: string): void {
    const name = fileNameForKey(key);
    if (name === null) return;
    memory.delete(name);
    // Also there, or the next start brings it back. A chat that got another name
    // on its way to a file is there with the one it had.
    const oldKey = owed.get(name);
    source?.removeItem(key);
    if (oldKey !== undefined) leave(name, oldKey);
    // A file that was not read stays: nobody saw what it has.
    if (!offline && !frozen.has(name)) put(name, null);
  }

  /** The chats that are in `localStorage`. */
  function oldTexts(): Map<string, string> {
    const found = new Map<string, string>();
    for (let i = 0; i < (source?.length ?? 0); i++) {
      const key = source!.key(i);
      const text = key === INDEX_KEY || key?.startsWith(MESSAGES_KEY_PREFIX) ? source!.getItem(key!) : null;
      if (text !== null) found.set(key!, text);
    }
    return found;
  }

  /** The files, `readConcurrency` at a time and the index first. Undefined: it was not read. */
  async function readAll(names: string[], until: number): Promise<Map<string, string | null | undefined>> {
    const read = new Map<string, string | null | undefined>();
    const one = async (name: string) => {
      const left = until - now();
      read.set(name, left <= 0 ? undefined : await within(call<string | null>("chats_read", { name }), left).catch(() => undefined));
    };
    if (names.includes(INDEX)) await one(INDEX);
    const rest = names.filter((name) => name !== INDEX);
    await Promise.all(Array.from({ length: readConcurrency }, async () => {
      for (let name = rest.shift(); name !== undefined; name = rest.shift()) await one(name);
    }));
    return read;
  }

  async function read(): Promise<ChatLoadResult> {
    const until = now() + readLimitMs;
    const old = oldTexts();
    const names = await within(call<string[]>("chats_list"), readLimitMs).catch(() => null);
    if (!Array.isArray(names)) {
      offline = true;
      for (const [key, text] of old) {
        const name = fileNameForKey(key);
        if (name !== null) memory.set(name, text);
      }
      for (const meta of parseIndex(old.get(INDEX_KEY))?.sessions ?? []) if (!isChatFileName(meta.id)) unseen.set(meta.id, meta);
      tell({ kind: "load", unreadable: [], unreadableMore: 0 });
      return { degraded: true, unreadable: [] };
    }

    const unreadable: string[] = [];
    const damaged: string[] = [];
    for (const [name, text] of await readAll(names, until)) {
      if (text === undefined) {
        frozen.add(name);
        unreadable.push(name);
      } else if (text !== null && !(name === INDEX ? parseIndex(text) : parseMessages(text))) {
        asideFirst.add(name);
        damaged.push(name);
      } else if (text !== null) {
        memory.set(name, text);
        if (name !== INDEX && isLossyPersistedMessages(text)) asideFirst.add(name);
      }
    }

    const before = memory.get(INDEX);
    const fromDisk = parseIndex(before);
    const fromOld = parseIndex(old.get(INDEX_KEY));
    const metas = new Map((fromDisk?.sessions ?? []).map((m) => [m.id, m]));
    const places = new Map(metas);
    for (const meta of fromOld?.sessions ?? []) {
      const id = isChatFileName(meta.id) ? meta.id : nameFrom(meta.id);
      const there = places.get(id);
      const older = { ...meta, id };
      if (!there || (!isMeta(there) && isMeta(older))) places.set(id, older);
    }
    const moved: string[] = [];
    const spoiled: string[] = [];
    for (const [key, text] of old) {
      if (key === INDEX_KEY) continue;
      const oldId = key.slice(MESSAGES_KEY_PREFIX.length);
      const id = fileNameForKey(key) ?? nameFrom(oldId);
      const messages = parseMessages(text);
      if (frozen.has(id)) {
        // Not over a file that nobody read: it waits there for the next start.
        if (messages) memory.set(id, text);
        continue;
      }
      const there = memory.get(id);
      const thereMessages = there === undefined ? null : parseMessages(there);
      if (messages && thereMessages && isPrefix(messages, thereMessages)) {
        source?.removeItem(key);
        continue;
      }
      let name = id;
      if (!messages || damaged.includes(id) || (thereMessages && !isPrefix(thereMessages, messages))) {
        // Two chats, or a text that is no chat: a file of its own, and the other one stays.
        name = nameFrom(`${oldId}\n${text}`);
        const meta = places.get(id);
        if (messages && meta && !places.has(name)) places.set(name, { ...meta, id: name, isOpen: false });
      }
      owed.set(name, key);
      want.set(name, text);
      if (messages) memory.set(name, text);
      (messages ? moved : spoiled).push(name);
    }

    // Each chat that has messages is in the index, with what is known about it.
    for (const [id, text] of memory) {
      if (id === INDEX) continue;
      const meta = places.get(id);
      if (meta && isMeta(meta)) {
        metas.set(id, meta);
        continue;
      }
      const messages = parseMessages(text)!;
      const title = typeof meta?.title === "string" && meta.title ? meta.title : titleOf(messages);
      metas.set(id, { id, title, createdAt: now(), lastActiveAt: now(), isArchived: false, isOpen: false });
    }
    // One that was not read keeps its place.
    for (const id of frozen) if (places.has(id)) metas.set(id, places.get(id)!);
    // In the order that the person had them.
    const sessions = [...new Set([...places.keys(), ...metas.keys()])].flatMap((id) => metas.get(id) ?? []).filter(isMeta);
    const active = fromDisk ? fromDisk.activeId : fromOld?.activeId ?? null;
    const activeId = active === null || isChatFileName(active) ? active : nameFrom(active);
    const index = JSON.stringify({ sessions, activeId: sessions.some((m) => m.id === activeId) ? activeId : null });
    if (sessions.length > 0 || names.includes(INDEX)) memory.set(INDEX, index);
    if (frozen.has(INDEX)) {
      for (const [id, meta] of places) if (!memory.has(id)) unseen.set(id, meta);
    } else {
      if (old.has(INDEX_KEY)) owed.set(INDEX, INDEX_KEY);
      if (owed.has(INDEX) || (memory.has(INDEX) && index !== before)) want.set(INDEX, index);
    }

    const lost = [...unreadable, ...damaged];
    if (lost.length > 0) {
      const titles = lost.map((name) => places.get(name)?.title).filter((title): title is string => typeof title === "string" && title !== "");
      const shown = titles.slice(0, 3);
      const count = lost.filter((name) => name !== INDEX).length;
      tell({ kind: "load", unreadable: shown, unreadableMore: shown.length > 0 ? count - shown.length : 0 });
    }
    // The page does not wait for these. The index goes last: a stop before it leaves the old one.
    for (const name of new Set([...damaged, ...moved, ...spoiled])) send(name);
    void Promise.all(busy.values()).then(() => {
      send(INDEX);
      for (const name of spoiled) {
        if (!want.has(name)) asideFirst.add(name);
        send(name);
      }
    });
    return { degraded: false, unreadable };
  }

  async function settle(): Promise<boolean> {
    for (const name of want.keys()) send(name);
    while (busy.size > 0) await Promise.all(busy.values());
    return want.size === 0;
  }

  return {
    getItem: (key) => {
      const name = fileNameForKey(key);
      return name === null ? null : memory.get(name) ?? null;
    },
    setItem,
    removeItem,
    load: () => (loading ??= read()),
    flush: (limitMs = 2_000) => within(settle(), limitMs).catch(() => false),
    isDegraded: () => offline,
    pendingNames: () => [...want.keys()],
    setProblemReporter: (reporter) => {
      report = reporter;
      for (const problem of untold.splice(0)) reporter(problem);
    },
  };
}
