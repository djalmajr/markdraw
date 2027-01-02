import { describe, expect, it } from "bun:test";
import { createChatFileStorage, createChatSave, fileNameForKey, isChatFileName } from "./chat-files.ts";

function sourceStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

interface FakeDisk {
  files: Map<string, string>;
  calls: string[];
  failList: boolean;
  failReads: Set<string>;
  hangReads: Set<string>;
  failWrites: Set<string>;
  failDeletes: Set<string>;
  failSetAside: Set<string>;
  writeErrors: Map<string, Error>;
  listDelayMs: number;
  inFlightReads: number;
  maxInFlightReads: number;
}

function fakeDisk(seed: Record<string, string> = {}): FakeDisk {
  return {
    files: new Map(Object.entries(seed)),
    calls: [],
    failList: false,
    failReads: new Set(),
    hangReads: new Set(),
    failWrites: new Set(),
    failDeletes: new Set(),
    failSetAside: new Set(),
    writeErrors: new Map(),
    listDelayMs: 0,
    inFlightReads: 0,
    maxInFlightReads: 0,
  };
}

function fakeInvoke(disk: FakeDisk) {
  return async (cmd: string, args: Record<string, unknown> = {}) => {
    disk.calls.push(cmd);
    const name = String(args.name ?? "");
    if (cmd === "chats_list") {
      if (disk.listDelayMs) await new Promise((r) => setTimeout(r, disk.listDelayMs));
      if (disk.failList) throw new Error("folder refused");
      return [...disk.files.keys()].filter((n) => !n.includes(".set-aside-")).sort();
    }
    if (cmd === "chats_read") {
      disk.inFlightReads += 1;
      disk.maxInFlightReads = Math.max(disk.maxInFlightReads, disk.inFlightReads);
      try {
        if (disk.hangReads.has(name)) await new Promise(() => {});
        if (disk.failReads.has(name)) throw new Error("cannot read");
        return disk.files.get(name) ?? null;
      } finally {
        disk.inFlightReads -= 1;
      }
    }
    if (cmd === "chats_write") {
      const text = String(args.text ?? "");
      const special = disk.writeErrors.get(name);
      if (special) throw special;
      if (disk.failWrites.has(name)) throw new Error("disk full");
      if (text.length > 32 * 1024 * 1024) throw new Error("the chat is too large");
      disk.files.set(name, text);
      return undefined;
    }
    if (cmd === "chats_delete") {
      if (disk.failDeletes.has(name)) throw new Error("delete refused");
      disk.files.delete(name);
      return undefined;
    }
    if (cmd === "chats_set_aside") {
      if (disk.failSetAside.has(name)) throw new Error("set aside refused");
      for (let n = 1; ; n++) {
        const aside = `${name}.set-aside-${n}`;
        if (!disk.files.has(aside)) {
          const text = disk.files.get(name);
          if (text !== undefined) disk.files.set(aside, text);
          disk.files.delete(name);
          return undefined;
        }
      }
    }
    throw new Error(`unexpected ${cmd}`);
  };
}

const index = (sessions: unknown[], activeId: string | null = null) => JSON.stringify({ sessions, activeId });
const meta = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `Chat ${id}`, createdAt: 1, lastActiveAt: 2, isArchived: false, isOpen: false, ...over,
});
const msgs = (...contents: string[]) => JSON.stringify(contents.map((content) => ({ role: "user", content })));

describe("names", () => {
  it("maps storage keys to files and refuses other names", () => {
    expect(fileNameForKey("markdraw-ai-chat-sessions")).toBe("index");
    expect(fileNameForKey("markdraw-ai-chat-msgs-chat-abc-1")).toBe("chat-abc-1");
    expect(fileNameForKey("markdraw-ai-chat-msgs-bad")).toBeNull();
    expect(fileNameForKey("markdraw-right-panel-tabs")).toBeNull();
    expect(isChatFileName("chat-")).toBe(false);
    expect(isChatFileName("chat-" + "x".repeat(80))).toBe(true);
  });
});

