// MRK-342: a link in a reply of the assistant that leaves the open folders asks
// before it opens. The real `App`, mounted, with a kept conversation: only the
// system is simulated. Where a link really leads is proved on a disk, in
// apps/desktop/src-tauri/src/reply_link.rs.
import { createComponent, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { setChatMessages, setChatSessionsIndex } from "@markdraw/core/ai-chat-sessions.ts";
import { setOpenRoots, setTabSession } from "@markdraw/core/tabs.ts";
import type { FSEntry } from "@markdraw/core/types.ts";
import { switchLocale } from "@markdraw/i18n/solid";

const OPEN = "/work/one";
const TIMEOUT = 60_000;
const REPLY = [
  "[inside](docs/page.md:3)",
  "[file](../two/secret.md)",
  "[folder](../two/more)",
  "`../two/secret.md:7`",
].join("\n\n");

document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), true);

const disk: Record<string, string> = {
  [`${OPEN}/README.md`]: "readme", [`${OPEN}/docs/page.md`]: "page",
  "/work/two/secret.md": "secret", "/work/two/more/deep.md": "deep",
};
/** As the system does it: `..` goes up. */
const real = (path: string) => new URL(`file://${path}`).pathname;
/** What was asked of the system, but for the link itself. */
let touched: string[];
let unmount: (() => void) | undefined;

function readDir(folder: string): FSEntry[] {
  const under = Object.keys(disk).filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1));
  if (under.length === 0) throw "Not a directory (os error 20)";
  return under.map((path) => ({ kind: "file", name: path.split("/").pop()!, path }));
}

/** The answers of `reply_link_destination` for the links of the reply. */
function destination(link: string) {
  const path = real(`${OPEN}/${link}`);
  const inside = path.startsWith(`${OPEN}/`);
  return {
    path, folder: !(path in disk), exists: true, inside, spelled: null,
    place: { root: 0, path: inside ? path.slice(OPEN.length + 1) : link },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  switchLocale("en");
  touched = [];
  const invoke = async (command: string, args: Record<string, never>) => {
    const path = real(String(args?.["path"]));
    switch (command) {
      case "reply_link_destination": return destination(args["links"]![0]!);
      case "read_dir":
        if (!path.startsWith(OPEN)) touched.push(`list ${path}`);
        return readDir(path);
      case "read_file":
        if (!path.startsWith(OPEN)) touched.push(`read ${path}`);
        if (!(path in disk)) throw "No such file or directory (os error 2)";
        return disk[path];
      case "mcp_set_roots":
        touched.push(`roots ${(args["roots"] as { path: string }[]).map((root) => root.path)}`);
        return;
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
    invoke, convertFileSrc: (path: string) => `asset://${path}`, transformCallback: () => 1,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage({ id }: { id: number }) {
      queueMicrotask(() => this.onmessage?.({ data: { id, html: "<p>shown</p>", error: null } }));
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
    vi.useRealTimers();
  }
});

async function settle(ms = 0) {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flush();
  }
}

const tabs = () => Array.from(document.querySelectorAll(".tab-bar-item-name"), (tab) => tab.textContent!.trim());
const folders = () => Array.from(document.querySelectorAll(".workspace-root-name"), (name) => name.textContent);
const question = () => document.querySelector<HTMLElement>("[role='alertdialog']");
const button = (name: string) =>
  Array.from(question()!.querySelectorAll("button")).find((one) => one.textContent!.trim() === name)!;
const link = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(".ai-markdown a")).find((one) => one.textContent === text)!;

