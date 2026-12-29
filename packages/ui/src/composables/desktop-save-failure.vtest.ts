import { afterEach, describe, expect, it } from "vitest";
import { createRoot, flush } from "solid-js";
import type { FSEntry } from "@markdraw/core/types.ts";
import { createSaveFailures, type SaveFailures } from "../../../../apps/desktop/src/lib/save-failure.ts";
import { createPaneManager } from "./create-pane-manager.ts";

afterEach(() => {
  localStorage.clear();
});

// MRK-243: a held tab with no notice asks the disk at each key while the
// first answer does not come. At most one look runs for each tab; when it
// ends, only a text typed meanwhile gets a second look.
describe("the look at the disk of a held tab (MRK-243)", () => {
  const file = (name: string): FSEntry => ({ kind: "file", name, path: name });

  function harness() {
    const manager = createPaneManager();
    const calls: { pane: unknown; tabId: string }[] = [];
    const answers: Array<{ resolve: () => void }> = [];
    const app = createRoot((dispose) => {
      const failures: SaveFailures = createSaveFailures({
        panes: () => manager.panes(),
        rootPathOf: () => "/work/root1",
        saveTab: (tab) => {
          calls.push({ pane: tab.pane, tabId: tab.tabId });
          const answer = Promise.withResolvers<null>();
          answers.push({ resolve: () => answer.resolve(null) });
          return answer.promise;
        },
        keepText: async () => null,
        useDiskText: async () => null,
        isInTrash: () => false,
        editOrder: () => 0,
        saveAs: { pick: async () => null, write: async () => {}, tell: () => {}, platform: "Linux" },
      });
      return { failures, dispose };
    });
    const tick = async () => { for (let i = 0; i < 8; i += 1) { await Promise.resolve(); flush(); } };
    return { manager, calls, answers, failures: app.failures, dispose: app.dispose, tick };
  }

  function openHeld(pane: ReturnType<typeof createPaneManager>["activePane"], name = "a.md") {
    const entry = file(name);
    const id = pane.tabs.openTab(entry, "root1");
    pane.tabs.updateTabContent(id, { held: true, needsLoad: false });
    pane.setSelectedFile(entry);
    pane.setSelectedRootId("root1");
    pane.setSavedContent("disk");
    pane.setEditorContent("disk");
    flush();
    return id;
  }

  it("asks the disk once while the first answer does not come, then once more for the last text typed", async () => {
    const { manager, calls, answers, failures, dispose, tick } = harness();
    const pane = manager.activePane();
    openHeld(pane);
    await tick();
    expect(calls).toHaveLength(1);
    for (let key = 1; key <= 20; key += 1) {
      pane.setEditorContent(`disk${"x".repeat(key)}`);
      flush();
    }
    await tick();
    expect(calls).toHaveLength(1);
    answers[0]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    answers[1]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    dispose();
  });

  it("a read that never ends holds only its own tab", async () => {
    const { manager, calls, answers, failures, dispose, tick } = harness();
    manager.splitFromActive();
    flush();
    const first = manager.panes()[0]!;
    const second = manager.panes()[1]!;
    openHeld(first, "a.md");
    openHeld(second, "b.md");
    await tick();
    expect(calls).toHaveLength(2);
    // The first tab's read never ends: the second tab still gets its own.
    answers[1]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    dispose();
  });

  it("a tab that takes another name during a slow read does not get a second read", async () => {
    const { manager, calls, answers, failures, dispose, tick } = harness();
    const pane = manager.activePane();
    const id = openHeld(pane);
    await tick();
    expect(calls).toHaveLength(1);
    const renamed = pane.tabs.updateTabFile(id, "renamed.md", "renamed.md")!;
    failures.moved(pane, id, { tabId: renamed.id, rootId: "root1", path: "renamed.md" });
    pane.setSelectedFile(file("renamed.md"));
    pane.setEditorContent("disk and more");
    flush();
    await tick();
    expect(calls).toHaveLength(1);
    answers[0]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.tabId).toBe(renamed.id);
    answers[1]!.resolve();
    await tick();
    expect(calls).toHaveLength(2);
    dispose();
  });
});