describe("load", () => {
  it("reads the index and each chat, with a few reads at a time", async () => {
    const disk = fakeDisk({
      index: index([meta("chat-a"), meta("chat-b")], "chat-a"),
      "chat-a": msgs("hello"),
      "chat-b": msgs("world"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    const result = await storage.load();
    expect(result).toEqual({ degraded: false, unreadable: [] });
    expect(storage.getItem("markdraw-ai-chat-sessions")).toBe(index([meta("chat-a"), meta("chat-b")], "chat-a"));
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("hello"));
    expect(disk.calls.filter((c) => c === "chats_read")).toHaveLength(3);
  });

  it("keeps 60 chats and reads them a few at a time", async () => {
    const files: Record<string, string> = { index: index(Array.from({ length: 60 }, (_, i) => meta(`chat-${i}`))) };
    for (let i = 0; i < 60; i++) files[`chat-${i}`] = msgs(`m${i}`);
    const disk = fakeDisk(files);
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    expect(storage.pendingNames()).toEqual([]);
    expect(disk.maxInFlightReads).toBeLessThanOrEqual(4);
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-59")).toBe(msgs("m59"));
  });

  it("a chat that cannot be read is named, does not stop the others, and is never written", async () => {
    const problems: unknown[] = [];
    const disk = fakeDisk({ index: index([meta("chat-a"), meta("chat-b")]), "chat-a": msgs("kept"), "chat-b": msgs("hidden") });
    disk.failReads.add("chat-b");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage(), onProblem: (p) => problems.push(p) });
    expect((await storage.load()).unreadable).toEqual(["chat-b"]);
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("kept"));
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-b")).toBeNull();
    expect(problems).toEqual([{ kind: "load", unreadable: ["Chat chat-b"], unreadableMore: 0 }]);
    storage.setItem("markdraw-ai-chat-msgs-chat-b", msgs("overwritten"));
    await storage.flush();
    expect(disk.files.get("chat-b")).toBe(msgs("hidden"));
  });

  it("a folder that does not answer: the run is in localStorage, and the next start puts all in the files", async () => {
    const problems: unknown[] = [];
    const disk = fakeDisk({ index: index([meta("chat-old", { title: "On the disk", isPinned: true })]), "chat-old": msgs("on disk") });
    disk.failList = true;
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-old"), meta("Odd/1", { title: "Odd" })]),
      "markdraw-ai-chat-msgs-chat-old": msgs("in memory"),
      "markdraw-ai-chat-msgs-Odd/1": msgs("odd"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source, onProblem: (p) => problems.push(p) });
    expect((await storage.load()).degraded).toBe(true);
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-old")).toBe(msgs("in memory"));
    storage.setItem("markdraw-ai-chat-msgs-chat-new", msgs("new chat"));
    storage.setItem("markdraw-ai-chat-sessions", index([meta("chat-old"), meta("chat-new", { title: "New", isPinned: true })]));
    disk.failList = false;
    expect(await storage.flush()).toBe(true);
    expect(disk.calls).toEqual(["chats_list"]);
    expect(problems).toEqual([{ kind: "load", unreadable: [], unreadableMore: 0 }]);

    const next = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await next.load();
    await next.flush();
    const sessions = JSON.parse(disk.files.get("index")!).sessions as { id: string; title: string; isPinned?: boolean }[];
    expect(sessions.map((m) => [m.title, m.isPinned === true, disk.files.get(m.id)])).toEqual([
      ["On the disk", true, msgs("on disk")], ["New", true, msgs("new chat")], ["Odd", false, msgs("odd")], ["On the disk", true, msgs("in memory")],
    ]);
    expect(source.map.size).toBe(0);
  });

  it("an answer that is no list is a folder that does not answer: the chats of localStorage are on the screen", async () => {
    const source = sourceStorage({ "markdraw-ai-chat-msgs-chat-a": msgs("kept") });
    const storage = createChatFileStorage({ invoke: async () => undefined, source });
    expect((await storage.load()).degraded).toBe(true);
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("kept"));
  });

  it("no room in localStorage while the folder does not answer: told once, and the chat stays on the screen", async () => {
    const problems: { kind: string }[] = [];
    const disk = fakeDisk();
    disk.failList = true;
    const source = { ...sourceStorage(), length: 0, setItem: () => { throw new Error("quota"); } };
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source, onProblem: (p) => problems.push(p) });
    await storage.load();
    for (const text of ["one", "two"]) storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs(text));
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("two"));
    expect(problems.map((p) => p.kind)).toEqual(["load", "write"]);
  });

  it("a damaged chat file is set aside before anything is written with its name", async () => {
    const disk = fakeDisk({
      index: index([meta("chat-bad"), meta("chat-good")]),
      "chat-bad": "{not json",
      "chat-good": msgs("fine"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("chat-bad")).toBeUndefined();
    expect(disk.files.get("chat-bad.set-aside-1")).toBe("{not json");
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-bad")).toBeNull();
    expect(disk.calls.filter((c) => c === "chats_set_aside")).toHaveLength(1);
  });

  it("a lost index is made again from the chat files, closed, named from the first message", async () => {
    const disk = fakeDisk({ "chat-one": msgs("first message here", "reply") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    const rebuilt = JSON.parse(storage.getItem("markdraw-ai-chat-sessions")!);
    expect(rebuilt.sessions).toHaveLength(1);
    expect(rebuilt.sessions[0]).toMatchObject({ id: "chat-one", title: "first message here", isOpen: false, isArchived: false });
    expect(JSON.parse(disk.files.get("index")!)).toEqual(rebuilt);
  });

  it("a chat file the index does not name comes back closed", async () => {
    const disk = fakeDisk({
      index: index([meta("chat-known")]),
      "chat-known": msgs("known"),
      "chat-orphan": msgs("orphan first"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    const parsed = JSON.parse(storage.getItem("markdraw-ai-chat-sessions")!);
    expect(parsed.sessions.map((s: { id: string }) => s.id)).toContain("chat-orphan");
    expect(parsed.sessions.find((s: { id: string }) => s.id === "chat-orphan").isOpen).toBe(false);
  });
});

describe("migration from localStorage", () => {
  it("writes each name, reads it back, and only then leaves localStorage", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a", { isOpen: true })], "chat-a"),
      "markdraw-ai-chat-msgs-chat-a": msgs("migrated"),
    });
    const disk = fakeDisk();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("chat-a")).toBe(msgs("migrated"));
    expect(JSON.parse(disk.files.get("index")!).sessions[0].id).toBe("chat-a");
    expect(source.map.size).toBe(0);
  });

  it("when one list is the beginning of the other, the longer one stays", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("one", "two", "three"),
    });
    const disk = fakeDisk({
      index: index([meta("chat-a")]),
      "chat-a": msgs("one", "two"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("chat-a")).toBe(msgs("one", "two", "three"));
    expect(source.map.size).toBe(0);
  });

  it("when neither is the beginning of the other, both stay, the localStorage one as another chat", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("local only"),
    });
    const disk = fakeDisk({
      index: index([meta("chat-a")]),
      "chat-a": msgs("file only"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("chat-a")).toBe(msgs("file only"));
    const sessions = JSON.parse(disk.files.get("index")!).sessions;
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s: { id: string }) => s.id !== "chat-a");
    expect(disk.files.get(other.id)).toBe(msgs("local only"));
    expect(source.map.size).toBe(0);
  });

  it("an id Rust refuses gets a new id and the chat is kept", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("weird/id", { title: "kept" })], "weird/id"),
      "markdraw-ai-chat-msgs-weird/id": msgs("kept text"),
    });
    const disk = fakeDisk();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    const sessions = JSON.parse(disk.files.get("index")!).sessions;
    expect(sessions).toHaveLength(1);
    expect(isChatFileName(sessions[0].id)).toBe(true);
    expect(disk.files.get(sessions[0].id)).toBe(msgs("kept text"));
    expect(source.map.size).toBe(0);
  });

  it("a stop in the middle keeps localStorage for the next start", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("again"),
    });
    const disk = fakeDisk();
    disk.failWrites.add("chat-a");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(source.map.size).toBe(2);
  });
});

