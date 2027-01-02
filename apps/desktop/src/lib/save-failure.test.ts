// MRK-219: the reason of a failed save comes from the code of the system, and
// "save somewhere else" tells when it fails.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { setLocale } from "@markdraw/i18n/runtime";
import { flush } from "solid-js";
import { installLocalStorageMock } from "@markdraw/core/test-utils.ts";
import { createRoot } from "solid-js";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import type { PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { createSaveFailures, entryGoneText, isGoneError, NO_ANSWER, saveDraft, saveFailureReasonText, saveFailureText, saveTextAs, type SaveFailures } from "./save-failure.ts";
import { makeScratchEntry, SCRATCH_ROOT_ID } from "./scratch.ts";

installLocalStorageMock();

const speak = (locale: "en" | "pt-BR" | "es") => setLocale(locale, { reload: false });
beforeEach(() => speak("en"));
afterEach(() => speak("en"));

const NO_SPACE = "“a.md” could not be saved. There is no space left on the disk. Your text is still here.";
const NO_PERMISSION = "“a.md” could not be saved. The file or its folder is read-only, or you do not have permission to write there. Your text is still here.";
const MISSING = "“a.md” could not be saved. The file or its folder is no longer there. Your text is still here.";

describe("saveFailureText", () => {
  // The answers of `write_file` on each system, in the language of the system.
  const cases: [platform: string, answer: string, text: string][] = [
    ["Linux x86_64", "No space left on device (os error 28)", NO_SPACE],
    ["Linux x86_64", "Disk quota exceeded (os error 122)", NO_SPACE],
    ["MacIntel", "Disc quota exceeded (os error 69)", NO_SPACE],
    ["Win32", "Espaço insuficiente no disco. (os error 112)", NO_SPACE],
    ["Win32", "The disk is full. (os error 39)", NO_SPACE],
    ["Linux x86_64", "Permission denied (os error 13)", NO_PERMISSION],
    ["MacIntel", "Operation not permitted (os error 1)", NO_PERMISSION],
    ["Linux x86_64", "Read-only file system (os error 30)", NO_PERMISSION],
    ["Win32", "Acesso negado. (os error 5)", NO_PERMISSION],
    ["Win32", "The media is write protected. (os error 19)", NO_PERMISSION],
    ["Linux x86_64", "No such file or directory (os error 2)", MISSING],
    ["Linux x86_64", "No such device (os error 19)", MISSING],
    ["Linux x86_64", "Stale file handle (os error 116)", MISSING],
    ["Win32", "O sistema não pode encontrar o caminho especificado. (os error 3)", MISSING],
    ["Win32", "The network path was not found. (os error 53)", MISSING],
  ];
  for (const [platform, answer, text] of cases) {
    it(`${platform}: ${answer}`, () => {
      expect(saveFailureText("a.md", answer, platform)).toBe(text);
      expect(saveFailureText("a.md", new Error(answer), platform)).toBe(text);
    });
  }

  it("shows the message of the system for any other error, also when the number means something else there", () => {
    for (const [platform, answer] of [
      ["Linux x86_64", "Input/output error (os error 5)"],
      ["Linux x86_64", "Host is down (os error 112)"],
      ["Win32", "The printer is out of paper (os error 28)"],
      ["Linux x86_64", "resource busy"],
      // No code: a word of the message is not a reason.
      ["Linux x86_64", "permission denied by the plugin"],
    ] as const) {
      expect(saveFailureText("a.md", answer, platform))
        .toBe(`“a.md” could not be saved. The system answered: ${answer}. Your text is still here.`);
    }
  });

  it("speaks the three languages", () => {
    speak("pt-BR");
    expect(saveFailureText("a.md", "x (os error 28)", "Linux"))
      .toBe("Não foi possível salvar “a.md”. Não há mais espaço no disco. Seu texto continua aqui.");
    speak("es");
    expect(saveFailureText("a.md", "x (os error 28)", "Linux"))
      .toBe("No se pudo guardar “a.md”. No queda espacio en el disco. Tu texto sigue aquí.");
  });

  it("says in the three languages that the disk did not answer", () => {
    const said = (["en", "pt-BR", "es"] as const).map((locale) => {
      speak(locale);
      return saveFailureReasonText(new Error(NO_ANSWER), "Linux");
    });
    expect(said).toEqual(["The disk did not answer.", "O disco não respondeu.", "El disco no respondió."]);
  });

  it("a rename, a move or a delete whose file is not in its place says so, in the three languages", () => {
    const gone = "The file was renamed, moved or deleted before it was saved";
    expect(isGoneError(gone)).toBe(true);
    expect(isGoneError(new Error(gone))).toBe(true);
    expect(isGoneError("Permission denied (os error 13)")).toBe(false);
    const said = (["en", "pt-BR", "es"] as const).map((locale) => {
      speak(locale);
      return entryGoneText("a.md");
    });
    expect(said).toEqual([
      "“a.md” is no longer in its place, or is a different file. Nothing was changed.",
      "“a.md” já não está no lugar, ou é outro arquivo. Nada foi alterado.",
      "“a.md” ya no está en su lugar, o es otro archivo. No se cambió nada.",
    ]);
  });
});

describe("saveTextAs", () => {
  const io = (picked: string | null, write: (path: string, text: string) => Promise<void>) => {
    const told: string[] = [];
    return {
      told,
      deps: { pick: async () => picked, write, tell: (text: string) => { told.push(text); }, platform: "Win32" },
    };
  };

  it("writes the text where the person chose, and says nothing", async () => {
    const written: string[][] = [];
    const { told, deps } = io("C:\\docs\\draft.md", async (path, text) => { written.push([path, text]); });
    expect(await saveTextAs(deps, "text", "Untitled.md")).toBe("C:\\docs\\draft.md");
    expect(written).toEqual([["C:\\docs\\draft.md", "text"]]);
    expect(told).toEqual([]);
  });

  it("tells once which file failed and why, and answers that nothing was saved", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const { told, deps } = io("C:\\docs\\a.md", async () => { throw "Disco cheio (os error 112)"; });
    expect(await saveTextAs(deps, "text", "Untitled.md")).toBeNull();
    error.mockRestore();
    expect(told).toEqual([NO_SPACE]);
  });

  it("a cancelled dialog writes and says nothing", async () => {
    const { told, deps } = io(null, async () => { throw new Error("must not write"); });
    expect(await saveTextAs(deps, "text", "Untitled.md")).toBeNull();
    expect(told).toEqual([]);
  });
});

