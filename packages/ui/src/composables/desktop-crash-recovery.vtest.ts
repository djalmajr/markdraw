// MRK-214 — opening a folder asks about a save a crash left without its
// name, on every way of opening it. The real `App`, mounted: only the
// system (the disk, the picker, the backend) is simulated.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setOpenRoots } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const WS = "/work/crash";
const TIMEOUT = 60_000;
const MISSING = "No such file or directory (os error 2)";

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

let disk: Map<string, string>;
let pickedFolder: string | null;
let finds: string[];
/** The search ends when this does: the backend looks twice, two seconds apart. */
let searching: Promise<void>;
let recoveries: Array<{ folder: string; document: string; new: string; old: string }>;
let unmount: (() => void) | undefined;

function readDir(root: string, parent = ""): FSEntry[] {
  const start = `${root}/${parent}`;
  const names = [...disk.keys()].filter((path) => path.startsWith(start)).map((path) => path.slice(start.length));
  const folders = new Set(names.filter((name) => name.includes("/")).map((name) => name.split("/")[0]!));
  return [
    ...[...folders].map((name): FSEntry => ({ kind: "directory", name, path: parent + name, children: readDir(root, `${parent}${name}/`) })),
    ...names.filter((name) => !name.includes("/")).map((name): FSEntry => ({ kind: "file", name, path: parent + name })),
  ];
}

const pair = (root: string) => [{
  folder: root,
  document: `${root}/notes.md`,
  new: `${root}/.markdraw-save-0123456789abcdef-notes.md.tmp`,
  old: `${root}/.markdraw-save-0123456789abcdef-notes.md.bak`,
}];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  disk = new Map();
  pickedFolder = null;
  finds = [];
  searching = Promise.resolve();
  recoveries = pair(WS);
  const callbacks: unknown[] = [];
  const invoke = async (command: string, args: Record<string, never>) => {
    switch (command) {
      case "read_dir": return readDir(args["path"]!);
      case "read_file":
        if (!disk.has(args["path"]!)) throw MISSING;
        return disk.get(args["path"]!);
      case "write_file": disk.set(args["path"]!, args["content"]!); return;
      case "open_directory_dialog": return pickedFolder;
      case "find_crash_recoveries":
        finds.push(args["path"]!);
        await searching;
        return recoveries;
      case "recover_crashed_save": return args["document"]!;
      case "get_startup_args":
      case "ai_mcp_list_servers":
      case "mcp_discover":
      case "skills_discover": return [];
      case "plugin:app|version": return "1.0.0";
      case "plugin:event|listen": return 1;
      case "plugin:window|is_visible": return true;
    }
  };
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: (callback: unknown) => callbacks.push(callback),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id, processedContent }: { id: number; processedContent: string }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: `<p>${processedContent}</p>`, error: null } }));
    }
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  });
});

afterEach(async () => {
  try {
    await settle();
    unmount?.();
    cleanup();
    await settle();
    vi.clearAllTimers();
  } finally {
    unmount = undefined;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flush();
  }
}

async function mount(roots: string[]) {
  localStorage.setItem("markdraw-pane-layout", JSON.stringify({ paneCount: 1, activePaneIndex: 0 }));
  setOpenRoots(roots.map((path) => ({ id: path, path })));
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
}

const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(selector));

/** The drop-zone shown when nothing is open: it runs
 *  `folder.handleOpenFolder`, which asks the picker (simulated here). */
async function openFolderThroughTheButton() {
  const dropZone = document.querySelector<HTMLElement>(".drop-zone");
  expect(dropZone, "the empty state shows the drop-zone").toBeDefined();
  fireEvent.click(dropZone!);
  await settle(400);
}

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');

async function click(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.click(el);
  await settle(50);
}

/** "Close Workspace" in the menu of the only folder. */
async function closeWorkspace() {
  await click(document.querySelector<HTMLElement>('[aria-label="Workspace actions"]')!);
  const item = all('[role="menuitem"]').find((el) => el.textContent?.trim() === "Close Workspace");
  expect(item, "the menu of the folder closes it").toBeDefined();
  await click(item!);
}

describe("opening a folder asks about a crash pair", () => {
  it("asks when the folder is opened through handleOpenFolder, and not again when it is already open", { timeout: TIMEOUT }, async () => {
    await mount([]);
    pickedFolder = WS;
    await openFolderThroughTheButton();
    expect(finds).toEqual([WS]);
    expect(dialog()?.textContent).toContain("notes.md");
    expect(dialog()?.textContent).toContain("lost its name");
    // Not now: the pair stays, and opening the same folder again asks
    // nothing, because it was already open and published nothing.
    fireEvent.click(all("button", dialog()!).find((el) => el.textContent?.trim() === "Not now")!);
    await settle(400);
    expect(dialog()).toBeNull();
    // Opening the same folder again publishes nothing, so it asks
    // nothing: the same `openFolderPath` the handler runs.
    const dev = (window as unknown as { __DEV__: { openFolder: (path: string) => Promise<unknown> } }).__DEV__;
    await dev.openFolder(WS);
    await settle(400);
    expect(finds).toEqual([WS]);
  });

  it("asks nothing when the person closes the folder before the search ends", { timeout: TIMEOUT }, async () => {
    let end = () => {};
    // An empty folder has no row, and so no menu.
    disk.set(`${WS}/other.md`, "text");
    searching = new Promise((resolve) => { end = resolve; });
    await mount([WS]);
    expect(finds).toEqual([WS]);
    await closeWorkspace();
    expect(document.querySelector('[aria-label="Workspace actions"]')).toBeNull();
    end();
    await settle(400);
    expect(dialog()).toBeNull();
  });

  it("asks when the folder comes back at the start", { timeout: TIMEOUT }, async () => {
    await mount([WS]);
    expect(finds).toEqual([WS]);
    expect(dialog()?.textContent).toContain("notes.md");
  });
});