describe("a person, a disk that fails, and new starts", () => {
  /** What the person has: name of the chat, its pin and its messages. */
  interface Said { title: string; isPinned: boolean; texts: string[] }

  it("random runs: each chat of the person is in the history after a start with a good disk", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed;
      const roll = (n: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * n);
      };
      const disk = fakeDisk();
      const source = sourceStorage();
      const person = new Map<string, Said>();
      let clock = 1;
      let made = 0;
      const say = (said: Said) => said.texts.push(`text ${clock++}`);
      const chat = (): Said => ({ title: `title ${clock++}`, isPinned: roll(2) === 0, texts: [] });
      const storeIndex = (ids: Iterable<string>) => index([...ids].map((id) => {
        const { title, isPinned } = person.get(id)!;
        return meta(id, { title, isPinned });
      }));
      // An older version left chats there, and maybe a start that stopped in the middle left some on the disk.
      for (let i = roll(4); i > 0; i--) {
        const id = roll(4) === 0 ? `Old_${made++}` : `chat-old-${made++}`;
        const said = chat();
        say(said);
        say(said);
        person.set(id, said);
        source.map.set(`markdraw-ai-chat-msgs-${id}`, msgs(...said.texts));
        if (isChatFileName(id) && roll(2) === 0) disk.files.set(id, msgs(said.texts[0]!));
      }
      if (person.size > 0) source.map.set("markdraw-ai-chat-sessions", storeIndex(person.keys()));

      const good = () => {
        disk.failList = false;
        for (const set of [disk.failReads, disk.hangReads, disk.failWrites, disk.failDeletes, disk.failSetAside]) set.clear();
      };
      const fail = () => {
        const names = [...disk.files.keys(), "index", ...person.keys()];
        for (const set of [disk.failReads, disk.hangReads, disk.failWrites, disk.failDeletes, disk.failSetAside]) {
          if (roll(3) === 0) set.add(names[roll(names.length)]!);
        }
        if (roll(4) === 0) disk.failList = true;
      };
      for (let start = 0; start < 3; start++) {
        good();
        fail();
        const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source, readLimitMs: 5, now: () => Date.now() });
        await storage.load();
        // The page: it writes only the entries that it has, as the app does.
        const shown = JSON.parse(storage.getItem("markdraw-ai-chat-sessions") ?? index([])).sessions as { id: string; title: string; isPinned?: boolean }[];
        const page = new Map(shown.map((m) => [m.id, m]));
        const keep = () => storage.setItem("markdraw-ai-chat-sessions", index([...page.values()]));
        for (let step = roll(6); step > 0; step--) {
          if (roll(3) === 0) good();
          const seen = [...page.keys()].filter((id) => storage.getItem(`markdraw-ai-chat-msgs-${id}`) !== null);
          const what = roll(3);
          if (what === 0 || seen.length === 0) {
            const id = `chat-new-${made++}`;
            const said = chat();
            say(said);
            person.set(id, said);
            page.set(id, meta(id, { title: said.title, isPinned: said.isPinned }));
            storage.setItem(`markdraw-ai-chat-msgs-${id}`, msgs(...said.texts));
            keep();
          } else if (what === 1) {
            const id = seen[roll(seen.length)]!;
            const texts = JSON.parse(storage.getItem(`markdraw-ai-chat-msgs-${id}`)!).map((m: { content: string }) => m.content);
            const said = [...person.values()].find((one) => one.texts.every((text, i) => texts[i] === text) && one.texts.length === texts.length);
            const text = `text ${clock++}`;
            said?.texts.push(text);
            storage.setItem(`markdraw-ai-chat-msgs-${id}`, msgs(...texts, text));
          } else {
            await storage.flush(20);
          }
        }
        // The app ends when the disk answers again, and everything that waits is written.
        good();
        await storage.flush(1_000);
        expect([seed, start, storage.pendingNames()]).toEqual([seed, start, []]);
      }

      good();
      const last = createChatFileStorage({ invoke: fakeInvoke(disk), source });
      await last.load();
      await last.flush();
      const history = JSON.parse(last.getItem("markdraw-ai-chat-sessions") ?? index([])).sessions as { id: string; title: string; isPinned?: boolean }[];
      const found = history.map((m) => ({
        title: m.title, isPinned: m.isPinned === true,
        texts: (JSON.parse(last.getItem(`markdraw-ai-chat-msgs-${m.id}`) ?? "[]") as { content: string }[]).map((one) => one.content),
      }));
      for (const said of person.values()) {
        // Another copy may be there too; this one has to be, with its name and its pin.
        expect([seed, found.filter((one) => one.title === said.title && one.isPinned === said.isPinned && said.texts.every((text, i) => one.texts[i] === text)).length > 0, said])
          .toEqual([seed, true, said]);
      }
      expect([...source.map.keys()]).toEqual([]);
    }
  }, 60_000);
});