describe("saveDraft", () => {
  /** A draft with text in the first pane, and the answer of the save. */
  function setup(kind: "markdown" | "excalidraw" = "markdown", inSecondPane = false) {
    const manager = createPaneManager();
    if (inSecondPane) { manager.splitFromActive(); flush(); }
    const pane = manager.activePane();
    const entry = makeScratchEntry(kind);
    pane.tabs.openTab(entry, SCRATCH_ROOT_ID);
    pane.setSelectedFile(entry);
    pane.setEditorContent("draft");
    flush();
    const answer = Promise.withResolvers<boolean | "kept">();
    const saved: string[][] = [];
    const closed: string[] = [];
    const kept: string[][] = [];
    const saving = saveDraft({
      panes: manager.panes,
      textOf: (owner, tab) => (tab.id === owner.tabs.activeTabId() ? owner.editorContent() : tab.editorContent),
      saveAs: (text, name) => { saved.push([text, name]); return answer.promise; },
      keep: (tab, text) => { kept.push([tab.filePath, text]); },
      close: (owner, tab) => { closed.push(tab.filePath); owner.tabs.closeTab(tab.id); },
    }, pane, pane.tabs.getActiveTab()!);
    const finish = async (ok: boolean | "kept") => { answer.resolve(ok); await saving; flush(); };
    return { manager, pane, entry, saved, closed, kept, finish };
  }

  it("closes the draft that was written, in its own pane although another one is active now", async () => {
    const { manager, pane, entry, saved, finish } = setup();
    manager.splitFromActive();
    flush();
    await finish(true);
    expect(saved).toEqual([["draft", entry.name]]);
    expect(pane.tabs.tabs()).toHaveLength(0);
  });

  it("closes nothing when the pane of the draft closed: the draft is in the other pane now", async () => {
    const { manager, entry, closed, finish } = setup("markdown", true);
    manager.collapseRightPane();
    flush();
    await finish(true);
    expect(closed).toEqual([]);
    expect(manager.activePane().tabs.tabs().map((tab) => tab.filePath)).toEqual([entry.path]);
  });

  it("keeps the draft when nothing was written", async () => {
    const { pane, finish } = setup();
    await finish(false);
    expect(pane.tabs.tabs()).toHaveLength(1);
  });

  it("a draft written in a file the app does not show stays, and the text that was written counts as saved", async () => {
    const { pane, entry, closed, kept, finish } = setup();
    pane.setEditorContent("draft and more");
    flush();
    await finish("kept");
    expect(closed).toEqual([]);
    expect(kept).toEqual([[entry.path, "draft"]]);
  });

  it.each([true, false])("nothing is kept when the save answers %s", async (answer) => {
    const { kept, finish } = setup();
    await finish(answer);
    expect(kept).toEqual([]);
  });

  it("keeps a draft with text typed after the one that was written", async () => {
    const { pane, finish } = setup();
    pane.setEditorContent("draft and more");
    flush();
    await finish(true);
    expect(pane.tabs.tabs()).toHaveLength(1);
    expect(pane.editorContent()).toBe("draft and more");
  });

  it("closes a drawing whose stored view changed when another tab was shown", async () => {
    const { pane, finish } = setup("excalidraw");
    pane.setEditorContent("the same drawing, scrolled");
    flush();
    await finish(true);
    expect(pane.tabs.tabs()).toHaveLength(0);
  });
});