/** The app with one folder and its document open, and the conversation shown. */
async function mount() {
  setOpenRoots([{ id: OPEN, path: OPEN }]);
  const id = `${OPEN}::README.md`;
  setTabSession(
    { tabs: [{ id, filePath: "README.md", rootId: OPEN, fileName: "README.md", isPinned: true, editorMode: "preview" }], activeTabId: id },
    "markdraw-tab-session-pane-0",
  );
  setChatSessionsIndex({
    sessions: [{ id: "old", title: "old", createdAt: 1, lastActiveAt: 1, isArchived: false, isOpen: true }], activeId: "old",
  });
  setChatMessages("old", [{ role: "user", content: "go" }, { role: "assistant", content: REPLY }]);
  const { App } = await import("../../../../apps/desktop/src/app.tsx");
  unmount = render(() => createComponent(App, {})).unmount;
  await settle(400);
  if (!link("inside")) {
    fireEvent.keyDown(document.body, { key: "l", ctrlKey: true });
    await settle(400);
  }
  expect(link("inside"), "the reply is on the screen").toBeDefined();
  touched = [];
}

const ways: Record<string, (el: HTMLElement) => void> = {
  "a click": (el) => fireEvent.click(el),
  "a click with Ctrl": (el) => fireEvent.click(el, { ctrlKey: true }),
  "the middle button": (el) => fireEvent(el, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })),
};

describe("a link in a reply of the assistant (MRK-342)", () => {
  it("inside the open folder opens with no question", async () => {
    await mount();
    fireEvent.click(link("inside"));
    await settle(400);
    expect(question()).toBeNull();
    expect(tabs().join()).toContain("page.md");
    expect([touched, folders()]).toEqual([[], ["one"]]);
  }, TIMEOUT);

  it.each(Object.entries(ways))("outside, %s asks with the whole path, and Cancel has the focus", async (_, go) => {
    await mount();
    const before = tabs();
    for (const text of ["file", "../two/secret.md:7"]) {
      go(link(text));
      await settle(400);
      expect(question()!.textContent).toContain("Open a file outside your folders?");
      expect(question()!.textContent).toContain(
        "/work/two/secret.md\nOnce it is open, it can go to your AI provider with your next message.",
      );
      expect(document.activeElement).toBe(button("Cancel"));
      fireEvent.click(button("Cancel"));
      await settle(400);
      expect(question()).toBeNull();
    }
    expect([touched, tabs(), folders()]).toEqual([[], before, ["one"]]);
  }, TIMEOUT);

  it("Open opens that file, and no folder with it", async () => {
    await mount();
    fireEvent.click(link("file"));
    await settle(400);
    fireEvent.click(button("Open"));
    await settle(400);
    expect(tabs().join()).toContain("secret.md");
    expect([new Set(touched), folders()]).toEqual([new Set(["read /work/two/secret.md"]), ["one"]]);
  }, TIMEOUT);

  it("a folder says what it gives to the assistant, and joins only after Open", async () => {
    await mount();
    fireEvent.click(link("folder"));
    await settle(400);
    expect(question()!.textContent).toContain("Open a folder outside your folders?");
    expect(question()!.textContent).toContain("/work/two/more\nIt joins your open folders, and the assistant can then read everything in it.");
    fireEvent.click(button("Cancel"));
    await settle(400);
    expect([touched, folders()]).toEqual([[], ["one"]]);

    fireEvent.click(link("folder"));
    await settle(400);
    fireEvent.click(button("Open"));
    await settle(400);
    expect(folders()).toEqual(["one", "more"]);
    expect(touched).toContain(`roots ${OPEN},/work/two/more`);
  }, TIMEOUT);

  it("the path wraps and scrolls inside the question", async () => {
    // A question is drawn in its place by an engine that has popovers, as the ones
    // of the app do; happy-dom does not, and there it goes to the body.
    const page = HTMLElement.prototype as { showPopover?: () => void; hidePopover?: () => void };
    page.showPopover = page.hidePopover = () => {};
    onTestFinished(() => { delete page.showPopover; delete page.hidePopover; });
    await mount();
    fireEvent.click(link("file"));
    await settle(400);
    const text = question()!.querySelector("p")!;
    expect(text.textContent).toContain("/work/two/secret.md");
    // happy-dom lays out nothing: the classes that wrap the text, and make it
    // scroll alone, are all it can tell.
    expect(question()!.querySelector("p")!.className).toMatch(/max-h-\S+ overflow-y-auto whitespace-pre-line wrap-anywhere/);
    expect(text.matches("[role=alertdialog]>p")).toBe(true);
  }, TIMEOUT);
});