describe("writes", () => {
  it("setItem changes the copy at once and sends the newest text, one write at a time", async () => {
    const disk = fakeDisk();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("first"));
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("first"));
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("second"));
    await storage.flush();
    expect(disk.files.get("chat-a")).toBe(msgs("second"));
  });

  it("a failed write is tried again with the next change and on flush, told once", async () => {
    const problems: unknown[] = [];
    const disk = fakeDisk();
    disk.failWrites.add("chat-a");
    const storage = createChatFileStorage({
      invoke: fakeInvoke(disk), source: sourceStorage(), onProblem: (p) => problems.push(p),
    });
    await storage.load();
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("kept in memory"));
    await storage.flush();
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("kept in memory"));
    expect(disk.files.has("chat-a")).toBe(false);
    expect(problems).toHaveLength(1);
    disk.failWrites.delete("chat-a");
    storage.setItem("markdraw-ai-chat-msgs-chat-b", msgs("retry trigger"));
    // The next change retries the failed write, without a flush.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(disk.files.get("chat-a")).toBe(msgs("kept in memory"));
    await storage.flush();
  });

  it("a GONE write is the end of the chat: no notice, no new try", async () => {
    const problems: unknown[] = [];
    const disk = fakeDisk();
    disk.writeErrors.set("chat-a", new Error("GONE"));
    const storage = createChatFileStorage({
      invoke: fakeInvoke(disk), source: sourceStorage(), onProblem: (p) => problems.push(p),
    });
    await storage.load();
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("back"));
    await storage.flush();
    expect(problems).toEqual([]);
    expect(storage.pendingNames()).toEqual([]);
  });

  it("removeItem deletes the file, and a write refused for size stays in memory", async () => {
    const disk = fakeDisk({ "chat-a": msgs("here") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    storage.removeItem("markdraw-ai-chat-msgs-chat-a");
    await storage.flush();
    expect(disk.files.has("chat-a")).toBe(false);
    storage.setItem("markdraw-ai-chat-msgs-chat-big", "x".repeat(32 * 1024 * 1024 + 1));
    await storage.flush();
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-big")).toHaveLength(32 * 1024 * 1024 + 1);
    expect(disk.files.has("chat-big")).toBe(false);
  });
});