describe("two texts of one file, and a disk that refuses (MRK-269)", () => {
  const DENIED = "Permission denied (os error 13)";

  let typed: { pane: PaneStore; tabId: string }[] = [];

  function harness() {
    typed = [];
    const manager = createPaneManager();
    const app = createRoot((dispose) => {
      const failures: SaveFailures = createSaveFailures({
        panes: () => manager.panes(),
        rootPathOf: () => "/work/root1",
        saveTab: async () => null,
        keepText: async () => null,
        useDiskText: async () => null,
        isInTrash: () => false,
        // `openCopy` types in the order of the calls.
        editOrder: ({ tabId, pane }) => typed.findIndex((each) => each.pane === pane && each.tabId === tabId) + 1,
        saveAs: { pick: async () => null, write: async () => {}, tell: () => {}, platform: "Linux" },
      });
      return { failures, dispose };
    });
    return { manager, failures: app.failures, dispose: app.dispose };
  }

  function openCopy(pane: PaneStore, text: string) {
    const entry = { name: "a.md", path: "a.md", kind: "file" as const };
    const id = pane.tabs.openTab(entry, "root1");
    pane.tabs.updateTabContent(id, { needsLoad: false });
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("root1");
    pane.setSavedContent("disk");
    pane.setEditorContent(text);
    typed.push({ pane, tabId: id });
    flush();
    return id;
  }

  it("both texts get the notice when the newer write fails, and the older one has no Try again", () => {
    const { manager, failures, dispose } = harness();
    manager.splitFromActive();
    flush();
    const [olderPane, newerPane] = manager.panes();
    const olderId = openCopy(olderPane!, "older text");
    const newerId = openCopy(newerPane!, "newer text");
    failures.begin({ pane: newerPane!, tabId: newerId, rootId: "root1", path: "a.md" }, "newer text").failed(new Error(DENIED));
    flush();

    const newer = failures.noticeOf(newerPane!);
    const older = failures.noticeOf(olderPane!);
    expect(newer?.text()).toContain("read-only");
    expect(newer?.actions.map((action) => action.label())).toContain("Try again");
    expect(older?.text()).toBe(newer?.text());
    expect(older?.actions.map((action) => action.label())).toEqual(["Save a copy…"]);
    expect(olderId).toBeDefined();
    dispose();
  });

  it("the older notice goes when the newer text is saved", () => {
    const { manager, failures, dispose } = harness();
    manager.splitFromActive();
    flush();
    const [olderPane, newerPane] = manager.panes();
    openCopy(olderPane!, "older text");
    const newerId = openCopy(newerPane!, "newer text");
    failures.begin({ pane: newerPane!, tabId: newerId, rootId: "root1", path: "a.md" }, "newer text").failed(new Error(DENIED));
    flush();
    expect(failures.noticeOf(olderPane!)).not.toBeNull();
    failures.begin({ pane: newerPane!, tabId: newerId, rootId: "root1", path: "a.md" }, "newer text").saved();
    flush();
    expect(failures.noticeOf(olderPane!)).toBeNull();
    expect(failures.noticeOf(newerPane!)).toBeNull();
    dispose();
  });

  it("the older notice goes when the newer tab closes", () => {
    const { manager, failures, dispose } = harness();
    manager.splitFromActive();
    flush();
    const [olderPane, newerPane] = manager.panes();
    openCopy(olderPane!, "older text");
    const newerId = openCopy(newerPane!, "newer text");
    failures.begin({ pane: newerPane!, tabId: newerId, rootId: "root1", path: "a.md" }, "newer text").failed(new Error(DENIED));
    flush();
    expect(failures.noticeOf(olderPane!)).not.toBeNull();
    newerPane!.tabs.closeTab(newerId);
    flush();
    expect(failures.noticeOf(olderPane!)).toBeNull();
    dispose();
  });

  it("a failure of Save and close stays with the tab that it was about", () => {
    const { manager, failures, dispose } = harness();
    manager.splitFromActive();
    flush();
    const [olderPane, newerPane] = manager.panes();
    openCopy(olderPane!, "older text");
    openCopy(newerPane!, "newer text");
    failures.reportClose(new Error(DENIED), { rootId: "root1", filePath: "a.md", content: "newer text" });
    flush();
    expect(failures.noticeOf(newerPane!)?.text()).toContain("read-only");
    expect(failures.noticeOf(olderPane!)).toBeNull();
    dispose();
  });

  it("a copy with the same text is no older text: it gets no notice of its own", () => {
    const { manager, failures, dispose } = harness();
    manager.splitFromActive();
    const [first, second] = manager.panes();
    openCopy(first!, "one text");
    const id = openCopy(second!, "one text");
    failures.begin({ pane: second!, tabId: id, rootId: "root1", path: "a.md" }, "one text").failed(new Error(DENIED));
    flush();
    expect(failures.noticeOf(second!)?.actions.map((action) => action.label())).toContain("Try again");
    expect(failures.noticeOf(first!)).toBeNull();
    dispose();
  });
});
