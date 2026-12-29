// A page with the part of the app that the start states use. The scripts run
// for real: what is fake is only the DOM they see.
export interface FakeApp {
  /** What the scripts did to the app, in order. */
  readonly events: string[];
  readonly roots: string[];
  readonly recents: string[];
  /** What `ai_read_config` answers. */
  config: string | null;
  /** Folders of an older session, which the app reopens after its first reads. */
  reopens: string[];
  /** The button of the folder does nothing. */
  deaf: boolean;
  /** The entry screen is not drawn. */
  blank: boolean;
  /** A folder that opens does not enter the recents. */
  forgets: boolean;
  readonly storage: Map<string, string>;
  readonly page: {
    evalJs(script: string): Promise<unknown>;
    invoke(): Promise<null>;
    signal: AbortSignal;
  };
}

const nameOf = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

export function fakeApp(timeoutMs = 10_000): FakeApp {
  const storage = new Map<string, string>();
  let menuOpen = false;
  let reads = 0;
  const window: Record<string, unknown> = {};
  const app: FakeApp = {
    events: [],
    roots: [],
    recents: [],
    config: null,
    reopens: [],
    deaf: false,
    blank: false,
    forgets: false,
    storage,
    page: {
      evalJs: async (script) => {
        if (++reads === 3) app.roots.push(...app.reopens);
        return new Function("window", "document", "localStorage", "script", "return eval(script)")(window, document, localStorage, script);
      },
      invoke: async () => null,
      signal: AbortSignal.timeout(timeoutMs),
    },
  };
  window.__DEV__ = {
    openFolder: async (path: string) => {
      app.events.push(`open ${path}`);
      app.roots.push(path);
      if (!app.forgets && !app.recents.includes(path)) app.recents.unshift(path);
      return true;
    },
  };
  window.__TAURI_INTERNALS__ = {
    invoke: async (command: string) => {
      if (command !== "ai_read_config") throw new Error(`unexpected command ${command}`);
      return app.config;
    },
  };
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  const text = (value: string) => ({ textContent: ` ${value} ` });
  const button = {
    getAttribute: (name: string) => (name === "aria-expanded" ? String(menuOpen) : null),
    click: () => {
      app.events.push("menu");
      if (!app.deaf) menuOpen = !menuOpen;
    },
  };
  const item = (label: string, click: () => void) => ({ ...text(label), click });
  const document = {
    querySelector: (selector: string) => {
      if (selector === ".empty-home .drop-zone") return app.roots.length === 0 && !app.blank ? {} : null;
      if (selector === ".workspace-root-actions button") return app.roots.length > 0 ? button : null;
      throw new Error(`unexpected selector ${selector}`);
    },
    querySelectorAll: (selector: string) => {
      if (selector === ".workspace-root-name") return app.roots.map((path) => text(nameOf(path)));
      // The entry screen, and its recents, are there only with no folder open.
      if (selector === ".recent-item-meta") return app.roots.length === 0 ? app.recents.map(text) : [];
      if (selector === '[role="menuitem"]') {
        return menuOpen
          ? [
              item("New File", () => app.events.push("new file")),
              item("Close Workspace", () => {
                app.events.push("close");
                menuOpen = false;
                setTimeout(() => app.roots.shift(), 300);
              }),
            ]
          : [];
      }
      throw new Error(`unexpected selector ${selector}`);
    },
  };
  return app;
}

/** Runs `write` with the storage of the fake page, as the app's own code writes it. */
export function withStorage(app: FakeApp, write: () => void): void {
  // Another test file of the same process can leave one that does not take a new value.
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => app.storage.get(key) ?? null,
      setItem: (key: string, value: string) => void app.storage.set(key, value),
      removeItem: (key: string) => void app.storage.delete(key),
    },
  });
  try {
    write();
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}