describe("nothing is lost (MRK-264)", () => {
  it("G1: an unreadable index is never replaced by a rebuilt one", async () => {
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": msgs("kept") });
    disk.failReads.add("index");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    expect(disk.calls).not.toContain("chats_write");
    expect(disk.files.get("index")).toBe(index([meta("chat-a")]));
    storage.setItem("markdraw-ai-chat-sessions", index([meta("chat-a"), meta("chat-b")]));
    await storage.flush();
    expect(disk.calls).not.toContain("chats_write");
  });

  it("G1: migration never writes over a chat that could not be read", async () => {
    const disk = fakeDisk({ index: index([meta("chat-b")]), "chat-b": msgs("hidden") });
    disk.failReads.add("chat-b");
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-b")]),
      "markdraw-ai-chat-msgs-chat-b": msgs("from localStorage"),
    });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("chat-b")).toBe(msgs("hidden"));
  });

  it("G1: a damaged file whose set-aside was refused is never written over", async () => {
    const disk = fakeDisk({ index: "{bad", "chat-bad": "{bad" });
    disk.failSetAside.add("index");
    disk.failSetAside.add("chat-bad");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    expect(disk.calls).not.toContain("chats_write");
    expect(disk.files.get("chat-bad")).toBe("{bad");
  });

  it("G3: the index is read first, and a read that never ends does not stop the app", async () => {
    const disk = fakeDisk({
      index: index([meta("chat-a"), meta("chat-slow")]),
      "chat-a": msgs("fast"),
      "chat-slow": msgs("slow"),
    });
    disk.hangReads.add("chat-slow");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage(), readLimitMs: 50 });
    const t0 = Date.now();
    const result = await storage.load();
    await storage.flush();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(result.unreadable).toContain("chat-slow");
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("fast"));
    expect(disk.calls.filter((c) => c === "chats_read")[0]).toBe("chats_read");
    // The first read asked for is the index, not a chat.
    const reads: string[] = [];
    const tracking = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "chats_read") reads.push(String(args.name));
      return fakeInvoke(disk)(cmd, args);
    };
    const second = createChatFileStorage({ invoke: tracking, source: sourceStorage(), readLimitMs: 50 });
    await second.load();
    await second.flush();
    expect(reads[0]).toBe("index");
  });

  it("what the person writes in a chat that cannot be read stays, for as many starts as it takes", async () => {
    const disk = fakeDisk({ index: index([meta("chat-a", { title: "Mine" })]), "chat-a": msgs("hidden") });
    const source = sourceStorage();
    disk.failReads.add("chat-a");
    for (const text of ["first run", "second run"]) {
      const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
      await storage.load();
      const seen = JSON.parse(storage.getItem("markdraw-ai-chat-msgs-chat-a") ?? "[]").map((m: { content: string }) => m.content);
      storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs(...seen, text));
      await storage.flush();
      expect(disk.files.get("chat-a")).toBe(msgs("hidden"));
    }
    disk.failReads.clear();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    const sessions = JSON.parse(disk.files.get("index")!).sessions as { id: string; title: string }[];
    expect(sessions.map((m) => [m.title, disk.files.get(m.id)])).toEqual([["Mine", msgs("hidden")], ["Mine", msgs("first run", "second run")]]);
  });

  it("a chat that the person deletes without its file read stays on the disk", async () => {
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": msgs("hidden") });
    disk.failReads.add("chat-a");
    const source = sourceStorage();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("mine"));
    storage.removeItem("markdraw-ai-chat-msgs-chat-a");
    await storage.flush();
    expect([disk.files.get("chat-a"), source.map.size]).toEqual([msgs("hidden"), 0]);
  });

  it("G5: two starts in a row during migration give the same result as one", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("local only"),
    });
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": msgs("file only") });
    disk.failWrites.add("index");
    let tick = 0;
    const clock = () => 1_700_000_000_000 + ++tick;
    const first = createChatFileStorage({ invoke: fakeInvoke(disk), source, now: clock });
    await first.load();
    await first.flush();
    // The messages file was verified, so its localStorage copy is already gone.
    expect(source.map.has("markdraw-ai-chat-msgs-chat-a")).toBe(false);
    expect(source.map.has("markdraw-ai-chat-sessions")).toBe(true);
    // A stop that left the localStorage copy behind (the drop did not run):
    // the next start must name the copy the same way, not make a second one.
    source.map.set("markdraw-ai-chat-msgs-chat-a", msgs("local only"));
    disk.failWrites.delete("index");
    const second = createChatFileStorage({ invoke: fakeInvoke(disk), source, now: clock });
    await second.load();
    await second.flush();
    const sessions = JSON.parse(disk.files.get("index")!).sessions;
    expect(sessions).toHaveLength(2);
    expect([...disk.files.keys()].filter((name) => name !== "index" && name !== "chat-a")).toHaveLength(1);
    expect(source.map.size).toBe(0);
  });

  it("G6: the merged index keeps entries from both sides, the disk winning", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a", { title: "Legacy title" }), meta("chat-b", { title: "Only legacy" })]),
      "markdraw-ai-chat-msgs-chat-b": msgs("b text"),
    });
    const disk = fakeDisk({ index: index([meta("chat-a", { title: "Disk title", isPinned: true })]), "chat-a": msgs("a text") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    const merged = JSON.parse(disk.files.get("index")!).sessions;
    expect(merged.find((s: { id: string }) => s.id === "chat-a")).toMatchObject({ title: "Disk title", isPinned: true });
    expect(merged.find((s: { id: string }) => s.id === "chat-b")).toBeDefined();
  });

  it("G7: deleting a chat removes it from localStorage too, so it does not come back", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("again"),
    });
    const disk = fakeDisk();
    disk.failWrites.add("index");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(source.map.size).toBeGreaterThan(0);
    storage.removeItem("markdraw-ai-chat-msgs-chat-a");
    expect(source.map.has("markdraw-ai-chat-msgs-chat-a")).toBe(false);
  });

  it("a chat that got another name and is deleted before its file is written does not come back", async () => {
    // Each one takes another way to the new name: a file with other text, a damaged
    // file, and an id that cannot name a file.
    for (const [id, file] of [["chat-a", msgs("in the file")], ["chat-a", "{"], ["chat a", null]] as const) {
      const source = sourceStorage({
        "markdraw-ai-chat-sessions": index([meta(id)]),
        [`markdraw-ai-chat-msgs-${id}`]: msgs("only here"),
      });
      const disk = fakeDisk(file === null ? {} : { "chat-a": file });
      const invoke = fakeInvoke(disk);
      let isFull = true;
      const refusing = (cmd: string, args?: Record<string, unknown>) =>
        isFull && cmd === "chats_write" && String(args?.name).startsWith("chat-moved-")
          ? Promise.reject(new Error("disk full"))
          : invoke(cmd, args);
      const storage = createChatFileStorage({ invoke: refusing, source });
      await storage.load();
      await storage.flush();
      const history = () => JSON.parse(storage.getItem("markdraw-ai-chat-sessions")!).sessions as { id: string }[];
      const moved = history().find((chat) => chat.id.startsWith("chat-moved-"))!.id;
      expect(storage.getItem(`markdraw-ai-chat-msgs-${moved}`)).toBe(msgs("only here"));
      storage.removeItem(`markdraw-ai-chat-msgs-${moved}`);
      storage.setItem("markdraw-ai-chat-sessions", index(history().filter((chat) => chat.id !== moved)));
      await storage.flush();
      expect([...source.map.keys()]).toEqual([]);
      isFull = false;
      const next = createChatFileStorage({ invoke, source });
      await next.load();
      await next.flush();
      expect([...disk.files.values()].join()).not.toContain("only here");
      expect(next.getItem("markdraw-ai-chat-sessions")).not.toContain(moved);
    }
  });

  it("an entry of the index of an older version counts when the one on the disk cannot be used", async () => {
    const source = sourceStorage({ "markdraw-ai-chat-sessions": index([meta("chat-a", { title: "Older title", isPinned: true })]) });
    const disk = fakeDisk({ index: index([meta("chat-a", { title: "Disk title", mode: "dream" })]), "chat-a": msgs("a text") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(JSON.parse(disk.files.get("index")!).sessions).toEqual([meta("chat-a", { title: "Older title", isPinned: true })]);
  });

  it("the end of the app stores what the open chats have, and then waits for the disk", async () => {
    const disk = fakeDisk();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    const open = { flushAll: () => storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("the last words")) };
    await createChatSave(open, storage).flush(2_000);
    expect(disk.files.get("chat-a")).toBe(msgs("the last words"));
    const limits: unknown[] = [];
    await createChatSave(open, { flush: async (limitMs) => { limits.push(limitMs); return true; } }).flush(2_000);
    expect(limits).toEqual([2_000]);
  });

  it("G8: removeItem then setItem with a failed delete keeps the new text", async () => {
    const disk = fakeDisk({ "chat-a": msgs("old") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    disk.failDeletes.add("chat-a");
    storage.removeItem("markdraw-ai-chat-msgs-chat-a");
    await storage.flush();
    expect(disk.files.has("chat-a")).toBe(true);
    disk.failDeletes.delete("chat-a");
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("new text"));
    await storage.flush();
    expect(disk.files.get("chat-a")).toBe(msgs("new text"));
  });

  it("G11: a chat with some messages the schema refuses is set aside before the first write", async () => {
    const lossy = JSON.stringify([
      { role: "user", content: "kept" },
      { role: "bogus", content: "refused by the schema" },
    ]);
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": lossy });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    await storage.flush();
    expect(storage.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(lossy);
    storage.setItem("markdraw-ai-chat-msgs-chat-a", msgs("rewritten"));
    await storage.flush();
    expect(disk.files.get("chat-a.set-aside-1")).toBe(lossy);
    expect(disk.files.get("chat-a")).toBe(msgs("rewritten"));
  });

  it("G12: the load notice gives history names, not ids", async () => {
    const problems: unknown[] = [];
    const disk = fakeDisk({
      index: index([meta("chat-a", { title: "Beta chat" }), meta("chat-c", { title: "Gamma chat" })]),
      "chat-a": msgs("hidden"),
      "chat-c": "{bad",
    });
    disk.failReads.add("chat-a");
    const storage = createChatFileStorage({
      invoke: fakeInvoke(disk), source: sourceStorage(), onProblem: (p) => problems.push(p),
    });
    await storage.load();
    await storage.flush();
    const load = problems.find((p) => (p as { kind?: string }).kind === "load") as { unreadable: string[] };
    expect(load.unreadable).toContain("Beta chat");
    expect(load.unreadable).toContain("Gamma chat");
    expect(load.unreadable).not.toContain("chat-a");
    expect(load.unreadable).not.toContain("chat-c");
  });

  it("what is in localStorage leaves it only when its own file has it", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a"), meta("chat-b"), meta("chat-c")]),
      "markdraw-ai-chat-msgs-chat-a": msgs("a"),
      "markdraw-ai-chat-msgs-chat-b": msgs("b, longer"),
      "markdraw-ai-chat-msgs-chat-c": "{half of a fi",
    });
    const disk = fakeDisk({ "chat-b": msgs("nobody read this") });
    disk.failReads.add("chat-b");
    disk.writeErrors.set("chat-c", new Error("disk full"));
    const invoke = fakeInvoke(disk);
    // Only the whole chat goes to the disk.
    const storage = createChatFileStorage({
      invoke: async (cmd, args) => {
        if (cmd === "chats_write" && String(args?.text).startsWith("{half")) throw new Error("disk full");
        return invoke(cmd, args);
      },
      source,
    });
    await storage.load();
    await storage.flush();
    expect([...source.map.keys()].sort()).toEqual(["markdraw-ai-chat-msgs-chat-b", "markdraw-ai-chat-msgs-chat-c", "markdraw-ai-chat-sessions"]);

    disk.failReads.clear();
    const next = createChatFileStorage({ invoke, source });
    await next.load();
    await next.flush();
    await next.flush();
    expect(source.map.size).toBe(0);
    expect([...disk.files.values()].sort()).toContain("{half of a fi");
    expect([...disk.files.values()]).toContain(msgs("b, longer"));
    expect(disk.files.get("chat-b")).toBe(msgs("nobody read this"));
  });

  it("a disk that keeps only a part of what it was given does not take the chat out of localStorage", async () => {
    const source = sourceStorage({ "markdraw-ai-chat-sessions": index([meta("chat-a")]), "markdraw-ai-chat-msgs-chat-a": msgs("whole") });
    const disk = fakeDisk();
    const invoke = fakeInvoke(disk);
    const half = createChatFileStorage({
      invoke: (cmd, args) => invoke(cmd, cmd === "chats_write" ? { ...args, text: String(args?.text).slice(0, 9) } : args), source,
    });
    await half.load();
    expect(await half.flush()).toBe(false);
    expect(source.getItem("markdraw-ai-chat-msgs-chat-a")).toBe(msgs("whole"));
    const good = createChatFileStorage({ invoke, source });
    await good.load();
    await good.flush();
    expect([...disk.files.values()]).toContain(msgs("whole"));
  });

  it("a stop after the first chat of a migration keeps the names and the pins of all", async () => {
    const source = sourceStorage({
      "markdraw-ai-chat-sessions": index([meta("chat-a", { title: "A", isPinned: true }), meta("chat-b", { title: "B" })]),
      "markdraw-ai-chat-msgs-chat-a": msgs("a"),
      "markdraw-ai-chat-msgs-chat-b": msgs("b"),
    });
    const disk = fakeDisk();
    disk.failWrites = new Set(["chat-b", "index"]);
    await (async () => { const one = createChatFileStorage({ invoke: fakeInvoke(disk), source }); await one.load(); await one.flush(); })();
    expect([...disk.files.keys()]).toEqual(["chat-a"]);
    disk.failWrites.clear();
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await storage.load();
    await storage.flush();
    expect(disk.files.get("index")).toBe(index([meta("chat-a", { title: "A", isPinned: true }), meta("chat-b", { title: "B" })]));
    expect(source.map.size).toBe(0);
  });

  it("an index with one entry that this version does not know keeps the others as they are", async () => {
    const known = meta("chat-a", { title: "Mine", isPinned: true, createdAt: 5 });
    const disk = fakeDisk({ index: index([known, meta("chat-b", { title: "New mode", mode: "dream" }), null, 7]), "chat-a": msgs("a"), "chat-b": msgs("b") });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage(), now: () => 9 });
    await storage.load();
    expect(JSON.parse(storage.getItem("markdraw-ai-chat-sessions")!).sessions).toEqual([
      known, { id: "chat-b", title: "New mode", createdAt: 9, lastActiveAt: 9, isArchived: false, isOpen: false },
    ]);
  });

  it("with an index that cannot be read, the history still shows each chat", async () => {
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": msgs("first words") });
    const source = sourceStorage();
    disk.hangReads.add("index");
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source, readLimitMs: 20 });
    await storage.load();
    // The index took all the time: the chat itself was not read, and is not written.
    disk.hangReads.clear();
    disk.failReads.add("index");
    const next = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await next.load();
    expect(JSON.parse(next.getItem("markdraw-ai-chat-sessions")!).sessions).toMatchObject([{ id: "chat-a", title: "first words" }]);
    // A new chat of this run: its name is not in the index of the disk, and not lost.
    const shown = JSON.parse(next.getItem("markdraw-ai-chat-sessions")!).sessions;
    next.setItem("markdraw-ai-chat-msgs-chat-b", msgs("b"));
    next.setItem("markdraw-ai-chat-sessions", index([...shown, meta("chat-b", { title: "New", isPinned: true })]));
    await next.flush();
    expect(disk.files.get("index")).toBe(index([meta("chat-a")]));
    disk.failReads.clear();
    const last = createChatFileStorage({ invoke: fakeInvoke(disk), source });
    await last.load();
    await last.flush();
    expect(disk.files.get("index")).toBe(index([meta("chat-a"), meta("chat-b", { title: "New", isPinned: true })]));
    expect(source.map.size).toBe(0);
  });

  it("clearing a chat with something that this version cannot read sets its file aside", async () => {
    const text = JSON.stringify([{ role: "user", content: "a" }, { role: "future", content: "b" }]);
    const disk = fakeDisk({ index: index([meta("chat-a")]), "chat-a": text });
    const storage = createChatFileStorage({ invoke: fakeInvoke(disk), source: sourceStorage() });
    await storage.load();
    storage.removeItem("markdraw-ai-chat-msgs-chat-a");
    await storage.flush();
    expect([...disk.files.keys()]).toEqual(["index", "chat-a.set-aside-1"]);
  });
});
